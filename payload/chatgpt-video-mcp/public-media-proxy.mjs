import { lookup } from 'node:dns/promises';
import { createServer, request } from 'node:http';
import { BlockList, createConnection, isIP } from 'node:net';

const HTTPS_PORT = 443;
const IDLE_TIMEOUT_MS = 20_000;
const IPV4_RESERVED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) IPV4_RESERVED.addSubnet(network, prefix, 'ipv4');

const IPV6_GLOBAL_UNICAST = new BlockList();
IPV6_GLOBAL_UNICAST.addSubnet('2000::', 3, 'ipv6');
const IPV6_RESERVED = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) IPV6_RESERVED.addSubnet(network, prefix, 'ipv6');

export function isPublicMediaAddress(address) {
  const family = isIP(address);
  if (family === 4) return !IPV4_RESERVED.check(address, 'ipv4');
  return family === 6 && !address.includes('%')
    && IPV6_GLOBAL_UNICAST.check(address, 'ipv6') && !IPV6_RESERVED.check(address, 'ipv6');
}

export function isPublicMediaPort(port) {
  return Number.isInteger(port) && (port === HTTPS_PORT || (port >= 1024 && port <= 65_535));
}

function parseMediaHost(hostname) {
  if (typeof hostname !== 'string') return null;
  const host = hostname.toLowerCase();
  const unbracketed = /^\[([0-9a-f:.]+)\]$/.exec(host)?.[1];
  if (unbracketed) return isIP(unbracketed) === 6 ? unbracketed : null;
  if (isIP(host)) return host;
  const name = host.endsWith('.') ? host.slice(0, -1) : host;
  const labels = name.split('.');
  if (name.length > 253 || labels.length < 2 || /(?:^|\.)(?:localhost|local|home\.arpa)$/.test(name)) return null;
  return labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? name : null;
}

export function isPublicMediaHost(hostname) {
  const host = parseMediaHost(hostname);
  return host !== null && (!isIP(host) || isPublicMediaAddress(host));
}

export async function resolvePublicMediaHost(hostname) {
  const host = parseMediaHost(hostname);
  if (!host) throw new Error('Invalid public media hostname.');
  const family = isIP(host);
  // Resolve absolute DNS names so system search domains cannot reinterpret the destination.
  const addresses = family ? [{ address: host, family }] : await lookup(`${host}.`, { all: true });
  if (!addresses.length || addresses.some(({ address, family: foundFamily }) =>
    isIP(address) !== foundFamily || !isPublicMediaAddress(address))) {
    throw new Error('Media hostname did not resolve exclusively to public addresses.');
  }
  return addresses;
}

function reportRejectedPort(authority, port, reportedTargets) {
  if (port < 1 || port > 65_535 || reportedTargets.size >= 32) return;
  const host = parseMediaHost(authority);
  if (!host) return;
  const family = isIP(host);
  if (family && !isPublicMediaAddress(host)) return;
  const target = (family === 6 ? '[' + host + ']' : host) + ':' + port;
  if (reportedTargets.has(target)) return;
  reportedTargets.add(target);
  process.stderr.write('[video-source] proxy_port_not_allowed: ' + target + '\n');
}
function rejectTunnel(socket, status) {
  if (!socket.destroyed && !socket.writableEnded) {
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  }
}

// The desktop proxy resolves CONNECT hostnames itself. Limit that route to provider-controlled hosts.
const youtubeProxyHosts = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be',
  'youtubei.googleapis.com', 'youtube.googleapis.com',
  'github.com', 'api.github.com', 'objects.githubusercontent.com',
  'release-assets.githubusercontent.com', 'raw.githubusercontent.com',
]);

function youtubeProxyEndpoint(host) {
  if (process.platform !== 'win32' || !(youtubeProxyHosts.has(host) || host?.endsWith('.googlevideo.com'))) return;
  try {
    const url = new URL(process.env.HTTPS_PROXY);
    if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
    const port = url.port ? Number(url.port) : 80;
    if (!port) return;
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return { hostname: '127.0.0.1', port };
    if (url.hostname === '[::1]') return { hostname: '::1', port };
  } catch {
    // An absent or unsupported system proxy leaves the existing direct route in use.
  }
}

function connectYoutubeProxy(host, endpoint, signal) {
  const authority = host + ':443';
  return new Promise((resolve, reject) => {
    const connection = request({
      ...endpoint, method: 'CONNECT', path: authority, headers: { Host: authority },
      agent: false, signal, maxHeaderSize: 8192,
    });
    connection.setTimeout(10_000, () => connection.destroy(new Error('The local media proxy timed out.')));
    connection.once('error', reject);
    connection.once('connect', (response, tunnel, head) => {
      if (response.statusCode !== 200) {
        tunnel.destroy();
        reject(new Error('The local media proxy rejected the connection (HTTP ' + response.statusCode + ').'));
        return;
      }
      tunnel.setTimeout(0);
      if (head.length) tunnel.unshift(head);
      resolve(tunnel);
    });
    connection.end();
  });
}

export async function openYoutubeProxySocket(hostname, { signal } = {}) {
  const host = parseMediaHost(hostname);
  const endpoint = youtubeProxyEndpoint(host);
  if (!endpoint) return;
  await resolvePublicMediaHost(host);
  return connectYoutubeProxy(host, endpoint, signal);
}

export async function openPublicMediaProxy({ youtube = false, idleTimeoutMs = IDLE_TIMEOUT_MS } = {}) {
  const sockets = new Set();
  const reportedTargets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  const server = createServer({ maxHeaderSize: 8192 }, (_request, response) => {
    response.writeHead(403, { Connection: 'close', 'Content-Length': '0' });
    response.end();
  });
  server.on('connection', socket => {
    track(socket);
    socket.setTimeout(idleTimeoutMs, () => socket.destroy());
    socket.on('error', () => socket.destroy());
  });
  server.on('connect', async (request, client, head) => {
    const target = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([0-9]{1,5})$/i.exec(request.url);
    if (!target) return rejectTunnel(client, '400 Bad Request');
    const [, authority, portText] = target;
    const port = Number(portText);
    if (!isPublicMediaPort(port)) {
      reportRejectedPort(authority, port, reportedTargets);
      return rejectTunnel(client, '400 Bad Request');
    }
    let addresses;
    try {
      addresses = await resolvePublicMediaHost(authority);
    } catch {
      return rejectTunnel(client, '403 Forbidden');
    }
    if (client.destroyed) return;

    const host = parseMediaHost(authority);
    const endpoint = youtube && port === HTTPS_PORT && youtubeProxyEndpoint(host);
    let upstream;
    if (endpoint) {
      const controller = new AbortController();
      const abort = () => controller.abort();
      client.once('close', abort);
      try {
        upstream = await connectYoutubeProxy(host, endpoint, controller.signal);
      } catch {
        return rejectTunnel(client, '502 Bad Gateway');
      } finally {
        client.off('close', abort);
      }
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
    }
    const alreadyConnected = Boolean(upstream);
    // Let the upstream socket drive the tunnel deadline so the client receives
    // an HTTP error if establishment stalls.
    client.setTimeout(0);
    upstream ??= createConnection({ port, host: addresses[0].address, family: addresses[0].family });
    track(upstream);
    upstream.setTimeout(idleTimeoutMs, () => upstream.destroy(new Error('Upstream media connection timed out.')));
    client.once('close', () => upstream.destroy());
    let established = false;
    let finished = false;
    function forward() {
      established = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    }
    function finishClient() {
      if (finished || client.destroyed) return;
      finished = true;
      if (established) client.destroy();
      else {
        client.setTimeout(idleTimeoutMs);
        rejectTunnel(client, '502 Bad Gateway');
      }
    }
    upstream.once('error', finishClient);
    upstream.once('close', finishClient);
    if (alreadyConnected) forward();
    else upstream.once('connect', forward);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  let closing;
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      closing ??= new Promise(resolve => {
        server.close(resolve);
        for (const socket of sockets) socket.destroy();
      });
      return closing;
    },
  };
}
