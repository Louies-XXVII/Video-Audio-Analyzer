import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const product = 'VideoAnalysisMCP';
const installDir = realpathSync(dirname(fileURLToPath(import.meta.url)));
const dataDir = installDir + '.data';

function readSettings(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function verifyDataDirectory(directory) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() ||
      realpathSync(directory).toLowerCase() !== directory.toLowerCase()) {
    throw new Error('The runtime data path must be an ordinary directory.');
  }
}

function createDataDirectory() {
  const marker = join(dataDir, '.video-mcp-state.json');
  try {
    mkdirSync(dataDir);
    writeFileSync(marker, JSON.stringify({ format: 1, product, installDir }) + '\n', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  verifyDataDirectory(dataDir);
  const info = lstatSync(marker);
  const owner = info.isFile() && !info.isSymbolicLink() && info.size <= 16_384 && readSettings(marker);
  if (owner?.format !== 1 || owner.product !== product || typeof owner.installDir !== 'string' ||
      resolve(owner.installDir).toLowerCase() !== installDir.toLowerCase()) {
    throw new Error('The runtime data directory belongs to a different installation.');
  }
}

function ffmpegLocation() {
  const explicit = process.env.VIDEO_ANALYSIS_FFMPEG_DIR;
  const roots = [
    explicit,
    join(installDir, 'ffmpeg', 'bin'),
    ...String(process.env.PATH ?? '').split(delimiter),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'FFmpeg', 'bin'),
    (process.env.SystemDrive ?? 'C:') + '\\msys64\\ucrt64\\bin',
  ];
  for (const entry of roots) {
    if (!entry) continue;
    const location = entry.trim().replace(/^"|"$/g, '');
    if (isAbsolute(location) && ['ffmpeg.exe', 'ffprobe.exe'].every(file => existsSync(join(location, file)))) {
      return location;
    }
  }
  throw new Error('FFmpeg and ffprobe were not found together. Install FFmpeg or set VIDEO_ANALYSIS_FFMPEG_DIR.');
}

function mirrorDefaultBudget() {
  const source = join(installDir, 'chatgpt-video-mcp', 'video-frame-budget.json');
  const target = join(dataDir, 'video-frame-budget.json');
  try {
    writeFileSync(target, readFileSync(source), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = lstatSync(target);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('The budget file must be an ordinary file.');
  return target;
}

function runtimeEnvironment(mode, port) {
  const ffmpeg = ffmpegLocation();
  createDataDirectory();
  const temporary = join(dataDir, 'temp');
  const cache = join(dataDir, 'cache');
  for (const directory of [temporary, cache]) {
    try { mkdirSync(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    verifyDataDirectory(directory);
  }
  const environment = {
    VIDEO_MCP_STATE_DIR: dataDir,
    VIDEO_ANALYSIS_ENGINE_MANIFEST: join(installDir, 'managed-engines', 'installed-manifest.json'),
    VIDEO_FRAME_BUDGET_FILE: mirrorDefaultBudget(),
    VIDEO_ANALYSIS_FFMPEG_DIR: ffmpeg,
    VIDEO_ANALYSIS_CACHE_DIR: cache,
    VIDEO_ANALYSIS_HTTP_PORT: String(port),
    VIDEO_MCP_HTTP_ONLY: mode === 'http' ? '1' : '0',
    VIDEO_ANALYSIS_MONITOR_STATUS: mode === 'http' ? join(temporary, 'video-analysis-monitor.json') : '',
    VIDEO_TRANSCRIPT_ARCHIVE_DIR: join(dataDir, 'transcripts'),
    VIDEO_MIDI_OUTPUT_DIR: join(dataDir, 'midi'),
    VIDEO_ANALYSIS_COOKIES_DIR: null,
    VIDEO_ANALYSIS_COOKIES_FILE: null,
    VIDEO_CONTROL_PORT: '',
    VIDEO_EVIDENCE_MCP_URL: '',
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
  };
  let settings;
  try { settings = readSettings(join(dataDir, 'launcher-settings.json')); }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  const managedWhisper = join(installDir, 'asr-runtime', 'models', 'large-v3-turbo');
  const managedPython = join(installDir, 'asr-runtime', '.venv', 'Scripts', 'python.exe');
  const hasManagedWhisper = existsSync(join(managedWhisper, 'model.bin')) && existsSync(managedPython);
  environment.VIDEO_ASR_ENGINE = ['auto', 'faster-whisper', 'builtin'].includes(settings?.asrEngine) ? settings.asrEngine
    : hasManagedWhisper ? 'auto' : 'builtin';
  environment.VIDEO_ASR_DENOISE = settings?.asrDenoise === true ? '1' : '0';
  environment.VIDEO_ASR_PYTHON = typeof settings?.asrPythonPath === 'string' && settings.asrPythonPath.trim()
    ? settings.asrPythonPath : hasManagedWhisper ? managedPython : 'python';
  if (hasManagedWhisper && environment.VIDEO_ASR_PYTHON === managedPython) {
    environment.VIDEO_ASR_MODEL = managedWhisper;
    environment.VIDEO_ASR_DEVICE = 'cpu';
  }
  environment.VIDEO_FFMPEG_THREADS = Number.isInteger(settings?.ffmpegThreads) ? String(settings.ffmpegThreads) : '0';
  if (typeof settings?.cacheDirectory === 'string' && isAbsolute(settings.cacheDirectory)) {
    environment.VIDEO_ANALYSIS_CACHE_DIR = settings.cacheDirectory;
  }
  return environment;
}

const [option, value, ...rest] = process.argv.slice(2);
const port = option === '--http' ? Number(value ?? 8788) : 0;
try {
  if ((option !== undefined && option !== '--stdio' && option !== '--http' && option !== '--monitor-environment') ||
      rest.length || (option !== '--http' && value !== undefined) ||
      (option === '--http' && (!/^\d+$/.test(String(value ?? 8788)) || port < 1024 || port > 65_535))) {
    throw new Error('Usage: node Start-VideoMCP.mjs [--stdio | --http [1024-65535]]');
  }
  const environment = runtimeEnvironment(option === '--http' ? 'http' : 'stdio', port);
  if (option === '--monitor-environment') {
    process.stdout.write(JSON.stringify(environment) + '\n');
  } else {
    for (const [key, value] of Object.entries(environment)) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
    await import('./chatgpt-video-mcp/server.mjs');
  }
} catch (error) {
  process.stderr.write('[video-mcp] ' + error.message + '\n');
  process.exitCode = 1;
}
