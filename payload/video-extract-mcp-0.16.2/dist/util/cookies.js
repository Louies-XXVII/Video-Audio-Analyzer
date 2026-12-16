import { copyFileSync, accessSync, constants, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
/** A configured-but-unusable credential. Deliberately fatal -- see below. */
export class CookieConfigError extends Error {
}
/** Browsers the installed yt-dlp accepts (`--cookies-from-browser BROWSER`). */
const BROWSERS = new Set([
    'brave', 'chrome', 'chromium', 'edge', 'firefox', 'opera', 'safari', 'vivaldi', 'whale',
]);
/**
 * Resolves the configured cookie source, or throws CookieConfigError.
 *
 * Throwing rather than degrading is deliberate, and is the one place this
 * module departs from the project's usual "degrade visibly and continue".
 * A warning would have nowhere to go on the resolve path (ResolveItemResult
 * carries no warnings channel), so an unreadable jar would silently produce
 * UNAUTHENTICATED results -- the caller asked for a signed-in fetch and would
 * get an anonymous one, with public videos succeeding and private ones
 * failing as `auth_required`, pointing at the wrong cause entirely. A typo in
 * a path is worth failing loudly for; it is a broken setup, not a degradation.
 */
export function cookieSourceFromEnv(env = process.env) {
    const file = env['VIDEO_EXTRACT_COOKIES_FILE']?.trim();
    const browser = env['VIDEO_EXTRACT_COOKIES_FROM_BROWSER']?.trim();
    // Explicit beats implicit when both are set: a file is a deliberate export,
    // a browser name is a standing default. Silently honouring both would let
    // yt-dlp merge two jars, which is not what either setting asks for.
    if (file) {
        try {
            accessSync(file, constants.R_OK);
        }
        catch {
            throw new CookieConfigError(`VIDEO_EXTRACT_COOKIES_FILE is set to "${file}", which does not exist or cannot be read. `
                + 'Fix the path, or unset the variable to fetch anonymously.');
        }
        if (!statSync(file).isFile()) {
            throw new CookieConfigError(`VIDEO_EXTRACT_COOKIES_FILE is set to "${file}", which is not a file.`);
        }
        return { kind: 'file', path: file };
    }
    if (browser) {
        if (browser.toLowerCase() === 'auto')
            return { kind: 'auto' };
        // Spec is BROWSER[+KEYRING][:PROFILE][::CONTAINER]; only the leading name
        // is ours to check. Caught here so a typo reports itself rather than
        // arriving as a yt-dlp usage error buried in stderr.
        const name = browser.split(/[+:]/)[0].toLowerCase();
        if (!BROWSERS.has(name)) {
            throw new CookieConfigError(`VIDEO_EXTRACT_COOKIES_FROM_BROWSER is set to "${browser}", whose browser name "${name}" is not one `
                + `yt-dlp supports (${[...BROWSERS].join(', ')}).`);
        }
        return { kind: 'browser', spec: browser };
    }
    return { kind: 'none' };
}
/**
 * Where each supported browser keeps the profile data yt-dlp reads.
 *
 * Detection is on the DATA directory, not on the installed application: a
 * browser that exists but has never been run has no cookie store, and
 * choosing it would turn "retry with cookies" into a confusing yt-dlp error.
 *
 * Firefox is first on purpose. Its cookie store is plain SQLite, so reading
 * it prompts for nothing; every Chrome-family browser encrypts cookies
 * against the OS keyring and triggers a Keychain (macOS) or keyring (Linux)
 * prompt the first time. Safari is last: its store is readable but sits
 * under macOS privacy protection, so it can fail for a background process
 * in ways the others do not.
 */
const BROWSER_DATA = {
    firefox: {
        darwin: 'Library/Application Support/Firefox/Profiles',
        linux: '.mozilla/firefox',
        win32: 'AppData/Roaming/Mozilla/Firefox/Profiles',
    },
    chrome: {
        darwin: 'Library/Application Support/Google/Chrome',
        linux: '.config/google-chrome',
        win32: 'AppData/Local/Google/Chrome/User Data',
    },
    brave: {
        darwin: 'Library/Application Support/BraveSoftware/Brave-Browser',
        linux: '.config/BraveSoftware/Brave-Browser',
        win32: 'AppData/Local/BraveSoftware/Brave-Browser/User Data',
    },
    edge: {
        darwin: 'Library/Application Support/Microsoft Edge',
        linux: '.config/microsoft-edge',
        win32: 'AppData/Local/Microsoft/Edge/User Data',
    },
    chromium: {
        darwin: 'Library/Application Support/Chromium',
        linux: '.config/chromium',
        win32: 'AppData/Local/Chromium/User Data',
    },
    vivaldi: {
        darwin: 'Library/Application Support/Vivaldi',
        linux: '.config/vivaldi',
        win32: 'AppData/Local/Vivaldi/User Data',
    },
    safari: { darwin: 'Library/Cookies' },
};
/**
 * The browser `auto` will borrow cookies from, or null if none is present.
 * `home`/`platform` are injectable so this is testable without depending on
 * whatever the machine running the tests happens to have installed.
 */
export function detectBrowser(home = process.env['HOME'] ?? process.env['USERPROFILE'] ?? '', platform = process.platform, exists = (p) => { try {
    accessSync(p, constants.R_OK);
    return true;
}
catch {
    return false;
} }) {
    if (!home)
        return null;
    for (const [name, paths] of Object.entries(BROWSER_DATA)) {
        const rel = paths[platform];
        if (rel && exists(join(home, rel)))
            return name;
    }
    return null;
}
/**
 * Turns a source into yt-dlp arguments.
 *
 * For a file this copies the jar to a private temp directory and passes the
 * COPY, because `--cookies FILE` does not only read it -- yt-dlp rewrites that
 * file on exit, merging in whatever cookies the session picked up (verified
 * directly: a hand-written jar came back with a yt-dlp banner and fresh
 * youtube.com entries appended). Handing it the user's own file would mean
 * this tool silently rewriting a credential it was only lent. The copy also
 * keeps the jar out of `destinationPath`, which for a URL source is the
 * caller's own output directory -- a credential must never be written there.
 *
 * The cost is that refreshed cookies are discarded rather than written back,
 * so a rotating session ages out of the file on the user's own schedule
 * rather than ours. That is the safer direction: we never touch their file.
 */
export function prepareCookies(source) {
    // 'auto' contributes nothing to a first attempt -- that is what makes it
    // lazy. The retry path asks for a browser separately (retryBrowserFor).
    if (source.kind === 'none' || source.kind === 'auto')
        return { args: [], dispose: () => { } };
    if (source.kind === 'browser') {
        return { args: ['--cookies-from-browser', source.spec], dispose: () => { } };
    }
    // 0o700 dir: the copy is a credential for however long it lives.
    const dir = mkdtempSync(join(tmpdir(), 'vem-cookies-'));
    const copy = join(dir, 'cookies.txt');
    copyFileSync(source.path, copy);
    return {
        args: ['--cookies', copy],
        dispose: () => { try {
            rmSync(dir, { recursive: true, force: true });
        }
        catch { /* best-effort */ } },
    };
}
