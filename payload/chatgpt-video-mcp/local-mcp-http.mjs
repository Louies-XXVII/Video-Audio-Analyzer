import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import { isInitializeRequest, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

const DEFAULT_SESSION_IDLE_MS = 30 * 60_000;
const DEFAULT_MAX_SESSIONS = 64;
const MAX_INITIALIZE_BYTES = 1024 * 1024;
const httpRequest = new AsyncLocalStorage();

export function toolRequestContext(transport, extra) {
  const socketSignal = transport === 'http' ? httpRequest.getStore() : undefined;
  const signal = socketSignal ? AbortSignal.any([socketSignal, extra.signal]) : extra.signal;
  const metadata = { ...extra._meta };
  let sessionId = extra.sessionId;
  if (transport === 'http') {
    delete metadata['openai/session'];
    sessionId = 'http:' + sessionId;
  }
  const progressToken = metadata.progressToken;
  let previous = 0;
  const sendProgress = (typeof progressToken === 'number' || typeof progressToken === 'string') ?
    async ({ progress, total, message } = {}) => {
      if (signal.aborted) return;
      previous = Number.isFinite(progress) && progress > previous ? progress : previous + 1;
      await extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: previous,
        ...(Number.isFinite(total) && { total }), ...(typeof message === 'string' && { message }) } });
    } : undefined;
  return { ...extra, _meta: metadata, sessionId, transport, signal, progressToken, sendProgress };
}

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(body));
}

function sendMcpError(response, status, message, code = -32000) {
  sendJson(response, status, { jsonrpc: '2.0', error: { code, message }, id: null });
}

async function readInitialization(request, response) {
  const accept = request.headers.accept;
  if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) {
    sendMcpError(response, 406, 'Client must accept application/json and text/event-stream.');
    return;
  }
  if (!isJsonContentType(request.headers['content-type'])) {
    sendMcpError(response, 415, 'Content-Type must be application/json.');
    return;
  }
  const chunks = [];
  let bytes = 0;
  let body;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > MAX_INITIALIZE_BYTES) {
        response.setHeader('Connection', 'close');
        sendMcpError(response, 413, 'MCP initialization exceeds the request limit.');
        return;
      }
      chunks.push(chunk);
    }
    body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, bytes)));
  } catch {
    if (!response.destroyed) sendMcpError(response, 400, 'Parse error: Invalid JSON.', -32700);
    return;
  }
  const messages = (Array.isArray(body) ? body : [body]).map(message => JSONRPCMessageSchema.safeParse(message));
  if (messages.some(message => !message.success)) {
    sendMcpError(response, 400, 'Parse error: Invalid JSON-RPC message.', -32700);
    return;
  }
  if (!messages.some(message => isInitializeRequest(message.data))) {
    sendMcpError(response, 400, 'Mcp-Session-Id is required.');
    return;
  }
  if (messages.length !== 1) {
    sendMcpError(response, 400, 'Only one initialization request is allowed.', -32600);
    return;
  }
  return body;
}

export function startLocalMcpHttp({ createMcpServer, StreamableHTTPServerTransport,
  portText = process.env.VIDEO_ANALYSIS_HTTP_PORT ?? '8788',
  sessionIdleMs = DEFAULT_SESSION_IDLE_MS, maxSessions = DEFAULT_MAX_SESSIONS,
  now = () => performance.now() }) {
  const configured = portText.trim();
  const port = Number(configured);
  if (configured === '0') return;
  if (!/^\d+$/.test(configured) || port < 1024 || port > 65_535) {
    process.stderr.write('[video-mcp] Local MCP HTTP unavailable: invalid port. Stdio remains active.\n');
    return;
  }

  const sessions = new Map();
  const connections = new Set();
  const allowedHosts = new Set(['127.0.0.1:' + port, 'localhost:' + port]);
  const allowedOrigins = new Set([...allowedHosts].map(host => 'http://' + host));
  let stopping;
  let pendingInitializations = 0;
  let reservedSessions = 0;
  const listener = createServer((request, response) => {
    const controller = new AbortController();
    const requestClosed = () => { if (!request.complete) controller.abort(); };
    const responseClosed = () => {
      request.off('close', requestClosed);
      if (!response.writableFinished) controller.abort();
    };
    request.once('close', requestClosed);
    response.once('close', responseClosed);
    void httpRequest.run(controller.signal, handleRequest, request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) sendMcpError(response, 500, 'Local MCP request failed.');
      else if (!response.writableEnded) response.destroy();
    });
  });

  function retireSession(id, { transport }) {
    sessions.delete(id);
    void transport.close().catch(() => {});
  }

  function expireIdleSessions() {
    const cutoff = now() - sessionIdleMs;
    for (const [id, session] of sessions) {
      if (!session.activeRequests && session.lastActiveAt <= cutoff) retireSession(id, session);
    }
  }

  function markActive(id, session) {
    session.lastActiveAt = now();
    if (sessions.get(id) !== session) return;
    // Map order breaks timestamp ties and makes the oldest inactive record easy to find.
    sessions.delete(id);
    sessions.set(id, session);
  }

  function leastRecentlyUsedIdleSession() {
    for (const entry of sessions) {
      if (!entry[1].activeRequests) return entry;
    }
  }

  async function handleRequest(request, response) {
    if (!allowedHosts.has(request.headers.host) ||
        (request.headers.origin && !allowedOrigins.has(request.headers.origin))) {
      return sendMcpError(response, 403, 'Invalid Host or Origin for the local MCP endpoint.');
    }
    if (stopping) return sendMcpError(response, 503, 'Local MCP is shutting down.');
    if (request.url === '/health' && request.method === 'GET') {
      return sendJson(response, 200, { ok: true, pid: process.pid, port, transport: 'http' });
    }
    if (request.url !== '/mcp') return sendJson(response, 404, { error: 'not_found' });
    const method = request.method;
    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      return sendJson(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, DELETE' });
    }

    expireIdleSessions();
    const id = request.headers['mcp-session-id'];
    if (id !== undefined) {
      const session = sessions.get(id);
      if (!session) return sendMcpError(response, 404, 'Session not found.');
      markActive(id, session);
      // A passive SSE subscription can remain open while its client is idle.
      const active = method !== 'GET';
      if (active) session.activeRequests++;
      try {
        await session.transport.handleRequest(request, response);
      } finally {
        if (active) {
          session.activeRequests--;
          markActive(id, session);
        }
      }
      return;
    }
    if (method !== 'POST') return sendMcpError(response, 400, 'Mcp-Session-Id is required.');
    if (pendingInitializations >= maxSessions) {
      return sendMcpError(response, 503, 'Local MCP session capacity reached. Try again later.');
    }

    pendingInitializations++;
    let transport;
    let reserved = false;
    try {
      const body = await readInitialization(request, response);
      if (body === undefined || response.destroyed) return;
      if (stopping) return sendMcpError(response, 503, 'Local MCP is shutting down.');
      if (sessions.size + reservedSessions >= maxSessions && !leastRecentlyUsedIdleSession()) {
        return sendMcpError(response, 503, 'Local MCP session capacity reached. Try again later.');
      }

      // Every accepted initialization gets isolated protocol state and shared tool stores.
      const server = createMcpServer('http');
      transport = new StreamableHTTPServerTransport({
        // Correlated progress notifications travel on the POST's response stream.
        enableJsonResponse: false,
        sessionIdGenerator: randomUUID,
        onsessioninitialized: sessionId => {
          reservedSessions--;
          reserved = false;
          sessions.set(sessionId, { transport, lastActiveAt: now(), activeRequests: 1 });
        },
      });
      server.server.onclose = () => {
        connections.delete(transport);
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      if (response.destroyed) return;
      if (stopping) return sendMcpError(response, 503, 'Local MCP is shutting down.');
      expireIdleSessions();
      if (sessions.size + reservedSessions >= maxSessions) {
        const oldest = leastRecentlyUsedIdleSession();
        if (!oldest) return sendMcpError(response, 503, 'Local MCP session capacity reached. Try again later.');
        retireSession(...oldest);
      }
      // No await between checking capacity, evicting an idle session, and reserving its slot.
      reservedSessions++;
      reserved = true;
      connections.add(transport);
      await transport.handleRequest(request, response, body);
    } finally {
      pendingInitializations--;
      if (reserved) reservedSessions--;
      const session = sessions.get(transport?.sessionId);
      if (session && response.statusCode < 400 && response.writableFinished) {
        session.activeRequests--;
        markActive(transport.sessionId, session);
      } else if (transport) {
        if (session) sessions.delete(transport.sessionId);
        await transport.close().catch(() => {});
      }
    }
  }

  const sweep = setInterval(expireIdleSessions, Math.min(sessionIdleMs, 30_000)).unref();
  listener.once('close', () => clearInterval(sweep));
  listener.on('error', error => {
    clearInterval(sweep);
    process.stderr.write('[video-mcp] Local MCP HTTP unavailable on port ' + port +
      ' (' + (error.code ?? 'listen_failed') + '). Stdio remains active.\n');
  });
  const ready = new Promise(resolve => {
    listener.once('listening', () => resolve(true));
    listener.once('error', () => resolve(false));
  });
  listener.listen(port, '127.0.0.1');

  return {
    ready,
    get port() {
      return listener.listening ? port : 0;
    },
    close() {
      stopping ??= (async () => {
        clearInterval(sweep);
        const closed = new Promise(resolve => listener.close(resolve));
        await Promise.allSettled([...connections].map(transport => transport.close()));
        listener.closeAllConnections();
        await closed;
      })();
      return stopping;
    },
  };
}
