import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { normalizeMediaOriginSeconds } from './local-whisper.mjs';
import { cleanEnv, ffmpegPath, ffprobePath, localVideoInputArgs } from './windows-runtime.mjs';

const exec = promisify(execFile);
const maxSubtitleBytes = 8 * 1024 * 1024;
const maxSubtitleCues = 50_000;
const codecs = new Map([['subrip', 'srt'], ['ass', 'ass'], ['ssa', 'ssa'], ['mov_text', 'srt'], ['webvtt', 'vtt']]);
const variants = new Map([['vtt', 'vtt'], ['srt', 'srt'], ['ass', 'ass'], ['ssa', 'ssa'], ...codecs]);
const excludedLabel = /\b(?:comments?|commentary|forced|signs?\s+only|translation|translated|dub(?:bed)?|audio description|descriptive|descriptions?)\b|导演评论|解说音轨|翻译|強制|强制|配音|口述影像|音频描述|圖像描述/iu;
const automaticLabel = /\b(?:auto(?:matic(?:ally)?[- ]?generated)?|asr|speech[- ]?to[- ]?text)\b|自动(?:生成|识别|轉錄|字幕)|自動(?:生成|識別|字幕)/iu;
const lowLabel = /\b(?:unknown|unverified)\b|不明|未验证/iu;
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const wrapMs = 2 ** 33 / 90;

export const SUBTITLE_PROBE_STREAM_FIELDS =
  'stream=index,codec_type,codec_name:stream_tags=language,title,handler_name:stream_disposition=default,forced,comment,visual_impaired,descriptions,metadata';

export function normalizeSubtitleLanguage(value) {
  if (typeof value !== 'string') return undefined;
  const tag = value.trim().replaceAll('_', '-').replace(/-orig$/i, '');
  if (!tag || /^(?:und|zxx|mul|auto|unknown)$/i.test(tag)) return undefined;
  try { return Intl.getCanonicalLocales(tag)[0]?.toLowerCase(); }
  catch { return undefined; }
}

function languageRank(candidate, reference) {
  if (!candidate || !reference) return 0;
  if (candidate === reference) return 2;
  return Number(candidate.split('-')[0] === reference.split('-')[0]);
}

function labelOf(...parts) {
  return parts.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean).join(' / ').slice(0, 512);
}

function flag(value) {
  return value === true || value === 1 || value === '1';
}

export function embeddedSubtitleTracks({ streams = [] } = {}) {
  if (!Array.isArray(streams)) return [];
  return streams.flatMap(stream => {
    const format = codecs.get(stream?.codec_name);
    const flags = stream?.disposition ?? {};
    const label = labelOf(stream?.tags?.title, stream?.tags?.handler_name);
    if (!format || stream.codec_type !== 'subtitle' || !Number.isInteger(stream.index) || stream.index < 0 ||
        ['comment', 'forced', 'visual_impaired', 'descriptions', 'metadata'].some(key => flag(flags[key])) ||
        excludedLabel.test(label)) return [];
    const language = normalizeSubtitleLanguage(stream.tags?.language);
    return [{ id: 'embedded-' + stream.index, streamIndex: stream.index, origin: 'embedded', format, label, language,
      default: flag(flags.default), confidence: !language || automaticLabel.test(label) || lowLabel.test(label) ? 'low' : 'high' }];
  });
}

function linkedVariant(entry, language) {
  const format = typeof entry?.ext === 'string' && variants.get(entry.ext.toLowerCase());
  if (!format || excludedLabel.test(labelOf(entry?.name)) || entry?.protocol === 'm3u8' || entry?.protocol === 'm3u8_native') return;
  if (typeof entry.data === 'string' && entry.data.trim() && Buffer.byteLength(entry.data, 'utf8') <= maxSubtitleBytes) {
    return { format, data: entry.data, label: labelOf(entry.name) };
  }
  try {
    if (typeof entry.url !== 'string' || entry.url.length > 16_384) return;
    const url = new URL(entry.url);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return;
    const translated = url.searchParams.get('tlang');
    if (translated && !languageRank(normalizeSubtitleLanguage(translated),
      normalizeSubtitleLanguage(url.searchParams.get('lang')))) return;
    if (translated && language && !languageRank(normalizeSubtitleLanguage(translated), language)) return;
    return { format, url: url.href, label: labelOf(entry.name),
      ...(entry.http_headers && typeof entry.http_headers === 'object' && !Array.isArray(entry.http_headers) &&
        { headers: Object.fromEntries(Object.entries(entry.http_headers).filter(([, value]) => typeof value === 'string')) }) };
  } catch { return undefined; }
}

export function linkedSubtitleTracks(info = {}) {
  const preference = ['vtt', 'srt', 'ass', 'ssa'];
  return [['manual', info.subtitles], ['auto', info.automatic_captions]].flatMap(([origin, tracks]) =>
    Object.entries(tracks ?? {}).flatMap(([key, entries]) => {
      if (!Array.isArray(entries) || /(?:^|[- ])(?:translat\w*|force[d]?|commentary|description)(?:$|[- ])/iu.test(key)) return [];
      const language = normalizeSubtitleLanguage(key);
      const usable = entries.flatMap(entry => {
        const parsed = linkedVariant(entry, language);
        return parsed ? [parsed] : [];
      }).sort((a, b) => preference.indexOf(a.format) - preference.indexOf(b.format));
      if (!usable.length) return [];
      return [{ ...usable[0], id: origin + '-' + key, language, origin,
        default: /-orig$/iu.test(key) || entries.some(entry => flag(entry?.is_default)),
        confidence: origin === 'auto' || !language ? 'low' : 'high' }];
    }));
}

export function selectSubtitleTrack(tracks, { language, audioLanguage, reliableAlignment } = {}) {
  const requested = normalizeSubtitleLanguage(language);
  const original = normalizeSubtitleLanguage(audioLanguage);
  const alignment = track => {
    const value = typeof reliableAlignment === 'function' ? reliableAlignment(track)
      : reliableAlignment instanceof Map ? reliableAlignment.get(track.id) : undefined;
    return Number.isFinite(value) ? value : 0;
  };
  return [...(tracks ?? [])].filter(track => !track.language || (!requested && !original) ||
    languageRank(track.language, requested) || languageRank(track.language, original)).sort((a, b) =>
    Number(b.confidence === 'high') - Number(a.confidence === 'high') || alignment(b) - alignment(a) ||
    languageRank(b.language, requested) - languageRank(a.language, requested) ||
    languageRank(b.language, original) - languageRank(a.language, original) ||
    Number(Boolean(b.default)) - Number(Boolean(a.default)) || a.id.localeCompare(b.id, 'en', { numeric: true }))[0];
}

export function subtitleMetadataFromProbe({ streams = [], format } = {}) {
  const rows = Array.isArray(streams) ? streams.filter(Boolean) : [];
  const duration = Number(format?.duration);
  return {
    streams: rows.filter(stream => stream.codec_type === 'subtitle'),
    originSeconds: normalizeMediaOriginSeconds(format?.start_time),
    durationMs: Number.isSafeInteger(Math.round(duration * 1000)) && duration > 0 ? Math.round(duration * 1000) : undefined,
    audioLanguage: normalizeSubtitleLanguage((rows.find(stream => stream.codec_type === 'audio' && flag(stream.disposition?.default))
      ?? rows.find(stream => stream.codec_type === 'audio'))?.tags?.language),
  };
}

export async function probeSubtitleMetadata(path, { directory, signal, inputArgs = localVideoInputArgs({ audio: true }) } = {}) {
  signal?.throwIfAborted();
  if (!isLocalMediaPath(path)) return undefined;
  try {
    const { stdout } = await exec(ffprobePath, ['-v', 'error', ...inputArgs, '-show_entries',
      SUBTITLE_PROBE_STREAM_FIELDS + ':format=start_time,duration', '-of', 'json', '-i', path],
    { cwd: directory, signal, timeout: 12_000, maxBuffer: 1024 * 1024, windowsHide: true, env: cleanEnv() });
    return subtitleMetadataFromProbe(JSON.parse(stdout));
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

function timestamp(text, mode) {
  const match = /^(-)?(?:(\d+):)?([0-5]?\d):([0-5]\d)([.,])(\d{1,3})$/u.exec(text.trim());
  if (!match || (mode === 'vtt' && (match[1] || match[5] !== '.' || match[6].length !== 3))) return undefined;
  const [, negative, hours, minutes, seconds, , fraction] = match;
  const ms = ((Number(hours ?? 0) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 +
    Number(fraction.padEnd(3, '0'));
  return Number.isSafeInteger(ms) ? ms * (negative ? -1 : 1) : undefined;
}

const entities = Object.freeze({ amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f',
  quot: '"', apos: "'" });

function decodeEntities(text) {
  return text.replace(/&(#(?:x[0-9a-f]{1,6}|\d{1,7})|amp|lt|gt|nbsp|lrm|rlm|quot|apos);/giu, (raw, name) => {
    if (!name.startsWith('#')) return entities[name.toLowerCase()];
    const hex = name[1].toLowerCase() === 'x';
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : raw;
  });
}

function taggedText(text) {
  const speaker = /^<v[ \t]+([^<>\n]+)>/iu.exec(text.trim())?.[1];
  const cleaned = text.replace(/<rt(?:[. \t][^<>\n]*)?>[^]*?<\/rt[ \t]*>/giu, '')
    .replace(/<br[ \t]*\/?>/giu, '\n')
    .replace(/<\/?(?:b|i|u|c|ruby|rt|v|lang|font)(?:[. \t][^<>\n]*)?>|<(?:(?:\d+):)?[0-5]?\d:[0-5]\d\.\d{3}>/giu, '');
  return { text: decodeEntities(cleaned).trim(), speaker };
}

function timestampMap(line) {
  const ordered = /^X-TIMESTAMP-MAP=LOCAL:([^,]+),MPEGTS:(\d+)$/iu.exec(line);
  const reversed = /^X-TIMESTAMP-MAP=MPEGTS:(\d+),LOCAL:([^,]+)$/iu.exec(line);
  if (!ordered && !reversed) return undefined;
  const local = timestamp(ordered?.[1] ?? reversed[2], 'vtt');
  const ticks = Number(ordered?.[2] ?? reversed[1]);
  if (local === undefined || !Number.isSafeInteger(ticks) || ticks < 0 || ticks >= 2 ** 33) return undefined;
  return ticks / 90 - local;
}

function parseTextCues(document, format) {
  const vtt = format === 'vtt';
  const lines = document.split('\n');
  if (vtt && !/^WEBVTT(?:[ \t]|$)/u.test(lines[0] ?? '')) return undefined;
  const cues = [];
  let map, section = 0, inHeader = false;
  let block = [];
  function flush() {
    const first = block[0]?.trim();
    if (!first || (vtt && /^(?:NOTE|STYLE|REGION)(?:[ \t]|$)/u.test(first))) return;
    const timelineIndex = block.findIndex(line => line.includes('-->'));
    if (timelineIndex < 0 || timelineIndex > 1) return;
    const matches = /^\s*(\S+)\s+-->\s+(\S+)(?:\s|$)/u.exec(block[timelineIndex]);
    if (!matches) return;
    const start = timestamp(matches[1], format);
    const end = timestamp(matches[2], format);
    if (start === undefined || end === undefined || end <= start) return;
    const content = block.slice(timelineIndex + 1).join('\n');
    const { text, speaker } = taggedText(vtt ? content : cleanAss(content));
    if (text) cues.push({ start, end, text, speaker, map, section, originalCueId: timelineIndex ? first : undefined });
  }
  for (const line of lines) {
    if (vtt && /^WEBVTT(?:[ \t]|$)/u.test(line) && !block.length) {
      section++;
      inHeader = true;
      map = undefined;
      continue;
    }
    if (inHeader && line.trim()) {
      if (/^X-TIMESTAMP-MAP/iu.test(line.trim())) {
        const parsed = timestampMap(line.trim());
        if (parsed === undefined || (map !== undefined && map !== parsed)) return undefined;
        map = parsed;
      }
      continue;
    }
    if (!line.trim()) { inHeader = false; flush(); block = []; }
    else block.push(line);
  }
  flush();
  return cues;
}

function cleanAss(text) {
  let draw = false, end = 0, cleaned = '';
  for (const match of text.matchAll(/\{[ \t]*(\\[^{}\n]*)\}/gu)) {
    if (!draw) cleaned += text.slice(end, match.index);
    for (const mode of match[1].matchAll(/\\p(?![a-z])[ \t]*(\d+)/giu)) draw = Number(mode[1]) > 0;
    end = match.index + match[0].length;
  }
  if (!draw) cleaned += text.slice(end);
  return cleaned.replace(/\\[Nn]/gu, '\n').replace(/\\h/gu, ' ').trim();
}

function parseAssCues(document) {
  const cues = [];
  let events = false;
  let fields;
  for (const line of document.split('\n')) {
    if (/^\s*\[[^\]]+\]\s*$/u.test(line)) {
      events = line.trim().toLowerCase() === '[events]';
      fields = undefined;
    }
    if (!events) continue;
    const declaration = /^Format:\s*(.*)$/iu.exec(line);
    if (declaration) fields = declaration[1].split(',').map(field => field.trim().toLowerCase());
    const dialogue = /^Dialogue:\s*(.*)$/iu.exec(line);
    if (!dialogue || !fields || fields.at(-1) !== 'text') continue;
    let content = dialogue[1];
    const item = {};
    for (const field of fields.slice(0, -1)) {
      const comma = content.indexOf(',');
      if (comma < 0) { content = ''; break; }
      if (field === 'start' || field === 'end') item[field] = timestamp(content.slice(0, comma), 'ass');
      content = content.slice(comma + 1);
    }
    if (item.start === undefined || item.end === undefined || item.end <= item.start) continue;
    const text = cleanAss(content);
    if (text) cues.push({ ...item, text });
  }
  return cues;
}

function words(text) {
  return Array.from(wordSegmenter.segment(text)).filter(item => item.isWordLike)
    .map(({ segment, index }) => ({ value: segment.normalize('NFC').toLowerCase(), index, length: segment.length }));
}

function suffixOverlap(trailing, leading) {
  const lengths = new Uint32Array(leading.length);
  for (let index = 1, matched = 0; index < leading.length; index++) {
    while (matched && leading[index].value !== leading[matched].value) matched = lengths[matched - 1];
    if (leading[index].value === leading[matched].value) matched++;
    lengths[index] = matched;
  }
  let matched = 0;
  for (const word of trailing) {
    while (matched && word.value !== leading[matched]?.value) matched = lengths[matched - 1];
    if (word.value === leading[matched]?.value) matched++;
  }
  return matched;
}

function rollingText(prior, current) {
  if (!prior || current.section !== prior.section || current.startMs > prior.endMs + 50 ||
      current.startMs < prior.startMs || (prior.speaker ?? '') !== (current.speaker ?? '') ||
      /^(?:[-—–]\s|[♪♫])/u.test(current.text)) return current.text;
  const leading = words(current.text);
  const count = suffixOverlap(words(prior.text), leading);
  if (!count) return current.text;
  if (count === leading.length) return '';
  const last = leading[count - 1];
  return current.text.slice(last.index + last.length).replace(/^[\s,.;:!?，。！？、；：]+/u, '').trim();
}

// clipStartMs applies only to cues authored on a clip-relative clock. Full-source
// captions use media time, and mapped VTT always first aligns the MPEG PTS epoch.
export function parseSubtitleTrack(contents, {
  format, durationMs, originSeconds = 0, clock = 'media', clipStartMs = 0, clipEndMs,
  id = 'track', origin, language, confidence,
} = {}) {
  if (typeof contents !== 'string' || Buffer.byteLength(contents, 'utf8') > maxSubtitleBytes ||
      !Number.isSafeInteger(durationMs) || durationMs <= 0 || !['media', 'absolute_pts', 'clip'].includes(clock) ||
      !Number.isSafeInteger(clipStartMs) || clipStartMs < 0 ||
      (clipEndMs !== undefined && (!Number.isSafeInteger(clipEndMs) || clipEndMs < clipStartMs))) return undefined;
  const document = contents.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  const parsed = format === 'ass' || format === 'ssa' ? parseAssCues(document)
    : (format === 'srt' || format === 'vtt') && parseTextCues(document, format);
  if (!parsed || parsed.length > maxSubtitleCues) return undefined;
  const mediaOrigin = normalizeMediaOriginSeconds(originSeconds) * 1000;
  const clipBase = clock === 'clip' ? clipStartMs : 0;
  const clipLimit = Math.min(durationMs, clipEndMs ?? durationMs);
  if (clipLimit - clipBase >= wrapMs && parsed.some(cue => cue.map !== undefined)) return undefined;
  const shifts = new Map();
  let previous;
  return parsed.flatMap((cue, index) => {
    let offset = clock === 'absolute_pts' ? -mediaOrigin : 0;
    if (cue.map !== undefined) {
      if (!shifts.has(cue.section)) {
        const distance = mediaOrigin + (clipLimit - clipBase) / 2 - (cue.start + cue.map);
        shifts.set(cue.section, cue.map + Math.round(distance / wrapMs) * wrapMs - mediaOrigin);
      }
      offset = shifts.get(cue.section);
    }
    const startMs = Math.max(clipBase, Math.round(cue.start + offset + clipBase));
    const endMs = Math.min(clipLimit, Math.round(cue.end + offset + clipBase));
    if (endMs <= startMs) return [];
    const aligned = { ...cue, startMs, endMs };
    // Independent manual and embedded cues can deliberately repeat a word or a whole sentence.
    const rolling = format === 'vtt' && origin !== 'manual' && origin !== 'embedded';
    const text = rolling ? rollingText(previous, aligned) : cue.text;
    previous = aligned;
    return text ? [{ id: id + '-cue-' + index, startMs, endMs, origStartMs: cue.start, origEndMs: cue.end, text,
      ...(cue.originalCueId && { originalCueId: cue.originalCueId.slice(0, 256) }), origin, language, confidence }] : [];
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

function isLocalMediaPath(path) {
  return typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}|[\x00-\x1f]/u.test(path);
}

async function readEmbedded(path, track, { directory, signal, inputArgs = localVideoInputArgs({ audio: true }) }) {
  if (!isLocalMediaPath(path) || !Number.isSafeInteger(track.streamIndex) || track.streamIndex < 0) return undefined;
  const format = ['ass', 'ssa'].includes(track.format) ? 'ass' : track.format === 'vtt' ? 'webvtt' : 'srt';
  const encoder = format === 'srt' ? 'subrip' : format;
  // Keep container PTS (including delayed cues) for subtraction of the single media zero.
  const { stdout } = await exec(ffmpegPath, ['-nostdin', '-v', 'error', '-copyts', ...inputArgs, '-i', path,
    '-map', '0:' + track.streamIndex, '-c:s', encoder, '-avoid_negative_ts', 'disabled', '-f', format, 'pipe:1'],
  { cwd: directory, signal, timeout: 20_000, maxBuffer: maxSubtitleBytes, windowsHide: true, env: cleanEnv(), encoding: 'buffer' });
  return stdout;
}

export async function readSubtitleTrack({ track, path, directory, signal, inputArgs, loadRemote,
  durationMs, originSeconds, clock, clipStartMs, clipEndMs }) {
  signal?.throwIfAborted();
  if (!track) return undefined;
  try {
    const embedded = Number.isInteger(track.streamIndex);
    const bytes = embedded ? await readEmbedded(path, track, { directory, signal, inputArgs })
      : track.data ?? (track.url && await loadRemote?.(track, signal));
    signal?.throwIfAborted();
    if (bytes == null || bytes.length > maxSubtitleBytes) return undefined;
    const text = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const cues = parseSubtitleTrack(text, { ...track, durationMs, originSeconds,
      clock: clock ?? (embedded ? 'absolute_pts' : 'media'), clipStartMs, clipEndMs });
    // The loaded artifact contains only provenance and cue data, never signed URLs or headers.
    return cues?.length ? { id: track.id, origin: track.origin, language: track.language, confidence: track.confidence, cues } : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
