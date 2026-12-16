import { createServer } from 'node:http';
import { isFileBusy } from './json-file-update.mjs';
import { settingsBounds } from './video-frame-budget.mjs';

export function startVideoLocalControl(budgetStore, portText = process.env.VIDEO_CONTROL_PORT) {
  if (!portText || !/^\d+$/.test(portText) || Number(portText) > 65_535) return;
  const server = createServer({ requestTimeout: 5000, headersTimeout: 3000 }, async (request, response) => {
    const send = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    if (request.headers.host !== '127.0.0.1:' + server.address()?.port || request.headers.origin ||
        request.headers['sec-fetch-site']) return send(403, { error: 'local_client_required' });
    if (request.url !== '/config') return send(404, { error: 'not_found' });
    if (request.method === 'GET') return send(200, { config: budgetStore.get(), settingsBounds });
    if (request.method !== 'POST') return send(405, { error: 'method_not_allowed' });
    if (request.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
      return send(415, { error: 'json_required' });
    }
    const maxBytes = 8192;
    if (Number(request.headers['content-length']) > maxBytes) {
      response.setHeader('Connection', 'close');
      return send(413, { error: 'body_too_large' });
    }
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBytes) {
          response.setHeader('Connection', 'close');
          return send(413, { error: 'body_too_large' });
        }
        chunks.push(chunk);
      }
      const patch = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      send(200, { config: await budgetStore.updateAsync(patch), settingsBounds });
    } catch (error) {
      if (response.destroyed) return;
      if (error?.code === 'settings_lock_conflict') return send(409, { error: error.code });
      if (isFileBusy(error)) return send(409, { error: 'settings_busy' });
      if (error?.code === 'invalid_budget') return send(400, { error: error.code });
      send(400, { error: 'invalid_config' });
    }
  });
  server.on('error', () => { process.stderr.write('Video local configuration service could not listen.\n'); });
  server.listen(Number(portText), '127.0.0.1', () => server.unref());
  return server;
}
