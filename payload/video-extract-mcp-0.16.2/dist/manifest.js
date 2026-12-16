import { SELECTOR_VERSION } from './vision/select.js';
export function buildManifest(p) {
    return {
        source: {
            url: p.url, platform: p.platform, title: p.title, duration: p.duration,
            resolvedBy: p.resolvedBy, status: p.status, ...(p.reason ? { reason: p.reason } : {}),
            ...(p.filePath ? { filePath: p.filePath } : {}),
            cookies: p.cookies ?? 'none',
        },
        transcript: p.transcript,
        frames: p.frames,
        processing: {
            selectedFrames: p.frames.length,
            candidateFrames: p.candidateCount,
            peakRssMb: p.peakRssMb,
            selectorVersion: SELECTOR_VERSION,
            frameMode: p.frameMode,
            warnings: p.warnings ?? [],
        },
    };
}
