import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import { createEngineWorker } from './engine-worker.mjs';
import { bundledWhisperPython, defaultConfiguration, engineChoices, hasBundledWhisper, localEngineConfiguration, settingKeys } from './engine-adapter.mjs';
import { engineSlots, validateEngineConfiguration, validateEngineHealth } from './engine-contract.mjs';
import { loadFrameBudget, validateFrameBudget } from './video-frame-budget.mjs';
import { updateJsonFilesAsync } from './json-file-update.mjs';

const labels = { rapidocr: 'RapidOCR', sherpa_campplus: 'sherpa-onnx CAM++', audio_separator: 'Audio Separator',
  llmlingua2_small: 'LLMLingua-2 200M', llmlingua2_large: 'LLMLingua-2 560M', 'faster-whisper': 'faster-whisper' };
const choiceOf = provider => provider.provider === 'external_local' ? 'external_local'
  : Object.keys(engineChoices).find(key => engineChoices[key] === provider.engine) ?? provider.engine;
function labelOf(config, provider) {
  if (config.labels && Object.hasOwn(config.labels, provider.id)) return config.labels[provider.id];
  const choice = choiceOf(provider);
  return Object.hasOwn(labels, choice) ? labels[choice] : provider.id;
}
const error = code => Object.assign(new Error(code), { code });
const fallback = slot => ['asr', 'compressor'].includes(slot) ? '插件内置算法' : '未安装，自动跳过';
const maxSlotProviders = 16;
const placeholderCharacters = /[{}]/u;

async function entrypoints(root) {
  const files = [];
  async function scan(folder, depth) {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (failure) {
      if (depth > 0 && ['EACCES', 'EPERM'].includes(failure.code)) return;
      throw failure;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || /^(?:node_modules|\.git|\.?venv|__pycache__)$/i.test(entry.name)) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory() && depth < 2) await scan(path, depth + 1);
      else if (entry.isFile() && /(?:adapter|bridge|worker|engine|^main|^index)[\w.-]*\.(?:m?js|cjs|py|exe)$/i.test(entry.name)) files.push(path);
    }
  }
  await scan(root, 0);
  return files.sort();
}

export function createEngineSettings({ budgetFile, launcherFile, launcherPatch, worker = createEngineWorker() }) {
  const file = process.env.VIDEO_ANALYSIS_ENGINES_FILE ?? defaultConfiguration;
  const { getConfiguration, resolveManaged } = localEngineConfiguration();
  const current = () => getConfiguration({ includeUnavailable: true });
  let pendingImport;
  function readLauncher() {
    try { return JSON.parse(readFileSync(launcherFile, 'utf8').replace(/^\uFEFF/u, '')); }
    catch (failure) { if (failure.code !== 'ENOENT') throw failure; return {}; }
  }

  async function ready(provider, slot, signal) {
    try {
      if (provider.provider === 'managed_venv' && provider.engine === 'faster-whisper') return hasBundledWhisper();
      const transport = provider.provider === 'managed_venv' ? resolveManaged(provider, slot) : provider;
      if (!transport) return false;
      return validateEngineHealth(await worker.health(transport, { signal, timeoutMs: 1_500 }), slot).ready;
    } catch { return false; }
  }
  async function list() {
    const config = current(), budget = loadFrameBudget(budgetFile);
    const legacy = readLauncher();
    const slots = {};
    await Promise.all(engineSlots.map(async slot => {
      const providers = config.slots[slot].filter(item => item.provider !== 'builtin');
      const rows = await Promise.all(providers.map(async item => ({ id: item.id, name: labelOf(config, item),
        type: item.provider, choice: choiceOf(item), ready: await ready(item, slot) })));
      const selected = budget[settingKeys[slot]] ?? (slot === 'asr' ? process.env.VIDEO_ANALYSIS_ASR_ENGINE ??
        legacy.asrEngine ?? process.env.VIDEO_ASR_ENGINE : undefined) ?? 'auto';
      const mode = selected === 'off' && slot === 'ocr' ? 'auto' : selected;
      const pin = config.pins?.[slot];
      const selectedId = rows.find(row => row.choice === mode && (!pin || row.id === pin))?.id;
      slots[slot] = { rows, mode, selectedId, autoName: rows.find(row => row.ready)?.name ?? fallback(slot) };
    }));
    return { slots };
  }

  function update(slot, edit, includeBudget = false) {
    return updateJsonFilesAsync(includeBudget ? [file,budgetFile] : [file], () => {
      const config = current(), budget = includeBudget && loadFrameBudget(budgetFile);
      const patch = edit(config, config.slots[slot], budget);
      const values = new Map([[file,validateEngineConfiguration(config)]]);
      if (patch) values.set(budgetFile,validateFrameBudget({ ...budget, ...patch }));
      return values;
    });
  }

  async function scan(slot, directory) {
    pendingImport = undefined;
    if (typeof directory !== 'string' || !isAbsolute(directory) || /^[\\/]{2}/u.test(directory) ||
        placeholderCharacters.test(directory) || current().slots[slot].length >= maxSlotProviders) throw error('engine_invalid');
    let root, candidates;
    try {
      if (!(await lstat(directory)).isDirectory()) throw error('engine_invalid');
      root = await realpath(directory);
      if (placeholderCharacters.test(root)) throw error('engine_invalid');
      candidates = await entrypoints(root);
    } catch { throw error('engine_invalid'); }
    const python = [join(root, '.venv', 'Scripts', 'python.exe'), join(root, 'venv', 'Scripts', 'python.exe'),
      readLauncher().asrPythonPath, process.env.VIDEO_ASR_PYTHON, bundledWhisperPython]
      .find(path => typeof path === 'string' && isAbsolute(path) && existsSync(path));
    // Leave time for the monitor to display a scan failure within its request timeout.
    const signal = AbortSignal.timeout(20_000);
    let invalidPath = false;
    for (const entry of candidates) {
      if (signal.aborted) break;
      const ext = extname(entry).toLowerCase();
      const executable = ext === '.exe' ? entry : ext === '.py' ? python : process.execPath;
      if (!executable) continue;
      if (placeholderCharacters.test(entry) || placeholderCharacters.test(executable)) {
        invalidPath = true;
        continue;
      }
      const args = ext === '.exe' ? [] : ext === '.py' ? ['-E', '-s', '-B', '-X', 'utf8', entry] : [entry];
      const provider = { id: 'import_' + randomUUID(), provider: 'external_local', type: 'cli', executable,
        healthArgs: [...args, '--health'], args: [...args, '--request', '{input}', '--response', '{output}'],
        result: 'file', successCodes: [0], timeoutMs: 120_000 };
      if (await ready(provider, slot, signal)) {
        pendingImport = { slot, root, provider };
        return { token: provider.id, name: basename(root) };
      }
    }
    throw error(invalidPath ? 'engine_invalid' : 'engine_unready');
  }

  async function handle(request) {
    const { action, slot, id } = request;
    if (action === 'engines.list') return list();
    if (action === 'engines.save') {
      await updateJsonFilesAsync([file,budgetFile,launcherFile], () => {
        const config = current(), budget = loadFrameBudget(budgetFile);
        const patch = {};
        config.pins ??= {};
        for (const [slot, selection] of Object.entries(request.selections ?? {})) {
          if (!engineSlots.includes(slot)) throw error('engine_invalid');
          const item = config.slots[slot].find(p => p.id === selection && p.provider !== 'builtin');
          if (item) { patch[settingKeys[slot]] = choiceOf(item); config.pins[slot] = item.id; }
          else {
            if (!(selection === 'auto' || (['asr','compressor'].includes(slot) ? selection === 'builtin' :
                slot !== 'ocr' && selection === 'off'))) throw error('engine_stale');
            patch[settingKeys[slot]] = selection;
            delete config.pins[slot];
          }
        }
        const launcher = { ...request.patch };
        if (patch.asrEngine) launcher.asrEngine = patch.asrEngine === 'faster-whisper' ? 'faster-whisper' : 'builtin';
        const nextLauncher = launcherPatch(launcherFile, launcher);
        if (!patch.asrEngine && !Object.hasOwn(readLauncher(), 'asrEngine')) delete nextLauncher.asrEngine;
        return new Map([[launcherFile, nextLauncher], [budgetFile, validateFrameBudget({ ...budget, ...patch })],
          [file, validateEngineConfiguration(config)]]);
      });
      return {};
    }
    if (!engineSlots.includes(slot)) throw error('engine_invalid');
    if (action === 'engines.scan') return scan(slot,request.directory);
    if (action === 'engines.import') {
      if (!pendingImport || request.token !== pendingImport.provider.id || slot !== pendingImport.slot) throw error('engine_stale');
      const { provider, root } = pendingImport;
      await update(slot, (config, chain) => {
        if (chain.length >= maxSlotProviders) throw error('engine_invalid');
        const names = new Set(chain.map(p => labelOf(config,p).toLocaleLowerCase()));
        const cleaned = String(request.name || basename(root)).toWellFormed()
          .replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').trim().replace(/[. ]+$/u, '');
        const base = [...cleaned].slice(0, 90).join('') || '本地引擎';
        let name = base;
        for (let i=1; names.has(name.toLocaleLowerCase()); i++) name = base + '_' + i;
        config.labels ??= {};
        config.labels[provider.id] = name;
        chain.splice(chain.length - 1,0,provider);
      });
      pendingImport = undefined;
    } else if (action === 'engines.order') {
      await update(slot, (config, chain) => {
        const entries = new Map(chain.slice(0,-1).map(p=>[p.id,p]));
        const ids = request.ids;
        if (!Array.isArray(ids) || ids.length !== entries.size || new Set(ids).size !== ids.length || ids.some(key=>!entries.has(key))) throw error('engine_stale');
        config.slots[slot] = [...ids.map(key=>entries.get(key)),chain.at(-1)];
      });
    } else if (action === 'engines.remove') {
      await update(slot, (config, chain, budget) => {
        const index = chain.findIndex(p=>p.id === id);
        if (index < 0 || chain[index].provider !== 'external_local') throw error('engine_protected');
        const picked = config.pins?.[slot] === id || (!config.pins?.[slot] && budget[settingKeys[slot]] === 'external_local' &&
          chain.find(p=>p.provider === 'external_local')?.id === id);
        chain.splice(index,1);
        if (config.labels) delete config.labels[id];
        if (picked) {
          if (config.pins) delete config.pins[slot];
          return { [settingKeys[slot]]: 'auto' };
        }
      }, true);
    } else throw error('engine_invalid');
    return list();
  }
  return { handle };
}
