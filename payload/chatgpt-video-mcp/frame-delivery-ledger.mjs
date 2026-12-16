import { createHash } from 'node:crypto';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { estimateImageContextUnits, MAX_RESPONSE_BYTES } from './video-frame-budget.mjs';
import { FRAME_RESPONSE_ENVELOPE_BYTES } from './frame-evidence-output.mjs';

const keys = ['control', 'coverage', 'picture', 'speech', 'ocr', 'chart', 'dsp', 'notes'];
const total = value => keys.reduce((sum, key) => sum + (value[key] ?? 0), 0);
const empty = () => Object.fromEntries(keys.map(key => [key, 0]));
const bounded = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const fingerprint = serialized => createHash('sha256').update(serialized).digest('base64');

function frameReplayDigests(payload, exact) {
  const [summary, ...images] = payload.content;
  if (summary.type !== 'text' || !images.length || !images.every(block => block.type === 'image')) return [exact];
  // A measured frame with an OCR charge and a single text block has valid JSON metadata.
  const { ocr, ocrFrameLinks, ...picture } = JSON.parse(summary.text);
  const stripped = { ...payload, content: [{ ...summary, text: JSON.stringify(picture) }, ...images] };
  return [exact, fingerprint(JSON.stringify(stripped))];
}

export function measureFrameDelivery(tool, payload, profile, serialized) {
  const units = empty();
  const fields = new Map();
  const imageBlocks = [];
  let data = {};
  let textUnits = 0;
  for (const block of payload.content ?? []) {
    if (block.type === 'image') imageBlocks.push(block);
    else if (block.type === 'text') {
      textUnits += estimateTranscriptTokens(block.text);
      try { const value = JSON.parse(block.text); if (value && typeof value === 'object' && !Array.isArray(value)) data = value; } catch { /* Account for plain text as control. */ }
    }
  }
  const measureField = (key, fieldsToMeasure) => {
    const present = Object.fromEntries(fieldsToMeasure.filter(name => Object.hasOwn(data, name)).map(name => [name, data[name]]));
    if (Object.keys(present).length) fields.set(key, estimateTranscriptTokens(present));
  };
  if (tool === 'get_video_frame_page' || tool === 'get_video_ocr_range') {
    if (tool === 'get_video_ocr_range' && data.items?.length) fields.set('ocr', textUnits);
    else measureField('ocr', ['ocr', 'ocrFrameLinks']);
  }
  if (tool === 'get_video_frame_transcript' && data.segments?.length) fields.set('speech', textUnits);
  if (tool === 'transcribe_audio_notes' && data.segments?.some(item => item.score || item.scoreLevel)) fields.set('notes', textUnits);
  if (tool === 'get_video_audio_spectrogram' && data.audioAnalysis?.status === 'ready') {
    // DSP is budgeted as the analysis object itself. The chart's first-page
    // metadata allowance covers the wrapper and the advertised note ranges.
    fields.set('dsp', estimateTranscriptTokens(data.audioAnalysis));
  }
  const interrupted = tool === 'interrupted_delivery';
  if (interrupted) {
    // A truncation marker is part of the minimum receipt. Coverage details
    // draw from the same spendable context as other evidence.
    measureField('coverage', ['deliveredCoverage', 'analyzedCoverage'].filter(name =>
      data[name] && Object.keys(data[name]).some(key => key !== 'truncated')));
    measureField('speech', ['transcript']);
    measureField('ocr', ['ocr']);
    measureField('dsp', ['audioAnalysis']);
    measureField('picture', ['sheets', 'picturePages']);
    measureField('notes', ['notes']);
  }
  const imageKey = data.sheets?.length ? 'picture' : 'chart';
  if (imageBlocks.length) {
    const sizes = imageKey === 'picture' ? data.sheets : [data.spectrogram];
    if (sizes.length !== imageBlocks.length || sizes.some(size => !Number.isSafeInteger(size?.width) || size.width <= 0 ||
      !Number.isSafeInteger(size.height) || size.height <= 0)) return;
    units[imageKey] = sizes.reduce((sum, { width, height }) => sum + estimateImageContextUnits(width, height, profile), 0);
  }
  let unassigned = textUnits;
  for (const key of keys) {
    if (!fields.has(key)) continue;
    const cost = Math.min(unassigned, fields.get(key));
    units[key] += cost;
    unassigned -= cost;
  }
  const envelope = interrupted ? 'control' : imageBlocks.length ? imageKey : keys.find(key => fields.has(key)) ?? 'control';
  units[envelope] += unassigned;
  return { units: { ...units, total: total(units) }, offset: data.offset, status: data.status ?? 'ready',
    bytes: Buffer.byteLength(serialized ?? JSON.stringify(payload), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES };
}

export function createFrameDeliveryLedger({ jobId, netMediaContextUnits, lifecycleContextUnits, profile, onDelivery }) {
  const spentByLeaf = empty();
  const funded = empty();
  const seen = new Map();
  let spent = 0, speechCredit = 0, audioCredit = 0;
  let generation = 0;
  let nextReceipt = 0;
  let latestPicture;
  let planned = { control: lifecycleContextUnits };

  function outstanding(target = planned) {
    const remaining = empty();
    for (const leaf of keys) {
      remaining[leaf] = Math.max(0, bounded(target[leaf]) - (leaf === 'control' ? spentByLeaf.control : funded[leaf]));
    }
    return remaining;
  }
  const snapshot = () => {
    const pendingByLeaf = outstanding();
    const pending = total(pendingByLeaf);
    const reservedControl = bounded(planned.control);
    return { netMediaContextUnits, generation, spent, speechCredit, audioCredit, pending, remaining: netMediaContextUnits - spent - pending,
      controlOverflow: Math.max(0, spentByLeaf.control - reservedControl),
      effectiveEvidenceCeiling: Math.max(0, netMediaContextUnits - Math.max(reservedControl, spentByLeaf.control)),
      spentByLeaf: { ...spentByLeaf }, pendingByLeaf };
  };
  const planDeficit = evidence => Math.max(0, spent + total(outstanding({ ...planned, ...evidence })) - netMediaContextUnits);
  const report = (direction, receipt) => {
    if (!onDelivery) return;
    try { onDelivery({ jobId, direction, ...snapshot(), ...receipt, generation: receipt.generation }); }
    catch { /* Observability must not change tool behavior. */ }
  };

  return {
    snapshot,
    generation: () => generation,
    hasSent: key => seen.has(key),
    isReplay: (key, payload) => seen.get(key)?.includes(fingerprint(JSON.stringify(payload))) ?? false,
    planDeficit,
    plan(evidence) {
      if (planDeficit(evidence)) return false;
      planned = { ...planned, ...evidence };
      return true;
    },
    commit(tool, payload, { key, drain = [], maxResponseBytes = MAX_RESPONSE_BYTES, expectedGeneration = generation, useControl = false, preview = false } = {}) {
      if (expectedGeneration !== generation) return false;
      const serialized = JSON.stringify(payload);
      const measured = measureFrameDelivery(tool, payload, profile, serialized);
      if (!measured || measured.bytes > maxResponseBytes) return false;
      const { units } = measured;
      const { remaining, pendingByLeaf } = snapshot();
      const previous = seen.get(key);
      const digest = key !== undefined ? fingerprint(serialized) : undefined;
      const fresh = key !== undefined && previous === undefined;
      const replay = previous?.includes(digest) ?? false;
      const selected = fresh ? drain : [];
      const claim = empty();
      const chargedUnits = replay ? empty() : { ...units };
      if (useControl || payload.isError) {
        // Preserve bounded terminal receipts even after their control reservation is exhausted.
        chargedUnits.control = Math.min(chargedUnits.control, pendingByLeaf.control);
      }
      chargedUnits.total = total(chargedUnits);
      for (const leaf of keys) {
        if (leaf === 'control' || selected.includes(leaf)) claim[leaf] = Math.min(pendingByLeaf[leaf], chargedUnits[leaf]);
      }
      if (chargedUnits.total - total(claim) > remaining) return false;
      if (preview) return true;
      if (fresh && key === 'speech') speechCredit += units.speech;
      if (fresh && tool === 'get_video_audio_spectrogram') audioCredit += units.chart + units.dsp;
      const receipt = { ...measured, chargedUnits, receipt: ++nextReceipt, generation, tool, key, replay };
      for (const leaf of keys) {
        spentByLeaf[leaf] += chargedUnits[leaf];
        funded[leaf] += claim[leaf];
      }
      spent += chargedUnits.total;
      if (key !== undefined && !replay) {
        const digests = tool === 'get_video_frame_page' && units.picture && units.ocr ? frameReplayDigests(payload, digest) : [digest];
        seen.set(key, [...new Set([...(previous ?? []), ...digests])]);
      }
      if (tool === 'get_video_frame_page' && units.picture &&
          (!previous || latestPicture?.receipt.offset === receipt.offset)) latestPicture = { receipt, claim, previous };
      report('commit', receipt);
      return true;
    },
    rejectFrame(offset) {
      const current = latestPicture;
      if (!current || current.receipt.generation !== generation || current.receipt.offset !== offset) return;
      latestPicture = undefined;
      const { receipt, claim, previous } = current;
      for (const leaf of keys) {
        spentByLeaf[leaf] -= receipt.chargedUnits[leaf];
        funded[leaf] -= claim[leaf];
      }
      spent -= receipt.chargedUnits.total;
      if (previous === undefined) seen.delete(receipt.key);
      else seen.set(receipt.key, previous);
      report('release', receipt);
      return previous !== undefined ? 'replay' : 'first';
    },
    nextGeneration() {
      generation++;
      latestPicture = undefined;
    },
  };
}
