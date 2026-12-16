import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { run } from '../util/run.js';
import { resolveModelsDir } from '../util/models.js';
export async function transcribeAudio(wav, opts = {}) {
    const here = dirname(fileURLToPath(import.meta.url));
    // Compiled-output only -- see the same note in src/vision/embed.ts. Under
    // tsx the sibling is asrWorker.ts and this misses, which surfaces as an
    // "asr failed" warning rather than an error.
    const worker = join(here, 'asrWorker.js');
    const engine = opts.engine ?? 'whisper';
    const modelsDir = opts.modelsDir ?? resolveModelsDir();
    // preferredLanguage is an optional 4th positional CLI arg -- appended only
    // when supplied, never as a literal "undefined" string, since run() joins
    // args as-is into the child's argv.
    const args = [worker, wav, engine, modelsDir];
    if (opts.preferredLanguage)
        args.push(opts.preferredLanguage);
    if (opts.speechActivity)
        args.push('--speech-activity');
    // Separate process so model memory is fully released on exit (spec §4).
    // label: final whole-branch review, Minor finding 5 -- reports 'asrWorker'
    // via /status instead of the node binary path (`run()`'s own `cmd` here
    // is process.execPath, the interpreter, not a name that identifies which
    // worker is running).
    const r = await run(process.execPath, args, { timeoutMs: 30 * 60_000, label: 'asrWorker' });
    if (r.code !== 0)
        throw new Error(`ASR worker failed: ${r.stderr.slice(-400)}`);
    return JSON.parse(r.stdout);
}
