import { isVideoAuthorizationStatus } from './video-authorization-alerts.mjs';

const MAX_RECORDS = 16;
const SUCCESS_TTL = 60 * 60_000;
const ERROR_TTL = 3 * 60_000;
const MEDIA_BLOCKS = new Set(['rate_limited', 'unsupported', 'not_found']);

export function createClipStore() {
  const entries = new Map();

  function prune() {
    for (const [key, item] of entries) {
      if (item.expires <= Date.now()) entries.delete(key);
    }
  }

  function keyFor(canonical, spec) {
    return JSON.stringify([canonical, spec.startSeconds, spec.endSeconds, spec.frames, spec.transcript, spec.maxHeight]);
  }

  return {
    find(canonical, spec, authorizationVersion, admitResponse = () => true) {
      prune();
      const current = item => item.authorizationVersion === authorizationVersion &&
        (item.blocked || (item.spec.deliveryKey === spec.deliveryKey &&
          (!item.response || item.response.isError || admitResponse(item.response))));
      const exact = entries.get(keyFor(canonical, spec));
      if (exact && current(exact)) return exact;
      return [...entries.values()].find(item =>
        item.canonical === canonical && item.blocked &&
        item.spec.startSeconds === spec.startSeconds && item.spec.endSeconds === spec.endSeconds &&
        (isVideoAuthorizationStatus(item.errorStatus) || item.spec.maxHeight === spec.maxHeight) && current(item));
    },

    track(canonical, spec, work, authorizationVersion) {
      prune();
      if (entries.size >= MAX_RECORDS) {
        const firstCompleted = [...entries].find(([, item]) => item.response)?.[0];
        if (firstCompleted !== undefined) entries.delete(firstCompleted);
      }

      const entry = { canonical, spec, authorizationVersion, expires: Infinity };
      entries.set(keyFor(canonical, spec), entry);
      entry.work = work.then(response => {
        entry.response = response;
        if (response.isError) {
          const status = JSON.parse(response.content[0].text).status;
          entry.errorStatus = status;
          entry.blocked = isVideoAuthorizationStatus(status) || MEDIA_BLOCKS.has(status);
        }
        entry.expires = Date.now() + (response.isError ? ERROR_TTL : SUCCESS_TTL);
        return response;
      });
      return entry.work;
    },

    completed(canonical, deliveryKey, admitResponse = () => true, authorizationVersion) {
      prune();
      return [...entries.values()].filter(item => item.canonical === canonical &&
        item.authorizationVersion === authorizationVersion && item.spec.transcript === true &&
        item.spec.deliveryKey === deliveryKey && item.response && !item.response.isError && admitResponse(item.response));
    },

    progress(canonical, authorizationVersion) {
      prune();
      return [...entries.values()].filter(item => item.canonical === canonical &&
        item.authorizationVersion === authorizationVersion).map(({ spec, response }) => ({
        startSeconds: spec.startSeconds, endSeconds: spec.endSeconds,
        requestedFrames: spec.frames, requestedTranscript: spec.transcript,
        ...(spec.maxHeight !== undefined && { requestedMaxHeight: spec.maxHeight }),
        status: !response ? 'in_progress' : response.isError ? 'failed' : 'completed',
        ...(response ? { framesReturned: response.content.filter(block => block.type === 'image').length } : {}),
      })).sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
    },
  };
}
