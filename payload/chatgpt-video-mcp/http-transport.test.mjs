import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startLocalMcpHttp, toolRequestContext } from './local-mcp-http.mjs';
import { conversationKey } from './tools/tool-contract.mjs';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const nodeServer = fileURLToPath(new URL('./server.mjs', import.meta.url));
const timeout = { timeout: 10_000 };
const decode = reply => JSON.parse(reply.content[0].text);
const tool = async (client, name, args) => decode(await client.callTool({ name, arguments: args }, undefined, timeout));

async function repeatUntil(read, duration = 6000) {
  const deadline = AbortSignal.timeout(duration);
  while (!deadline.aborted) {
    const value = await read();
    if (value !== undefined) return value;
    await wait(40);
  }
  assert.fail('The expected local service state was not observed before the deadline.');
}

async function reservePort() {
  const server = createServer((_request, response) => response.writeHead(418).end());
  server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(server, 'listening');
  return server;
}

function stopPort(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function fixtureEnvironment(port) {
  const parent = await realpath(tmpdir());
  const workspace = await mkdtemp(join(parent, 'video-mcp-http-test-'));
  const statusPath = join(workspace, 'video-analysis-monitor.json');
  const env = { ...(process.env.VIDEO_ANALYSIS_FFMPEG_DIR && { VIDEO_ANALYSIS_FFMPEG_DIR: process.env.VIDEO_ANALYSIS_FFMPEG_DIR }), TEMP: workspace, TMP: workspace, TMPDIR: workspace, LOCALAPPDATA: workspace,
    VIDEO_ANALYSIS_CACHE_DIR: workspace, VIDEO_ANALYSIS_HTTP_PORT: String(port), VIDEO_ANALYSIS_ENGINE_MANIFEST: '',
    VIDEO_ANALYSIS_MONITOR_STATUS: statusPath,
    VIDEO_FRAME_BUDGET_FILE: join(workspace, 'budget.json'), VIDEO_EVIDENCE_MCP_URL: 'disabled',
    VIDEO_TRANSCRIPT_ARCHIVE_DIR: join(workspace, 'speech') };
  return {
    workspace,
    env,
    statusPath,
    async cleanup() {
      const resolved = await realpath(workspace);
      assert.equal(dirname(resolved), parent);
      assert.match(basename(resolved), /^video-mcp-http-test-[a-z0-9]{6}$/i);
      await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
    },
  };
}

async function openStdio(t, port) {
  const fixture = await fixtureEnvironment(port);
  const stdio = new Client({ name: 'Stdio integration fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [nodeServer], env: fixture.env, stderr: 'pipe' });
  const warnings = [];
  transport.stderr.setEncoding('utf8').on('data', chunk => warnings.push(chunk));
  t.after(async () => {
    try { await stdio.close(); }
    finally { await fixture.cleanup(); }
  });
  await stdio.connect(transport, timeout);
  return { ...fixture, stdio, transport, warnings };
}

async function openHttp(t, base) {
  const methods = [];
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', base), {
    async fetch(url, options) {
      const reply = await fetch(url, options);
      methods.push({ method: options.method, status: reply.status, type: reply.headers.get('content-type') });
      return reply;
    },
  });
  const client = new Client({ name: 'HTTP integration fixture', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport, timeout);
  return { client, transport, methods };
}

async function sessionFixture(t, options = {}) {
  const reservation = await reservePort();
  const { port } = reservation.address();
  await stopPort(reservation);
  const retired = new Set();
  const http = startLocalMcpHttp({
    portText: String(port),
    createMcpServer() {
      return new McpServer({ name: 'session-lifecycle-fixture', version: '1.0.0' });
    },
    StreamableHTTPServerTransport: class extends StreamableHTTPServerTransport {
      async close() {
        retired.add(this.sessionId);
        await super.close();
      }
    },
    ...options,
  });
  t.after(() => http.close());
  await repeatUntil(() => http.port || undefined);
  return { base: new URL('http://127.0.0.1:' + port), retired };
}

async function expectClosedSession(base, sessionId) {
  const stale = await fetch(new URL('/mcp', base), {
    headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
    signal: AbortSignal.timeout(1000),
  });
  assert.equal(stale.status, 404);
  await stale.body?.cancel();
}

function stageTestVideo({ env, workspace }) {
  const file = join(workspace, 'transport-fixture.mp4');
  const generated = spawnSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=8',
    '-frames:v', '8', '-an', '-c:v', 'libx264', file], { env: cleanEnv(), windowsHide: true, timeout: 15_000 });
  assert.equal(generated.status, 0, generated.stderr?.toString());
  const config = fileURLToPath(new URL('./video-monitor-config.mjs', import.meta.url));
  const staged = spawnSync(process.execPath, [config], {
    input: JSON.stringify({ action: 'localfile.stage', file }) + '\n',
    env: { ...cleanEnv(), ...env }, encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  assert.equal(staged.status, 0, staged.stderr);
  const { ok, video } = JSON.parse(staged.stdout.trim());
  assert.equal(ok, true, staged.stdout);
  return video.localVideoId;
}

test('conversation identity prefers OpenAI metadata and falls back to the transport session or local-default', () => {
  const metadata = { 'openai/session': 'chat-fixture' };
  assert.equal(conversationKey({ _meta: metadata, sessionId: 'mcp-fixture' }), 'chat-fixture');
  assert.equal(conversationKey({ _meta: { 'openai/session': '' }, sessionId: 'mcp-fixture' }), 'mcp-fixture');
  assert.equal(conversationKey({ sessionId: 'mcp-fixture' }), 'mcp-fixture');
  assert.equal(conversationKey({ _meta: { 'openai/session': 4 }, sessionId: '' }), 'local-default');
  assert.equal(conversationKey(undefined), 'local-default');
});

test('stdio and concurrent Streamable HTTP clients share the gateway with separate job ownership', { timeout: 30_000 }, async t => {
  const reservation = await reservePort();
  const { port } = reservation.address();
  await stopPort(reservation);
  const base = new URL('http://127.0.0.1:' + port);
  const fixture = await openStdio(t, port);
  const { stdio, transport } = fixture;
  const healthURL = new URL('/health', base);
  const health = await repeatUntil(async () => {
    const reply = await fetch(healthURL, { signal: AbortSignal.timeout(350) }).catch(() => undefined);
    return reply?.ok ? reply.json() : undefined;
  });
  assert.deepEqual(health, { ok: true, pid: transport.pid, port, transport: 'http' });

  const [httpA, httpB] = await Promise.all([openHttp(t, base), openHttp(t, base)]);
  assert.ok(httpA.transport.sessionId);
  assert.ok(httpB.transport.sessionId);
  assert.notEqual(httpA.transport.sessionId, httpB.transport.sessionId);
  const [stdioTools, httpATools, httpBTools] = await Promise.all([
    stdio.listTools(), httpA.client.listTools(), httpB.client.listTools(),
  ]);
  const names = list => list.tools.map(({ name }) => name).sort();
  assert.deepEqual(names(httpATools), names(stdioTools));
  assert.deepEqual(names(httpBTools), names(stdioTools));
  const subscribed = await repeatUntil(() => httpA.methods.find(({ method }) => method === 'GET'));
  assert.equal(subscribed.status, 200);
  assert.match(subscribed.type, /^text\/event-stream/);
  assert.ok(httpA.methods.some(({ method, status }) => method === 'POST' && status === 200));

  if (process.platform === 'win32') {
    const localVideoId = stageTestVideo(fixture);
    const [stagedInChat, stagedInHttp] = await Promise.all([
      tool(stdio, 'list_local_videos', {}),
      tool(httpA.client, 'list_local_videos', {}),
    ]);
    assert.equal(stagedInChat.latestLocalVideoId, localVideoId);
    assert.deepEqual(stagedInHttp, stagedInChat);
    const args = { localVideoId, question: 'Transport integration fixture', transcript: false };
    const [chat, a, b] = await Promise.all([
      tool(stdio, 'start_video_frames', args),
      tool(httpA.client, 'start_video_frames', args),
      tool(httpB.client, 'start_video_frames', args),
    ]);
    assert.ok(chat.jobId && a.jobId && b.jobId);
    assert.equal(new Set([chat.jobId, a.jobId, b.jobId]).size, 3);
    const saturated = await tool(httpA.client, 'start_video_frames', { ...args, question: 'Fourth request' });
    assert.equal(saturated.status, 'busy', 'all transports must use the same job queue');

    assert.equal((await tool(stdio, 'get_video_frame_page', { jobId: a.jobId })).status, 'unknown_job');
    assert.equal((await tool(httpA.client, 'get_video_frame_page', { jobId: chat.jobId })).status, 'unknown_job');
    assert.equal((await tool(httpB.client, 'get_video_frame_page', { jobId: a.jobId })).status, 'unknown_job');
    const page = await repeatUntil(async () => {
      const result = await tool(httpA.client, 'get_video_frame_page', { jobId: a.jobId });
      return result.status === 'in_progress' ? undefined : result;
    });
    assert.equal(page.status, 'completed', page.reason);
    assert.deepEqual(page.sheets[0].frameRanges.map(range => range[0]), [0, 125, 250, 375, 500, 625, 750, 875]);
  }

  const closedSession = httpA.transport.sessionId;
  await httpA.transport.terminateSession();
  assert.ok(httpA.methods.some(({ method, status }) => method === 'DELETE' && status === 200));
  const stale = await fetch(new URL('/mcp', base), {
    headers: { accept: 'text/event-stream', 'mcp-session-id': closedSession },
    signal: AbortSignal.timeout(1000),
  });
  assert.equal(stale.status, 404);
  await stale.body?.cancel();
  assert.deepEqual(names(await httpB.client.listTools()), names(stdioTools));
  assert.deepEqual(names(await stdio.listTools()), names(stdioTools));

  await httpA.client.close();
  await stdio.close();
  await repeatUntil(async () => {
    const reply = await fetch(healthURL, { signal: AbortSignal.timeout(400) }).catch(() => undefined);
    if (!reply) return true;
    await reply.body?.cancel();
  });
});

test('idle HTTP sessions are closed without DELETE while recent clients stay connected', async t => {
  let clock = 0;
  const { base, retired } = await sessionFixture(t, { sessionIdleMs: 40, now: () => clock });
  const abandoned = await openHttp(t, base);
  const abandonedId = abandoned.transport.sessionId;
  const active = await openHttp(t, base);
  await abandoned.client.close();
  assert.ok(!abandoned.methods.some(({ method }) => method === 'DELETE'));

  clock = 20;
  await active.client.ping(timeout);
  clock = 40;
  await repeatUntil(() => retired.has(abandonedId) || undefined);
  assert.ok(!retired.has(active.transport.sessionId));
  await expectClosedSession(base, abandonedId);
  await active.client.ping(timeout);
});

test('HTTP session capacity evicts the least recently used idle transport', async t => {
  let clock = 0;
  const { base, retired } = await sessionFixture(t, { maxSessions: 2, now: () => clock });
  const first = await openHttp(t, base);
  await repeatUntil(() => first.methods.find(({ method }) => method === 'GET'));
  clock++;
  const second = await openHttp(t, base);
  await repeatUntil(() => second.methods.find(({ method }) => method === 'GET'));
  clock++;
  await first.client.ping(timeout);
  clock++;
  const third = await openHttp(t, base);

  assert.deepEqual(retired, new Set([second.transport.sessionId]));
  await expectClosedSession(base, second.transport.sessionId);
  await first.client.ping(timeout);
  await third.client.ping(timeout);
});

test('a running HTTP tool protects its session from idle expiry and capacity eviction', async t => {
  let clock = 0;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { base, retired } = await sessionFixture(t, {
    maxSessions: 1, sessionIdleMs: 40, now: () => clock,
    createMcpServer() {
      const server = new McpServer({ name: 'running-tool-fixture', version: '1.0.0' });
      server.registerTool('wait_for_fixture', {}, async () => {
        entered.resolve();
        await release.promise;
        return { content: [{ type: 'text', text: 'completed' }] };
      });
      return server;
    },
  });
  const active = await openHttp(t, base);
  const id = active.transport.sessionId;
  const processing = active.client.callTool({ name: 'wait_for_fixture', arguments: {} }, undefined, timeout);
  try {
    await entered.promise;
    clock = 80;
    const busy = await fetch(new URL('/mcp', base), {
      method: 'POST', headers: { 'Content-Type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'capacity-fixture', version: '1.0.0' },
      } }),
      signal: AbortSignal.timeout(1000),
    });
    assert.equal(busy.status, 503);
    await busy.body?.cancel();
    assert.ok(!retired.has(id));
  } finally {
    release.resolve();
    assert.equal((await processing).content[0].text, 'completed');
  }
  await active.client.ping(timeout);
});

test('HTTP progress reaches its calling POST and an abandoned socket cancels only its own request', { timeout: 15_000 }, async t => {
  const signals = [];
  const reported = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const gates = new Set();
  t.after(() => { for (const gate of gates) gate.resolve(); });
  const { base } = await sessionFixture(t, {
    createMcpServer(transport) {
      const server = new McpServer({ name: 'http-events', version: '1' });
      server.registerTool('wait_for_event', { inputSchema: {} }, async (_args, extra) => {
        const ctx = toolRequestContext(transport, extra);
        signals.push(ctx.signal);
        if (ctx.sendProgress) await ctx.sendProgress({ progress: 1, message: 'frame prepared' });
        const gate = Promise.withResolvers();
        gates.add(gate);
        const cancel = () => { stopped.resolve(ctx); gate.resolve(); };
        ctx.signal.addEventListener('abort', cancel, { once: true });
        if (signals.length === 1) reported.resolve(gate);
        else finished.resolve(gate);
        try { await gate.promise; } finally { ctx.signal.removeEventListener('abort', cancel); gates.delete(gate); }
        return { content: [{ type: 'text', text: 'finished' }] };
      });
      return server;
    },
  });
  const { client, transport } = await openHttp(t, base);
  const progress = Promise.withResolvers();
  const normal = client.callTool({ name: 'wait_for_event', arguments: {} }, undefined,
    { ...timeout, onprogress: progress.resolve });
  const gate = await reported.promise;
  const event = await progress.promise;
  assert.equal(event.message, 'frame prepared');
  assert.equal(event.progress, 1);
  assert.equal(signals[0].aborted, false);
  // Abort a separate POST at the socket level, without sending the MCP cancelled notification.
  const connection = new AbortController();
  const response = await fetch(new URL('/mcp', base), { method: 'POST', signal: connection.signal,
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-session-id': transport.sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 501, method: 'tools/call', params: { name: 'wait_for_event',
      arguments: {}, _meta: { progressToken: 'socket-request' } } }),
  });
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  await finished.promise;
  connection.abort();
  const interrupted = await stopped.promise;
  assert.equal(interrupted.progressToken, 'socket-request');
  assert.equal(interrupted.signal, signals[1]);
  assert.equal(signals[1].aborted, true);
  assert.equal(signals[0].aborted, false);
  gate.resolve();
  assert.equal((await normal).content[0].text, 'finished');
  await client.ping(timeout);
  assert.equal(signals[0].aborted, false);
});

test('concurrent MCP initialization reserves the last free slot and returns HTTP 503 for the loser', async t => {
  const bothConnecting = Promise.withResolvers();
  const releaseConnect = Promise.withResolvers();
  const runningTool = Promise.withResolvers();
  const releaseTool = Promise.withResolvers();
  let gateInitializers = false;
  let candidates = 0;
  const { base, retired } = await sessionFixture(t, {
    maxSessions: 2,
    createMcpServer() {
      const server = new McpServer({ name: 'concurrent-capacity', version: '1' });
      server.registerTool('hold_session', {}, async () => {
        runningTool.resolve();
        await releaseTool.promise;
        return { content: [{ type: 'text', text: 'done' }] };
      });
      if (gateInitializers) {
        const connect = server.connect.bind(server);
        server.connect = async transport => {
          if (++candidates === 2) bothConnecting.resolve();
          await releaseConnect.promise;
          await connect(transport);
        };
      }
      return server;
    },
  });
  const current = await openHttp(t, base);
  const currentId = current.transport.sessionId;
  const active = current.client.callTool({ name: 'hold_session', arguments: {} }, undefined, timeout);
  const post = body => fetch(new URL('/mcp', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json', accept: 'application/json, text/event-stream' },
    body, signal: AbortSignal.timeout(5000),
  });
  const initialize = id => JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'candidate', version: '1' },
  } });
  let competing;
  try {
    await runningTool.promise;
    gateInitializers = true;
    competing = Promise.all([post(initialize(1)), post(initialize(2))]);
    void competing.catch(() => {});
    await Promise.race([bothConnecting.promise, competing.then(() => assert.fail('Both requests must reach initialization'))]);
    releaseConnect.resolve();
    const responses = await competing;
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 503]);
    const busy = responses.find(response => response.status === 503);
    assert.equal((await busy.json()).error.code, -32000);
    const opened = responses.find(response => response.ok);
    assert.ok(opened.headers.get('mcp-session-id'));
    const handshake = (await opened.text()).split(/\r?\n/).find(line => line.startsWith('data: '));
    assert.ok(JSON.parse(handshake.slice(6)).result.serverInfo);
    assert.ok(!retired.has(currentId));

    // Once the successful initializer is idle, an invalid post must not evict it.
    const malformed = await post('{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, -32700);
    assert.ok(!retired.has(opened.headers.get('mcp-session-id')));
  } finally {
    releaseConnect.resolve();
    releaseTool.resolve();
    await active;
    await competing?.catch(() => {});
  }
});

test('a transport that fails during initialization releases its reserved slot', async t => {
  let failFirst = true;
  const { base } = await sessionFixture(t, {
    maxSessions: 1,
    StreamableHTTPServerTransport: class extends StreamableHTTPServerTransport {
      async handleRequest(...args) {
        if (failFirst) {
          failFirst = false;
          throw new Error('fixture transport failure');
        }
        return super.handleRequest(...args);
      }
    },
  });
  const failure = await fetch(new URL('/mcp', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'failure-fixture', version: '1' },
    } }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(failure.status, 500);
  await failure.body?.cancel();
  const { client } = await openHttp(t, base);
  await client.ping(timeout);
});

test('an occupied HTTP port only logs degradation and leaves stdio operational', { timeout: 20_000 }, async t => {
  const reservation = await reservePort();
  t.after(() => stopPort(reservation));
  const fixture = await openStdio(t, reservation.address().port);
  const diagnostics = await repeatUntil(() => {
    const joined = fixture.warnings.join('');
    return joined.includes('EADDRINUSE') ? joined : undefined;
  });
  assert.match(diagnostics, /Local MCP HTTP unavailable/i);
  const { tools } = await fixture.stdio.listTools();
  assert.ok(tools.some(({ name }) => name === 'start_video_frames'));
  const invalid = await tool(fixture.stdio, 'get_video_frame_page', { jobId: '00000000-0000-4000-8000-000000000000' });
  assert.equal(invalid.status, 'unknown_job');
});

test('the Windows HTTP-only launch mode stays available with stdin closed', { timeout: 15_000 }, async t => {
  const reservation = await reservePort();
  const { port } = reservation.address();
  await stopPort(reservation);
  const fixture = await fixtureEnvironment(port);
  const child = spawn(process.execPath, [nodeServer], {
    env: { ...cleanEnv(), ...fixture.env, VIDEO_MCP_HTTP_ONLY: '1', VIDEO_CONTROL_PORT: '0' },
    stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    } finally {
      await fixture.cleanup();
    }
  });
  const base = new URL('http://127.0.0.1:' + port);
  await repeatUntil(async () => {
    try {
      if ((await fetch(new URL('/health', base), { signal: AbortSignal.timeout(300) })).ok) return true;
    } catch { /* Listener is still starting. */ }
  });
  const { client } = await openHttp(t, base);
  assert.ok((await client.listTools()).tools.some(({ name }) => name === 'start_video_frames'));
});

test('configured HTTP port zero disables the listener while keeping stdio available', { timeout: 15_000 }, async t => {
  const { stdio, transport, statusPath, warnings } = await openStdio(t, 0);
  const readStatus = async () => readFile(statusPath, 'utf8').then(JSON.parse).catch(() => undefined);
  const initial = await repeatUntil(readStatus);
  // The first snapshot can precede listen(). The next heartbeat reports the live port.
  const active = await repeatUntil(async () => {
    const status = await readStatus();
    return status && status.updatedAt > initial.updatedAt ? status : undefined;
  });
  assert.equal(active.pid, transport.pid);
  assert.equal(active.httpPort, 0);
  assert.doesNotMatch(warnings.join(''), /Local MCP HTTP unavailable/);
  assert.ok((await stdio.listTools()).tools.some(({ name }) => name === 'start_video_frames'));
});

test('stdio EOF shuts down the process and its HTTP listener with an SSE client connected', { timeout: 20_000 }, async t => {
  const reservation = await reservePort();
  const { port } = reservation.address();
  await stopPort(reservation);
  const fixture = await fixtureEnvironment(port);
  const child = spawn(process.execPath, [nodeServer], {
    env: { ...cleanEnv(), ...fixture.env }, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  const exit = once(child, 'exit');
  void exit.catch(() => {});
  t.after(async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    } finally { await fixture.cleanup(); }
  });
  const base = new URL('http://127.0.0.1:' + port);
  const healthURL = new URL('/health', base);
  const pid = await repeatUntil(async () => {
    const reply = await fetch(healthURL, { signal: AbortSignal.timeout(350) }).catch(() => undefined);
    return reply?.ok ? (await reply.json()).pid : undefined;
  });
  assert.equal(pid, child.pid);
  const http = await openHttp(t, base);
  await repeatUntil(() => http.methods.find(({ method, status }) => method === 'GET' && status === 200));
  child.stdin.end();
  assert.deepEqual(await Promise.race([exit, wait(5000, undefined, { ref: false })]), [0, null]);
  const reply = await fetch(healthURL, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
  assert.equal(reply, undefined);
});
