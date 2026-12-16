import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBrowserAuthorization } from './site-authorization-browser.mjs';
import { loadSiteCookies, saveBrowserCookies } from './site-authorization.mjs';

const chromiumOrigin = 'chrome-extension://nlhflolofpmoccaoohdphhbokagenlai';
const firefoxOrigin = 'moz-extension://53050231-56a9-4d2e-a2bb-699eded6ef0d';
const apiUrl = handoff => new URL('/video-analysis-browser-authorization/api', handoff);

async function send(handoff, message, origin = chromiumOrigin) {
  const reply = await fetch(apiUrl(handoff), { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
  return reply.json();
}

function requestStatus(url, options) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, options, reply => {
      reply.resume();
      reply.once('end', () => resolve(reply.statusCode));
    });
    outgoing.once('error', reject);
    outgoing.end();
  });
}

function fixture(t, options = {}) {
  const launches = [];
  let timestamp = 1000;
  const browser = createBrowserAuthorization({
    now: () => timestamp, lifetimeMs: 100,
    browsers: () => [{ id: 'chrome', label: 'Google Chrome' }, { id: 'edge', label: 'Microsoft Edge' }],
    launch: async ({ id }, url) => launches.push({ id, url }),
    ...options,
  });
  t.after(() => browser.close());
  return { launches, browser, advance: milliseconds => { timestamp += milliseconds; } };
}

test('an explicit Save action is necessary and creates a single-use request for the chosen browser and site', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'browser-authorization-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const { launches, browser } = fixture(t, { store: (host, cookies) => saveBrowserCookies(host, cookies, directory) });
  assert.deepEqual(browser.list(), { browsers: [{ id: 'chrome', label: 'Google Chrome' }, { id: 'edge', label: 'Microsoft Edge' }] });
  const { session } = await browser.open('https://example.test/watch?secret=test', 'chrome');
  assert.deepEqual(launches, [{ id: 'chrome', url: 'https://example.test/watch?secret=test' }]);
  assert.equal(browser.status(session).status, 'login');
  assert.equal(loadSiteCookies({ directory, file: '' })('https://example.test/').cookies.length, 0);

  const concurrent = await Promise.all([browser.beginSave(session), browser.beginSave(session)]);
  assert.deepEqual(concurrent.map(result => result.status), ['waiting', 'waiting']);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].id, 'chrome');
  const handoff = new URL(launches[1].url);
  const ticket = handoff.pathname.split('/').at(-1);
  const page = await fetch(handoff);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<meta name="video-analysis-browser-authorization"/);
  assert.ok(html.includes(ticket));
  assert.doesNotMatch(html, /example\.test|secret/);

  const request = { ticket, browser: 'chrome' };
  const cookie = { domain: 'example.test', hostOnly: true, path: '/', name: 'session', value: 'fixture', secure: true, expires: 0 };
  assert.equal((await send(handoff, { ...request, action: 'save', cookies: [cookie] })).ok, false);
  assert.equal((await send(handoff, { ...request, action: 'inspect', browser: 'edge' })).ok, false);
  assert.deepEqual(await send(handoff, { ...request, action: 'inspect' }), {
    ok: true, host: 'example.test', url: 'https://example.test/watch',
  });
  assert.equal((await send(handoff, { ...request, action: 'inspect' })).ok, true);
  assert.deepEqual(await send(handoff, { ...request, action: 'save',
    cookies: [cookie, { ...cookie, domain: 'elsewhere.test', value: 'unrelated' }],
  }), { ok: true });
  assert.deepEqual(browser.status(session), { status: 'saved', host: 'example.test' });
  assert.equal((await send(handoff, { ...request, action: 'inspect' })).ok, false);
  assert.equal((await fetch(handoff)).status, 404);
  const selected = loadSiteCookies({ directory, file: '' });
  assert.deepEqual(selected('https://example.test/').cookies.map(({ value }) => value), ['fixture']);
  assert.deepEqual(selected('https://elsewhere.test/').cookies, []);
});

test('permission rejection, expiration and closing the settings revoke the pending authorization', async t => {
  let commits = 0;
  const { launches, browser, advance } = fixture(t, { store: async () => { commits += 1; } });
  await assert.rejects(browser.open('https://example.test/', 'firefox'), { code: 'browser_not_available' });
  await assert.rejects(browser.open('http://example.test/', 'edge'), { code: 'invalid_site' });
  const { session } = await browser.open('https://example.test/', 'edge');
  async function initiate() {
    await browser.beginSave(session);
    const handoff = new URL(launches.at(-1).url);
    return [handoff, { browser: 'edge', ticket: handoff.pathname.split('/').at(-1) }];
  }
  const [deniedPage, denied] = await initiate();
  await send(deniedPage, { ...denied, action: 'inspect' });
  assert.equal((await send(deniedPage, { ...denied, action: 'fail', code: 'authorization_site_permission_denied' })).ok, true);
  assert.equal(browser.status(session).code, 'authorization_site_permission_denied');
  const [expiredPage, expired] = await initiate();
  advance(100);
  assert.equal(browser.status(session).status, 'expired');
  assert.equal((await send(expiredPage, { ...expired, action: 'inspect' })).ok, false);
  const [cancelledPage, cancelled] = await initiate();
  await browser.closeSession(session);
  assert.equal((await send(cancelledPage, { ...cancelled, action: 'inspect' })).ok, false);
  assert.throws(() => browser.status(session), { code: 'authorization_session_expired' });
  assert.equal(commits, 0);
});

test('the loopback API rejects websites, unexpected host headers, malformed JSON and oversized bodies', async t => {
  const { launches, browser } = fixture(t);
  const { session } = await browser.open('https://example.test/video', 'chrome');
  await browser.beginSave(session);
  const handoff = new URL(launches.at(-1).url);
  const api = apiUrl(handoff);
  const message = JSON.stringify({ action: 'inspect', ticket: handoff.pathname.split('/').at(-1), browser: 'chrome' });
  const post = (origin, body = message, type = 'application/json') => fetch(api, {
    method: 'POST', body, headers: { ...(origin && { Origin: origin }), 'Content-Type': type },
  });
  for (const origin of [null, 'null', 'https://example.test', 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    chromiumOrigin + '.example.test', chromiumOrigin + '/authorize.html']) {
    const reply = await post(origin);
    assert.equal(reply.status, 403);
    assert.equal(reply.headers.get('access-control-allow-origin'), null);
  }
  assert.equal(await requestStatus(api, { method: 'OPTIONS', headers: { Host: 'alias.example.test', Origin: chromiumOrigin } }), 403);
  assert.equal((await post(chromiumOrigin, message, 'text/plain')).status, 400);
  assert.equal((await post(chromiumOrigin, '{')).status, 400);
  assert.equal((await post(chromiumOrigin, 'x'.repeat(1024 * 1024 + 1))).status, 413);
  const preflight = await fetch(api, { method: 'OPTIONS', headers: {
    Origin: chromiumOrigin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type',
    'Access-Control-Request-Private-Network': 'true',
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), chromiumOrigin);
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  assert.equal((await post(chromiumOrigin)).status, 200);
});

test('the first successful inspection binds the selected Firefox profile origin and consumes the ticket on save', async t => {
  let commits = 0;
  const { launches, browser } = fixture(t, {
    browsers: () => [{ id: 'firefox', label: 'Mozilla Firefox' }],
    store: async () => { commits += 1; },
  });
  const { session } = await browser.open('https://example.test/video', 'firefox');
  await browser.beginSave(session);
  const handoff = new URL(launches.at(-1).url);
  const message = { ticket: handoff.pathname.split('/').at(-1), browser: 'firefox' };
  const inspect = { ...message, action: 'inspect' };
  assert.equal((await send(handoff, inspect, chromiumOrigin)).ok, false);
  assert.equal((await send(handoff, inspect, firefoxOrigin)).ok, true);
  assert.equal((await send(handoff, inspect, 'extension://1f4ba949-ab83-414c-afa8-e8e0e6b9e11b')).ok, false);
  const save = { ...message, action: 'save', cookies: [] };
  const results = await Promise.all([send(handoff, save, firefoxOrigin), send(handoff, save, firefoxOrigin)]);
  assert.deepEqual(results.map(result => result.ok).sort(), [false, true]);
  assert.equal(commits, 1);
});
