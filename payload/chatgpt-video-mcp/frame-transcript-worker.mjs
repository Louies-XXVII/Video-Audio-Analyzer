import { analyzeOneVideo } from '../video-extract-mcp-0.16.2/dist/agent/analyzeTool.js';

process.once('message', async ({ item, directory }) => {
  let response;
  try {
    response = await analyzeOneVideo(item, directory, undefined, false);
  } catch {
    response = { status: 'extractor_failed' };
  }
  if (process.connected) process.send(response, () => { if (process.connected) process.disconnect(); });
});
