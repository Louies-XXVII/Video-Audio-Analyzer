import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, win32 } from 'node:path';
import Ajv from 'ajv';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';

const schema = JSON.parse(readFileSync(new URL('./EngineAdapter.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv({ strictSchema: true, strictNumbers: true, strictTypes: false, strictRequired: false });
ajv.addSchema(schema, 'engine-adapter');
const schemaChecks = Object.fromEntries(['request', 'response', 'health', 'engines'].map(kind =>
  [kind, ajv.getSchema(`engine-adapter#/definitions/${kind}`)]));
export const engineSlots = Object.freeze(['asr', 'ocr', 'diarization', 'audio_separation', 'compressor']);
export const interpreterCli = executable => /^(?:pythonw?(?:\d+(?:\.\d+)*)?|py|node|pwsh|powershell|cmd|uv|conda)(?:\.exe)?$/iu.test(win32.basename(executable));
const builtinEngines = Object.freeze({ asr: 'video-extract', ocr: 'off', diarization: 'off',
  audio_separation: 'off', compressor: 'single-path-extractive' });

function requireContract(valid, reason) {
  if (!valid) throw Object.assign(new Error(reason), { code: 'invalid_engine_contract' });
}

function validText(value) {
  if (typeof value === 'string') return /\S/u.test(value);
  if (value && typeof value === 'object') return Object.values(value).every(validText);
  return true;
}

function validate(kind, payload) {
  requireContract(schemaChecks[kind](payload), `Engine ${kind} does not match the v1.1 schema.`);
  requireContract(validText(payload), `Engine ${kind} contains blank text.`);
}

function distinct(items) {
  return new Set(items).size === items.length;
}

function within({ startMs, endMs }, duration, start = 0) {
  return startMs >= start && startMs < endMs && endMs <= duration;
}

function orderedRanges(items, end, start) {
  return items.every((item, index) => within(item, end, start) && (index === 0 || items[index - 1].startMs <= item.startMs));
}

function coreProvider(slot) {
  return { id: `core_${slot}`, provider: 'builtin', engine: builtinEngines[slot] };
}

export function builtinEngineConfiguration() {
  return { version: '1.1', slots: Object.fromEntries(engineSlots.map(slot => [slot, [coreProvider(slot)]])) };
}

export function engineLoopbackUrl(value) {
  requireContract(typeof value === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::[1-9][0-9]{0,4})?(?:\/[A-Za-z0-9_./-]*)?$/u.test(value) &&
    !/[\r\n]/u.test(value), 'Engine HTTP endpoint is not an exact loopback URL.');
  requireContract(URL.canParse(value), 'Engine HTTP port is invalid.');
  const url = new URL(value);
  requireContract(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    !url.username && !url.password && !url.search && !url.hash && Number(url.port || 80) > 0,
    'Engine HTTP endpoints must use loopback HTTP without credentials.');
  url.hostname = '127.0.0.1';
  return url;
}

export function validateEngineConfiguration(value) {
  const slots = value?.slots;
  if (slots && typeof slots === 'object' && Object.keys(slots).length === 4 &&
      engineSlots.slice(0, 4).every(slot => Object.hasOwn(slots, slot))) {
    value = { ...value, version: value.version === '1.0' ? '1.1' : value.version,
      slots: { ...slots, compressor: [coreProvider('compressor')] } };
  }
  validate('engines', value);
  for (const chain of Object.values(value.slots)) {
    requireContract(distinct(chain.map(item => item.id)) && chain.at(-1).provider === 'builtin' &&
      chain.filter(item => item.provider === 'builtin').length === 1,
    'Engine slot must end in a single built-in provider, have unique IDs and respect provider priority.');
    for (const provider of chain) {
      if (provider.type === 'http') {
        requireContract(engineLoopbackUrl(provider.url).origin === engineLoopbackUrl(provider.healthUrl).origin,
          'Engine health must use the same loopback origin as run.');
      }
      if (provider.type === 'cli') {
        requireContract(!interpreterCli(provider.executable) || provider.healthArgs?.length,
          'Interpreter-based engines require script-specific healthArgs.');
        requireContract((isAbsolute(provider.executable) || win32.isAbsolute(provider.executable)) &&
          !/^[\\/]{2}/u.test(provider.executable) && !provider.executable.includes('\0') &&
          provider.args.every(arg => !/[{}\0]/u.test(arg.replace(/\{(?:input|output|lang)\}/gu, ''))) &&
          (provider.healthArgs ?? []).every(arg => !/[{}\0]/u.test(arg)),
        'Engine CLI requires an absolute local executable, known run placeholders and literal health arguments.');
      }
    }
  }
  return value;
}

export function validateEngineHealth(health, slot) {
  validate('health', health);
  requireContract(health.slots.includes(slot), 'Engine did not advertise the requested slot.');
  return { ...health, supportsCancel: health.supportsCancel === true };
}

export function validateEngineRequest(request) {
  validate('request', request);
  const { assets, input, slot, durationMs } = request;
  const allowed = new Map(assets.map(asset => [asset.ref, asset.access]));
  requireContract(allowed.size === assets.length, 'Engine asset references must be unique.');
  const referenced = new Set();
  function asset(ref, mode) {
    requireContract(allowed.get(ref) === mode, 'Engine input lacks the referenced asset permission.');
    referenced.add(ref);
  }
  if (input.audioRef) asset(input.audioRef, 'read');
  if (input.range) requireContract(within(input.range, durationMs), 'Engine input range is outside the media timeline.');
  if (slot === 'ocr') {
    requireContract(distinct(input.frames.map(frame => frame.frameId)) && input.frames.every(frame => frame.ptsMs < durationMs),
      'OCR frames must have distinct IDs and valid media timestamps.');
    for (const frame of input.frames) asset(frame.imageRef, 'read');
  }
  if (slot === 'diarization') {
    requireContract(orderedRanges(input.speech, durationMs) && distinct(input.speech.map(item => item.segmentId)),
      'Diarization input must have ordered speech ranges with unique IDs.');
  }
  if (slot === 'audio_separation') {
    requireContract(distinct(input.stems.map(item => item.role)) && distinct(input.stems.map(item => item.outputRef)),
      'Audio separation roles and output references must be unique.');
    for (const stem of input.stems) asset(stem.outputRef, 'write');
  }
  if (slot === 'compressor') {
    requireContract(orderedRanges(input.segments, durationMs) && distinct(input.segments.map(item => item.id)),
      'Compressor input must have ordered segments with unique IDs.');
  }
  requireContract(referenced.size === assets.length, 'Engine request contains an unused asset.');
  return request;
}

function checkCompressor(request, output, measure) {
  const positions = new Map(request.input.segments.map((item, index) => [item.id, { item, index }]));
  let previous = -1;
  for (const segment of output.segments) {
    const original = positions.get(segment.id);
    requireContract(original?.index > previous && ['startMs', 'endMs', 'speaker', 'source', 'text'].every(field =>
      Object.hasOwn(segment, field) === Object.hasOwn(original.item, field) && segment[field] === original.item[field]),
    'Compressor response must preserve complete original units, timestamps, order and metadata.');
    previous = original.index;
  }
  const cost = measure(output.segments);
  requireContract(Number.isSafeInteger(cost) && cost > 0 && cost <= request.input.targetTokens,
    'Compressor response exceeds the measured delivery budget.');
}

async function readWave(file) {
  const input = await open(file, 'r');
  try {
    const { size } = await input.stat();
    const bytes = Buffer.alloc(24);
    async function read(position, length) {
      return (await input.read(bytes, 0, length, position)).bytesRead === length;
    }
    requireContract(await read(0, 12) && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WAVE', 'Audio separation did not output a WAV file.');
    const end = bytes.readUInt32LE(4) + 8;
    requireContract(end <= size, 'Audio separation WAV is truncated.');
    let pcm, dataBytes;
    for (let offset = 12, count = 0; offset + 8 <= end && count < 256; count++) {
      requireContract(await read(offset, 8), 'Audio separation WAV has a truncated chunk.');
      const id = bytes.toString('ascii', 0, 4);
      const length = bytes.readUInt32LE(4);
      requireContract(offset + 8 + length <= end, 'Audio separation WAV has an invalid chunk length.');
      if (id === 'fmt ') {
        requireContract(!pcm && length >= 16 && await read(offset + 8, 16), 'Audio separation WAV format is invalid.');
        const channels = bytes.readUInt16LE(2);
        const rate = bytes.readUInt32LE(4);
        const bytesPerSecond = bytes.readUInt32LE(8);
        const stride = bytes.readUInt16LE(12);
        const bits = bytes.readUInt16LE(14);
        requireContract(bytes.readUInt16LE(0) === 1 && channels > 0 && [8, 16, 24, 32].includes(bits) &&
          rate > 0 && stride === channels * bits / 8 && bytesPerSecond === rate * stride,
        'Audio separation WAV must contain uncompressed integer PCM.');
        pcm = { rate, stride };
      }
      if (id === 'data') {
        requireContract(dataBytes === undefined, 'Audio separation WAV contains multiple data chunks.');
        dataBytes = length;
      }
      offset += 8 + length + (length % 2);
    }
    requireContract(pcm && dataBytes > 0 && dataBytes % pcm.stride === 0, 'Audio separation WAV has no usable samples.');
    return { rate: pcm.rate, samples: dataBytes / pcm.stride };
  } finally {
    await input.close();
  }
}

export async function validateEngineResponse(request, response, { assets = request.assets, measure = estimateTranscriptTokens } = {}) {
  validate('response', response);
  requireContract(['version', 'jobId', 'requestId', 'slot'].every(key => request[key] === response[key]),
    'Engine response belongs to a different request.');
  if (response.status !== 'ok') return response;
  const { slot, input, durationMs } = request;
  const { output } = response;
  if (slot === 'asr') {
    requireContract(orderedRanges(output.segments, input.range.endMs, input.range.startMs) &&
      distinct(output.segments.map(item => item.segmentId)) && output.segments.every(item =>
        !item.words || orderedRanges(item.words, item.endMs, item.startMs)),
    'ASR response did not preserve ordered segment and word timestamps within the requested range.');
  }
  if (slot === 'ocr') {
    const frames = new Set(input.frames.map(frame => frame.frameId));
    requireContract(output.frames.length === frames.size && output.frames.every(frame => frames.delete(frame.frameId) &&
      frame.lines.every(({ box }) => box[0] < box[2] && box[1] < box[3])),
    'OCR response must cover exactly the requested frames and use ordered boxes.');
  }
  if (slot === 'diarization') requireContract(orderedRanges(output.turns, durationMs), 'Diarization turns must be ordered on the media timeline.');
  if (slot === 'compressor') checkCompressor(request, output, measure);
  if (slot === 'audio_separation') {
    const assigned = new Map(input.stems.map(stem => [stem.role, stem.outputRef]));
    requireContract(output.stems.length === assigned.size, 'Audio separation response is missing a requested stem.');
    for (const stem of output.stems) {
      const file = assets instanceof Map ? assets.get(stem.audioRef) : assets.find(asset => asset.ref === stem.audioRef);
      requireContract(file?.access === 'write' && assigned.get(stem.role) === stem.audioRef && assigned.delete(stem.role) &&
        stem.originMs === input.range.startMs, 'Audio separation wrote an unauthorized stem or changed its media origin.');
      const wav = await readWave(file.path);
      requireContract(wav.rate === stem.sampleRate && wav.samples === stem.sampleCount &&
        Math.abs(wav.samples * 1000 / wav.rate - (input.range.endMs - input.range.startMs)) <= 20,
      'Audio separation PCM format or duration does not match the reported stem.');
    }
  }
  return response;
}
