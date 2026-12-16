/**
 * Spec §2.2: `frames` is the documented control, but a zero (or negative)
 * budget means the same thing as 'none' and must not error -- an agent
 * reasoning about budgets may reach for the number before the enum.
 * An explicit mode always wins, so `frames:'even', maxFrames:0` stays
 * 'even' and is caught later by the range validation rather than silently
 * becoming a transcript-only call.
 */
export function resolveFrameMode(frames, maxFrames) {
    if (frames !== undefined)
        return frames;
    if (maxFrames !== undefined && maxFrames <= 0)
        return 'none';
    return 'key';
}
