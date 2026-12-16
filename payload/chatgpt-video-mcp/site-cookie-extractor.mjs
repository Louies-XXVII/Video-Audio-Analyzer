import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cleanEnv } from './windows-runtime.mjs';
import { withSiteCookieFile } from './site-authorization.mjs';
import { requiresVideoLogin } from './video-authorization-alerts.mjs';

const script = fileURLToPath(import.meta.url);
const run = promisify(execFile);

function recognizeLoginFailure(response) {
  if (response.status === 'extractor_failed' && typeof response.reason === 'string' && requiresVideoLogin(response.reason)) {
    return { ...response, status: 'auth_required' };
  }
  return response;
}

export function withCookieAwareExtractor(kind, builtin, execute = run) {
  return (...args) => {
    const [item, directory] = args;
    return withSiteCookieFile(item.url ?? item.pathOrUrl, async cookies => {
      if (!cookies) return recognizeLoginFailure(await builtin(...args));
      try {
        const { stdout } = await execute(process.execPath, [script, '--extract', kind], {
          windowsHide: true, timeout: 90_000, maxBuffer: 8 * 1024 * 1024,
          env: { ...cleanEnv({ download: true }), VIDEO_EXTRACT_COOKIES_FILE: cookies,
            VIDEO_EXTRACT_MODELS_DIR: process.env.VIDEO_EXTRACT_MODELS_DIR,
            VIDEO_EXTRACT_AUTO_FETCH_MODELS: '0', VIDEO_EXTRACT_STATUS_PORT: '0',
            VIDEO_ANALYSIS_EXTRACT_REQUEST: JSON.stringify({ item, directory }) },
        });
        return JSON.parse(stdout);
      } catch {
        return { status: 'extractor_failed' };
      }
    });
  };
}

if (process.argv[1] === script && process.argv[2] === '--extract') {
  try {
    const { item, directory } = JSON.parse(process.env.VIDEO_ANALYSIS_EXTRACT_REQUEST);
    delete process.env.VIDEO_ANALYSIS_EXTRACT_REQUEST;
    const extract = new URL('../video-extract-mcp-0.16.2/dist/agent/', import.meta.url);
    const extracted = process.argv[3] === 'resolve'
      ? await (await import(new URL('resolveTool.js', extract))).resolveOneVideo(item, directory)
      : await (await import(new URL('analyzeTool.js', extract))).analyzeOneVideo(item, directory, undefined, false);
    const response = recognizeLoginFailure(extracted);
    // Only fields read by the bridge are returned. Extractor diagnostics can
    // contain the private cookie path supplied to its authorized subprocess.
    const { status, title, creator, duration, chapters, descriptionPreview, transcript, transcriptPath } = response;
    process.stdout.write(JSON.stringify({ status, title, creator, duration, chapters, descriptionPreview, transcript, transcriptPath }));
  } catch {
    process.stdout.write('{"status":"extractor_failed"}');
  }
}
