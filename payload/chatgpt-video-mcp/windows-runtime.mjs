import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

let supervisor;
export function windowsEngineSupervisor() {
  if (process.platform !== 'win32') return;
  supervisor ??= (async () => {
    const folder = await mkdtemp(join(tmpdir(), 'video-engine-host-'));
    const output = join(folder, 'EngineJobHost.exe');
    try {
      const windows = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
      const compiler = join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
      const source = fileURLToPath(new URL('./EngineJobHost.cs', import.meta.url));
      const child = spawn(compiler, ['/nologo', '/optimize+', '/target:exe', '/out:' + output, source],
        { stdio: 'ignore', windowsHide: true, timeout: 5000, env: { ...cleanEnv(), SystemRoot: windows } });
      if ((await once(child, 'exit'))[0] !== 0) throw new Error('Engine supervisor compilation failed.');
      process.once('exit', () => { try { rmSync(folder, { recursive: true, force: true }); } catch {} });
      return output;
    } catch {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      return undefined;
    }
  })().catch(() => undefined);
  return supervisor;
}

const windows = process.platform === 'win32';
export const ffmpegDir = process.env.VIDEO_ANALYSIS_FFMPEG_DIR?.trim() || (windows ? String.raw`C:\msys64\ucrt64\bin` : '');
export const ffmpegPath = join(ffmpegDir, windows ? 'ffmpeg.exe' : 'ffmpeg');
export const ffprobePath = join(ffmpegDir, windows ? 'ffprobe.exe' : 'ffprobe');

const windowsVariables = /^(?:path|systemroot|windir|systemdrive|temp|tmp|userprofile|localappdata|appdata)$/i;
const downloadVariables = /^(?:https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|requests_ca_bundle|curl_ca_bundle)$/i;
const videoFormats = 'mov,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg';

export function cleanEnv({ download = false } = {}) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      windowsVariables.test(key) || (download && downloadVariables.test(key)))),
    AV_LOG_FORCE_NOCOLOR: '1',
  };
}

export async function stopEngineProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  const taskkill = join(process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  try {
    const cleanup = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      env: cleanEnv(), stdio: 'ignore', windowsHide: true, timeout: 3000,
    });
    if ((await once(cleanup, 'exit'))[0] === 0) return;
  } catch { /* Killing the supervisor also closes its Job Object. */ }
  if (child.exitCode === null && child.signalCode === null) child.kill();
}

export function localVideoInputArgs({ audio = false } = {}) {
  const formats = audio ? videoFormats + ',aac,mp3,wav,flac' : videoFormats;
  return ['-protocol_whitelist', 'file', '-format_whitelist', formats];
}

export function timestampDrawtextFilter({ fontSize = 15 } = {}) {
  const windows = (process.env.SystemRoot ?? 'C:/Windows').replaceAll('\\', '/');
  const fontFile = windows.replace(':', '\\:') + '/Fonts/consola.ttf';
  return String.raw`drawtext=fontfile='${fontFile}':text='%{pts\:hms}':fontsize=${fontSize}:fontcolor=white:x=6:y=2`;
}

export function frameTileFilters({ cellWidth, cellHeight, barHeight, fontSize, analysisHeightLimit }, annotateTime) {
  const height = analysisHeightLimit ? Math.max(2, Math.min(cellHeight, analysisHeightLimit)) : cellHeight;
  return [
    `scale=${cellWidth}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`,
    `pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:color=black`,
    ...(annotateTime ? [
      `pad=${cellWidth}:${cellHeight + barHeight}:0:${barHeight}:color=black`,
      timestampDrawtextFilter({ fontSize }),
    ] : []),
  ];
}

export function ffmpegVideoThreads() {
  const preferred = process.env.VIDEO_FFMPEG_THREADS?.trim();
  const count = Number(preferred);
  return /^\d+$/.test(preferred ?? '') && count <= 2_147_483_647 ? String(count) : '0';
}
