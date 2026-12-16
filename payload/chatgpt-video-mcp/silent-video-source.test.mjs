import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dns from 'node:dns/promises';
import { copyFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const ytDlp = 'silent-fixture-yt-dlp.exe';
const sourceUrl = 'https://www.bilibili.com/video/BV1test23456';

test('fragmented video-only media with no listed height downloads and validates the actual tracks', {
  skip: process.platform !== 'win32',
}, async t => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'silent-video-source-'));
  const input = join(root, 'fixture.mp4');
  const original = childProcess.execFile;
  const execute = promisify(original);
  const requests = [];
  let trackProbes = 0;
  await execute(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=8:duration=3',
    '-an', '-c:v', 'libx264', input], { windowsHide: true, env: cleanEnv(), timeout: 10_000 });

  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  const fixture = () => assert.fail('Use the promisified extractor');
  Object.defineProperty(fixture, promisify.custom, { value: async (file, args, options) => {
    if (file !== ytDlp) {
      const fields = args[args.indexOf('-show_entries') + 1];
      if (fields?.includes('codec_type,codec_name,duration,height') && fields.includes('attached_pic')) trackProbes++;
      return execute(file, args, options);
    }
    assert.equal(args.at(-1), sourceUrl);
    if (args.includes('--dump-single-json')) {
      return { stdout: JSON.stringify({ title: 'Silent fragmented fixture', duration: 3, formats: [{
        format_id: 'silent-dash', protocol: 'http_dash_segments', ext: 'mp4', vcodec: 'avc1', acodec: 'none',
        url: 'https://media.example.com/fragmented.mp4', fragments: [{ path: 'fragment-1' }],
      }] }), stderr: '' };
    }
    const selector = args[args.indexOf('-f') + 1];
    assert.ok(selector.includes('/best*[format_id=silent-dash]'), selector);
    requests.push(args.includes('--download-sections') ? 'clip' : 'whole');
    await copyFile(input, args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4'));
    return { stdout: '', stderr: '' };
  } });
  childProcess.execFile = fixture;
  syncBuiltinESMExports();
  t.after(async () => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    t.mock.restoreAll();
    const directory = await realpath(root);
    if (dirname(directory) === parent && basename(directory).startsWith('silent-video-source-')) {
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    }
  });

  const { registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
  const handlers = new Map();
  const { readMetadata } = registerInfoAndClipTools({
    registerTool: (name, _schema, handle) => handlers.set(name, handle),
  }, { ytDlp, resolveOneVideo: async () => ({ status: 'unsupported' }) });
  const info = await handlers.get('get_video_info')({ url: sourceUrl });
  assert.equal(info.isError, undefined, info.content[0].text);
  const payload = JSON.parse(info.content[0].text);
  assert.equal(payload.mediaType, 'video');
  assert.deepEqual(payload.availableResolutions, []);

  const metadata = await readMetadata(sourceUrl, 'bilibili', root);
  const { prepareFrameSource } = await import('./frame-sheet-source.mjs');
  const source = await prepareFrameSource({ ytDlp, url: sourceUrl, platform: 'bilibili', metadata, includeSpectrogram: true }, root);
  assert.equal(source.status, 'ok');
  assert.equal(source.hasAudio, false);
  assert.equal(source.sourceHeightUsed, 64);
  assert.equal(trackProbes, 1);

  const visualOnly = await prepareFrameSource({ ytDlp, url: sourceUrl, platform: 'bilibili', metadata, includeSpectrogram: false }, root);
  assert.equal(visualOnly.status, 'ok');
  assert.equal(visualOnly.hasAudio, undefined);
  assert.equal(trackProbes, 1);

  const { fetchLinkedRange } = await import('./linked-video.mjs');
  const clip = await fetchLinkedRange(metadata, root, 0, 3, { ytDlp, canonical: sourceUrl });
  assert.equal(clip.status, 'ok');
  assert.equal(clip.hasAudio, false);
  assert.deepEqual(requests, ['whole', 'whole', 'clip']);
});
