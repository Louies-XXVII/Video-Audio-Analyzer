import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const [handoff, background, authorize, manifestText] = await Promise.all(
  ['handoff.js', 'background.js', 'authorize.js', 'manifest.json'].map(
    file => readFile(new URL(file, import.meta.url), 'utf8'),
  ),
);
const manifest = JSON.parse(manifestText);
const ticket = 'a'.repeat(48);
const port = '3456';
const base = 'http://127.0.0.1:' + port + '/video-analysis-browser-authorization/';
const localhost = base + ticket;
const fragment = '#' + port + ':' + ticket;
const example = { ok: true, host: 'www.video.example', url: 'https://www.video.example/watch/1?example=1' };
const cookie = { domain: '.video.example', name: 'synthetic', value: 'fixture', path: '/watch',
  hostOnly: false, httpOnly: true, secure: true, expirationDate: Date.now() / 1000 + 3600 };
const flush = () => new Promise(resolve => setImmediate(resolve));

test('manifest keeps its identity and limits default access to loopback and the four video domain groups', async () => {
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
  const chromiumId = Array.from(digest, digit => String.fromCharCode(97 + parseInt(digit, 16))).join('');
  assert.equal(chromiumId, 'nlhflolofpmoccaoohdphhbokagenlai');
  assert.equal(manifest.browser_specific_settings.gecko.id, 'site-authorization@videoanalysis.local');
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.2.0');
  assert.deepEqual(manifest.permissions, ['cookies']);
  assert.deepEqual(manifest.host_permissions, [
    'http://127.0.0.1/*',
    'https://*.youtube.com/*',
    'https://*.googlevideo.com/*',
    'https://*.douyin.com/*',
    'https://*.bilibili.com/*',
  ]);
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*']);
  assert.deepEqual(manifest.content_scripts[0].matches, [
    'http://127.0.0.1/video-analysis-browser-authorization/*',
  ]);
  for (const file of [manifest.background.service_worker, ...manifest.background.scripts,
    ...manifest.content_scripts[0].js, 'authorize.html', 'authorize.css', 'authorize.js']) {
    await access(new URL(file, import.meta.url));
  }
});

test('handoff passes the port and ticket only from the matching loopback page', () => {
  const calls = [];
  const extension = { runtime: { sendMessage: async message => calls.push({ ...message }) } };
  const open = (url, marker) => runInNewContext(handoff, {
    browser: extension, location: new URL(url), document: { querySelector: () => ({ content: marker }) },
  });
  open(localhost.replace('127.0.0.1', 'example.test'), ticket);
  open(localhost.replace('http:', 'https:'), ticket);
  open(localhost.replace(':' + port, ''), ticket);
  open(localhost, 'bad');
  open('http://127.0.0.1:3456/video-analysis-browser-authorization/' + 'A'.repeat(48), 'A'.repeat(48));
  assert.deepEqual(calls, []);
  open(localhost, ticket);
  assert.deepEqual(calls, [{ action: 'open-authorization', port, ticket }]);
});

test('background navigates only the matching ordinary tab', () => {
  const calls = [];
  let onMessage;
  const extension = {
    runtime: {
      id: 'test-extension',
      onMessage: { addListener: callback => { onMessage = callback; } },
      getURL: path => 'extension-page://test/' + path,
    },
    tabs: { update: async (id, { url }) => { calls.push([id, url]); } },
  };
  runInNewContext(background, { browser: extension, URL });
  const data = { action: 'open-authorization', port, ticket };
  const from = { id: 'test-extension', frameId: 0, tab: { id: 3 }, url: localhost };
  onMessage(data, { ...from, url: localhost.replace('127.0.0.1', 'example.test') });
  onMessage(data, { ...from, tab: { id: 3, incognito: true } });
  onMessage(data, { ...from, frameId: 2 });
  onMessage(data, { ...from, id: 'wrong-addon' });
  onMessage({ ...data, port: '1234' }, from);
  onMessage({ ...data, ticket: 'b'.repeat(48) }, from);
  assert.deepEqual(calls, []);
  onMessage(data, from);
  assert.deepEqual(calls, [[3, 'extension-page://test/authorize.html' + fragment]]);
});

function openAuthorization({ hash = fragment, reply = example, httpOK = true, permitted, grantPermission = true,
  userAgent = 'Firefox/128.0', cookies = [cookie], saveReply = { ok: true }, scriptClosable = true } = {}) {
  const events = [];
  const timers = [];
  const grant = { hidden: true, addEventListener: (_, click) => { grant.click = click; } };
  const nodes = { grant, status: {}, site: {} };
  let accepted = reply;
  let saved;
  const extension = {
    permissions: {
      contains: async ({ origins }) => {
        events.push('permission:' + origins.join(','));
        return permitted ?? origins.every(origin => {
          const host = new URL(origin).hostname;
          return manifest.host_permissions.some(pattern => {
            const domain = /^https:\/\/\*\.([^/]+)\/\*$/.exec(pattern)?.[1];
            return domain && (host === domain || host.endsWith('.' + domain));
          });
        });
      },
      request: async ({ origins }) => {
        events.push('request:' + origins.join(','));
        return grantPermission;
      },
    },
    cookies: { getAll: async ({ url }) => {
      events.push('read:' + url);
      return cookies;
    } },
    tabs: {
      getCurrent: async () => ({ id: 9 }),
      remove: async id => events.push('close-tab:' + id),
    },
  };
  async function fetch(url, options) {
    assert.equal(url, base + 'api');
    assert.equal(options.method, 'POST');
    assert.equal(options.mode, 'cors');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'origin');
    assert.equal(options.headers['Content-Type'], 'application/json');
    const request = JSON.parse(options.body);
    assert.equal(request.ticket, ticket);
    events.push(request.action);
    if (request.action === 'inspect') return { ok: httpOK, json: async () => accepted };
    if (request.action === 'save') {
      saved = request;
      return { ok: true, json: async () => saveReply };
    }
    if (request.action === 'fail') events.push(request.code);
    return { ok: true, json: async () => ({ ok: true }) };
  }
  const window = { closed: false, close() {
    events.push('close-window');
    this.closed = scriptClosable;
  } };
  runInNewContext(authorize, {
    browser: extension, URL, fetch, navigator: { userAgent }, location: { hash, pathname: '/authorize.html' },
    history: { replaceState: () => events.push('clear-fragment') },
    document: { getElementById: id => nodes[id] },
    window, setTimeout: (callback, delay) => timers.push({ callback, delay }),
  });
  return { events, grant, nodes, timers, saved: () => saved, expire: () => { accepted = { ok: false }; } };
}

test('invalid and inactive requests never read cookies', async () => {
  const invalid = ['', '#' + ticket, '#0:' + ticket, '#03456:' + ticket, '#65536:' + ticket,
    '#123x:' + ticket, '#' + port + ':' + ticket + ':extra'].map(hash => openAuthorization({ hash }));
  const inactive = openAuthorization({ reply: { ok: false } });
  const unrelated = openAuthorization({ reply: { ...example, url: 'https://other.example/watch/1' } });
  const httpFailure = openAuthorization({ httpOK: false });
  await flush();
  for (const run of invalid) assert.deepEqual(run.events, []);
  for (const run of [inactive, unrelated, httpFailure]) assert.deepEqual(run.events, ['clear-fragment', 'inspect']);
});

test('current site permission is prompt-based and limited to the requested host', async () => {
  const run = openAuthorization();
  await flush();
  assert.equal(run.grant.hidden, false);
  assert.equal(run.nodes.site.textContent, 'www.video.example');
  assert.deepEqual(run.events, ['clear-fragment', 'inspect', 'permission:https://www.video.example/*']);

  await run.grant.click();
  assert.equal(run.grant.hidden, true);
  assert.deepEqual(run.events.slice(3), [
    'request:https://www.video.example/*', 'inspect', 'read:https://www.video.example/watch/1', 'save',
  ]);
  assert.equal(run.saved().browser, 'firefox');
});

test('expired and declined site dialogs stop before cookie access', async () => {
  const stale = openAuthorization();
  const refused = openAuthorization({ grantPermission: false });
  await flush();
  stale.expire();
  await Promise.all([stale.grant.click(), refused.grant.click()]);
  assert.equal(stale.events.at(-1), 'inspect');
  assert.equal(refused.events.at(-1), 'authorization_site_permission_denied');
  for (const run of [stale, refused]) {
    assert.equal(run.events.some(event => event.startsWith('read:')), false);
    assert.equal(run.saved(), undefined);
  }
});

test('allowed saves keep portable cookies matching the exact host and path', async () => {
  const run = openAuthorization({ permitted: true, userAgent: 'Chrome/130.0 Edg/130.0', cookies: [
    cookie,
    { ...cookie, domain: '.unrelated.example' },
    { ...cookie, domain: 'video.example', hostOnly: true },
    { ...cookie, partitionKey: { topLevelSite: 'https://third-party.example' } },
    { ...cookie, firstPartyDomain: 'third-party.example' },
    { ...cookie, path: '/watch/10' },
    { ...cookie, expirationDate: 1 },
  ] });
  await flush();
  assert.equal(run.events.at(-1), 'save');
  assert.deepEqual(run.saved(), {
    action: 'save', ticket, browser: 'edge',
    cookies: [{ domain: cookie.domain, name: cookie.name, value: cookie.value, path: cookie.path,
      httpOnly: true, secure: true, expires: cookie.expirationDate }],
  });
});

test('custom HTTPS ports are preserved in cookie scope and privileged ports are rejected', async () => {
  const fixture = port => ({ ...example, url: 'https://www.video.example:' + port + '/watch/1?example=1' });
  for (const [port, userAgent] of [
    [1024, 'Chrome/130.0'],
    [8443, 'Firefox/128.0'],
    [65535, 'Edg/130.0'],
  ]) {
    const run = openAuthorization({ reply: fixture(port), userAgent, permitted: false });
    await flush();
    assert.equal(run.nodes.site.textContent, 'www.video.example:' + port);
    assert.equal(run.grant.hidden, false);
    await run.grant.click();
    assert.ok(run.events.includes('request:https://www.video.example/*'));
    assert.ok(run.events.includes('read:https://www.video.example:' + port + '/watch/1'));
    assert.equal(run.saved().cookies.length, 1);
  }
  for (const port of [0, 80, 1023, 65536]) {
    const run = openAuthorization({ reply: fixture(port) });
    await flush();
    assert.equal(run.grant.hidden, true);
    assert.deepEqual(run.events, ['clear-fragment', 'inspect']);
    assert.equal(run.saved(), undefined);
  }
});

test('first Chromium save on 8443 asks for exact-host consent before the port-specific cookie query', async () => {
  const reply = { ...example, url: 'https://www.video.example:8443/watch/1?example=1' };
  for (const [userAgent, browser] of [['Chrome/130.0', 'chrome'], ['Chrome/130.0 Edg/130.0', 'edge']]) {
    const run = openAuthorization({
      reply, userAgent, cookies: [cookie, { ...cookie, path: '/other' }, { ...cookie, domain: '.other.example' }],
    });
    await flush();
    assert.equal(run.grant.hidden, false);
    assert.equal(run.nodes.site.textContent, 'www.video.example:8443');
    assert.match(run.nodes.status.textContent, /包含此主机的其他端口/);
    assert.deepEqual(run.events, ['clear-fragment', 'inspect', 'permission:https://www.video.example/*']);
    await run.grant.click();
    assert.deepEqual(run.events.slice(3), [
      'request:https://www.video.example/*', 'inspect', 'read:https://www.video.example:8443/watch/1', 'save',
    ]);
    assert.equal(run.saved().browser, browser);
    assert.equal(run.saved().cookies.length, 1);
  }
});

test('empty cookie stores report the site failure without a save', async () => {
  const run = openAuthorization({ permitted: true, userAgent: 'Chrome/130.0', cookies: [] });
  await flush();
  assert.equal(run.events.at(-1), 'authorization_no_cookies');
  assert.equal(run.saved(), undefined);
  assert.deepEqual(run.timers, []);
});

test('the pregranted YouTube site saves after inspection and closes after 800ms', async () => {
  const run = openAuthorization({
    reply: { ok: true, host: 'www.youtube.com', url: 'https://www.youtube.com/watch?v=sample' },
    cookies: [{ ...cookie, domain: '.youtube.com', path: '/' }],
  });
  await flush();
  assert.equal(run.grant.hidden, true);
  assert.deepEqual(run.events, [
    'clear-fragment', 'inspect', 'permission:https://www.youtube.com/*', 'inspect',
    'read:https://www.youtube.com/watch', 'save',
  ]);
  assert.equal(run.timers.length, 1);
  assert.equal(run.timers[0].delay, 800);
  await run.timers[0].callback();
  assert.equal(run.events.at(-1), 'close-window');
  assert.equal(run.events.includes('close-tab:9'), false);
});

test('the delay closes only the current authorization tab when window.close is blocked', async () => {
  const run = openAuthorization({ permitted: true, scriptClosable: false });
  await flush();
  await run.timers[0].callback();
  assert.deepEqual(run.events.slice(-2), ['close-window', 'close-tab:9']);
});

test('lookalike hosts still require site permission and a rejected save keeps the tab open', async () => {
  const lookalike = openAuthorization({
    reply: { ok: true, host: 'youtube.com.unrelated.example', url: 'https://youtube.com.unrelated.example/watch' },
  });
  const rejected = openAuthorization({ permitted: true, saveReply: { ok: false } });
  await flush();
  assert.equal(lookalike.grant.hidden, false);
  assert.equal(lookalike.saved(), undefined);
  assert.equal(lookalike.events.some(event => event.startsWith('read:')), false);
  assert.equal(rejected.events.at(-1), 'save');
  assert.deepEqual(lookalike.timers, []);
  assert.deepEqual(rejected.timers, []);
});
