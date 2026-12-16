import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createFrameBudgetStore, settingsBounds } from './video-frame-budget.mjs';
import {
  deleteSiteAuthorization, importSiteCookies, launcherSettingsPath, listSiteAuthorizations,
} from './site-authorization.mjs';
import { createBrowserAuthorization } from './site-authorization-browser.mjs';
import { cleanupStaleVideoWorkspaces, normalizeCacheDirectory } from './stale-video-workspaces.mjs';
import { publicVideo } from './tools/info-and-clip.mjs';
import { createEngineSettings } from './engine-settings.mjs';
import { isFileBusy, updateJsonFileAsync } from './json-file-update.mjs';

const budgetFile = process.env.VIDEO_FRAME_BUDGET_FILE ?? fileURLToPath(new URL('./video-frame-budget.json', import.meta.url));
const budgetStore = createFrameBudgetStore(budgetFile);
const defaults = Object.freeze({
  cookiesEnabled: true, cookiesFile: '', asrEngine: 'builtin', asrDenoise: false, asrPythonPath: 'python', ffmpegThreads: 0,
  cacheDirectory: '', localPort: 8788,
});

function isLocalPort(value) {
  return value === 0 || (Number.isInteger(value) && value >= 1024 && value <= 65535);
}

function launcherSettings(file, { forUpdate = false } = {}) {
  try {
    const saved = JSON.parse(readFileSync(file ?? launcherSettingsPath(), 'utf8').replace(/^\uFEFF/, ''));
    return { ...defaults, ...Object.fromEntries(Object.keys(defaults).filter(key => Object.hasOwn(saved, key))
      .map(key => [key, saved[key]])), localPort: isLocalPort(saved.localPort) ? saved.localPort : defaults.localPort };
  } catch (error) {
    if (forUpdate && error.code !== 'ENOENT') throw error;
    return defaults;
  }
}

function updateLauncherSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid launcher settings.');
  const file = launcherSettingsPath();
  return updateJsonFileAsync(file, () => launcherPatch(file, patch));
}

function launcherPatch(file, patch) {
    const saved = launcherSettings(file, { forUpdate: true });
    const { asrEngine, asrDenoise, asrPythonPath, ffmpegThreads, localPort } = { ...saved, ...patch };
    if (!['builtin', 'faster-whisper'].includes(asrEngine) || typeof asrDenoise !== 'boolean' ||
        typeof asrPythonPath !== 'string' || !asrPythonPath.trim() ||
        /[\x00-\x1f]/.test(asrPythonPath) || asrPythonPath.length > 1024 ||
        !Number.isInteger(ffmpegThreads) || ffmpegThreads < 0 || ffmpegThreads > 256 || !isLocalPort(localPort)) {
      throw new Error('Invalid launcher settings.');
    }
    const cacheDirectory = Object.hasOwn(patch, 'cacheDirectory')
      ? normalizeCacheDirectory(patch.cacheDirectory) : saved.cacheDirectory;
    return { ...saved, asrEngine, asrDenoise, asrPythonPath: asrPythonPath.trim(), ffmpegThreads, cacheDirectory, localPort };
}

let engineSettings;
const browserAuthorization = createBrowserAuthorization();

async function handle(request) {
  const { action, patch, url, file, host, session, password, id, browser } = request;
  if (typeof action === 'string' && action.startsWith('engines.')) {
    engineSettings ??= createEngineSettings({ budgetFile, launcherFile: launcherSettingsPath(), launcherPatch });
    return engineSettings.handle(request);
  }
  switch (action) {
    case 'budget.get': return { config: budgetStore.get(), settingsBounds };
    case 'budget.update': return { config: await budgetStore.updateAsync(patch), settingsBounds };
    case 'launcher.get': {
      const { asrEngine, asrDenoise, asrPythonPath, ffmpegThreads, cacheDirectory, localPort } = launcherSettings();
      return { settings: { asrEngine, asrDenoise, asrPythonPath, ffmpegThreads, cacheDirectory, localPort } };
    }
    case 'launcher.update': await updateLauncherSettings(patch); return {};
    case 'cache.clear': {
      const { cacheDirectory } = launcherSettings();
      const previousCacheDirectory = typeof request.previousCacheDirectory === 'string'
        ? request.previousCacheDirectory : undefined;
      return cleanupStaleVideoWorkspaces({ cacheDirectory, previousCacheDirectory,
        includeTemporary: request.includeTemporary === true });
    }
    case 'auth.list': return { sites: listSiteAuthorizations() };
    case 'auth.import': await importSiteCookies(publicVideo(url).canonical, file, undefined, { password }); return {};
    case 'auth.delete': await deleteSiteAuthorization(host); return {};
    case 'auth.browser.list': return browserAuthorization.list();
    case 'auth.browser.open': {
      let canonical;
      try { canonical = publicVideo(url).canonical; }
      catch { throw Object.assign(new Error('Invalid site address.'), { code: 'invalid_site' }); }
      return browserAuthorization.open(url, browser, canonical);
    }
    case 'auth.browser.beginSave': return browserAuthorization.beginSave(session);
    case 'auth.browser.status': return browserAuthorization.status(session);
    case 'auth.browser.close':
      await browserAuthorization.closeSession(session);
      return {};
    case 'localfile.stage': {
      const { stageLocalVideo } = await import('./local-video-registry.mjs');
      return { video: await stageLocalVideo(file) };
    }
    case 'localfile.list': {
      const { listLocalVideos } = await import('./local-video-registry.mjs');
      return listLocalVideos();
    }
    case 'localfile.remove': {
      const { removeLocalVideo } = await import('./local-video-registry.mjs');
      await removeLocalVideo(id);
      return {};
    }
    default: throw new Error('Unknown local settings action.');
  }
}

try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    try {
      if (line.length > 32768) throw new Error('Local settings request too large.');
      const payload = await handle(JSON.parse(line));
      process.stdout.write(JSON.stringify({ ok: true, ...payload }) + '\n');
    } catch (error) {
      const code = isFileBusy(error) ? 'settings_busy' :
        typeof error.code === 'string' && /^(?:invalid_budget|settings_lock_conflict|authorization_session_expired|browser_authorization_unavailable|browser_not_available|invalid_site|engine_(?:invalid|unready|stale|protected)|cookie_(?:invalid|password_required|unlock_failed|site_mismatch|expired)|local_(?:file_invalid|video_not_found|registry_failed))$/.test(error.code)
        ? error.code : 'settings_failed';
      process.stdout.write(JSON.stringify({ ok: false, code }) + '\n');
    }
  }
} finally {
  await browserAuthorization.close();
}
