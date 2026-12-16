import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('./chatgpt-video-mcp/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const [option, value, ...extra] = process.argv.slice(2);
const client = new Client({ name: 'Video MCP self-test', version: '1.1.0' });

try {
  if (extra.length || (option && (option !== '--http' || !value))) {
    throw new Error('Usage: node Test-InstalledMCP.mjs [--http http://127.0.0.1:8788/mcp]');
  }
  let transport;
  if (option === '--http') {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
        url.username || url.password || url.pathname !== '/mcp' || url.search || url.hash) {
      throw new Error('The self-test expects a local loopback MCP endpoint.');
    }
    transport = new StreamableHTTPClientTransport(url);
  } else {
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./Start-VideoMCP.mjs', import.meta.url))],
      env: process.env, stderr: 'pipe',
    });
    transport.stderr?.resume();
  }
  await client.connect(transport, { timeout: 15_000 });
  const { tools } = await client.listTools({}, { timeout: 15_000 });
  const names = new Set(tools.map(tool => tool.name));
  for (const name of ['get_video_info', 'start_video_frames', 'get_video_frame_page', 'list_local_videos',
    'get_video_ocr_range', 'get_video_frame_transcript', 'get_video_audio_spectrogram', 'transcribe_audio_notes',
    'cancel_local_video_frames']) {
    assert.ok(names.has(name), 'Missing tool ' + name);
  }
  const local = await client.callTool({ name: 'list_local_videos', arguments: {} }, undefined, { timeout: 15_000 });
  assert.equal(Boolean(local.isError), false, 'Local media registry could not be read.');
  const payload = JSON.parse(local.content.find(item => item.type === 'text').text);
  assert.ok(Array.isArray(payload.videos), 'Local media registry returned an unexpected shape.');
  process.stdout.write(JSON.stringify({ ok: true, transport: option ? 'http' : 'stdio',
    serverVersion: client.getServerVersion()?.version, toolCount: names.size, localVideoCount: payload.videos.length }) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}

