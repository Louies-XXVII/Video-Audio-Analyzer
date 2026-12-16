import { createDecipheriv, createHash, pbkdf2Sync, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isPublicMediaPort } from './public-media-proxy.mjs';
import { replaceFileWithRetry } from './json-file-update.mjs';

const maxCookieFileBytes = 1024 * 1024;
const cookieEditorExportUrl = 'https://www.hotcleaner.com/cookie-editor/cookie-manager.html';
const jarName = /^site-([a-z\d.-]+)\.txt$/;
const aliasName = /^alias-([a-z\d.-]+)\.json$/;
const hostName = /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/;

export function authorizationHost(value) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid site address.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || !isPublicMediaPort(Number(url.port || 443)) ||
      !hostName.test(url.hostname) || isIP(url.hostname) || url.hostname.endsWith('.localhost')) {
    throw new Error('Invalid site address.');
  }
  return url.hostname;
}

function launcherSettingsDirectory() {
  const installedState = process.env.VIDEO_MCP_STATE_DIR;
  if (installedState && isAbsolute(installedState)) return installedState;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData || !isAbsolute(localAppData)) throw new Error('Local settings are unavailable.');
  return join(localAppData, 'VideoAnalysis');
}

export function launcherSettingsPath() {
  return join(launcherSettingsDirectory(), 'launcher-settings.json');
}

export function authorizationDirectory() {
  return join(launcherSettingsDirectory(), 'site-cookies');
}

function cookieMatches(domain, subdomains, host) {
  return host === domain || (subdomains && host.endsWith('.' + domain));
}

function cookieError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isCookieRecord({ domain, path, expires, name, value }) {
  return hostName.test(domain) && typeof path === 'string' && path.startsWith('/') &&
    !/[\x00-\x1f\x7f]/.test(path) && Number.isSafeInteger(expires) && expires >= 0 &&
    typeof name === 'string' && /^[!#$%&'*+\-.^_\x60|~\w]+$/.test(name) &&
    typeof value === 'string' && !/[^\x20-\x7e]|;/.test(value);
}

function parseJar(text) {
  return text.split(/\r?\n/).flatMap(line => {
    const httpOnly = line.startsWith('#HttpOnly_');
    if (!line || (line.startsWith('#') && !httpOnly)) return [];
    const fields = (httpOnly ? line.slice(10) : line).split('\t');
    if (fields.length !== 7) return [];
    const [domainField, tail, path, tls, expiry, name, value] = fields;
    const domain = domainField.replace(/^\./, '').toLowerCase();
    if (!/^(TRUE|FALSE)$/.test(tail) || !/^(TRUE|FALSE)$/.test(tls) || !/^\d{0,16}$/.test(expiry)) return [];
    const cookie = { domain, subdomains: tail === 'TRUE', path, secure: tls === 'TRUE', httpOnly,
      expires: Number(expiry), name, value };
    return isCookieRecord(cookie) ? [cookie] : [];
  });
}

function parseJsonCookies(document) {
  const records = Array.isArray(document) ? document : document?.cookies;
  if (!Array.isArray(records)) throw cookieError('cookie_invalid', 'Expected a JSON cookie list.');
  return records.flatMap(record => {
    if (typeof record?.domain !== 'string' || record.partitionKey != null || record.partitionKeyOpaque ||
        record.partitioned || record.firstPartyDomain ||
        ['secure', 'httpOnly', 'hostOnly', 'session'].some(key => key in record && typeof record[key] !== 'boolean')) return [];
    const expiry = record.expirationDate ?? record.expires ?? 0;
    if (typeof expiry !== 'number' || !Number.isSafeInteger(Math.floor(expiry)) ||
        (expiry < 0 && expiry !== -1) || (expiry <= 0 && record.session === false)) return [];
    const cookie = {
      domain: record.domain.replace(/^\./, '').toLowerCase(),
      subdomains: record.hostOnly === false || (record.hostOnly === undefined && record.domain.startsWith('.')),
      path: record.path,
      secure: record.secure === true, httpOnly: record.httpOnly === true,
      expires: expiry === -1 ? 0 : Math.floor(expiry),
      name: record.name, value: record.value,
    };
    if (expiry > 0 && cookie.expires === 0) return [];
    return isCookieRecord(cookie) ? [cookie] : [];
  });
}

function decryptCookieEditorExport(document, password) {
  const { version, data } = document;
  if (version !== 2 || typeof data !== 'string' || !/^[A-Za-z\d+/]+={0,2}$/.test(data)) {
    throw cookieError('cookie_invalid', 'Unsupported Cookie Editor export.');
  }
  const bytes = Buffer.from(data, 'base64');
  const nonceBytes = 12;
  const tagBytes = 16;
  if (bytes.length <= nonceBytes + tagBytes || bytes.toString('base64') !== data) {
    throw cookieError('cookie_invalid', 'Invalid Cookie Editor export.');
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw cookieError('cookie_password_required', 'Cookie Editor export password required.');
  }
  // The Hotcleaner v2 format fixes the PBKDF2 rules and puts the nonce before the ciphertext and tag.
  const key = pbkdf2Sync(password, password + password, 1024, 32, 'sha256');
  let plain, final;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, nonceBytes), { authTagLength: tagBytes });
    decipher.setAuthTag(bytes.subarray(-tagBytes));
    plain = decipher.update(bytes.subarray(nonceBytes, -tagBytes));
    final = decipher.final();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return JSON.parse(decoder.decode(plain, { stream: true }) + decoder.decode(final));
  } catch {
    throw cookieError('cookie_unlock_failed', 'Incorrect export password or damaged Cookie Editor file.');
  } finally {
    key.fill(0);
    plain?.fill(0);
    final?.fill(0);
  }
}

function readCookieFile(file, password) {
  const info = lstatSync(file);
  if (info.size > maxCookieFileBytes || !info.isFile()) throw cookieError('cookie_invalid', 'Invalid cookie file.');
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const start = text.trimStart()[0];
  const updatedAt = info.mtime.toISOString();
  if (start !== '[' && start !== '{') return { cookies: parseJar(text), updatedAt };
  let document;
  try { document = JSON.parse(text); }
  catch { throw cookieError('cookie_invalid', 'Invalid JSON cookie file.'); }
  const payload = document?.url === cookieEditorExportUrl ? decryptCookieEditorExport(document, password) : document;
  return { cookies: parseJsonCookies(payload), updatedAt };
}

function encodeJar(cookies) {
  return '# Netscape HTTP Cookie File\n' + cookies.map(cookie => [
    (cookie.httpOnly ? '#HttpOnly_' : '') + (cookie.subdomains ? '.' + cookie.domain : cookie.domain),
    cookie.subdomains ? 'TRUE' : 'FALSE', cookie.path, cookie.secure ? 'TRUE' : 'FALSE',
    cookie.expires, cookie.name, cookie.value,
  ].join('\t')).join('\n') + '\n';
}

export async function writePrivateFile(file, text) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await replaceFileWithRetry(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export function siteAuthorizationPath(host, directory = authorizationDirectory()) {
  if (authorizationHost('https://' + host) !== host) throw new Error('Invalid site address.');
  return join(directory, 'site-' + host + '.txt');
}

export async function saveAuthorizationAlias(url, host, directory = authorizationDirectory()) {
  const source = authorizationHost(url);
  const target = siteAuthorizationPath(host, directory);
  if (source !== host && lstatSync(target).isFile()) {
    await writePrivateFile(join(directory, 'alias-' + source + '.json'), JSON.stringify({ host }));
  }
}

function readAuthorizationAlias(file) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 1024) return;
    const { host } = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof host === 'string' && authorizationHost('https://' + host) === host) return host;
  } catch {}
}

function authorizationAliases(directory) {
  return readdirSync(directory).flatMap(name => {
    const source = aliasName.exec(name)?.[1];
    if (!source || !hostName.test(source)) return [];
    const file = join(directory, name);
    const host = readAuthorizationAlias(file);
    return host ? [{ source, host, file }] : [];
  });
}

export async function deleteSiteAuthorization(host, directory = authorizationDirectory()) {
  const file = siteAuthorizationPath(host, directory);
  if (!listSiteAuthorizations(directory).some(site => site.host === host)) return;
  const aliases = authorizationAliases(directory).filter(alias => alias.host === host || alias.source === host);
  await rm(file, { force: true });
  await Promise.all(aliases.map(alias => rm(alias.file, { force: true })));
}

export function listSiteAuthorizations(directory = authorizationDirectory()) {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.flatMap(entry => {
    const match = jarName.exec(entry.name);
    if (!entry.isFile() || !match) return [];
    try { return [{ host: match[1], updatedAt: lstatSync(join(directory, entry.name)).mtime.toISOString() }]; }
    catch { return []; }
  }).sort((left, right) => left.host.localeCompare(right.host));
}

async function saveCookies(host, cookies, directory) {
  if (!cookies.length) throw cookieError('cookie_invalid', 'Expected valid cookie records.');
  const scoped = cookies.filter(cookie => cookieMatches(cookie.domain, cookie.subdomains, host));
  if (!scoped.length) throw cookieError('cookie_site_mismatch', 'No current cookies were found for this site.');
  const now = Date.now() / 1000;
  const usable = scoped.filter(cookie => cookie.expires === 0 || cookie.expires > now);
  if (!usable.length) throw cookieError('cookie_expired', 'All matching cookies have expired.');
  const text = encodeJar(usable);
  if (Buffer.byteLength(text) > maxCookieFileBytes) throw cookieError('cookie_invalid', 'Cookie file exceeds the size limit.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writePrivateFile(siteAuthorizationPath(host, directory), text);
}

export function importSiteCookies(url, file, directory = authorizationDirectory(), { password } = {}) {
  if (typeof file !== 'string' || !isAbsolute(file)) throw cookieError('cookie_invalid', 'Invalid cookie file.');
  const host = authorizationHost(url);
  let cookies;
  try { ({ cookies } = readCookieFile(file, password)); }
  catch (error) {
    if (['cookie_invalid', 'cookie_password_required', 'cookie_unlock_failed'].includes(error.code)) throw error;
    throw cookieError('cookie_invalid', 'The cookie file could not be read.');
  }
  return saveCookies(host, cookies, directory);
}

export function saveBrowserCookies(host, cookies, directory = authorizationDirectory()) {
  return saveCookies(host, parseJsonCookies(cookies), directory);
}

function authorizationReadConfig() {
  let directory, settings;
  try {
    directory = authorizationDirectory();
    settings = JSON.parse(readFileSync(launcherSettingsPath(), 'utf8').replace(/^\uFEFF/, ''));
  } catch {}
  const useDefaults = settings?.cookiesEnabled !== false;
  return {
    directory: process.env.VIDEO_ANALYSIS_COOKIES_DIR ?? (useDefaults ? directory : undefined),
    file: process.env.VIDEO_ANALYSIS_COOKIES_FILE ??
      (useDefaults && typeof settings?.cookiesFile === 'string' ? settings.cookiesFile : undefined),
  };
}

function loadAuthorization({ directory, file } = authorizationReadConfig()) {
  function readAvailable(filePath) {
    if (!filePath) return;
    try { return readCookieFile(filePath); } catch {}
  }
  function readSite(host) {
    if (directory && hostName.test(host)) return readAvailable(join(directory, 'site-' + host + '.txt'));
  }

  function select(source, host, now) {
    const cookies = source?.cookies.filter(cookie => cookieMatches(cookie.domain, cookie.subdomains, host) &&
      (!cookie.expires || cookie.expires > now));
    if (cookies?.length) return { host, cookies, updatedAt: source.updatedAt };
  }

  return url => {
    const requestedHost = authorizationHost(url);
    const now = Date.now() / 1000;
    const requested = select(readSite(requestedHost), requestedHost, now);
    if (requested) return requested;
    const alias = directory && readAuthorizationAlias(join(directory, 'alias-' + requestedHost + '.json'));
    const aliased = alias && select(readSite(alias), alias, now);
    if (aliased) return aliased;
    const base = requestedHost.startsWith('www.') ? requestedHost.slice(4) : 'www.' + requestedHost;
    const baseJar = select(readSite(base), requestedHost, now);
    if (baseJar) return baseJar;
    const fallback = readAvailable(file);
    return select(fallback, requestedHost, now) ?? (alias ? select(fallback, alias, now) : undefined) ??
      { host: requestedHost, cookies: [], updatedAt: null };
  };
}

export function loadSiteCookies(options) {
  const select = loadAuthorization(options);
  return url => {
    const { host, cookies } = select(url);
    return { host, cookies };
  };
}

export function siteCookies(url) {
  return loadSiteCookies()(url);
}

export function siteAuthorizationStatus(url) {
  const { host, cookies, updatedAt } = loadAuthorization()(url);
  const cookieCount = cookies.length;
  return { host, authorized: cookieCount > 0, cookieCount, updatedAt: cookieCount ? updatedAt : null };
}

export function siteAuthorizationVersion(url) {
  let selected;
  try { selected = siteCookies(url); }
  catch { return ''; }
  return selected.cookies.length ? createHash('sha256').update(JSON.stringify(selected)).digest('hex') : '';
}

// yt-dlp receives a private copy because it may rewrite the file with refreshed values.
export async function withSiteCookieFile(url, operation) {
  let selected;
  try { selected = siteCookies(url); } catch {}
  if (!selected?.cookies.length) return operation(undefined);
  const directory = await mkdtemp(join(tmpdir(), 'video-site-cookie-use-'));
  try {
    const copy = join(directory, 'cookies.txt');
    await writeFile(copy, encodeJar(selected.cookies), { flag: 'wx', mode: 0o600 });
    return await operation(copy, selected.host);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

export function siteCookieHeader(url, authorizedHost) {
  if (!authorizedHost || url.hostname !== authorizedHost || url.protocol !== 'https:') return;
  const { host, cookies: selected } = siteCookies(url.href);
  if (host !== authorizedHost) return;
  const cookies = selected.filter(({ path }) =>
    url.pathname === path || url.pathname.startsWith(path.endsWith('/') ? path : path + '/'));
  return cookies.sort((left, right) => right.path.length - left.path.length)
    .map(({ name, value }) => name + '=' + value).join('; ') || undefined;
}
