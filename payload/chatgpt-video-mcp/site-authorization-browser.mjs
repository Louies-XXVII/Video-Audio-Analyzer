import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { join } from 'node:path';
import { authorizationHost, saveBrowserCookies } from './site-authorization.mjs';
import { isFileBusy } from './json-file-update.mjs';

const authorizationPath = '/video-analysis-browser-authorization/';
const apiPath = authorizationPath + 'api';
const tokenPattern = /^[a-f0-9]{48}$/;
const chromiumExtensionId = 'nlhflolofpmoccaoohdphhbokagenlai';
const extensionUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxMessageBytes = 1024 * 1024;
const browserOptions = [
  { id: 'chrome', label: 'Google Chrome', executable: 'Google/Chrome/Application/chrome.exe' },
  { id: 'edge', label: 'Microsoft Edge', executable: 'Microsoft/Edge/Application/msedge.exe' },
  { id: 'firefox', label: 'Mozilla Firefox', executable: 'Mozilla Firefox/firefox.exe' },
];

function authorizationError(code) {
  return Object.assign(new Error(code), { code });
}

function extensionBrowser(origin) {
  if (typeof origin !== 'string') return;
  const match = /^(chrome-extension|moz-extension|extension):\/\/([a-p0-9-]+)$/.exec(origin);
  if (!match) return;
  const [, scheme, id] = match;
  if (scheme !== 'moz-extension' && id === chromiumExtensionId) return 'chromium';
  if (scheme !== 'chrome-extension' && extensionUuid.test(id)) return 'firefox';
}

async function readMessage(request) {
  if (Number(request.headers['content-length']) > maxMessageBytes) throw authorizationError('request_too_large');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxMessageBytes) throw authorizationError('request_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
}

function installedBrowsers() {
  const roots = [process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA].filter(Boolean);
  return browserOptions.flatMap(({ id, label, executable }) => {
    const path = roots.map(root => join(root, executable)).find(candidate => {
      try { return statSync(candidate).isFile(); } catch { return false; }
    });
    return path ? [{ id, label, path }] : [];
  });
}

function launchBrowser(browser, url) {
  return new Promise((resolve, reject) => {
    const child = spawn(browser.path, [url], { detached: true, stdio: 'ignore' });
    child.once('error', () => reject(authorizationError('browser_not_available')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function listen(server, ...options) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(...options, () => {
      server.removeListener('error', reject);
      server.on('error', () => {});
      server.unref();
      resolve();
    });
  });
}

export function createBrowserAuthorization({
  browsers = installedBrowsers, launch = launchBrowser, store = saveBrowserCookies,
  now = Date.now, lifetimeMs = 120_000,
} = {}) {
  const sessions = new Map();
  const tickets = new Map();
  let localPage, starting, closing = false;

  function expire(record) {
    if (record.expires <= now() && record.status === 'waiting' && !record.saving) {
      tickets.delete(record.ticket);
      record.status = 'expired';
      record.code = 'authorization_extension_unavailable';
    }
  }

  function pending(ticket, browser) {
    if (typeof ticket !== 'string' || !tokenPattern.test(ticket)) return;
    const record = tickets.get(ticket);
    if (!record) return;
    expire(record);
    if (record.status === 'waiting' && !record.saving && (!browser || record.browser.id === browser)) return record;
  }

  function current(session) {
    const record = sessions.get(session);
    if (!record) throw authorizationError('authorization_session_expired');
    expire(record);
    return record;
  }

  function statusOf(record) {
    return { status: record.status, host: record.host, ...(record.code && { code: record.code }) };
  }

  function finish(record, status, code) {
    tickets.delete(record.ticket);
    record.status = status;
    record.code = code;
  }

  function page(request, response) {
    const ticket = request.url?.slice(authorizationPath.length);
    const valid = request.method === 'GET' &&
      request.url?.startsWith(authorizationPath) && pending(ticket);
    response.writeHead(valid ? 200 : 404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    const content = valid
      ? '<meta name="video-analysis-browser-authorization" content="' + ticket + '">' +
        '<title>保存视频分析授权</title><h1>保存视频分析授权</h1>' +
        '<p>配套扩展会接手这次保存操作。如果一直停留在这里，请检查所选浏览器是否安装了视频分析配套扩展，然后回监视器重新保存。</p>'
      : '<title>授权请求已结束</title><h1>请回监视器重新保存授权</h1>';
    response.end('<!doctype html><meta charset="utf-8">' + content);
  }

  async function authorizationRequest(message, origin, family) {
    const { action, ticket, browser, cookies, code } = message ?? {};
    if (!browserOptions.some(option => option.id === browser) || (browser === 'firefox') !== (family === 'firefox')) {
      throw authorizationError('authorization_session_expired');
    }
    const record = pending(ticket, browser);
    if (!record || (record.origin && record.origin !== origin)) throw authorizationError('authorization_session_expired');
    if (action === 'inspect') {
      record.origin = origin;
      return { host: record.host, url: record.targetUrl };
    }
    if (!record.origin) throw authorizationError('authorization_session_expired');
    if (action === 'fail' && ['authorization_site_permission_denied', 'authorization_no_cookies'].includes(code)) {
      finish(record, 'failed', code);
      return {};
    }
    if (action !== 'save' || !Array.isArray(cookies)) throw authorizationError('authorization_no_cookies');
    record.saving = Promise.resolve().then(() => store(record.host, cookies));
    try {
      await record.saving;
      finish(record, 'saved');
      return {};
    } catch (error) {
      const reason = isFileBusy(error) ? 'settings_busy' : ['cookie_invalid', 'cookie_site_mismatch', 'cookie_expired'].includes(error?.code)
        ? 'authorization_no_cookies' : 'browser_authorization_unavailable';
      finish(record, 'failed', reason);
      throw authorizationError(reason);
    } finally {
      delete record.saving;
    }
  }

  async function handleRequest(request, response) {
    const host = '127.0.0.1:' + request.socket.localPort;
    if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.host !== host) {
      response.writeHead(403, { Connection: 'close' }).end();
      return;
    }
    if (request.url !== apiPath) {
      page(request, response);
      return;
    }
    const origin = request.headers.origin;
    const family = extensionBrowser(origin);
    if (!family) {
      response.writeHead(403, { Connection: 'close' }).end();
      return;
    }
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method === 'OPTIONS') {
      const headers = String(request.headers['access-control-request-headers'] ?? '').toLowerCase().split(/\s*,\s*/);
      if (request.headers['access-control-request-method'] !== 'POST' || headers.some(header => header && header !== 'content-type')) {
        response.writeHead(403).end();
        return;
      }
      response.setHeader('Access-Control-Allow-Methods', 'POST');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (request.headers['access-control-request-private-network'] === 'true') {
        response.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      response.writeHead(204).end();
      return;
    }
    function reply(status, body) {
      if (!response.destroyed) response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
        ...(status >= 400 && { Connection: 'close' }),
      }).end(JSON.stringify(body));
    }
    if (request.method !== 'POST' || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '') ||
        request.headers['content-encoding']) {
      reply(400, { ok: false, code: 'browser_authorization_unavailable' });
      return;
    }
    let message;
    try { message = await readMessage(request); }
    catch (error) {
      reply(error?.code === 'request_too_large' ? 413 : 400, { ok: false, code: 'browser_authorization_unavailable' });
      return;
    }
    try {
      const result = await authorizationRequest(message, origin, family);
      reply(200, { ok: true, ...result });
    } catch (error) {
      const code = error?.code ?? 'browser_authorization_unavailable';
      reply(code === 'authorization_session_expired' ? 403 : 400, { ok: false, code });
    }
  }

  async function startTransport() {
    if (closing) throw authorizationError('browser_authorization_unavailable');
    if (localPage) return;
    if (!starting) {
      const http = createHttpServer({ requestTimeout: 5000, headersTimeout: 3000, connectionsCheckingInterval: 1000 },
        (request, response) => void handleRequest(request, response).catch(() => response.destroy()));
      http.maxConnections = 16;
      http.setTimeout(12_000, socket => socket.destroy());
      starting = listen(http, 0, '127.0.0.1').then(() => { localPage = http; },
        () => { throw authorizationError('browser_authorization_unavailable'); })
        .finally(() => { starting = undefined; });
    }
    return starting;
  }

  async function closeSession(session) {
    const record = sessions.get(session);
    if (!record) return;
    sessions.delete(session);
    if (record.ticket) tickets.delete(record.ticket);
    await record.saving?.catch(() => {});
  }

  return {
    list() {
      return { browsers: browsers().map(({ id, label }) => ({ id, label })) };
    },
    async open(url, browserId, canonicalUrl = url) {
      let host;
      try { authorizationHost(url); host = authorizationHost(canonicalUrl); }
      catch { throw authorizationError('invalid_site'); }
      const browser = browsers().find(candidate => candidate.id === browserId);
      if (!browser) throw authorizationError('browser_not_available');
      if (sessions.size >= 8) await closeSession(sessions.keys().next().value);
      await launch(browser, new URL(url).href);
      const target = new URL(canonicalUrl);
      const session = randomUUID();
      sessions.set(session, { browser, host, targetUrl: target.origin + target.pathname, status: 'login' });
      return { session };
    },
    async beginSave(session) {
      const record = current(session);
      if (record.status === 'waiting' || record.status === 'saved') return statusOf(record);
      await startTransport();
      if (closing || sessions.get(session) !== record) throw authorizationError('authorization_session_expired');
      if (record.status === 'waiting' || record.status === 'saved') return statusOf(record);
      const ticket = randomBytes(24).toString('hex');
      Object.assign(record, { ticket, expires: now() + lifetimeMs, origin: undefined, status: 'waiting', code: undefined });
      tickets.set(ticket, record);
      try {
        await launch(record.browser, 'http://127.0.0.1:' + localPage.address().port + authorizationPath + ticket);
      } catch {
        finish(record, 'failed', 'browser_not_available');
        throw authorizationError('browser_not_available');
      }
      return statusOf(record);
    },
    status: session => statusOf(current(session)),
    closeSession,
    async close() {
      closing = true;
      await Promise.all([...sessions.keys()].map(closeSession));
      await starting?.catch(() => {});
      if (localPage) {
        await new Promise(resolve => {
          localPage.close(resolve);
          localPage.closeAllConnections();
        });
      }
    },
  };
}
