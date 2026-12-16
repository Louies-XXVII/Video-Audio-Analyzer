import { existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../util/run.js';
export async function probe(file) {
    const { stdout, code } = await run('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'format=duration:stream=width,height,r_frame_rate',
        '-of', 'json', file,
    ]);
    if (code !== 0)
        throw new Error(`ffprobe failed for ${file}`);
    const j = JSON.parse(stdout);
    const s = j.streams?.[0] ?? {};
    const [num, den] = (s.r_frame_rate ?? '0/1').split('/').map(Number);
    return {
        duration: Number(j.format?.duration ?? 0),
        width: s.width ?? 0,
        height: s.height ?? 0,
        fps: den ? (num ?? 0) / den : 0,
    };
}
/**
 * The video half of normalize(): re-encode to a 720p-capped working copy.
 * Split out (spec §8 / Fix 2) so a caller that does not need the vision
 * path -- 'even'/'none' frame modes, which sample/skip the un-normalized
 * media directly -- never pays for this libx264 pass at all.
 */
export async function normalizeVideo(input, workDir) {
    const video = join(workDir, 'work.mp4');
    const v = await run('ffmpeg', [
        '-y', '-i', input,
        // force_divisible_by=2: aspect-preserving downscale of a portrait input
        // (1080x1920 -> 405x720) otherwise yields an ODD width, which libx264 +
        // yuv420p rejects outright ("Invalid argument") -- a guaranteed
        // first-contact failure on TikTok/Reels/Shorts-shaped sources.
        '-vf', "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        // Audio is KEPT. This file is what analyze_video delivers as videoPath,
        // and the tool tells callers to pass videoPath back in to look at another
        // moment -- with `-an` that second call silently had no audio and so no
        // transcript. The AAC pass costs little next to the libx264 one.
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', video,
    ]);
    if (v.code !== 0)
        throw new Error(`normalize(video) failed: ${v.stderr.slice(-400)}`);
    return { video };
}
/** Whether `input` carries at least one audio stream. Throws when ffprobe
 *  cannot read the file at all, so "unreadable" never passes for "silent". */
export async function hasAudioStream(input) {
    return (await probeAudioTimeline(input, true)).hasAudio;
}
async function probeAudioTimeline(input, inspectAudio = false) {
    const r = await run('ffprobe', [
        '-v', 'error', ...(inspectAudio ? ['-select_streams', 'a:0'] : []),
        '-show_entries', inspectAudio ? 'format=start_time,duration:stream=index' : 'format=start_time,duration',
        '-of', 'json', input,
    ]);
    if (r.code !== 0)
        throw new Error(`ffprobe could not read ${input}: ${r.stderr.slice(-300).trim()}`);
    const { format, streams } = JSON.parse(r.stdout);
    const origin = Number(format?.start_time);
    const duration = Number(format?.duration);
    return {
        hasAudio: Number.isInteger(streams?.[0]?.index),
        origin: Number.isSafeInteger(Math.round(origin * 1e6)) ? origin : 0,
        duration: Number.isSafeInteger(Math.round(duration * 1e6)) && duration > 0 ? duration : 0,
    };
}
export function audioTimelineLimit(track, reference = track) {
    // An independent companion file may report its absolute final PTS as its duration.
    if (reference !== track && reference.duration > 0)
        return reference.duration + 0.25;
    const trackDelay = Math.max(0, track.origin - reference.origin);
    return track.duration > 0 ? track.duration + Math.min(trackDelay, track.duration) + 0.25 : 0;
}
/**
 * The audio half of normalize(): extract a 16kHz mono wav. Split out (spec §8
 * / Fix 2) so a caller with transcript:false never pays for this pass.
 * `audio` is null when the input genuinely has no audio stream. Any other
 * failure throws: ffmpeg's exit status used to be ignored, so a decode
 * failure and a silent video both came back as a missing file, and the
 * caller could not say which had happened.
 */
export async function extractAudio(input, workDir, timelineReferencePath = input) {
    const track = await probeAudioTimeline(input, true);
    if (!track.hasAudio)
        return { audio: null };
    const reference = timelineReferencePath === input ? track : await probeAudioTimeline(timelineReferencePath);
    const audio = join(workDir, 'work.wav');
    rmSync(audio, { force: true });
    const durationLimit = audioTimelineLimit(track, reference);
    const filters = [
        `asetpts=PTS-(${reference.origin.toFixed(6)})/TB`,
        // Discard out-of-range packets before resampling can allocate silence for a corrupt PTS.
        ...(durationLimit ? [`atrim=end=${durationLimit.toFixed(6)}`] : []),
        // first_pts inserts missing leading samples and discards samples preceding media zero.
        'aresample=16000:async=1:first_pts=0',
    ];
    const r = await run('ffmpeg', ['-y', '-copyts', '-i', input, '-map', '0:a:0',
        '-af', filters.join(','), '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audio]);
    if (r.code !== 0 || !existsSync(audio)) {
        throw new Error(`audio extraction failed: ${r.stderr.slice(-300).trim() || `ffmpeg exited ${r.code}`}`);
    }
    return { audio };
}
/**
 * 720p working video + 16 kHz mono wav. Platform differences end here
 * (spec §8). Kept as a single call for existing/future callers that
 * genuinely want both; analyze.ts itself now calls normalizeVideo()/
 * extractAudio() independently so it only pays for what a given request
 * actually needs (Fix 2).
 */
export async function normalize(input, workDir) {
    const { video } = await normalizeVideo(input, workDir);
    const { audio } = await extractAudio(input, workDir);
    return { video, audio };
}
export async function trim(input, start, end, out) {
    const r = await run('ffmpeg', [
        '-y', '-ss', String(start), '-to', String(end), '-i', input,
        '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', out,
    ]);
    if (r.code !== 0)
        throw new Error(`trim failed: ${r.stderr.slice(-400)}`);
    return out;
}
async function captureFrame(video, timestamp, out, timing = false) {
    // Removed first so a file from an earlier call cannot pass for this one's.
    rmSync(out, { force: true });
    const r = await run('ffmpeg', [
        '-y', ...(timing ? ['-loglevel', 'info', '-copyts', '-start_at_zero'] : []),
        '-ss', String(timestamp), '-i', video,
        ...(timing ? ['-vf', 'showinfo', '-fps_mode', 'passthrough'] : []), '-frames:v', '1', '-q:v', '3', out,
    ]);
    if (r.code !== 0)
        throw new Error(`extractFrame failed at ${timestamp}: ${r.stderr.slice(-400)}`);
    // The exit code alone is not enough: Ubuntu 24.04's ffmpeg 6.1 exits 0 when
    // the seek lands past the last frame and simply writes nothing ("Output file
    // is empty, nothing was encoded"), where 8.x fails. Callers treat a returned
    // path as a real frame (getFrame's end-of-file retry, extractCandidates'
    // skip), so a missing file has to be a failure here.
    if (!existsSync(out) || statSync(out).size === 0) {
        throw new Error(`extractFrame produced no frame at ${timestamp}: ${r.stderr.slice(-400)}`);
    }
    return r.stderr;
}
export async function extractFrame(video, timestamp, out) {
    await captureFrame(video, timestamp, out);
    return out;
}
export async function extractFrameWithTimestamp(video, timestamp, out) {
    const log = await captureFrame(video, timestamp, out, true);
    const timeBase = /\[Parsed_showinfo_\d+[^\]]*\]\s+config in time_base:\s*(\d+)\/(\d+)/.exec(log);
    const firstFrame = /\[Parsed_showinfo_\d+[^\]]*\]\s+n:\s*0\s+pts:\s*(-?\d+)/.exec(log);
    if (!timeBase || !firstFrame || Number(timeBase[2]) <= 0)
        throw new Error('Missing presentation timestamp');
    const actual = Number(firstFrame[1]) * Number(timeBase[1]) / Number(timeBase[2]);
    if (!Number.isFinite(actual))
        throw new Error('Invalid presentation timestamp');
    return actual;
}
/**
 * Synthetic fixture: 1280x800 video with three colour segments (red->blue->green)
 * at hard cuts + silent audio track. Segment length defaults to 1/3 of `seconds`.
 *
 * Each segment carries a thin drawgrid overlay on top of its flat colour --
 * NOT decorative. A perfectly flat colour frame has zero-everywhere Laplacian
 * response (no edges anywhere), so src/vision/quality.ts's blur gate
 * (variance below BLUR_FLOOR=8 reads as blur/fade/dissolve) rejects every
 * single frame extracted from a flat-colour video, all the way down to 0
 * survivors -- verified directly: extractCandidates+filterCandidates on the
 * original flat-colour fixture returned 0/4 candidates for a 9s video, which
 * makes "a successful run produces a manifest with frames" (Task 14)
 * unsatisfiable no matter what the orchestrator does downstream. The grid
 * lines give every frame genuine edge content (confirmed: 4/4 candidates
 * survive with real quality scores) while staying cheap to encode (a
 * repeating line pattern is still highly compressible, ~100KB for 9s,
 * vs. tens of MB for full random noise) and leaving scene-cut timing/scoring
 * intact (boundaries still land within ~0.35s of each hard cut; verified
 * scdet scores ~0.197 at 9s and 6s, both comfortably clear of the detection
 * threshold and comfortably under the "suppress at threshold=50" test).
 */
export async function makeTestVideo(out, seconds = 6) {
    const per = Math.max(1, Math.floor(seconds / 3));
    const r = await run('ffmpeg', [
        '-y',
        '-f', 'lavfi', '-i', `color=c=red:s=1280x800:d=${per}`,
        '-f', 'lavfi', '-i', `color=c=blue:s=1280x800:d=${per}`,
        '-f', 'lavfi', '-i', `color=c=green:s=1280x800:d=${per}`,
        '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${per * 3}`,
        '-filter_complex',
        '[0:v]drawgrid=w=40:h=40:t=3:c=black@0.6[v0];' +
            '[1:v]drawgrid=w=40:h=40:t=3:c=white@0.6[v1];' +
            '[2:v]drawgrid=w=40:h=40:t=3:c=black@0.6[v2];' +
            '[v0][v1][v2]concat=n=3:v=1:a=0[v]',
        '-map', '[v]', '-map', '3:a', '-r', '25', '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', out,
    ]);
    if (r.code !== 0)
        throw new Error(`makeTestVideo failed: ${r.stderr.slice(-400)}`);
    return out;
}
