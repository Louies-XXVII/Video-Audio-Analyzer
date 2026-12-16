import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { promisify } from 'node:util';

test('media transport rotates public DNS results and scopes credentials on redirects', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-transport-test-'));
  const jar = join(directory, 'fixture.txt');
  const env = { VIDEO_ANALYSIS_COOKIES_DIR: directory, VIDEO_ANALYSIS_COOKIES_FILE: jar };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const originalExec = childProcess.execFile;
  Object.assign(process.env, env);
  t.after(async () => {
    t.mock.restoreAll();
    childProcess.execFile = originalExec;
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(jar, '# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t0\tfixture\tcookie-fixture\n');
  const addresses = [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }];
  t.mock.method(dns, 'lookup', async () => addresses);
  const canonical = 'https://source.example.com/watch/fixture';
  const format = { format_id: 'video', protocol: 'https', height: 720, ext: 'mp4', acodec: 'aac', vcodec: 'avc1',
    url: 'https://source.example.com/primary?secret=fixture-query', http_headers: {
      Referer: 'https://source.example.com/watch/fixture?secret=fixture-query#private-fragment',
      Origin: 'https://source.example.com', Authorization: 'Bearer private-fixture',
    } };
  const fixtureExec = () => assert.fail('Use the promisified extractor');
  fixtureExec[promisify.custom] = async (_file, args) => {
    assert.ok(args.includes('--cookies'));
    return { stdout: JSON.stringify({ duration: 2, title: 'test', formats: [format] }), stderr: '' };
  };
  childProcess.execFile = fixtureExec;
  let respond;
  const requests = [];
  const logs = [];
  t.mock.method(process.stderr, 'write', chunk => { logs.push(String(chunk)); return true; });
  t.mock.method(https, 'request', (url, options, onResponse) => {
    let address;
    options.agent.options.lookup(url.hostname, { all: false }, (error, first) => { assert.ifError(error); address = first; });
    options.agent.options.lookup(url.hostname, { all: true }, (error, ordered) => {
      assert.ifError(error);
      assert.equal(ordered[0].address, address);
    });
    const request = { host: url.host, url: url.pathname, address, headers: options.headers };
    requests.push(request);
    const outgoing = new EventEmitter();
    outgoing.setTimeout = () => {};
    outgoing.end = () => {
      const { status, body = '', headers = {} } = respond(request);
      const upstream = Readable.from([Buffer.from(body)]);
      upstream.statusCode = status;
      upstream.headers = headers;
      onResponse(upstream);
    };
    return outgoing;
  });
  syncBuiltinESMExports();
  const { downloadLinkedMedia, resolveLinkedVideo } = await import('./linked-video.mjs');
  const metadata = await resolveLinkedVideo('fixture-extractor', canonical);
  assert.equal(metadata.status, 'ok');
  const download = file => downloadLinkedMedia(metadata.media[0], join(directory, file), 4096,
    new AbortController().signal, canonical);
  await t.test('the second IP serves the stream after a generic CDN XML rejection', async () => {
    respond = request => request.address === addresses[0].address ? { status: 403, body: '<Code>AccessDenied</Code>' } :
      { status: 200, body: 'stream' };
    assert.equal((await download('rotated')).status, 'ok');
    assert.deepEqual(requests.map(req => req.address), addresses.map(entry => entry.address));
    assert.equal(await readFile(join(directory, 'rotated'), 'utf8'), 'stream');
    assert.match(logs.join(''), /reason=direct_403/);
  });
  await t.test('cross-origin redirects retain public page headers and drop credentials, including on port changes', async () => {
    for (const target of ['cdn.example.com', 'source.example.com:8082']) {
      requests.length = 0;
      respond = request => request.url === '/primary' ? { status: 302, headers: { location: 'https://' + target + '/target' } } :
        { status: 200, body: 'stream' };
      assert.equal((await download(target.replace(':', '-'))).status, 'ok');
      assert.equal(requests.length, 2);
      assert.equal(requests[0].headers.Cookie, 'fixture=cookie-fixture');
      assert.equal(requests[1].headers.Cookie, undefined);
      assert.equal(requests[1].headers.Authorization, undefined);
      assert.equal(requests[1].headers.Referer, canonical);
      assert.equal(requests[1].headers.Origin, 'https://source.example.com');
    }
  });
  await t.test('authentication uses credentials actually sent on the challenged hop', async () => {
    requests.length = 0;
    respond = () => ({ status: 401 });
    assert.deepEqual(await download('authenticated'), { status: 'auth_expired' });
    assert.equal(requests.length, 1);
    requests.length = 0;
    respond = request => request.url === '/primary' ? { status: 302,
      headers: { location: 'https://passport.example.com/prompt?nonce=private-fixture' } } :
      { status: 200, headers: { 'content-type': 'text/html' }, body: 'Sign in' };
    assert.deepEqual(await download('login'), { status: 'auth_required' });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].headers.Cookie, undefined);
    assert.doesNotMatch(logs.join(''), /fixture-query|private-fragment|private-fixture|cookie-fixture|AccessDenied/);
  });

  await t.test('direct HTML responses never become media and HTTP 401 takes precedence over Retry-After', async () => {
    const cases = [
      { status: 200, headers: { 'content-type': 'TEXT/HTML; charset=utf-8' },
        body: '<html>Please sign in to watch this video.</html>', expected: 'auth_expired' },
      { status: 200, headers: { 'content-type': 'application/xhtml+xml' },
        body: '<html>The media server is under maintenance.</html>', expected: 'source_download_failed' },
      { status: 401, headers: { 'www-authenticate': 'Bearer', 'retry-after': '5' }, expected: 'auth_expired' },
      { status: 429, headers: { 'www-authenticate': 'Bearer', 'retry-after': '5' }, expected: 'rate_limited' },
    ];
    for (const [index, scenario] of cases.entries()) {
      requests.length = 0;
      respond = () => scenario;
      const file = 'non-media-' + index;
      assert.deepEqual(await download(file), { status: scenario.expected });
      assert.equal(requests.length, 1);
      await assert.rejects(readFile(join(directory, file)), { code: 'ENOENT' });
    }

    for (const scenario of [cases[0], cases[2]]) {
      requests.length = 0;
      respond = () => scenario;
      const path = join(directory, 'no-authorization');
      assert.deepEqual(await downloadLinkedMedia(format, path, 4096, new AbortController().signal, canonical),
        { status: 'auth_required' });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers.Cookie, undefined);
      await assert.rejects(readFile(path), { code: 'ENOENT' });
    }
  });
});
