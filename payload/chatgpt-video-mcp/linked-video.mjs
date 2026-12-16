import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, open, readdir, rm, statfs } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Agent, request } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isPublicMediaHost, isPublicMediaPort, openPublicMediaProxy, openYoutubeProxySocket,
  resolvePublicMediaHost } from './public-media-proxy.mjs';
import { cleanEnv, ffmpegDir, ffmpegPath, ffprobePath, localVideoInputArgs } from './windows-runtime.mjs';
import { siteCookieHeader, withSiteCookieFile } from './site-authorization.mjs';
import { requiresVideoLogin } from './video-authorization-alerts.mjs';
import { linkedSubtitleTracks, subtitleMetadataFromProbe } from './subtitle-source.mjs';

const exec = promisify(execFile);
const options = { windowsHide: true, timeout: 70_000, maxBuffer: 8_000_000 };
const mediaLimit = 150 * 1024 * 1024;
const formats = 'mov,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg,mp3,aac,wav,flac';
const audioFileExtensions = ['m4a', 'ogg', 'opus', 'aac', 'mp3', 'wav', 'flac'];
const audioContainerExtensions = [...audioFileExtensions, 'mp4', 'webm'];
const videoContainerExtensions = ['mp4', 'webm', 'mov', 'mkv', 'avi', 'flv', 'ts', 'ogg', 'ogv', 'wmv', 'm4v', 'mpg', 'mpeg'];
const authorizedHost = Symbol('authorizedHost');
const youtubeSource = Symbol('youtubeSource');
const subtitleTextSource = Symbol('subtitleTextSource');
const mediaEndpoint = Symbol('mediaEndpoint');
const relayFailure = Symbol('relayFailure');
const SUBTITLE_BYTES = 4 * 1024 * 1024;
const mediaOptions = ['-protocol_whitelist', 'http,tcp', '-format_whitelist', formats,
  '-rw_timeout', '12000000', '-max_redirects', '0'];
const youtubeDeno = fileURLToPath(new URL('../deno-2.9.8/deno.exe', import.meta.url));
const youtubeHosts = new Set(['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be']);
const nativeProtocols = ['https', 'm3u8', 'm3u8_native', 'http_dash_segments', 'http_dash_segments_generator'];
const nativeFormats = '[protocol~="^(' + nativeProtocols.join('|') + ')$"]';
const nativeHttpsHost = '(?:\\[[0-9a-fA-F:.]+\\]|[a-zA-Z0-9.-]+)';
const nativeHttps443Url = '[url~="^https://' + nativeHttpsHost + '(?::443)?(?:[/?#]|$)"]';
// Keep yt-dlp's format filters aligned with the CONNECT port policy.
const nativeHttpsUrl = '[url~="^https://' + nativeHttpsHost + '(?::(?:443|10(?:2[4-9]|[3-9][0-9])|1[1-9][0-9]{2}' +
  '|[2-9][0-9]{3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?(?:[/?#]|$)"]';
const nativeVideo = '[ext~="^(mp4|webm)$"]' + nativeFormats;
const nativeAudio = '[ext~="^(m4a|webm)$"]' + nativeFormats;

function nativeVideoWithAudio(video, videoSelector) {
  const standard = video + nativeHttps443Url;
  const broad = video + nativeHttpsUrl;
  const audio443 = '+ba' + nativeAudio + nativeHttps443Url;
  const audioBroad = '+ba' + nativeAudio + nativeHttpsUrl;
  return [
    videoSelector + standard + audio443,
    'b' + standard,
    videoSelector + standard + audioBroad,
    videoSelector + broad + audioBroad,
    'b' + broad,
  ];
}

function nativeFormatForHeight(heightFilter, requireAudio = false) {
  const video = heightFilter + nativeVideo;
  const branches = nativeVideoWithAudio(video, requireAudio ? 'bv' : 'bv*');
  if (!requireAudio) branches.push('bv' + video + nativeHttps443Url, 'bv' + video + nativeHttpsUrl);
  return branches.join('/');
}

export function nativeFormatAtHeight(height, { maxHeight, requireAudio = false } = {}) {
  // Match the current resolution with refreshed formats before trying the next rung.
  const heightFilter = Number.isInteger(height) ? `[height=${height}]`
    : Number.isInteger(maxHeight) ? `[height<=?${maxHeight}]` : '';
  return nativeFormatForHeight(heightFilter, requireAudio);
}

function youtubeFormatForHeight(maxHeight, requireAudio = false) {
  if (maxHeight === undefined) return nativeFormatForHeight('', requireAudio);
  return nativeFormatForHeight(`[height<=${maxHeight}]`, requireAudio) + '/' +
    nativeFormatForHeight(`[height<=?${maxHeight}]`, requireAudio);
}

const timeoutDiagnostic = /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|WSAETIMEDOUT|timed out|time[- ]?out|deadline exceeded)\b/i;
const timeoutHttpStatus = /\bHTTP(?: Error)? (?:408|504)\b/i;
const transientNetworkDiagnostic = /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|WSAECONNRESET|WSAECONNABORTED|HTTP(?: Error)? (?:408|500|502|503|504))\b|connection (?:reset|aborted|refused|closed|lost)|remote end closed|server disconnected|unexpected eof|temporary failure in name resolution|network is unreachable/i;

export function publicHttpsUrl(text) {
  const url = new URL(text);
  if (url.protocol !== 'https:' || url.username || url.password || !isPublicMediaPort(Number(url.port || 443)) ||
      url.hostname.endsWith('.') || !isPublicMediaHost(url.hostname)) {
    throw new Error('Use a public HTTPS URL.');
  }
  url.hash = '';
  return url;
}

function recordExtractorFailure(status, stderr, detail) {
  const lines = String(stderr ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/)
    .filter(line => /^(?:ERROR|WARNING):|\b(?:error opening|failed to|input\/output error)\b/i.test(line.trim()) ||
      timeoutDiagnostic.test(line) || transientNetworkDiagnostic.test(line))
    .slice(-3)
    .map(line => {
      if (/cookie|authorization\s*:|token\s*[=:]|(?:password|session[_-]?id|api[_-]?key)\s*[=:]/i.test(line)) {
        return 'Sensitive extractor diagnostic omitted.';
      }
      return line.trim()
        .replace(/(?:https?|tcp|tls|httpproxy):\/\/[^\s"'<>]+/gi, '[URL]')
        .replace(/\?[^\s"'<>]+/g, '?[redacted]')
        .replace(/["'](?:[A-Z]:[\\/]|\\\\)[^"'\r\n]+["']|(?:\b[A-Z]:[\\/]|\\\\)[^\r\n"'<>|,)]+/gi, '[local path]')
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .slice(0, 320);
    });
  process.stderr.write(`[video-source] ${status}: ${[detail, ...lines].filter(Boolean).join(' | ')}\n`);
}

function extractorDiagnostic(error) {
  if (error.stderr) return String(error.stderr);
  const message = String(error.message ?? '');
  // An execFile command line includes the timeout flag and may include a Cookie file path.
  return message.startsWith('Command failed:') ? '' : message;
}

function linkedFailure(error, fallback, logDetail, nativeTransfer) {
  if (error[relayFailure]) return error[relayFailure];
  const message = extractorDiagnostic(error);
  const rateLimited = /\bHTTP(?: Error)? 429\b|too many requests|rate[ -]limit(?:ed| exceeded)|retry-after\s*:|请求(?:过于|太)频繁/i;
  const rejected = /\b403\b|forbidden/i;
  const notFound = /\b404\b|removed|does not exist|this video is unavailable/i;
  const timedOut = diagnostic => timeoutDiagnostic.test(diagnostic) ||
    (process.platform === 'win32' && fallback === 'source_download_failed' && timeoutHttpStatus.test(diagnostic));
  const terminal = message.split(/\r?\n/).findLast(line =>
    /^\s*ERROR:/i.test(line) && (rateLimited.test(line) || requiresVideoLogin(line) || explicitMediaDenial(line) ||
      rejected.test(line) || notFound.test(line) || timedOut(line)));
  const diagnostic = terminal ?? message;
  let status = fallback;
  if (error.killed || error.name === 'TimeoutError' || timeoutDiagnostic.test(error.code ?? '')) status = 'range_timeout';
  else if (rateLimited.test(diagnostic)) status = 'rate_limited';
  else if (explicitMediaDenial(diagnostic) && (!requiresVideoLogin(diagnostic) ||
      error.cookieUsed && membershipRestriction(diagnostic) && !/\b401\b/.test(diagnostic))) status = 'media_rejected';
  else if (requiresVideoLogin(diagnostic)) status = error.cookieUsed ? 'auth_expired' : 'auth_required';
  else if (rejected.test(diagnostic)) status = 'media_rejected';
  else if (notFound.test(diagnostic)) status = 'not_found';
  else if (timedOut(diagnostic)) status = 'range_timeout';
  if (logDetail) {
    const code = Number.isInteger(error.code) ? 'exit code ' + error.code
      : typeof error.code === 'string' && /^[A-Z\d_]+$/.test(error.code) ? error.code : '';
    const details = [logDetail, status === 'range_timeout' ? 'operation exceeded its time limit' : '', code];
    const accessFailure = ['media_rejected', 'rate_limited', 'auth_required', 'auth_expired'].includes(status);
    if (nativeTransfer) {
      const httpStatus = /\bHTTP(?: Error)?\s+(\d{3})\b/i.exec(diagnostic)?.[1];
      details.push(mediaRequestDetails({ vcodec: nativeTransfer.track === 'audio' ? 'none' : 'unknown', ext: 'mp4' },
        nativeTransfer.url, {}, httpStatus, nativeTransfer.attempt ?? 1));
      if (status === 'media_rejected') details.push(explicitMediaDenial(diagnostic) ? 'reason=explicit_denial' : 'reason=media_rejected');
      else details.push('reason=' + status);
    }
    recordExtractorFailure(status, accessFailure ? '' : message, details.filter(Boolean).join('. '));
  }
  if (status === 'media_rejected') {
    if (explicitMediaDenial(diagnostic)) return { status, explicitMediaDenial: true };
    if (nativeTransfer && /\b(?:HTTP(?: Error)?|HTTP(?:\/[\d.]+)? status(?: code)?|server returned)\s*[:=]?\s*403\b|\b403 Forbidden\b/i.test(diagnostic)) {
      return { status, directMediaRejected: true };
    }
  }
  if (status === fallback && (nativeTransfer || fallback === 'source_download_failed') &&
      /ECONNRESET|ECONNABORTED|ENETRESET|EPIPE|remote end closed|server disconnected|connection (?:reset|aborted|lost)/i.test(message + ' ' + (error.code ?? ''))) {
    return { status, interruption: 'upstream_disconnected' };
  }
  return { status };
}

function withProgressiveAudio(video, audio) {
  const choices = video.slice().sort(compareMediaPorts);
  const primary = choices[0];
  const main = primary && (choices.find(format => portPreference(format) === portPreference(primary) && format.acodec !== 'none') ?? primary);
  return main ? [main, ...(main.acodec === 'none' && audio ? [audio] : [])] : [];
}

function fastestVideoFormats(video, separateAudio) {
  const preferred = video.some(format => !portPreference(format)) ? video.filter(format => !portPreference(format)) : video;
  const withSound = process.platform === 'win32' && !separateAudio
    ? preferred.filter(format => format.acodec && format.acodec !== 'none')
    : [];
  const choices = withSound.length ? withSound : preferred;
  const highestFrameRate = choices.reduce((highest, format) => Number.isFinite(format.fps)
    ? Math.max(highest, format.fps) : highest, 0);
  return highestFrameRate > 0 ? choices.filter(format => format.fps === highestFrameRate) : choices;
}

function audioOnlyFormat(format) {
  return format.acodec !== 'none' && (format.vcodec === 'none' && audioContainerExtensions.includes(format.ext) ||
    !format.vcodec && !format.height && audioFileExtensions.includes(format.ext));
}

function advertisedMediaEndpoints(format) {
  const backups = [format.backup_urls, format.backup_url, format.backupUrl]
    .flatMap(value => Array.isArray(value) ? value : typeof value === 'string' ? [value] : []);
  return [format, ...[...new Set(backups)].filter(url => typeof url === 'string' && url !== format.url)
    .map(url => ({ ...format, url }))];
}

function portPreference(format) {
  return Number(Boolean(publicHttpsUrl(format.url).port));
}

function compareMediaPorts(a, b) {
  return portPreference(a) - portPreference(b);
}

function progressiveFormats(info) {
  const candidates = (info.formats ?? [info]).slice().reverse()
    .flatMap(format => format.protocol === 'https' && !format.fragments
      ? advertisedMediaEndpoints(format) : [format])
    .filter(format => {
      try {
        publicHttpsUrl(format.url);
        return format.protocol === 'https' && !format.has_drm && !format.fragments;
      } catch {
        return false;
      }
    }).sort(compareMediaPorts);
  const video = candidates.filter(format => format.vcodec !== 'none' && !audioOnlyFormat(format) &&
    videoContainerExtensions.includes(format.ext));
  const audioChoices = new Map();
  for (const format of candidates.filter(audioOnlyFormat)) {
    const key = publicHttpsUrl(format.url).href;
    if (!audioChoices.has(key)) audioChoices.set(key, format);
  }
  const [audio, ...audioAlternates] = audioChoices.values();
  function choose(choices) {
    const preferred = choices.filter(format => !format.height || format.height <= 720);
    return withProgressiveAudio(preferred.length ? preferred : choices, audio);
  }
  return {
    video, audio, audioAlternates,
    media: choose(video),
    allFrameMedia: choose(fastestVideoFormats(video, audio)),
  };
}

export function selectYoutubeFrameMedia(metadata, maxHeight) {
  const previous = metadata.allFrameMedia ?? [];
  const video = metadata.youtubeProgressive?.video ?? previous.slice(0, 1);
  const audio = metadata.youtubeProgressive?.audio ?? previous[1];
  const compatible = video.filter(format => Number.isFinite(format.height) && format.height > 0 && format.height <= maxHeight);
  return withProgressiveAudio(fastestVideoFormats(compatible, audio), audio);
}

function windowsYouTube(url) {
  return process.platform === 'win32' && youtubeHosts.has(url.hostname);
}

function nativeVideoFormat(format) {
  if (format.has_drm || format.vcodec === 'none' ||
      !['mp4', 'webm'].includes(format.ext) || !nativeProtocols.includes(format.protocol) ||
      (!format.vcodec && !(format.height > 0))) return false;
  try { return Boolean(publicHttpsUrl(format.url)); }
  catch { return false; }
}

function nativeAudioFormatSelector(formats) {
  const eligible = formats.slice().reverse().filter(format => {
    if (!audioOnlyFormat(format) || format.has_drm || !nativeProtocols.includes(format.protocol) ||
        !/^[a-zA-Z0-9_.-]{1,128}$/.test(format.format_id ?? '')) return false;
    try { return Boolean(publicHttpsUrl(format.url)); }
    catch { return false; }
  }).sort(compareMediaPorts);
  const best = eligible[0];
  if (!best) return;
  const exact = `ba[format_id="${best.format_id}"][ext=${best.ext}]` + nativeFormats;
  const anyAudio = 'ba[ext~="^(' + audioContainerExtensions.join('|') + ')$"]' + nativeFormats;
  return [exact + nativeHttps443Url, anyAudio + nativeHttps443Url, exact + nativeHttpsUrl, anyAudio + nativeHttpsUrl].join('/');
}

function fullSourceIdentity(format) {
  const hash = createHash('sha256').update(publicHttpsUrl(format.url).href);
  // DASH representations can share a base URL while listing different media fragments.
  if (Array.isArray(format.fragments) && format.fragments.length) {
    hash.update('\0').update(JSON.stringify(format.fragments.map(fragment => fragment?.url ?? fragment?.path ?? null)));
  }
  return hash.digest('hex');
}

function hasNativeFormatId(format) {
  return /^[a-zA-Z0-9_.-]{1,128}$/.test(format.format_id ?? '');
}

function nativeVideoSelector(video, requireAudio = false) {
  // yt-dlp parses an unquoted numeric ID as a number even though IDs are strings.
  const formatId = /^[a-zA-Z]/.test(video.format_id) ? video.format_id : `"${video.format_id}"`;
  const format = `[format_id=${formatId}]` + (video.height > 0 ? `[height=${video.height}]` : '') +
    '[vcodec!=?none]' + nativeVideo;
  if (requireAudio) return nativeVideoWithAudio(format, 'bv').join('/');
  const branches = video.acodec === 'none' ? nativeVideoWithAudio(format, 'best*') : [];
  branches.push('best*' + format + nativeHttps443Url, 'best*' + format + nativeHttpsUrl);
  return branches.join('/');
}

function fullSourceCandidates(formats, progressiveVideo, progressiveAudio) {
  const byHeight = new Map();
  for (const format of progressiveVideo) {
    if (!Number.isInteger(format.height) || format.height <= 0) continue;
    const choices = byHeight.get(format.height) ?? [];
    choices.push(format);
    byHeight.set(format.height, choices);
  }
  const candidates = new Map();
  const nativeByHeight = new Map();
  for (const [height, choices] of byHeight) {
    const media = withProgressiveAudio(fastestVideoFormats(choices, progressiveAudio), progressiveAudio);
    const identity = fullSourceIdentity(media[0]);
    const candidate = { kind: 'progressive', height, media, identity,
      carriesAudio: media.length > 1 || Boolean(media[0].acodec && media[0].acodec !== 'none') };
    const seen = new Set([identity]);
    candidate.alternates = [];
    for (const variant of choices) {
      const variantIdentity = fullSourceIdentity(variant);
      if (seen.has(variantIdentity)) continue;
      seen.add(variantIdentity);
      candidate.alternates.push({ identity: variantIdentity, media: withProgressiveAudio([variant], progressiveAudio) });
    }
    candidates.set(height, candidate);
  }
  // yt-dlp presents best formats last. Use an exact video selector so retrying a
  // different height cannot select the same video representation silently.
  const nativeSeparateAudio = formats.some(format => {
    if (format.vcodec !== 'none' || !format.acodec || format.acodec === 'none' || format.has_drm ||
        !['m4a', 'webm'].includes(format.ext) || !nativeProtocols.includes(format.protocol)) return false;
    try { return Boolean(publicHttpsUrl(format.url)); }
    catch { return false; }
  });
  const nativeVideos = formats.slice().reverse().filter(video =>
    Number.isInteger(video.height) && video.height > 0 && nativeVideoFormat(video) && hasNativeFormatId(video)).sort(compareMediaPorts);
  for (const video of nativeVideos) {
    const { height } = video;
    const native = { format: nativeVideoSelector(video), audioFormat: nativeVideoSelector(video, true),
      identity: fullSourceIdentity(video) };
    const atHeight = nativeByHeight.get(height) ?? [];
    atHeight.push(native);
    nativeByHeight.set(height, atHeight);
    const existing = candidates.get(height);
    if (existing?.kind === 'progressive' && (!existing.fallbackFormat || existing.media[0] === video)) {
      existing.fallbackFormat = native.format;
      existing.fallbackAudioFormat = native.audioFormat;
      existing.fallbackIdentity = native.identity;
    }
    const carriesAudio = video.acodec === 'none' ? nativeSeparateAudio : Boolean(video.acodec);
    if (existing && (existing.kind === 'progressive' || existing.carriesAudio || !carriesAudio)) continue;
    candidates.set(height, { kind: 'native', height, ...native, carriesAudio });
  }
  return [...candidates.values()].sort((a, b) => b.height - a.height)
    .map(({ carriesAudio: _carriesAudio, ...candidate }) => {
      const identity = candidate.kind === 'progressive' ? candidate.fallbackIdentity : candidate.identity;
      const seen = new Set([identity]);
      const nativeAlternates = [];
      for (const choice of nativeByHeight.get(candidate.height) ?? []) {
        if (seen.has(choice.identity)) continue;
        seen.add(choice.identity);
        nativeAlternates.push(choice);
      }
      return nativeAlternates.length ? { ...candidate, nativeAlternates } : candidate;
    });
}

async function runLinkedExtractor(ytDlp, url, args, { signal, denoPath, timeout, idleTimeoutMs } = {}) {
  let proxy;
  try {
    await resolvePublicMediaHost(url.hostname);
    const youtube = windowsYouTube(url);
    proxy = await openPublicMediaProxy({ youtube, idleTimeoutMs });
    const runtime = denoPath ?? (youtube ? youtubeDeno : undefined);
    const extractorArgs = typeof args === 'function' ? args(proxy.url) : args;
    return await withSiteCookieFile(url.href, async (cookies, cookieHost) => {
      try {
        const output = await exec(ytDlp, [
          '--ignore-config', '--no-plugin-dirs', ...(cookies ? ['--cookies', cookies] : ['--no-cookies']), '--no-cookies-from-browser',
          '--no-js-runtimes', ...(runtime ? ['--js-runtimes', 'deno:' + runtime] : []),
          ...(youtube ? ['--remote-components', 'ejs:github'] : ['--no-remote-components']),
          '--no-playlist', '--playlist-items', '1', '--socket-timeout', '10', '--retries', '2', '--extractor-retries', '0',
          '--proxy', proxy.url, ...extractorArgs, '--', url.href,
        ], { ...options, env: cleanEnv(), timeout, signal });
        if (cookies) output.stderr = String(output.stderr ?? '').replaceAll(cookies, '[local Cookie path]');
        return { ...output, cookieHost };
      } catch (error) {
        error.cookieUsed = Boolean(cookies);
        if (cookies && error.stderr) error.stderr = String(error.stderr).replaceAll(cookies, '[local Cookie path]');
        throw error;
      }
    });
  } finally {
    await proxy?.close();
  }
}

export async function resolveLinkedVideo(ytDlp, canonical, { signal, denoPath } = {}) {
  try {
    const url = publicHttpsUrl(canonical);
    const { stdout, stderr, cookieHost } = await runLinkedExtractor(ytDlp, url,
      ['--skip-download', '--dump-single-json', '-f', 'bv*+ba/b/bv/ba'], { signal, denoPath, timeout: 35_000 });
    const info = JSON.parse(stdout);
    if (info.is_live || info._type === 'playlist') return { status: 'unsupported' };
    const { media, allFrameMedia, video, audio, audioAlternates } = progressiveFormats(info);
    const youtube = windowsYouTube(url);
    const extractedFormats = info.formats ?? [info];
    const fullSources = fullSourceCandidates(extractedFormats, video, audio);
    const nativeVideoFallback = !media.length && !fullSources.length
      ? extractedFormats.findLast(format => nativeVideoFormat(format) && hasNativeFormatId(format)) : undefined;
    const videoSourceFormat = nativeVideoFallback ? nativeVideoSelector(nativeVideoFallback) : undefined;
    const youtubeDownload = !media.length && youtube && extractedFormats.some(nativeVideoFormat);
    const declaredVideo = extractedFormats.some(format => videoContainerExtensions.includes(format.ext) &&
      format.vcodec !== 'none' && (format.height > 0 || format.vcodec));
    const audioOnly = !media.length && !youtubeDownload && !fullSources.length && !declaredVideo;
    const audioSourceFormat = nativeAudioFormatSelector(extractedFormats);
    const primary = media[0] ?? (audioOnly ? audio : undefined);
    if (!primary && !youtubeDownload && !fullSources.length && !videoSourceFormat && !audioSourceFormat) {
      return linkedFailure({ stderr, cookieUsed: Boolean(cookieHost) }, 'unsupported', 'metadata: yt-dlp did not list a supported media stream');
    }
    for (const format of [...video, ...(audio ? [audio] : []), ...audioAlternates]) {
      if (cookieHost) format[authorizedHost] = cookieHost;
      if (youtube) format[youtubeSource] = true;
    }
    let duration = info.duration;
    let mediaType = audioOnly ? 'audio' : 'video';
    let hasAudio = Boolean(audio || audioSourceFormat) ||
      extractedFormats.some(format => typeof format.acodec === 'string' && format.acodec !== 'none' && !format.has_drm);
    if (!hasAudio && extractedFormats.some(format => format.vcodec !== 'none' && !format.acodec)) hasAudio = undefined;
    const needsDuration = !Number.isFinite(duration) || duration <= 0;
    const ambiguousPrimary = primary && (!primary.vcodec || primary.vcodec === 'none' && !primary.acodec);
    if (primary && (needsDuration || ambiguousPrimary)) {
      const probe = await withMediaRelay([primary], async ([input]) => {
        const { stdout } = await exec(ffprobePath, [
          '-v', 'error', ...mediaOptions,
          '-show_entries', 'format=duration:stream=codec_type,duration:stream_disposition=attached_pic', '-of', 'json', input,
        ], { ...options, env: cleanEnv(), timeout: 18_000, signal });
        return JSON.parse(stdout);
      }, canonical);
      const streams = probe.streams ?? [];
      const movingVideo = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
      const audioTrack = streams.find(stream => stream.codec_type === 'audio');
      if (!movingVideo && !audioTrack) return { status: 'invalid_media' };
      mediaType = movingVideo ? 'video' : 'audio';
      hasAudio = Boolean(audioTrack || audio || audioSourceFormat);
      if (needsDuration) duration = Number(probe.format?.duration ?? (movingVideo ?? audioTrack).duration);
    }
    const linkedTracks = linkedSubtitleTracks(info);
    const subtitleMetadata = linkedTracks.length ? {
      linkedTracks, durationMs: Number.isFinite(duration) ? Math.round(duration * 1000) : undefined,
      audioLanguage: info.language ?? audio?.language,
      loadRemote: (track, active) => downloadLinkedSubtitle(track, active, { cookieHost, youtube }),
    } : undefined;
    const details = {
      status: 'ok', mediaType, hasVideo: mediaType === 'video', hasAudio: mediaType === 'audio' ? true : hasAudio,
      title: typeof info.title === 'string' ? info.title : url.hostname,
      creator: info.uploader ?? info.channel, duration, chapters: Array.isArray(info.chapters) ? info.chapters : [],
      descriptionPreview: typeof info.description === 'string' ? info.description.slice(0, 600) : undefined,
      ...(audioAlternates.length && { audioAlternates }),
      ...(subtitleMetadata && { subtitleMetadata }),
    };
    if (mediaType === 'audio') {
      const stream = primary ? [primary] : [];
      return { ...details, media: stream, allFrameMedia: stream, availableResolutions: [],
        ...(audioSourceFormat && { audioSourceFormat }) };
    }
    // An ambiguous Ogg source can be reported as audio until the media is probed.
    const probedVideo = media.length || !primary ? [] : [primary];
    return {
      ...details, media: media.length ? media : probedVideo, progressiveVideo: video,
      allFrameMedia: allFrameMedia.length ? allFrameMedia : probedVideo,
      ...(audio && { audioFrameMedia: [audio] }),
      ...(audioSourceFormat && { audioSourceFormat }),
      ...(youtube && { youtubeProgressive: { video, audio } }),
      ...(youtubeDownload && { youtubeDownload: true }),
      ...(videoSourceFormat && { videoSourceFormat }),
      ...(nativeVideoFallback && { videoSourceAudioFormat: nativeVideoSelector(nativeVideoFallback, true) }),
      ...(fullSources.length && { fullSourceCandidates: fullSources }),
      availableResolutions: fullSources.map(({ height }) => height),
    };
  } catch (error) {
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return { status: 'cancelled' };
    return linkedFailure(signal?.reason ?? error, 'unsupported', 'metadata: yt-dlp did not produce usable media');
  }
}

export async function downloadYoutubeSource(ytDlp, canonical, directory, maxBytes, signal, maxHeight, { requireAudio = false } = {}) {
  if (!windowsYouTube(publicHttpsUrl(canonical))) return { status: 'unsupported' };
  return downloadNativeSource(ytDlp, canonical, directory, maxBytes, signal, youtubeFormatForHeight(maxHeight, requireAudio));
}

export async function downloadNativeSource(ytDlp, canonical, directory, maxBytes, signal, format,
  { mediaType = 'video' } = {}) {
  const url = publicHttpsUrl(canonical);
  if (signal.aborted) return { status: 'cancelled' };
  const youtube = windowsYouTube(url);
  const download = mediaType === 'audio' ? 'Full audio download' : youtube ? 'YouTube full download' : 'Full video download';
  const transfer = { url: url.href, track: mediaType };
  const staging = await mkdtemp(join(directory, youtube ? 'youtube-source-' : 'linked-source-'));
  const storage = new AbortController();
  let checkStorage;
  let complete = false;
  try {
    const { bavail, bsize } = await statfs(staging);
    const reserve = Math.max(0, bavail * bsize - maxBytes);
    checkStorage = setInterval(async () => {
      const free = await statfs(staging).catch(() => null);
      if (free && free.bavail * free.bsize < reserve) storage.abort();
    }, 1000);
    checkStorage.unref();
    const { stderr, cookieHost } = await runLinkedExtractor(ytDlp, url, [
      '--downloader', 'native', '--downloader-args', 'ffmpeg_i:-protocol_whitelist file',
      '--abort-on-unavailable-fragments', '--retries', '0', '--fragment-retries', '0', '--no-progress',
      '--match-filters', '!is_live', '--max-filesize', String(Math.floor(maxBytes)),
      ...(ffmpegDir ? ['--ffmpeg-location', ffmpegDir] : []), ...(mediaType === 'video' ? ['--merge-output-format', 'mp4/webm'] : []),
      '-f', format,
      '-o', join(staging, 'source.%(ext)s'),
    ], { signal: AbortSignal.any([signal, storage.signal]), timeout: 300_000 });
    if (signal.aborted) return { status: 'cancelled' };
    if (storage.signal.aborted || /larger than max-filesize/i.test(stderr)) {
      recordExtractorFailure('source_storage_limit', stderr, download + ' reached its transfer or local storage limit');
      return { status: 'source_storage_limit' };
    }
    const available = await statfs(staging);
    if (available.bavail * available.bsize < reserve) {
      recordExtractorFailure('source_storage_limit', stderr, 'Not enough free local storage for ' + download);
      return { status: 'source_storage_limit' };
    }
    const entries = await readdir(staging);
    const allowedExtensions = mediaType === 'audio' ? audioContainerExtensions : ['mp4', 'webm'];
    const name = entries.find(file => file.startsWith('source.') && allowedExtensions.includes(file.slice(7).toLowerCase()));
    if (!name) return linkedFailure({ stderr, cookieUsed: Boolean(cookieHost) }, 'source_download_failed',
      download + ' produced no media file', transfer);
    const path = join(staging, name);
    const output = await lstat(path);
    if (!output.isFile() || !output.size) {
      recordExtractorFailure('source_download_failed', stderr, download + ' produced an empty or invalid file');
      return { status: 'source_download_failed' };
    }
    if (output.size > maxBytes) {
      recordExtractorFailure('source_storage_limit', stderr, download + ' exceeded its output size limit');
      return { status: 'source_storage_limit' };
    }
    complete = true;
    return { status: 'ok', path, cleanup: () => rm(staging, { recursive: true, force: true, maxRetries: 4 }) };
  } catch (error) {
    if (signal.aborted) return { status: 'cancelled' };
    if (process.platform === 'win32' && error.code === 'ENAMETOOLONG') throw error;
    if (storage.signal.aborted || ['ENOSPC', 'EDQUOT'].includes(error.code) || /no space left|disk quota exceeded|larger than max-filesize/i.test(String(error.stderr))) {
      recordExtractorFailure('source_storage_limit', error.stderr, download + ' reached its transfer or local storage limit');
      return { status: 'source_storage_limit' };
    }
    return linkedFailure(error, 'source_download_failed', download + ' failed', transfer);
  } finally {
    clearInterval(checkStorage);
    if (!complete) await rm(staging, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

export async function inspectLinkedTracks(path, signal) {
  const { stdout } = await exec(ffprobePath, [
    '-v', 'error', ...localVideoInputArgs({ audio: true }),
    '-show_entries', 'format=duration,start_time:stream=index,codec_type,codec_name,duration,height:stream_tags=language,title,handler_name:stream_disposition=attached_pic,default,forced,comment,hearing_impaired,visual_impaired,descriptions,dub', '-of', 'json', path,
  ], { ...options, env: cleanEnv(), timeout: 10_000, signal });
  const { streams = [], format } = JSON.parse(stdout);
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  return {
    duration: Number(format?.duration),
    videoDuration: Number(video?.duration),
    videoHeight: Number(video?.height),
    hasVideo: Boolean(video),
    hasAudio: streams.some(stream => stream.codec_type === 'audio'),
    subtitleMetadata: subtitleMetadataFromProbe({ streams, format }),
  };
}

async function inspectVideoSection(path, signal) {
  const file = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file?.isFile() || !file.size || file.size > mediaLimit) return;
  const { duration, videoDuration, hasVideo, hasAudio, subtitleMetadata } = await inspectLinkedTracks(path, signal);
  if (!hasVideo || !Number.isFinite(duration) || duration <= 0) return;
  return { duration, videoDuration: videoDuration > 0 ? videoDuration : duration, hasAudio, subtitleMetadata };
}

export async function fetchYoutubeRange(ytDlp, canonical, directory, start, end, signal, maxHeight = 720) {
  let url;
  try { url = publicHttpsUrl(canonical); }
  catch { return { status: 'range_unavailable' }; }
  if (!windowsYouTube(url)) return { status: 'range_unavailable' };
  return fetchWindowsSection(ytDlp, url, directory, start, end, youtubeFormatForHeight(maxHeight), signal, 'youtube');
}

function coversVideoRange(info, duration) {
  return Boolean(info && info.videoDuration >= duration - Math.min(1.5, duration / 4));
}

export async function fetchWindowsSection(ytDlp, url, directory, start, end, format, signal, source) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 45) {
    return { status: 'range_unavailable' };
  }
  const requestedDuration = end - start;
  const acceptable = info => coversVideoRange(info, requestedDuration);
  for (let attempt = 1; attempt <= 2; attempt++) {
    let staging;
    let complete = false;
    let stage = source + '_range_download';
    try {
      signal?.throwIfAborted();
      staging = await mkdtemp(join(directory, source + '-range-'));
      const target = join(staging, 'range');
      let path = target + '.mp4';
      const subtitlePath = path;
      const { stderr, cookieHost } = await runLinkedExtractor(ytDlp, url, proxy => [
        '--downloader', 'ffmpeg', ...(ffmpegDir ? ['--ffmpeg-location', ffmpegDir] : []),
        '--retries', '0', '--fragment-retries', '0',
        '--no-progress', '--match-filters', '!is_live',
        '--download-sections', `*${start}-${end}`, '--force-keyframes-at-cuts',
        '--downloader-args', 'ffmpeg_i:-http_proxy ' + proxy +
          ' -protocol_whitelist https,tls,tcp,httpproxy,crypto -rw_timeout 30000000 -accurate_seek' +
          ' -format_whitelist mov,matroska,webm,hls,dash,mpegts,aac',
        '--downloader-args', `ffmpeg_o:-fs ${mediaLimit}`,
        '--postprocessor-args', 'ffmpeg_i:' + localVideoInputArgs({ audio: true }).join(' '),
        '-f', format, '--merge-output-format', 'mp4', '--remux-video', 'mp4',
        '-o', target + '.%(ext)s',
      ], { signal, timeout: 90_000, idleTimeoutMs: 35_000 });
      stage = source + '_range_validate';
      const section = await inspectVideoSection(path, signal);
      if (!acceptable(section)) {
        return linkedFailure({ stderr, cookieUsed: Boolean(cookieHost) }, 'range_unavailable', stage + ': clip has no video or is too short');
      }
      if (section.duration > requestedDuration + 0.1) {
        stage = source + '_range_trim';
        const trimmed = join(staging, 'trimmed.mp4');
        // The accurate input seek and re-encode already align time zero to the source start.
        // Remove trailing overrun without moving the start of the clip.
        await exec(ffmpegPath, [
          '-v', 'error', '-nostdin', ...localVideoInputArgs(), '-i', path, '-t', String(requestedDuration),
          '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', trimmed,
        ], { ...options, env: cleanEnv(), timeout: 25_000, signal });
        const result = await inspectVideoSection(trimmed, signal);
        if (!acceptable(result) || result.duration > requestedDuration + 0.25) {
          return linkedFailure({}, 'range_unavailable', stage + ': Local crop did not produce the requested clip');
        }
        path = trimmed;
      }
      complete = true;
      return { status: 'ok', path, hasAudio: section.hasAudio, subtitlePath, subtitleMetadata: section.subtitleMetadata };
    } catch (error) {
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return { status: 'cancelled' };
      if (['ENOSPC', 'EDQUOT'].includes(error.code) || /no space left|disk quota exceeded/i.test(extractorDiagnostic(error))) {
        return { status: 'source_storage_limit' };
      }
      const details = `${stage}: clip download failed (attempt ${attempt})`;
      const transfer = stage === source + '_range_download' ? { url: url.href, track: 'video', attempt } : undefined;
      const failure = linkedFailure(signal?.reason ?? error, 'range_unavailable', details, transfer);
      const transient = failure.status === 'range_timeout' || (failure.status === 'range_unavailable' &&
        transientNetworkDiagnostic.test(extractorDiagnostic(error) + ' ' + (error.code ?? '')));
      if (attempt === 2 || signal?.aborted || stage !== source + '_range_download' || !transient) return failure;
    } finally {
      if (staging && !complete) await rm(staging, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    }
  }
}

function publicPageHeaders(headers) {
  const result = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (typeof value !== 'string' || /[\r\n]/.test(value)) continue;
    if (/^(?:user-agent|accept)$/i.test(key)) result[key] = value;
    else if (/^(?:referer|origin)$/i.test(key)) {
      if (/^origin$/i.test(key) && value === 'null') { result[key] = value; continue; }
      if (!URL.canParse(value)) continue;
      const page = new URL(value);
      if (!['https:', 'http:'].includes(page.protocol)) continue;
      result[key] = /^origin$/i.test(key) ? page.origin : page.origin + page.pathname;
    }
  }
  return result;
}

async function openMedia(format, rawUrl, range, signal, redirects = 0, requestContext, attemptIndex = 0) {
  if (redirects > 5) throw new Error('Too many media redirects');
  const url = publicHttpsUrl(rawUrl);
  const endpoint = { host: url.hostname + ':' + (url.port || '443'), redirected: redirects > 0,
    loginPage: redirects > 0 && (/\/(?:login|signin|sign-in|passport|auth|oauth|verify|captcha)(?:\/|$)/i.test(url.pathname) ||
      url.hostname.startsWith('passport.')) };
  if (requestContext) Object.assign(requestContext, endpoint);
  if (format[subtitleTextSource] && url.port) throw new Error('Subtitle endpoints must use HTTPS port 443.');
  signal.throwIfAborted();
  const addresses = await resolvePublicMediaHost(url.hostname);
  signal.throwIfAborted();
  // The desktop YouTube proxy resolves its own hosts on 443. Pin high ports locally.
  const tunnel = format[youtubeSource] && !url.port ? await openYoutubeProxySocket(url.hostname, { signal }) : undefined;
  const agent = new Agent({ lookup: (_host, opts, done) => {
    const first = attemptIndex % addresses.length;
    if (opts.all) return done(null, [...addresses.slice(first), ...addresses.slice(0, first)]);
    done(null, addresses[first].address, addresses[first].family);
  }, ...(tunnel && { socket: tunnel, servername: url.hostname }) });
  const headers = { 'Accept-Encoding': 'identity' };
  for (const [key, value] of Object.entries(format.http_headers ?? {})) {
    if (['user-agent', 'referer', 'origin', 'accept'].includes(key.toLowerCase()) &&
        typeof value === 'string' && value.length <= 1_000 && !/[\r\n]/.test(value)) headers[key] = value;
  }
  if (range) headers.Range = range;
  const cookie = siteCookieHeader(url, format[authorizedHost]);
  endpoint.cookieSent = Boolean(cookie);
  if (cookie) headers.Cookie = cookie;
  try {
    const incoming = await new Promise((resolve, reject) => {
      const outgoing = request(url, { agent, headers, signal }, resolve);
      outgoing.setTimeout(12_000, () => outgoing.destroy(new Error('Media request timed out')));
      outgoing.on('error', reject);
      outgoing.end();
    });
    incoming.once('close', () => agent.destroy());
    if (incoming.statusCode >= 300 && incoming.statusCode < 400 && incoming.headers.location &&
        !Object.hasOwn(incoming.headers, 'www-authenticate') && !Object.hasOwn(incoming.headers, 'retry-after')) {
      incoming.destroy();
      agent.destroy();
      const target = new URL(incoming.headers.location, url);
      if (target.origin !== url.origin) {
        format = { ...format, http_headers: publicPageHeaders(format.http_headers), [authorizedHost]: undefined };
      }
      return openMedia(format, target.href, range, signal, redirects + 1, requestContext, attemptIndex);
    }
    incoming[mediaEndpoint] = endpoint;
    return incoming;
  } catch (error) {
    agent.destroy();
    tunnel?.destroy();
    throw error;
  }
}

async function downloadLinkedSubtitle(track, signal, { cookieHost, youtube }) {
  const active = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const format = { http_headers: track.headers, [authorizedHost]: cookieHost, [youtubeSource]: youtube,
    [subtitleTextSource]: true };
  let upstream;
  try {
    upstream = await openMedia(format, track.url, undefined, active);
    const length = Number(upstream.headers['content-length']);
    const encoding = upstream.headers['content-encoding']?.toLowerCase();
    if (upstream.statusCode !== 200 || length > SUBTITLE_BYTES || (encoding && encoding !== 'identity')) return undefined;
    let bytes = 0;
    const chunks = [];
    for await (const chunk of upstream) {
      bytes += chunk.length;
      if (bytes > SUBTITLE_BYTES) return undefined;
      chunks.push(chunk);
    }
    if (!bytes || (Number.isFinite(length) && bytes !== length)) return undefined;
    return Buffer.concat(chunks, bytes);
  } finally {
    upstream?.destroy();
  }
}

function membershipRestriction(text) {
  return /\b(?:(?:members?|subscribers?|premium)[ -]only|requires? (?:a |an )?(?:paid |premium )?(?:membership|subscription))\b/i.test(text) ||
    /仅限.{0,10}(?:会员|付费用户)(?:观看|播放)|(?:请|需要|须)开通(?:大)?会员/.test(text);
}

function explicitMediaDenial(text) {
  return membershipRestriction(text) ||
    /\b(?:private video|(?:video|content) is private|(?:do not|don't|does not) have permission to (?:view|watch)|not (?:allowed|authorized|permitted) to (?:watch|view)|(?:geo|region)[ -]?(?:blocked|restricted)|(?:not available|unavailable) in (?:your|this) (?:country|region))\b/i.test(text) ||
    /私密视频|(?:无权|没有权限|无权限)(?:观看|播放)|(?:没有|无)(?:观看|播放)权限|(?:地区|国家).{0,8}(?:无法|不可|不能|不支持)(?:观看|播放)/.test(text);
}

async function responseFailure(upstream, fallback, forRange) {
  const { statusCode, headers } = upstream;
  const { cookieSent, loginPage } = upstream[mediaEndpoint];
  const auth = cookieSent ? 'auth_expired' : 'auth_required';
  const html = /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(headers['content-type'] ?? '');
  if (statusCode === 429) return { status: 'rate_limited' };
  if (statusCode === 401 || Object.hasOwn(headers, 'www-authenticate') || (loginPage && html)) {
    return { status: auth };
  }
  if (Object.hasOwn(headers, 'retry-after')) return { status: 'rate_limited' };
  const successful = statusCode === 200 || (forRange && statusCode === 206);
  if (successful && !html) return;
  // Only inspect a small error-body prefix. Never retain it in a diagnostic or an MCP result.
  const chunks = [];
  let remaining = 8192;
  const timer = setTimeout(() => upstream.destroy(), 500);
  try {
    for await (const chunk of upstream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(bytes.subarray(0, remaining));
      remaining -= chunks.at(-1).length;
      if (!remaining) break;
    }
  } catch { /* Headers remain authoritative when the error body is truncated. */ }
  finally { clearTimeout(timer); }
  const text = Buffer.concat(chunks).toString('utf8');
  if (/too many requests|rate[ -]limit(?:ed| exceeded)|请求(?:过于|太)频繁/i.test(text)) return { status: 'rate_limited' };
  if (requiresVideoLogin(text) && !(cookieSent && membershipRestriction(text))) return { status: auth };
  if (explicitMediaDenial(text)) return { status: 'media_rejected', explicitMediaDenial: true };
  if (statusCode === 403) return { status: 'media_rejected', directMediaRejected: true };
  if (successful) return { status: fallback };
  return linkedFailure(new Error('HTTP ' + statusCode), fallback);
}

function mediaRequestDetails(format, canonical, context, statusCode, attempt) {
  const page = URL.canParse(canonical) ? new URL(canonical) : undefined;
  let video = page ? page.host + '/' + createHash('sha256').update(page.href).digest('hex').slice(0, 12) : 'unknown';
  if (page && /^(?:www\.|m\.)?bilibili\.com$/.test(page.hostname)) {
    video = /^\/video\/(BV[a-zA-Z0-9]{10}|av[1-9][0-9]{0,18})\/?$/.exec(page.pathname)?.[1] ?? video;
  } else if (page && youtubeHosts.has(page.hostname) && page.pathname === '/watch') {
    const id = page.searchParams.get('v') ?? '';
    if (/^[\w-]{11}$/.test(id)) video = 'youtu.be/' + id;
  }
  const track = audioOnlyFormat(format) ? 'audio' : 'video';
  return `video=${video} track=${track} endpoint=${context.host ?? 'unknown'} http=${statusCode ?? 'unknown'} ` +
    `redirected=${context.redirected ?? false} attempt=${attempt}`;
}

function logMediaResponse(format, canonical, upstream, status, attempt, reason = status) {
  const details = mediaRequestDetails(format, canonical, upstream[mediaEndpoint], upstream.statusCode, attempt);
  recordExtractorFailure(status, '', `Direct media download returned HTTP ${upstream.statusCode}. ${details} reason=${reason}`);
}

const retryDelays = [300, 800];
const transientHttp = new Set([408, 500, 502, 503, 504]);

async function openMediaWithRetries(format, range, signal, canonical, { forRange = false } = {}) {
  const fallback = forRange ? 'range_unavailable' : 'source_download_failed';
  for (let attempt = 1; ; attempt++) {
    const context = {};
    let upstream;
    let failure;
    let retry;
    try {
      upstream = await openMedia(format, format.url, range, signal, 0, context, attempt - 1);
      failure = await responseFailure(upstream, fallback, forRange);
      signal.throwIfAborted();
      if (!failure) {
        if (attempt > 1) logMediaResponse(format, canonical, upstream, 'ok', attempt);
        return { upstream, attempt };
      }
      const reason = failure.directMediaRejected ? 'direct_403' : failure.explicitMediaDenial ? 'explicit_denial' : failure.status;
      logMediaResponse(format, canonical, upstream, failure.status, attempt, reason);
      retry = failure.directMediaRejected || (transientHttp.has(upstream.statusCode) &&
        (failure.status === fallback || failure.status === 'range_timeout'));
    } catch (error) {
      if (signal.aborted) return { failure: { status: 'cancelled' }, attempt };
      const message = String(error.code ?? '') + ' ' + extractorDiagnostic(error);
      failure = linkedFailure(error, fallback);
      const details = mediaRequestDetails(format, canonical, context, upstream?.statusCode, attempt);
      const code = /^[A-Z0-9_]+$/.test(error.code ?? '') ? ' ' + error.code : '';
      recordExtractorFailure(failure.status, '', 'Direct media download failed' + code + '. ' + details + ' reason=' + failure.status);
      retry = failure.status === 'range_timeout' || (failure.status === fallback && transientNetworkDiagnostic.test(message));
    } finally {
      if (failure || signal.aborted) upstream?.destroy();
    }
    if (!retry || attempt > retryDelays.length) return { failure, attempt };
    try { await wait(retryDelays[attempt - 1], undefined, { signal }); }
    catch (error) {
      if (signal.aborted) return { failure: { status: 'cancelled' }, attempt };
      throw error;
    }
  }
}

export async function downloadLinkedMedia(format, path, maxBytes, signal, canonical) {
  let upstream;
  let complete = false;
  let output;
  let length;
  let bytes = 0;
  let attempt = 1;
  const requestDetails = () => mediaRequestDetails(format, canonical, upstream?.[mediaEndpoint] ?? {}, upstream?.statusCode, attempt);
  const receivedBytes = () => 'downloaded/expected bytes ' + bytes + '/' + (Number.isFinite(length) ? length : 'unknown');
  try {
    const response = await openMediaWithRetries(format, undefined, signal, canonical);
    if (response.failure) return response.failure;
    ({ upstream, attempt } = response);
    const encoding = upstream.headers['content-encoding']?.toLowerCase();
    if (encoding && encoding !== 'identity') {
      recordExtractorFailure('source_download_failed', '', 'Direct media download received unexpected Content-Encoding (expected identity). ' + requestDetails());
      return { status: 'source_download_failed' };
    }
    length = Number(upstream.headers['content-length']);
    if (length > maxBytes) return { status: 'source_storage_limit' };
    const countBytes = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          done(Object.assign(new Error('Local source storage budget exceeded'), { code: 'SOURCE_STORAGE_LIMIT' }));
        } else {
          done(null, chunk);
        }
      },
    });
    output = await open(path, 'wx');
    await pipeline(upstream, countBytes, output.createWriteStream(), { signal });
    if (!bytes || (Number.isFinite(length) && bytes !== length)) {
      recordExtractorFailure('source_download_failed', '', 'Direct media download incomplete: ' + receivedBytes() + '. ' + requestDetails());
      return { status: 'source_download_failed' };
    }
    complete = true;
    return { status: 'ok', bytes };
  } catch (error) {
    if (signal.aborted) return { status: 'cancelled' };
    if (process.platform === 'win32' && error.code === 'ENAMETOOLONG') throw error;
    if (['SOURCE_STORAGE_LIMIT', 'ENOSPC', 'EDQUOT'].includes(error.code)) return { status: 'source_storage_limit' };
    const detail = Number.isFinite(length) && bytes !== length
      ? 'Direct media download failed: ' + receivedBytes() : 'Direct media download failed';
    return linkedFailure(error, 'source_download_failed', detail + '. ' + requestDetails());
  } finally {
    upstream?.destroy();
    await output?.close().catch(() => {});
    if (output && !complete) await rm(path, { force: true }).catch(() => {});
  }
}

async function withMediaRelay(media, operation, canonical) {
  let transferred = 0;
  let relayError;
  const failedTracks = new Set();
  const stop = new AbortController();
  const terminal = failure => failure.explicitMediaDenial ||
    ['auth_required', 'auth_expired', 'authentication_required', 'rate_limited'].includes(failure.status);
  function recordFailure(failure, trackIndex) {
    failedTracks.add(trackIndex);
    if (!relayError || (!terminal(relayError) && (terminal(failure) ||
        failure.directMediaRejected && (!relayError.directMediaRejected || trackIndex < relayError.trackIndex)))) {
      relayError = { ...failure, trackIndex };
    }
    if (terminal(failure)) stop.abort();
  }
  const route = '/' + randomUUID() + '/';
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const index = req.url.startsWith(route) ? /^([0-9])$/.exec(req.url.slice(route.length))?.[1] : undefined;
    const format = media[index];
    const range = req.headers.range;
    if (!format || req.method !== 'GET' || (range && !/^bytes=\d+-\d*$/.test(range))) {
      res.writeHead(400).end();
      return;
    }
    if (stop.signal.aborted || failedTracks.has(Number(index))) {
      res.writeHead(502).end();
      return;
    }
    if (transferred >= mediaLimit) {
      res.writeHead(413).end();
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([stop.signal, controller.signal]);
    res.on('close', () => controller.abort());
    try {
      const { upstream, failure, attempt } = await openMediaWithRetries(format, range, signal, canonical, { forRange: true });
      if (failure) {
        if (!signal.aborted) recordFailure(failure, Number(index));
        res.writeHead(502).end();
        return;
      }
      if (upstream.headers['content-encoding'] && upstream.headers['content-encoding'] !== 'identity') {
        recordFailure({ status: 'range_unavailable' }, Number(index));
        logMediaResponse(format, canonical, upstream, 'range_unavailable', attempt);
        upstream.destroy();
        res.writeHead(502).end();
        return;
      }
      const headers = {};
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        if (upstream.headers[key] !== undefined) headers[key] = upstream.headers[key];
      }
      res.writeHead(upstream.statusCode, headers);
      upstream.on('data', chunk => {
        transferred += chunk.length;
        if (transferred > mediaLimit) controller.abort();
      });
      upstream.on('error', () => {
        if (!signal.aborted) recordFailure({ status: 'range_unavailable' }, Number(index));
        res.destroy();
      });
      upstream.pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address();
    try {
      const result = await operation(media.map((_, index) => `http://127.0.0.1:${port}${route}${index}`));
      if (!relayError) return result;
    } catch (error) {
      if (!relayError) throw error;
    }
    throw Object.assign(new Error(relayError.status), { [relayFailure]: relayError });
  } finally {
    stop.abort();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

async function fetchDirectSection(media, directory, start, end, outputHeight, canonical, signal) {
  const path = join(directory, 'linked-range-' + randomUUID() + '.mp4');
  let complete = false;
  try {
    await withMediaRelay(media, async inputs => {
      const args = inputs.flatMap(input => [...mediaOptions, '-ss', String(start), '-i', input]);
      await exec(ffmpegPath, [
        '-nostdin', '-hide_banner', '-loglevel', 'error', ...args,
        '-map', '0:v:0', '-map', inputs.length === 2 ? '1:a:0?' : '0:a:0?',
        '-t', String(end - start), '-vf', `scale=-2:trunc(min(ih\\,${outputHeight})/2)*2`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-fs', String(mediaLimit),
        '-y', path,
      ], { ...options, env: cleanEnv(), signal });
    }, canonical);
    const section = await inspectVideoSection(path, signal);
    if (!coversVideoRange(section, end - start) || section.duration > end - start + 1 || section.duration < end - start - 1.5) {
      return { status: 'range_unavailable' };
    }
    complete = true;
    return { status: 'ok', path, hasAudio: section.hasAudio, subtitleMetadata: section.subtitleMetadata };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled' };
    if (['ENOSPC', 'EDQUOT'].includes(error.code) || /no space left on device|disk quota exceeded/i.test(extractorDiagnostic(error))) {
      return { status: 'source_storage_limit' };
    }
    return linkedFailure(error, 'range_unavailable');
  } finally {
    if (!complete) await rm(path, { force: true }).catch(() => {});
  }
}

export async function fetchLinkedRange(metadata, directory, start, end, {
  ytDlp, canonical, maxHeight, signal, requireAudio, allowSilentFallback,
} = {}) {
  if (signal?.aborted) return { status: 'cancelled' };
  const all = metadata.fullSourceCandidates ?? [];
  let candidates = all.filter(candidate => candidate.height <= (maxHeight ?? 720));
  if (!candidates.length && maxHeight === undefined && all.length) candidates = [all.at(-1)];
  if (!candidates.length && !all.length && metadata.media?.length) {
    const [picture, audio] = metadata.media;
    const choices = [picture, ...(metadata.progressiveVideo ?? [])].filter(track =>
      !Number.isFinite(track.height) || maxHeight === undefined || track.height <= maxHeight);
    const byHeight = new Map();
    for (const track of new Map(choices.map(track => [track.url, track])).values()) {
      const entry = { height: track.height, media: withProgressiveAudio([track], audio) };
      const group = byHeight.get(track.height);
      if (group) group.alternates.push(entry);
      else byHeight.set(track.height, { ...entry, alternates: [] });
    }
    // Start with the preferred representation, then work down through its valid peers.
    candidates = [...byHeight.values()].filter(candidate => !Number.isFinite(picture.height) ||
      !Number.isFinite(candidate.height) || candidate.height <= picture.height);
    candidates.sort((left, right) => (right.height ?? -1) - (left.height ?? -1));
  }
  if (!candidates.length && !all.length && metadata.videoSourceFormat) candidates = [{ format: metadata.videoSourceFormat }];

  const canUseNative = ytDlp && canonical;
  const nativeSource = canUseNative && publicHttpsUrl(canonical);
  const alternatives = metadata.audioAlternates ?? [];
  const rejectedAudio = new Set();
  let lastFailure = { status: 'unsupported' };
  let rejection;
  let silentPicture;
  function record(result) {
    if (result.directMediaRejected) rejection = result;
    if (result.status !== 'unsupported') lastFailure = result;
    return !result.explicitMediaDenial && (result.directMediaRejected || ['range_timeout', 'range_unavailable', 'unsupported'].includes(result.status));
  }

  for (const candidate of candidates) {
    if (signal?.aborted) return { status: 'cancelled' };
    let needsNativeRefresh = false;
    for (const { media } of [candidate, ...(candidate.alternates ?? [])]) {
      if (!media?.length) continue;
      const [picture, audio] = media;
      const companions = audio ? [audio, ...alternatives.filter(track => track.url !== audio.url)] : [undefined];
      for (const companion of companions) {
        if (companion && rejectedAudio.has(companion.url)) continue;
        const tracks = companion ? [picture, companion] : [picture];
        const result = await fetchDirectSection(tracks, directory, start, end, maxHeight ?? 720, canonical, signal);
        if (result.status === 'ok' && (!requireAudio || result.hasAudio)) return result;
        if (result.status === 'ok') await rm(result.path, { force: true });
        else {
          if (!record(result)) return result;
          needsNativeRefresh ||= result.directMediaRejected === true;
          if (result.trackIndex === 0) break;
          if (companion && result.directMediaRejected) {
            rejectedAudio.add(companion.url);
            silentPicture ??= picture;
          }
        }
      }
    }
    if (!nativeSource) continue;
    const selectors = [requireAudio ? candidate.fallbackAudioFormat ?? candidate.audioFormat : undefined,
      candidate.fallbackFormat ?? candidate.format,
      ...(candidate.nativeAlternates ?? []).map(choice => requireAudio ? choice.audioFormat ?? choice.format : choice.format)];
    for (const selector of new Set(selectors.filter(Boolean))) {
      if (signal?.aborted) return { status: 'cancelled' };
      const result = await fetchWindowsSection(ytDlp, nativeSource, directory, start, end, selector, signal, 'linked');
      if (result.status === 'ok' && (!requireAudio || result.hasAudio)) return result;
      if (result.status === 'ok') {
        if (result.path) await rm(result.path, { force: true }).catch(() => {});
      } else if (!record(result)) return result;
      needsNativeRefresh ||= result.directMediaRejected === true;
    }
    if (needsNativeRefresh && Number.isInteger(candidate.height)) {
      const selector = nativeFormatAtHeight(candidate.height, { requireAudio });
      const result = await fetchWindowsSection(ytDlp, nativeSource, directory, start, end, selector, signal, 'linked');
      if (result.status === 'ok' && (!requireAudio || result.hasAudio)) return result;
      if (result.status === 'ok') {
        if (result.path) await rm(result.path, { force: true }).catch(() => {});
      } else if (!record(result)) return result;
    }
  }
  if (allowSilentFallback && silentPicture && !signal?.aborted) {
    const result = await fetchDirectSection([silentPicture], directory, start, end, maxHeight ?? 720, canonical, signal);
    if (result.status === 'ok') return { ...result, audioSourceFailure: result.hasAudio ? undefined : 'media_rejected' };
    if (!record(result)) return result;
  }
  return signal?.aborted ? { status: 'cancelled' } : rejection ?? lastFailure;
}
