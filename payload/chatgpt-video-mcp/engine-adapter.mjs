import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { builtinEngineConfiguration, engineSlots, validateEngineConfiguration, validateEngineHealth,
  validateEngineRequest, validateEngineResponse } from './engine-contract.mjs';
import { createEngineWorker } from './engine-worker.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { ffmpegPath } from './windows-runtime.mjs';

const limits = Object.freeze({ asr: 120_000, ocr: 30_000, diarization: 90_000, audio_separation: 180_000, compressor: 45_000 });
export const ocrProbeLimits = Object.freeze({ warm: 10_000, cold: 15_000 });
const sharedLimits = Object.freeze({ ocr: 120_000, diarization: 90_000, audio_separation: 180_000, compressor: 45_000 });
export const settingKeys = Object.freeze({ asr: 'asrEngine', ocr: 'ocrEngine', diarization: 'diarizationEngine',
  audio_separation: 'audioSeparationEngine', compressor: 'textCompressorEngine' });
export const engineChoices = Object.freeze({ rapidocr: 'rapidocr-onnxruntime', sherpa_campplus: 'sherpa-campplus',
  audio_separator: 'audio-separator', llmlingua2_small: 'llmlingua2-bert-multilingual',
  llmlingua2_large: 'llmlingua2-xlm-roberta-large' });
const healthTtlMs = 60_000;
const healthLimitMs = 1_500;
const compressorBuiltinReserveMs = 1_000;
const healthCacheLimit = 128;
const installedState = process.env.VIDEO_MCP_STATE_DIR;
const installed = installedState && isAbsolute(installedState);
export const defaultConfiguration = installed ? join(installedState, 'engines.json')
  : fileURLToPath(new URL('./engines.json', import.meta.url));
export const localManifest = fileURLToPath(new URL(installed ? '../managed-engines/installed-manifest.json'
  : '../test-engines/installed-manifest.json', import.meta.url));

const managedSlots = Object.freeze({
  'rapidocr-onnxruntime': 'ocr', 'sherpa-campplus': 'diarization', 'audio-separator': 'audio_separation',
  'llmlingua2-bert-multilingual': 'compressor', 'llmlingua2-xlm-roberta-large': 'compressor',
});

function optionalJson(file) {
  if (!file) return;
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function loadEngineConfiguration(file = process.env.VIDEO_ANALYSIS_ENGINES_FILE ?? defaultConfiguration) {
  return validateEngineConfiguration(optionalJson(file) ?? builtinEngineConfiguration());
}

export function localEngineConfiguration() {
  const manifest = process.env.VIDEO_ANALYSIS_ENGINE_MANIFEST ?? localManifest;
  const configFile = process.env.VIDEO_ANALYSIS_ENGINES_FILE ?? defaultConfiguration;
  let resolveManaged = () => undefined;
  let installed = [];
  function refreshManaged() {
    try {
      const entries = optionalJson(manifest)?.engines;
      const resolver = resolveInstalledEngines(entries);
      resolveManaged = (provider, slot) => {
        const result = resolver(provider, slot);
        return result && existsSync(result.executable) ? result : undefined;
      };
      installed = Object.values(entries ?? {}).filter(entry => entry?.status === 'passed' &&
        Object.hasOwn(managedSlots, entry.engine) && Array.isArray(entry.models) &&
        entry.models.length && entry.models.every(model => model?.path && existsSync(model.path)));
    } catch { /* Keep the last usable manifest if an installer is writing a replacement. */ }
  }
  const getConfiguration = ({ includeUnavailable = false } = {}) => {
    refreshManaged();
    const configuration = loadEngineConfiguration(configFile);
    if (configFile === defaultConfiguration) {
      const addManaged = (slot, provider) => {
        const providers = configuration.slots[slot];
        if (providers.length < 16 && !providers.some(item => item.id === provider.id ||
            (item.provider === 'managed_venv' && item.manifestId === provider.manifestId))) {
          // Preserve any user priority while adding a model installed since the last save.
          providers.splice(providers.length - 1, 0, provider);
        }
      };
      if (hasBundledWhisper() && !configuration.slots.asr.some(item => item.engine === 'faster-whisper')) {
        addManaged('asr', { id: 'faster-whisper', provider: 'managed_venv', engine: 'faster-whisper',
          manifestId: 'faster-whisper_native', timeoutMs: limits.asr });
      }
      for (const entry of installed.toReversed()) {
        const slot = managedSlots[entry.engine];
        const provider = { id: entry.manifestId, provider: 'managed_venv', engine: entry.engine, manifestId: entry.manifestId,
          timeoutMs: limits[slot] };
        if (resolveManaged(provider, slot)) addManaged(slot, provider);
      }
    }
    if (includeUnavailable) return configuration;
    for (const slot of engineSlots) {
      configuration.slots[slot] = configuration.slots[slot].filter(provider =>
        provider.provider === 'managed_venv' ? (slot === 'asr' && provider.engine === 'faster-whisper' ? hasBundledWhisper() : resolveManaged(provider, slot)) : provider.type !== 'cli' || existsSync(provider.executable));
    }
    return configuration;
  };
  return { getConfiguration, resolveManaged: (...args) => resolveManaged(...args) };
}

export const bundledWhisperPython = fileURLToPath(new URL('../asr-runtime/.venv/Scripts/python.exe', import.meta.url));
export function hasBundledWhisper() {
  return existsSync(bundledWhisperPython) && existsSync(fileURLToPath(new URL('../asr-runtime/models/large-v3-turbo/model.bin', import.meta.url)));
}

export function createLocalEngineAdapter(options = {}) {
  return createEngineAdapter({ ...localEngineConfiguration(), ...options });
}

function safeLocalPath(value) {
  return typeof value === 'string' && isAbsolute(value) && !/^[\\/]{2}|[\x00-\x1f]/u.test(value);
}

export function createInstalledEngineResolver(file = process.env.VIDEO_ANALYSIS_ENGINE_MANIFEST) {
  return resolveInstalledEngines(optionalJson(file)?.engines);
}

function resolveInstalledEngines(entries) {
  return (provider, slot) => {
    const installed = Object.values(entries ?? {}).find(entry => entry?.manifestId === provider.manifestId &&
      entry.engine === provider.engine && entry.status === 'passed');
    if (!installed || !safeLocalPath(installed.python) || !Array.isArray(installed.models) || !installed.models.length ||
        !installed.models.every(model => safeLocalPath(model?.path) && /^[0-9a-f]{64}$/iu.test(model.sha256))) return undefined;
    const model = installed.models[0];
    let script, args;
    switch (slot) {
      case 'ocr': {
        script = 'rapidocr-worker.py';
        const models = new Map(installed.models.map(item => [item.role, item.path]));
        if (!['det', 'cls', 'rec'].every(role => models.has(role))) return undefined;
        args = ['--det-model', models.get('det'), '--cls-model', models.get('cls'), '--rec-model', models.get('rec')];
        break;
      }
      case 'diarization':
        script = 'sherpa-diarize-worker.py';
        args = ['--model', model.path];
        break;
      case 'audio_separation':
        script = 'audio-separator-worker.py';
        args = ['--model', model.path, '--ffmpeg', ffmpegPath];
        break;
      case 'compressor':
        script = 'llmlingua2-worker.py';
        if (installed.tokenizerCache !== undefined && !safeLocalPath(installed.tokenizerCache)) return undefined;
        args = ['--model-dir', dirname(model.path), '--model-id', model.modelId ?? provider.engine,
          '--model-revision', model.revision ?? model.sha256, '--device', 'auto', '--tokenizer-cache',
          installed.tokenizerCache ?? join(dirname(dirname(installed.python)), '..', 'cache-tiktoken')];
        break;
      default: return undefined;
    }
    // Ignore PYTHONPATH and user packages while keeping the workers' sibling modules importable.
    const runner = ['-E', '-s', '-B', '-X', 'utf8', fileURLToPath(new URL(`./engine-bridges/${script}`, import.meta.url)), ...args];
    return { ...provider, type: 'cli', executable: installed.python, healthArgs: [...runner, '--health'],
      args: [...runner, '--request', '{input}', '--response', '{output}'], result: 'file', successCodes: [0] };
  };
}

function selectedProviders(slot, settings, configuration) {
  const selected = settings[settingKeys[slot]] ?? (slot === 'compressor' ? 'builtin' : 'auto');
  if (selected === 'off' || (slot === 'ocr' && settings.ocrMinTextSharePercent === 0 &&
      settings.ocrMaxTextSharePercent === 0)) return [];
  const chain = configuration.slots[slot];
  if (selected === 'auto') return chain;
  if (selected === 'external_local') return chain.filter(item => item.provider === 'builtin' ||
    (item.provider === 'external_local' && (!configuration.pins?.[slot] || item.id === configuration.pins[slot])));
  const engine = Object.hasOwn(engineChoices, selected) ? engineChoices[selected] : selected;
  return chain.filter(item => item.provider === 'builtin' || (selected !== 'builtin' &&
    item.provider === 'managed_venv' && item.engine === engine && (!configuration.pins?.[slot] || item.id === configuration.pins[slot])));
}

function failure(request, reason) {
  const status = reason === 'cancelled' ? 'cancelled' : ['unavailable', 'no_data'].includes(reason) ? 'skipped' : 'failed';
  const { version, jobId, requestId, slot } = request;
  return { response: { kind: 'response', version, jobId, requestId, slot, status, reason }, assets: new Map() };
}

function errorReason(error) {
  if (error?.code === 'timeout' || error?.name === 'TimeoutError') return 'timeout';
  if (error?.code === 'invalid_output' || error?.code === 'invalid_engine_contract') return 'invalid_output';
  if (error?.code === 'engine_unavailable') return 'unavailable';
  return 'engine_error';
}

// The timeout owns the output even if an in-process fallback ignores its signal.
function invokeBounded(operation, signal, timeoutMs) {
  const watchdog = AbortSignal.timeout(timeoutMs);
  const attempt = AbortSignal.any([signal, watchdog]);
  return new Promise((resolve, reject) => {
    const aborted = () => reject(attempt.reason);
    if (attempt.aborted) return aborted();
    attempt.addEventListener('abort', aborted, { once: true });
    Promise.resolve().then(() => { attempt.throwIfAborted(); return operation(attempt); })
      .then(resolve, reject).finally(() => attempt.removeEventListener('abort', aborted));
  });
}

export function createEngineAdapter({ getConfiguration = loadEngineConfiguration,
  resolveManaged,
  onEngineRun,
  worker = createEngineWorker(), now = () => performance.now(), wallTime = () => Date.now() } = {}) {
  const healthCache = new Map();
  const remaining = (end, ...caps) => Math.max(0, Math.floor(Math.min(end - now(), ...caps)));

  async function health(provider, slot, signal, timeoutMs, directory) {
    const key = JSON.stringify([slot, provider]);
    const cached = healthCache.get(key);
    if (cached?.expires > now()) return cached.result;
    const result = validateEngineHealth(await worker.health(provider, { signal, timeoutMs, directory }), slot);
    signal.throwIfAborted();
    if (result.ready) {
      healthCache.delete(key);
      healthCache.set(key, { result, expires: now() + healthTtlMs });
      if (healthCache.size > healthCacheLimit) healthCache.delete(healthCache.keys().next().value);
    }
    return result;
  }

  function createJob({ jobId = randomUUID(), settings = {}, signal = new AbortController().signal, deadlineMs = Infinity } = {}) {
    const configuration = structuredClone(validateEngineConfiguration(getConfiguration()));
    settings = structuredClone(settings);
    const manifestFile = process.env.VIDEO_ANALYSIS_ENGINE_MANIFEST ?? '';
    let resolveJobProvider = resolveManaged;
    const jobEnd = now() + Math.max(0, deadlineMs - wallTime());
    const slotEnds = new Map();
    const generations = new Map();
    function slotEnd(slot) {
      if (!Object.hasOwn(sharedLimits, slot)) return jobEnd;
      if (!slotEnds.has(slot)) slotEnds.set(slot, Math.min(jobEnd, now() + sharedLimits[slot]));
      return slotEnds.get(slot);
    }

    async function run(input, { directory, builtin, measure, ocrProbe, onlyProvider, signal: requestSignal } = {}) {
      const request = validateEngineRequest(structuredClone(input));
      if (request.jobId !== jobId) throw new Error('Engine request must use its parent job ID.');
      if (signal.aborted || requestSignal?.aborted) return failure(request, 'cancelled');
      const chain = selectedProviders(request.slot, settings, configuration).filter(item => !onlyProvider || item.id === onlyProvider);
      if (!chain.length) return failure(request, 'unavailable');

      const key = `${request.slot}:${request.requestId}`;
      const superseded = generations.get(key);
      superseded?.abort();
      // A loopback adapter may still be processing the old request's cancellation.
      const wireRequest = superseded ? { ...request, requestId: randomUUID() } : request;
      const generation = new AbortController();
      generations.set(key, generation);
      const active = AbortSignal.any([signal, generation.signal, ...(requestSignal ? [requestSignal] : [])]);
      const slot = request.slot;
      const probeLimit = slot === 'ocr' && Object.hasOwn(ocrProbeLimits, ocrProbe) ? ocrProbeLimits[ocrProbe] : undefined;
      const dispatchEnd = Math.min(slotEnd(slot), now() + (probeLimit ?? limits[slot]),
        now() + Math.max(0, request.deadlineMs - wallTime()));
      let last = 'unavailable', interruption;
      try {
        for (const configured of chain) {
          if (active.aborted) return failure(request, 'cancelled');
          const builtIn = configured.provider === 'builtin';
          // A slow external compressor cannot consume the time reserved for built-in extraction.
          const end = slot === 'compressor' && !builtIn && builtin
            ? Math.min(dispatchEnd, slotEnd(slot) - compressorBuiltinReserveMs) : dispatchEnd;
          const timeoutMs = remaining(end, configured.timeoutMs ?? Infinity);
          if (!timeoutMs) { if (!builtIn || builtin) last = 'timeout'; continue; }
          if (builtIn && !builtin) continue;
          const attemptEnd = Math.min(end, now() + timeoutMs);
          try {
            let result;
            if (builtIn) {
              const response = await invokeBounded(async attempt => {
                const output = await builtin({ ...request, deadlineMs: wallTime() + remaining(attemptEnd) }, { signal: attempt });
                return validateEngineResponse(request, output, { measure });
              }, active, timeoutMs);
              result = { response, assets: new Map() };
            } else {
              let provider = configured;
              if (configured.provider === 'managed_venv') {
                resolveJobProvider ??= createInstalledEngineResolver(manifestFile);
                provider = await resolveJobProvider(configured, slot);
              }
              if (!provider || active.aborted) continue;
              const probeMs = remaining(attemptEnd, healthLimitMs);
              if (!probeMs) { last = 'timeout'; continue; }
              const ready = await health(provider, slot, active, probeMs, directory);
              if (!ready.ready || active.aborted) continue;
              const runMs = remaining(attemptEnd);
              if (!runMs) { last = 'timeout'; continue; }
              const started = onEngineRun && now();
              let outcome, reason;
              try {
                result = await worker.run(provider, { ...wireRequest, deadlineMs: wallTime() + runMs }, {
                  directory, signal: active, timeoutMs: runMs, health: ready,
                  validate: (staged, response, { assets } = {}) => validateEngineResponse(staged, response, { assets, measure }),
                });
                outcome = result.response?.status;
                reason = result.response?.reason;
              } catch (error) {
                outcome = active.aborted ? 'cancelled' : 'failed';
                reason = errorReason(error);
                throw error;
              } finally {
                if (onEngineRun) {
                  try {
                    const compression = slot === 'compressor' ? { textType: request.input.textType,
                      targetTokens: request.input.targetTokens, inputUnits: measure?.(request.input.segments) ??
                        estimateTranscriptTokens(request.input.segments), inputItems: request.input.segments.length,
                      outputItems: result?.response?.output?.segments.length,
                      reportedOutputUnits: result?.response?.output?.estimatedTokens } : {};
                    onEngineRun({ jobId, slot, provider: configured.id, outcome, reason, elapsedMs: Math.round(now() - started),
                      ...(slot === 'ocr' && { images: request.input.frames.length }), ...compression });
                  } catch { /* Diagnostic observers must not affect this provider result. */ }
                }
              }
            }
            if (active.aborted) { await result.discard?.(); return failure(request, 'cancelled'); }
            if (!remaining(attemptEnd)) { await result.discard?.(); last = 'timeout'; continue; }
            const { response } = result;
            if (response.status === 'ok' || response.status === 'cancelled' || builtIn) {
              return { ...result, response: { ...response, requestId: request.requestId }, providerId: configured.id };
            }
            last = response.reason;
          } catch (error) {
            if (active.aborted) return failure(request, 'cancelled');
            last = errorReason(error);
            if (error?.code === 'engine_disconnected') interruption = error.code;
          }
        }
        return { ...failure(request, active.aborted ? 'cancelled' : last), ...(!active.aborted && interruption && { interruption }) };
      } finally {
        if (generations.get(key) === generation) generations.delete(key);
      }
    }

    return {
      jobId, signal, run,
      asrProviders: () => selectedProviders('asr', settings, configuration).filter(item => item.provider !== 'builtin'),
      hasExternalProvider: slot => selectedProviders(slot, settings, configuration).some(provider => provider.provider !== 'builtin'),
      // The v1.0 native ASR call manages a complete source, including its existing fallback and timing policy.
      runLegacyAsr: async operation => {
        signal.throwIfAborted();
        const timeoutMs = remaining(jobEnd);
        if (!timeoutMs) throw Object.assign(new Error('ASR job deadline expired.'), { code: 'timeout' });
        const result = Number.isFinite(timeoutMs) ? await invokeBounded(operation, signal, timeoutMs) : await operation(signal);
        signal.throwIfAborted();
        return result;
      },
    };
  }

  return { createJob };
}

export { engineSlots };
