import { randomUUID } from 'node:crypto';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';

const MAX_BATCH_UNITS = 12_000;
const MAX_BATCH_ITEMS = 120;

function textBatches(segments) {
  const batches = [];
  let units = 0;
  let batch = [];
  for (const item of segments) {
    const count = estimateTranscriptTokens(item);
    if (batch.length && (batch.length >= MAX_BATCH_ITEMS || units + count > MAX_BATCH_UNITS)) {
      batches.push({ segments: batch, units });
      units = 0;
      batch = [];
    }
    batch.push(item);
    units += count;
  }
  if (batch.length) batches.push({ segments: batch, units });
  return batches;
}

export function createTextEngine(engine, { directory, durationMs, signal } = {}) {
  if (!engine?.hasExternalProvider('compressor')) return undefined;
  return async input => {
    if (signal?.aborted) return;
    const deadlineMs = Date.now() + 45_000;
    const batches = textBatches(input.segments);
    const total = batches.reduce((sum, batch) => sum + batch.units, 0);
    let assigned = 0;
    let cumulative = 0;
    const output = [];
    let method;
    let skipped;
    for (const batch of batches) {
      if (signal?.aborted || Date.now() >= deadlineMs) return;
      cumulative += batch.units;
      const boundary = Math.floor(input.targetTokens * cumulative / total);
      const targetTokens = boundary - assigned;
      if (!batch.segments.some(unit => estimateTranscriptTokens([unit]) <= targetTokens)) continue;
      const forces = input.forceTokens?.filter(force => batch.segments.some(item =>
        item.text.includes(force) || force === `${item.speaker}:`));
      let reply;
      try {
        const result = await engine.run({
          kind: 'request', version: '1.1', jobId: engine.jobId, requestId: randomUUID(),
          slot: 'compressor', clock: 'media_ms', durationMs, deadlineMs, assets: [],
          input: { textType: input.textType, targetTokens, segments: batch.segments,
            ...(forces?.length && { forceTokens: forces }) },
        }, { directory });
        reply = result?.response;
      } catch { return undefined; }
      if (signal?.aborted) return;
      if (reply?.status === 'skipped' && reply.reason === 'no_data') {
        skipped = reply;
        continue;
      }
      if (reply?.status !== 'ok') return;
      assigned = boundary;
      method ??= reply.output.method;
      output.push(...reply.output.segments);
    }
    if (output.length) return { status: 'ok', output: { segments: output, method } };
    return skipped;
  };
}
