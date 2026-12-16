import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  authorizationDirectory, deleteSiteAuthorization, importSiteCookies, launcherSettingsPath, listSiteAuthorizations, loadSiteCookies, saveAuthorizationAlias,
  siteAuthorizationPath, siteAuthorizationVersion, siteCookieHeader, withSiteCookieFile,
} from './site-authorization.mjs';
import { createVideoAuthorizationAlerts, requiresVideoLogin } from './video-authorization-alerts.mjs';
import { withCookieAwareExtractor } from './site-cookie-extractor.mjs';
import { registerInfoAndClipTools } from './tools/info-and-clip.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';

const sampleJar = '# Netscape HTTP Cookie File\n' +
  '#HttpOnly_.video.example\tTRUE\t/\tTRUE\t0\tlogin\tlocal-test-cookie\n' +
  'other.example\tFALSE\t/\tTRUE\t0\tother\tunrelated-test-cookie\n';

async function cookieEditorBackup(records, password) {
  const encoder = new TextEncoder();
  const passwordKey = await webcrypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await webcrypto.subtle.deriveKey({
    name: 'PBKDF2', salt: encoder.encode(password.repeat(2)), iterations: 1024, hash: 'SHA-256',
  }, passwordKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const encrypted = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key,
    encoder.encode(JSON.stringify(records)));
  return { version: 2, url: 'https://www.hotcleaner.com/cookie-editor/cookie-manager.html',
    data: Buffer.concat([iv, Buffer.from(encrypted)]).toString('base64') };
}

test('site permissions are isolated by host and redirects keep the destination host scope', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const registry = join(directory, 'registry');
  const file = join(directory, 'example.cookies');
  await writeFile(file, sampleJar);
  assert.deepEqual(listSiteAuthorizations(registry), []);
  await importSiteCookies('https://www.video.example/watch', file, registry);
  await saveAuthorizationAlias('https://share.example/watch', 'www.video.example', registry);
  const select = loadSiteCookies({ directory: registry, file: '' });
  assert.deepEqual(select('https://share.example/watch'), select('https://www.video.example/watch'));
  assert.equal(select('https://share.example/watch').host, 'www.video.example');
  assert.equal(select('https://www.video.example/watch').cookies.length, 1);
  assert.equal(select('https://other.example/watch').cookies.length, 0);
  assert.equal(select('https://www.video.example.evil.test/watch').cookies.length, 0);
  await deleteSiteAuthorization('www.video.example', registry);
  assert.deepEqual(listSiteAuthorizations(registry), []);
  assert.equal(select('https://www.video.example/watch').cookies.length, 0, 'the next lookup sees deletion without restarting');
  await importSiteCookies('https://www.video.example/watch', file, registry);
  assert.equal(select('https://www.video.example/watch').cookies.length, 1);
  assert.equal(select('https://share.example/watch').cookies.length, 0);
});

test('public IP literals retain the no-authorization cache key for media requests', () => {
  const url = 'https://[2606:4700::1111]:8443/clip.mp4';
  assert.equal(siteAuthorizationVersion(url), '');
});

test('running service reloads its site jar and keeps original cookie domains in the extractor copy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-hot-test-'));
  const registry = join(directory, 'registry');
  const file = join(directory, 'export.txt');
  const savedLocalAppData = process.env.LOCALAPPDATA;
  const savedDirectory = process.env.VIDEO_ANALYSIS_COOKIES_DIR;
  const savedFile = process.env.VIDEO_ANALYSIS_COOKIES_FILE;
  process.env.LOCALAPPDATA = directory;
  process.env.VIDEO_ANALYSIS_COOKIES_DIR = registry;
  delete process.env.VIDEO_ANALYSIS_COOKIES_FILE;
  t.after(async () => {
    if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = savedLocalAppData;
    if (savedDirectory === undefined) delete process.env.VIDEO_ANALYSIS_COOKIES_DIR;
    else process.env.VIDEO_ANALYSIS_COOKIES_DIR = savedDirectory;
    if (savedFile === undefined) delete process.env.VIDEO_ANALYSIS_COOKIES_FILE;
    else process.env.VIDEO_ANALYSIS_COOKIES_FILE = savedFile;
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  const url = new URL('https://www.video.example/watch/123');
  const alias = new URL('https://share.example/watch/123');
  const scopedRows = '#HttpOnly_.video.example\tTRUE\t/\tTRUE\t0\tlogin\tlocal-test-cookie\n' +
    'www.video.example\tFALSE\t/watch\tTRUE\t0\tlocal\thost-only\n';
  await writeFile(file, '# Netscape HTTP Cookie File\n' + scopedRows + 'other.example\tFALSE\t/\tTRUE\t0\tother\tunrelated\n');
  assert.equal(await withSiteCookieFile(url.href, copy => copy), undefined);
  assert.equal(siteCookieHeader(url, url.hostname), undefined);

  await importSiteCookies(url.href, file, registry);
  await saveAuthorizationAlias(alias.href, url.hostname, registry);
  let extractorCopy;
  await withSiteCookieFile(alias.href, async (copy, host) => {
    extractorCopy = copy;
    assert.equal(host, url.hostname);
    assert.equal(await readFile(copy, 'utf8'), '# Netscape HTTP Cookie File\n' + scopedRows);
  });
  await assert.rejects(readFile(extractorCopy), { code: 'ENOENT' });
  assert.equal(siteCookieHeader(url, url.hostname), 'local=host-only; login=local-test-cookie');
  assert.equal(siteCookieHeader(alias, url.hostname), undefined);
  assert.equal(siteCookieHeader(alias, alias.hostname), undefined);
  assert.equal(siteCookieHeader(new URL('https://www.video.example/watches'), url.hostname), 'login=local-test-cookie');

  await writeFile(file, '# Netscape HTTP Cookie File\n' + scopedRows.replace('local-test-cookie', 'updated'));
  await importSiteCookies(url.href, file, registry);
  assert.equal(siteCookieHeader(url, url.hostname), 'local=host-only; login=updated');
  await deleteSiteAuthorization(url.hostname, registry);
  assert.equal(siteCookieHeader(url, url.hostname), undefined);
  assert.equal(await withSiteCookieFile(alias.href, copy => copy), undefined);
});

test('expired or out-of-scope cookie files leave valid aliases, base jars and configured fallback available', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-order-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const registry = join(directory, 'registry');
  const fallback = join(directory, 'fallback.txt');
  const jar = (domain, expiry, name) =>
    '# Netscape HTTP Cookie File\n.' + domain + '\tTRUE\t/\tTRUE\t' + expiry + '\t' + name + '\tfixture-value\n';
  const url = 'https://www.video.example/watch';
  const aliasHost = 'canonical.example';
  const select = loadSiteCookies({ directory: registry, file: fallback });
  await writeFile(fallback, jar(aliasHost, 0, 'alias'));
  await importSiteCookies('https://' + aliasHost, fallback, registry);
  await saveAuthorizationAlias(url, aliasHost, registry);
  await writeFile(fallback, jar('video.example', 0, 'base'));
  await importSiteCookies('https://video.example/watch', fallback, registry);
  await writeFile(fallback, jar('video.example', 0, 'fallback'));
  const exact = siteAuthorizationPath('www.video.example', registry);
  const alias = siteAuthorizationPath(aliasHost, registry);
  const base = siteAuthorizationPath('video.example', registry);
  await writeFile(exact, jar('www.video.example', 0, 'exact'));
  assert.equal(select(url).cookies[0].name, 'exact');
  await writeFile(exact, jar('www.video.example', 1, 'expired'));
  assert.equal(select(url).host, aliasHost);
  assert.equal(select(url).cookies[0].name, 'alias');
  await writeFile(alias, jar(aliasHost, 1, 'expired-alias'));
  assert.equal(select(url).host, 'www.video.example');
  assert.equal(select(url).cookies[0].name, 'base');
  await writeFile(base, jar('unrelated.example', 0, 'out-of-scope'));
  assert.equal(select(url).cookies[0].name, 'fallback');
  assert.equal(select('https://unrelated.example/watch').cookies.length, 0);
  await writeFile(fallback, jar(aliasHost, 0, 'alias-from-fallback') +
    jar('unrelated.example', 0, 'unrelated'));
  const aliasedFallback = select(url);
  assert.equal(aliasedFallback.host, aliasHost);
  assert.deepEqual(aliasedFallback.cookies.map(cookie => cookie.name), ['alias-from-fallback']);
  await writeFile(fallback, jar(aliasHost, 1, 'expired-fallback'));
  assert.deepEqual(select(url), { host: 'www.video.example', cookies: [] });
});

test('the installed launcher uses its data directory for settings, authorization, and engine defaults', async t => {
  const keys = ['VIDEO_MCP_STATE_DIR', 'LOCALAPPDATA'];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const installed = join(tmpdir(), 'video-mcp-installed-data');
  process.env.VIDEO_MCP_STATE_DIR = installed;
  assert.equal(launcherSettingsPath(), join(installed, 'launcher-settings.json'));
  assert.equal(authorizationDirectory(), join(installed, 'site-cookies'));
  const engines = await import('./engine-adapter.mjs?installed-defaults');
  assert.equal(engines.defaultConfiguration, join(installed, 'engines.json'));
  assert.equal(engines.localManifest, fileURLToPath(new URL('../managed-engines/installed-manifest.json', import.meta.url)));

  process.env.VIDEO_MCP_STATE_DIR = 'relative-state';
  process.env.LOCALAPPDATA = tmpdir();
  assert.equal(launcherSettingsPath(), join(tmpdir(), 'VideoAnalysis', 'launcher-settings.json'));
  const loose = await import('./engine-adapter.mjs?loose-defaults');
  assert.equal(loose.defaultConfiguration, fileURLToPath(new URL('./engines.json', import.meta.url)));
  assert.equal(loose.localManifest, fileURLToPath(new URL('../test-engines/installed-manifest.json', import.meta.url)));
});

test('launcher opt-out disables derived cookie sources but honors explicit and empty overrides independently', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-overrides-'));
  const keys = ['LOCALAPPDATA', 'VIDEO_ANALYSIS_COOKIES_DIR', 'VIDEO_ANALYSIS_COOKIES_FILE'];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const changeEnv = (registry, file) => {
    for (const [key, value] of [[keys[1], registry], [keys[2], file]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(async () => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  process.env.LOCALAPPDATA = directory;
  const settings = join(directory, 'VideoAnalysis', 'launcher-settings.json');
  const defaultJar = join(directory, 'settings.txt');
  const explicitJar = join(directory, 'override.txt');
  const explicitDirectory = join(directory, 'override-directory');
  const url = new URL('https://www.video.example/watch');
  await writeFile(defaultJar, sampleJar.replace('local-test-cookie', 'from-settings'));
  await writeFile(explicitJar, sampleJar.replace('local-test-cookie', 'from-explicit-file'));
  await importSiteCookies(url.href, defaultJar);
  await importSiteCookies(url.href, defaultJar, explicitDirectory);
  const cookie = () => siteCookieHeader(url, url.hostname);

  await writeFile(settings, JSON.stringify({ cookiesEnabled: false, cookiesFile: defaultJar }));
  changeEnv(undefined, undefined);
  assert.equal(cookie(), undefined);
  changeEnv(explicitDirectory, undefined);
  assert.equal(cookie(), 'login=from-settings');
  changeEnv(undefined, explicitJar);
  assert.equal(cookie(), 'login=from-explicit-file');
  changeEnv('', explicitJar);
  assert.equal(cookie(), 'login=from-explicit-file');
  changeEnv(explicitDirectory, '');
  assert.equal(cookie(), 'login=from-settings');

  await writeFile(settings, JSON.stringify({ cookiesFile: defaultJar }));
  changeEnv('', undefined);
  assert.equal(cookie(), 'login=from-settings');
  changeEnv('', '');
  assert.equal(cookie(), undefined);
});

test('cookie-aware extraction keeps proxy and trust-store settings in its child environment', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-proxy-'));
  const registry = join(directory, 'registry');
  const exportFile = join(directory, 'export.txt');
  const url = 'https://www.video.example/watch';
  const downloadEnv = {
    HTTPS_PROXY: 'http://proxy.example:8443', HTTP_PROXY: 'http://proxy.example:8080',
    ALL_PROXY: 'http://proxy.example:8080', NO_PROXY: '.example',
    SSL_CERT_FILE: join(directory, 'ca.pem'), REQUESTS_CA_BUNDLE: join(directory, 'bundle.pem'),
  };
  const isolatedEnv = { ...downloadEnv, LOCALAPPDATA: directory, VIDEO_ANALYSIS_COOKIES_DIR: registry,
    VIDEO_ANALYSIS_COOKIES_FILE: '', OPENAI_TUNNEL_API_KEY: 'fixture-private' };
  const previous = Object.fromEntries(Object.keys(isolatedEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, isolatedEnv);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  await writeFile(exportFile, sampleJar);
  await importSiteCookies(url, exportFile, registry);

  let childEnvironment;
  const extract = withCookieAwareExtractor('resolve', () => assert.fail('No cookie-aware child started'), async (_program, _args, { env }) => {
    childEnvironment = env;
    return { stdout: '{"status":"ok"}' };
  });
  assert.deepEqual(await extract({ url }, directory), { status: 'ok' });
  assert.deepEqual(Object.fromEntries(Object.keys(downloadEnv).map(key => [key, childEnvironment[key]])), downloadEnv);
  assert.equal(childEnvironment.OPENAI_TUNNEL_API_KEY, undefined);
});

test('Windows MCP authorization status follows newly saved and expired cookies without exposing them',
  { skip: process.platform !== 'win32' }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'video-auth-status-'));
    const registry = join(directory, 'registry');
    const previous = {
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      VIDEO_ANALYSIS_COOKIES_DIR: process.env.VIDEO_ANALYSIS_COOKIES_DIR,
      VIDEO_ANALYSIS_COOKIES_FILE: process.env.VIDEO_ANALYSIS_COOKIES_FILE,
    };
    process.env.LOCALAPPDATA = directory;
    process.env.VIDEO_ANALYSIS_COOKIES_DIR = registry;
    delete process.env.VIDEO_ANALYSIS_COOKIES_FILE;
    t.after(async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    });
    const tools = new Map();
    registerInfoAndClipTools({ registerTool: (name, _schema, call) => tools.set(name, call) }, {});
    const status = tools.get('get_site_authorization_status');
    const url = 'https://youtu.be/fixture1234?t=42';
    const canonical = 'https://www.youtube.com/watch?v=fixture1234';
    const host = 'www.youtube.com';
    const read = () => JSON.parse(status({ url }).content[0].text);
    const empty = { url, host, authorized: false, cookieCount: 0, updatedAt: null };
    assert.deepEqual(read(), empty);
    const fixture = join(directory, 'import.txt');
    const row = '.youtube.com\tTRUE\t/\tTRUE\t0\tlogin\tsynthetic-cookie\n';
    await writeFile(fixture, '# Netscape HTTP Cookie File\n' + row);
    await importSiteCookies(canonical, fixture, registry);
    const [{ updatedAt }] = listSiteAuthorizations(registry);
    assert.equal(new Date(updatedAt).toISOString(), updatedAt);
    assert.deepEqual(read(), { url, host, authorized: true, cookieCount: 1, updatedAt });
    const unsafe = status({ url: 'https://user:pass@www.youtube.com/watch?v=fixture1234' });
    assert.equal(unsafe.isError, true);
    assert.equal(JSON.parse(unsafe.content[0].text).status, 'invalid_url');
    await writeFile(join(registry, 'site-www.youtube.com.txt'), row.replace('\t0\t', '\t1\t'));
    assert.deepEqual(read(), empty);
    await deleteSiteAuthorization(host, registry);
    assert.deepEqual(read(), empty);
  });

test('JSON cookie imports use their contents, preserve cookie scope and ignore expired or partitioned entries', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-json-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const registry = join(directory, 'registry');
  const file = join(directory, 'export.txt');
  const url = 'https://www.video.example/watch/123';
  const expirationDate = Math.floor(Date.now() / 1000) + 3600;
  const relevant = { name: 'login', value: 'test-cookie', domain: '.video.example', path: '/watch',
    secure: true, httpOnly: true, hostOnly: false, expirationDate: expirationDate + 0.25 };

  await writeFile(file, '\uFEFF' + JSON.stringify([
    relevant,
    { ...relevant, domain: '.other.example', name: 'unrelated' },
    { ...relevant, domain: '.video.example', hostOnly: true, name: 'parent-host-only' },
    { ...relevant, expirationDate: 1_000_000, name: 'expired' },
    { ...relevant, partitionKey: { topLevelSite: 'https://other.example' }, name: 'partitioned' },
    { ...relevant, path: '/watch\tbad', name: 'invalid-path' },
  ]));
  await importSiteCookies(url, file, registry);
  assert.deepEqual(loadSiteCookies({ directory: registry, file: '' })(url).cookies, [
    { name: 'login', value: 'test-cookie', domain: 'video.example', path: '/watch', subdomains: true,
      secure: true, httpOnly: true, expires: expirationDate },
  ]);

  await writeFile(file, JSON.stringify({ cookies: [
    { name: 'session', value: 'test-session', domain: 'www.video.example', path: '/', expires: -1 },
  ], origins: [] }));
  await importSiteCookies(url, file, registry);
  const saved = loadSiteCookies({ directory: registry, file: '' })(url).cookies;
  assert.deepEqual(saved, [{ name: 'session', value: 'test-session', domain: 'www.video.example',
    path: '/', subdomains: false, secure: false, httpOnly: false, expires: 0 }]);
  await writeFile(file, '{"cookies": [');
  await assert.rejects(async () => importSiteCookies(url, file, registry), /Invalid JSON cookie file/);
  await writeFile(file, JSON.stringify([{ ...relevant, domain: 'unrelated.example' }]));
  await assert.rejects(async () => importSiteCookies(url, file, registry), /No current cookies/);
  assert.deepEqual(loadSiteCookies({ directory: registry, file: '' })(url).cookies, saved);
});

test('a Windows read handle gives a bounded, recoverable settings_busy result for atomic cookie replacement', async t => {
  if (process.platform !== 'win32') return;
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-lock-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const registry = join(directory, 'VideoAnalysis', 'site-cookies');
  const fixture = join(directory, 'import.txt');
  const url = 'https://www.video.example/watch';
  const target = siteAuthorizationPath('www.video.example', registry);
  await writeFile(fixture, sampleJar);
  await importSiteCookies(url, fixture, registry);
  const original = await readFile(target, 'utf8');
  await writeFile(fixture, sampleJar.replace('local-test-cookie', 'replacement-test-cookie'));

  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$f=[IO.File]::Open($env:VIDEO_QA_TARGET,"Open","Read","ReadWrite")\n' +
    'try {[Console]::WriteLine("ready"); [void][Console]::ReadLine()} finally {$f.Dispose()}',
  ], { env: { ...process.env, VIDEO_QA_TARGET: target }, windowsHide: true });
  t.after(() => holder.kill());
  const closed = once(holder, 'close');
  const ready = once(holder.stdout, 'data');
  assert.match(String((await Promise.race([ready, closed]))[0]), /ready/);

  const reply = spawnSync(process.execPath, [fileURLToPath(new URL('./video-monitor-config.mjs', import.meta.url))], {
    env: { ...process.env, LOCALAPPDATA: directory },
    input: JSON.stringify({ action: 'auth.import', url, file: fixture }) + '\n',
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  assert.equal(reply.status, 0, reply.stderr || reply.error?.message);
  assert.deepEqual(JSON.parse(reply.stdout), { ok: false, code: 'settings_busy' });
  assert.equal(await readFile(target, 'utf8'), original);

  const started = performance.now();
  const replacing = importSiteCookies(url, fixture, registry);
  await wait(160);
  holder.stdin.end('\n');
  await replacing;
  assert.ok(performance.now() - started < 1500);
  assert.deepEqual(await closed, [0, null]);
  assert.equal(await readFile(target, 'utf8'), original.replace('local-test-cookie', 'replacement-test-cookie'));
});

test('monitor configuration helper can read, save and delete settings without printing Cookie data', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-monitor-config-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const fixture = join(directory, 'import.json');
  await writeFile(fixture, JSON.stringify([{ name: 'session', value: 'local-test-cookie', domain: '.video.example', path: '/' }]));
  const patch = { asrEngine: 'faster-whisper', asrDenoise: true, asrPythonPath: '测试路径 python', ffmpegThreads: 4,
    cacheDirectory: join(directory, '缓存路径') };
  const commands = [
    { action: 'auth.list' },
    { action: 'launcher.update', patch },
    { action: 'launcher.get' },
    { action: 'budget.update', patch: { fullFrameThreshold: 420, minimumSamplingFps: 0.625 } },
    { action: 'budget.update', patch: { fullFrameThreshold: 0 } },
    { action: 'budget.get' },
    { action: 'launcher.update', patch: { ...patch, cacheDirectory: 'relative-cache-fixture' } },
    { action: 'cache.clear' },
    { action: 'auth.import', url: 'https://www.video.example/watch', file: fixture },
    { action: 'auth.list' },
    { action: 'auth.delete', host: 'www.video.example' },
    { action: 'auth.list' },
    { action: 'budget.update', patch: { youtubeMaxHeight: 1080, youtubeLongMaxHeight: 480 } },
    { action: 'budget.update', patch: { youtubeLongMaxHeight: 480.5 } },
    { action: 'budget.get' },
  ];
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./video-monitor-config.mjs', import.meta.url))], {
    env: { ...process.env, LOCALAPPDATA: directory, VIDEO_FRAME_BUDGET_FILE: join(directory, 'budget.json') },
    input: commands.map(request => JSON.stringify(request)).join('\n') + '\n',
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /local-test-cookie|import\.json/);
  const rows = result.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.map(row => row.ok), [true, true, true, true, false, true, false, true, true, true, true, true, true, false, true]);
  assert.deepEqual(rows[0].sites, []);
  assert.deepEqual(rows[2].settings, { ...patch, localPort: 8788 });
  assert.deepEqual(rows[4], { ok: false, code: 'invalid_budget' });
  assert.equal(rows[5].config.fullFrameThreshold, 420);
  assert.equal(rows[5].config.minimumSamplingFps, 0.625);
  assert.deepEqual(rows[5].settingsBounds.minimumSamplingFps, [0.5, 0.001, 240]);
  assert.equal(rows[5].config.youtubeMaxHeight, 720);
  assert.equal(rows[5].config.youtubeLongMaxHeight, 360);
  assert.deepEqual(rows[5].settingsBounds.youtubeMaxHeight, [720, 144, 2160]);
  assert.deepEqual(rows[5].settingsBounds.youtubeLongMaxHeight, [360, 144, 2160]);
  assert.deepEqual(rows[7], { ok: true, removed: 0, preserved: 0, failed: 0 });
  assert.deepEqual(rows[9].sites.map(site => site.host), ['www.video.example']);
  assert.deepEqual(rows[11].sites, []);
  assert.deepEqual(rows[13], { ok: false, code: 'invalid_budget' });
  const savedBudget = rows[14].config;
  assert.equal(savedBudget.youtubeMaxHeight, 1080);
  assert.equal(savedBudget.youtubeLongMaxHeight, 480);
  assert.equal(savedBudget.fullFrameThreshold, 420);
  assert.deepEqual(savedBudget, rows[12].config);
});

test('independent monitor helpers merge budget, launcher and registry updates across processes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-monitor-concurrent-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const local = join(directory, 'VideoAnalysis');
  await mkdir(local);
  const budget = join(directory, 'budget.json');
  const launcher = join(local, 'launcher-settings.json');
  const registry = join(local, 'local-videos.json');
  const ids = Array.from({ length: 3 }, () => randomUUID());
  await writeFile(launcher, JSON.stringify({ cacheDirectory: join(directory, 'custom'), asrDenoise: true }));
  await writeFile(registry, JSON.stringify(ids.map(localVideoId => ({ localVideoId }))));

  const script = fileURLToPath(new URL('./video-monitor-config.mjs', import.meta.url));
  const run = commands => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, LOCALAPPDATA: directory, VIDEO_FRAME_BUDGET_FILE: budget },
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', part => { stdout += part; });
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', code => {
      if (code) reject(new Error(stderr || 'The monitor helper exited with ' + code));
      else {
        try { resolve(stdout.trim().split(/\r?\n/).map(JSON.parse)); }
        catch (error) { reject(error); }
      }
    });
    child.stdin.end(commands.map(command => JSON.stringify(command)).join('\n') + '\n');
  });
  const launcherPatches = [{ cacheDirectory: '' }, { localPort: 0 }, { ffmpegThreads: 8 }];
  const budgetPatches = [{ contextTokens: 80_000 }, { fallbackFrameLimit: 35 }, { allowModelEarlyStop: true }];
  const rows = await Promise.all(ids.map((id, index) => run([
    { action: 'budget.update', patch: budgetPatches[index] },
    { action: 'launcher.update', patch: launcherPatches[index] },
    { action: 'localfile.remove', id },
  ])));
  assert.ok(rows.flat().every(row => row.ok), JSON.stringify(rows));
  const mergedLauncher = JSON.parse(await readFile(launcher, 'utf8'));
  assert.equal(mergedLauncher.cacheDirectory, '');
  assert.equal(mergedLauncher.localPort, 0);
  assert.equal(mergedLauncher.ffmpegThreads, 8);
  assert.equal(mergedLauncher.asrDenoise, true);
  const mergedBudget = JSON.parse(await readFile(budget, 'utf8'));
  assert.equal(mergedBudget.contextTokens, 80_000);
  assert.equal(mergedBudget.fallbackFrameLimit, 35);
  assert.equal(mergedBudget.allowModelEarlyStop, true);
  assert.deepEqual(JSON.parse(await readFile(registry, 'utf8')), []);
});

test('monitor settings round-trip model profiles, response caps and ports while ignoring the retired DSP cap', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-monitor-http-settings-test-'));
  t.after(async () => {
    const resolved = await realpath(directory);
    assert.equal(dirname(resolved), await realpath(tmpdir()));
    assert.match(basename(resolved), /^video-monitor-http-settings-test-[a-z\d]{6}$/i);
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  });
  const launcher = { asrEngine: 'builtin', asrDenoise: false, asrPythonPath: 'python', ffmpegThreads: 0 };
  const commands = [
    { action: 'launcher.get' },
    { action: 'launcher.update', patch: { localPort: 0 } },
    { action: 'launcher.update', patch: launcher },
    { action: 'launcher.get' },
    ...[1, 1023, 65536, 8788.5, '8788', null].map(localPort => ({
      action: 'launcher.update', patch: { localPort },
    })),
    { action: 'launcher.get' },
    { action: 'launcher.update', patch: { localPort: 65535 } },
    { action: 'launcher.get' },
    { action: 'launcher.update', patch: { localPort: 1024 } },
    { action: 'launcher.get' },
    { action: 'budget.get' },
    { action: 'budget.update', patch: { modelProfile: 'anthropic', maxResponseBytes: 8_000_000, audioAnalysisMaxTokens: 24_000,
      noteMaxAudioSharePercent: 25, allowModelEarlyStop: true,
      ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 90, ocrShareLocked: false,
      textCompressorEngine: 'llmlingua2_large', ocrEngine: 'rapidocr',
      diarizationEngine: 'sherpa_campplus', audioSeparationEngine: 'audio_separator' } },
    { action: 'budget.update', patch: { modelProfile: 'unknown' } },
    { action: 'budget.update', patch: { ocrMinTextSharePercent: 90, ocrShareLocked: false, allowModelEarlyStop: false } },
    { action: 'budget.update', patch: { maxVisualBytes: 1000, allowModelEarlyStop: false } },
    { action: 'budget.get' },
  ];
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./video-monitor-config.mjs', import.meta.url))], {
    env: { ...process.env, LOCALAPPDATA: directory, VIDEO_FRAME_BUDGET_FILE: join(directory, 'budget.json') },
    input: commands.map(request => JSON.stringify(request)).join('\n') + '\n',
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const [defaults, disabled, priorCaller, disabledAgain, ...following] =
    result.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(defaults.settings.localPort, 8788);
  assert.equal(disabled.ok, true);
  assert.equal(priorCaller.ok, true);
  assert.equal(disabledAgain.settings.localPort, 0);
  assert.deepEqual(following.slice(0, 6).map(row => row.ok), Array(6).fill(false));
  const [priorPort, high, highRead, low, lowRead, priorBudget, saved, invalid, inconsistent, retired, reread] =
    following.slice(6);
  assert.equal(priorPort.settings.localPort, 0);
  assert.equal(high.ok, true);
  assert.equal(highRead.settings.localPort, 65535);
  assert.equal(low.ok, true);
  assert.equal(lowRead.settings.localPort, 1024);
  assert.equal(priorBudget.config.modelProfile, 'openai');
  assert.deepEqual(priorBudget.settingsBounds.modelProfile, ['openai', 'anthropic', 'google', 'generic']);
  assert.deepEqual(priorBudget.settingsBounds.noteMaxAudioSharePercent, [50, 25, 75]);
  assert.deepEqual(priorBudget.settingsBounds.ocrMinTextSharePercent, [25, 0, 90]);
  assert.deepEqual(priorBudget.settingsBounds.ocrMaxTextSharePercent, [75, 0, 90]);
  assert.equal(priorBudget.config.allowModelEarlyStop, false);
  assert.equal(Object.hasOwn(priorBudget.config, 'audioAnalysisMaxTokens'), false);
  assert.equal(Object.hasOwn(priorBudget.settingsBounds, 'audioAnalysisMaxTokens'), false);
  assert.equal(saved.config.modelProfile, 'anthropic');
  assert.equal(saved.config.maxResponseBytes, 8_000_000);
  assert.equal(saved.config.noteMaxAudioSharePercent, 25);
  assert.equal(saved.config.allowModelEarlyStop, true);
  assert.equal(saved.config.ocrMinTextSharePercent, 0);
  assert.equal(saved.config.ocrMaxTextSharePercent, 90);
  assert.equal(saved.config.ocrShareLocked, false);
  assert.equal(saved.config.textCompressorEngine, 'llmlingua2_large');
  assert.equal(saved.config.ocrEngine, 'rapidocr');
  assert.equal(saved.config.diarizationEngine, 'sherpa_campplus');
  assert.equal(saved.config.audioSeparationEngine, 'audio_separator');
  assert.equal(Object.hasOwn(saved.config, 'audioAnalysisMaxTokens'), false);
  for (const rejected of [invalid, inconsistent, retired]) {
    assert.deepEqual(rejected, { ok: false, code: 'invalid_budget' });
  }
  assert.deepEqual(reread.config, saved.config);
  const persisted = JSON.parse(await readFile(join(directory, 'budget.json'), 'utf8'));
  assert.equal(Object.hasOwn(persisted, 'audioAnalysisMaxTokens'), false);
  assert.equal(Object.hasOwn(persisted, 'maxVisualBytes'), false);
  assert.deepEqual(persisted, saved.config);
});

test('settings show the legal similarity range and clean temporary workspaces even with the service stopped', {
  skip: process.platform !== 'win32',
}, () => {
  const commands = String.raw`
$ErrorActionPreference = 'Stop'
$parseErrors = $null
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:VIDEO_SETTINGS_FIXTURE, [ref]$null, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors -join [Environment]::NewLine) }
$fields = $ast.Find({ param($entry)
    $entry -is [System.Management.Automation.Language.HashtableAst] -and
        'similarityThreshold' -in $entry.KeyValuePairs.Item1.Value
}, $true)
$label = ($fields.KeyValuePairs | Where-Object { $_.Item1.Value -eq 'similarityThreshold' }).Item2.Extent.Text.Trim("'")
$click = $ast.Find({ param($entry)
    $entry -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and
        $entry.Expression.Extent.Text -eq '$clearCache' -and $entry.Member.Value -eq 'Add_Click'
}, $true)
if (!$click) { throw 'Cache cleanup handler missing.' }
$handler = & ([scriptblock]::Create($click.Arguments[0].Extent.Text))
function Invoke-SettingsAction { param([scriptblock]$Action) & $Action }
function Invoke-VideoMonitorConfig($Action,$Request) {
    $calls.Add(@{ action = $Action; temporary = $Request.includeTemporary; previous = $Request.previousCacheDirectory })
    @{ removed = 1; preserved = 1; failed = 0 }
}
$calls = [System.Collections.Generic.List[object]]::new()
$ActiveCacheDirectory = 'D:\fixture cache'
$cachePath = [pscustomobject]@{ Text = $ActiveCacheDirectory }
$state = @{ CacheDirectory = $ActiveCacheDirectory }
$cacheFeedback = [pscustomobject]@{ Text = '' }
foreach ($ServiceActive in @($false, $true)) { & $handler }
@{ label = $label; calls = $calls; feedback = $cacheFeedback.Text } | ConvertTo-Json -Compress
`;
  const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(commands, 'utf16le').toString('base64')], {
    env: { ...process.env, VIDEO_SETTINGS_FIXTURE: fileURLToPath(new URL('./Video-Analysis-Settings.ps1', import.meta.url)) },
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const { label, calls, feedback } = JSON.parse(result.stdout);
  assert.equal(label, '相似度阈值（0.80 到 1）');
  assert.deepEqual(calls, Array(2).fill({ action: 'cache.clear', temporary: true, previous: 'D:\\fixture cache' }));
  assert.match(feedback, /已清理 1 项/);
});

test('Windows monitors reconnect to live transport status and clean caches only after shutdown', {
  skip: process.platform !== 'win32',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-monitor-reconnect-test-'));
  t.after(async () => {
    const resolved = await realpath(directory);
    assert.equal(dirname(resolved), await realpath(tmpdir()));
    assert.match(basename(resolved), /^video-monitor-reconnect-test-[a-z\d]{6}$/i);
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  });
  const commands = String.raw`
$ErrorActionPreference = 'Stop'
$source = [System.Management.Automation.Language.Parser]::ParseFile($env:VIDEO_MONITOR_FIXTURE,[ref]$null,[ref]$null)
foreach ($name in @('Read-MonitorSnapshot','Read-Jobs','Read-AuthorizationRequests','Get-LocalMcpAddress','Stop-VideoService')) {
    $part = $source.Find({ param($entry)
        $entry -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $entry.Name -eq $name
    }, $true)
    . ([scriptblock]::Create($part.Extent.Text))
}
$root = [IO.Path]::GetTempPath()
$script:statusPath = Join-Path $root 'video-analysis-monitor.json'
$script:legacyStatusPath = Join-Path $root 'video-analysis-monitor-1cb7e8139d714068a51f462393553cff.json'
$olderPath = Join-Path $root 'video-analysis-monitor-76540000000000000000000000000000.json'
function Write-Sample([string]$Path,[int]$GatewayId,[string]$Label,[int]$Port) {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    [IO.File]::WriteAllText($Path, (@{ pid = $GatewayId; updatedAt = $now; jobs = @(@{ title = $Label }); httpPort = $Port } | ConvertTo-Json))
    [IO.File]::WriteAllText([IO.Path]::ChangeExtension($Path,'.auth.json'), (@{
        pid = $GatewayId; updatedAt = $now; requests = @(@{ host = $Label })
    } | ConvertTo-Json))
}
$script:gatewayStatusPath = $null
$script:activeCacheDirectory = ''
$gateway = [pscustomobject]@{ ProcessId = 7654 }
Write-Sample $script:statusPath 1000 'unrelated.example' 3000
Write-Sample $olderPath 7654 'old.example' 0
$olderSnapshot = Read-Jobs $gateway
$olderTitle = $olderSnapshot.jobs[0].title
$olderAddress = Get-LocalMcpAddress $olderSnapshot
$olderAuthorization = (Read-AuthorizationRequests $gateway).host
$script:gatewayStatusPath = $null
Write-Sample $script:statusPath 7654 'fixed.example' 9123
$fixedSnapshot = Read-Jobs $gateway
$fixedTitle = $fixedSnapshot.jobs[0].title
$fixedAddress = Get-LocalMcpAddress $fixedSnapshot
$fixedAuthorization = (Read-AuthorizationRequests $gateway).host
$script:launchProcess = $null
$script:gatewayPath = 'C:/fixture/server.mjs'
$script:activeCacheDirectory = 'D:\fixture cache'
$script:videoGateway = [pscustomobject]@{
    ProcessId = 11; CreationDate = 1; CommandLine = 'node C:/fixture/server.mjs'
}
$events = [System.Collections.Generic.List[string]]::new()
function Get-VideoTunnel { if ('10' -notin $events) { [pscustomobject]@{ProcessId = 10} } }
function Get-CimInstance { if ('11' -notin $events) { $script:videoGateway } }
function Stop-ProcessTree($TargetId) { $events.Add([string]$TargetId) }
function Invoke-VideoMonitorConfig($Action,$Request) {
    $events.Add($Action)
    if (!$Request.includeTemporary -or $Request.previousCacheDirectory -ne 'D:\fixture cache') {
        throw 'Previous cache or fallback path not passed to cleanup.'
    }
    @{ failed = 0 }
}
Stop-VideoService
@{ older = @($olderTitle,$olderAuthorization); fixed = @($fixedTitle,$fixedAuthorization); shutdown = $events
   olderAddress = $olderAddress; fixedAddress = $fixedAddress
   legacyAddress = Get-LocalMcpAddress @{ jobs = @() }
   invalidAddress = Get-LocalMcpAddress @{ httpPort = 65536 } } | ConvertTo-Json -Compress
`;
  const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(commands, 'utf16le').toString('base64')], {
    env: { ...process.env, TEMP: directory, TMP: directory,
      VIDEO_MONITOR_FIXTURE: fileURLToPath(new URL('./Video-Analysis-Monitor.ps1', import.meta.url)) },
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout), {
    older: ['old.example', 'old.example'], fixed: ['fixed.example', 'fixed.example'],
    shutdown: ['10', '11', 'cache.clear'],
    olderAddress: null, fixedAddress: 'http://127.0.0.1:9123/mcp', legacyAddress: null, invalidAddress: null,
  });
});

test('Cookie Editor backup import requests the original password and leaves an existing authorization intact on errors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-cookie-editor-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const registry = join(directory, 'registry');
  const file = join(directory, 'backup.json');
  const url = 'https://www.video.example/watch/123';
  const password = ' fixture-测试-password ';
  const session = { name: 'login', value: 'authorized-test-cookie', domain: '.video.example', path: '/',
    httpOnly: true, secure: true, session: true };
  const encrypted = await cookieEditorBackup([session, { ...session, domain: 'unrelated.example' }], password);
  const use = async (payload, options) => {
    await writeFile(file, JSON.stringify(payload));
    return importSiteCookies(url, file, registry, options);
  };
  await assert.rejects(use(encrypted), { code: 'cookie_password_required' });
  await assert.rejects(use(encrypted, { password: 'wrong' }), { code: 'cookie_unlock_failed' });
  assert.deepEqual(listSiteAuthorizations(registry), []);
  await use(encrypted, { password });
  const saved = loadSiteCookies({ directory: registry, file: '' })(url).cookies;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].value, session.value);
  const corrupted = Buffer.from(encrypted.data, 'base64');
  corrupted[corrupted.length - 1] ^= 1;
  await assert.rejects(use({ ...encrypted, data: corrupted.toString('base64') }, { password }),
    { code: 'cookie_unlock_failed' });
  await assert.rejects(use({ ...encrypted, version: 3 }, { password }), { code: 'cookie_invalid' });
  const otherSite = await cookieEditorBackup([{ ...session, domain: 'unrelated.example' }], password);
  await assert.rejects(use(otherSite, { password }), { code: 'cookie_site_mismatch' });
  const expired = await cookieEditorBackup([{ ...session, session: false, expirationDate: 1 }], password);
  await assert.rejects(use(expired, { password }), { code: 'cookie_expired' });
  assert.deepEqual(loadSiteCookies({ directory: registry, file: '' })(url).cookies, saved);

  await writeFile(file, JSON.stringify(encrypted));
  const requests = [
    { action: 'auth.import', file, url },
    { action: 'auth.import', file, url, password: 'bad-test-key' },
    { action: 'auth.import', file, url, password },
    { action: 'auth.list' },
  ];
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./video-monitor-config.mjs', import.meta.url))], {
    env: { ...process.env, LOCALAPPDATA: directory },
    input: requests.map(request => JSON.stringify(request)).join('\n') + '\n',
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /authorized-test-cookie|fixture-测试-password|bad-test-key|backup\.json/);
  const rows = result.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.slice(0, 3), [
    { ok: false, code: 'cookie_password_required' }, { ok: false, code: 'cookie_unlock_failed' }, { ok: true },
  ]);
  assert.deepEqual(rows[3].sites.map(site => site.host), ['www.video.example']);
});

test('MCP authorization failures keep their public envelope and notify the monitor with the original URL', async t => {
  assert.equal(requiresVideoLogin('HTTP 403 Forbidden'), false);
  assert.equal(requiresVideoLogin('could not verify the certificate'), false);
  assert.equal(requiresVideoLogin('Sign in to view this private video'), true);
  assert.equal(requiresVideoLogin('HTTP Error 401: Unauthorized'), true);
  assert.equal(requiresVideoLogin('该视频需要登录后观看'), true);
  assert.equal(requiresVideoLogin('登录状态已失效'), true);
  const directory = await mkdtemp(join(tmpdir(), 'video-auth-notice-test-'));
  const isolatedEnv = {
    TEMP: directory, LOCALAPPDATA: directory, VIDEO_ANALYSIS_COOKIES_DIR: '', VIDEO_ANALYSIS_COOKIES_FILE: '',
  };
  const previousEnv = Object.fromEntries(Object.keys(isolatedEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, isolatedEnv);
  t.after(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  const status = join(directory, 'video-analysis-monitor.json');
  const alerts = createVideoAuthorizationAlerts(status);
  const tools = new Map();
  const server = { registerTool: (name, _schema, call) => tools.set(name, call) };
  let extractorResponse = { status: 'auth_required' };
  let lookups = 0;
  const video = registerInfoAndClipTools(server, {
    readLinkedMetadata: url => withCookieAwareExtractor('resolve', async () => {
      lookups++;
      return extractorResponse;
    })({ url }),
    reportAuthorizationRequired: alerts,
  });
  registerSmartFrameTools(server, { frameJobs: {}, video });
  const url = 'https://youtu.be/fixture1234?t=42';
  const reply = await tools.get('get_video_info')({ url });
  assert.equal(reply.isError, true);
  const response = JSON.parse(reply.content[0].text);
  assert.deepEqual(Object.keys(response).sort(), ['message', 'status']);
  assert.equal(response.status, 'auth_required');
  assert.match(response.message, /打开浏览器登录.*manually click 保存授权.*导入 Cookie 文件.*本地音视频/);

  extractorResponse = { status: 'auth_expired' };
  const expiredUrl = 'https://youtu.be/fixture1234?t=64';
  const expired = await tools.get('start_video_frames')({ url: expiredUrl, mode: 'all_frames' });
  assert.equal(expired.isError, true);
  assert.equal(JSON.parse(expired.content[0].text).status, 'auth_expired');
  assert.match(JSON.parse(expired.content[0].text).message, /保存授权/);

  const clipUrl = 'https://youtu.be/fixture1234?t=90';
  const clipRequest = { url: clipUrl, startSeconds: 5, endSeconds: 10, frames: 1, transcript: true };
  assert.equal(JSON.parse((await tools.get('analyze_video_clip')(clipRequest)).content[0].text).status, 'auth_expired');
  const callCount = lookups;
  const originalRetryUrl = 'https://youtu.be/fixture1234?t=91';
  const cached = await tools.get('analyze_video_clip')({ ...clipRequest, url: originalRetryUrl });
  assert.equal(JSON.parse(cached.content[0].text).reused, true);
  assert.equal(lookups, callCount);

  extractorResponse = { status: 'extractor_failed', reason: '该视频需要登录后观看' };
  const loginUrl = 'https://youtu.be/fixture1234?t=100';
  const login = await tools.get('get_video_info')({ url: loginUrl });
  assert.equal(JSON.parse(login.content[0].text).status, 'auth_required');

  extractorResponse = { status: 'extractor_failed', reason: 'HTTP Error 403: Forbidden' };
  const rejected = await tools.get('get_video_info')({ url: 'https://youtu.be/fixture1234?t=105' });
  assert.equal(JSON.parse(rejected.content[0].text).status, 'extractor_failed');
  let snapshot;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    snapshot = await readFile(status.replace(/\.json$/, '.auth.json'), 'utf8').then(JSON.parse, () => null);
    if (snapshot?.requests.some(request => request.url === loginUrl)) break;
    await wait(40);
  }
  assert.equal(snapshot?.pid, process.pid);
  assert.deepEqual(snapshot.requests.map(({ url, host }) => ({ url, host })),
    [url, expiredUrl, clipUrl, originalRetryUrl, loginUrl].map(source => ({ url: source, host: 'www.youtube.com' })));
});
