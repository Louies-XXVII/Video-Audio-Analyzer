import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

export function monitorStatusPath(requested = process.env.VIDEO_ANALYSIS_MONITOR_STATUS) {
  if (!requested || relative(resolve(tmpdir()), dirname(resolve(requested))) ||
      !/^video-analysis-monitor(?:-[a-f0-9]{32})?\.json$/i.test(basename(requested))) return;
  return resolve(requested);
}

export function publishMonitorStatus(getJobs, getHttpPort = () => 0) {
  const requested = monitorStatusPath();
  if (!requested) return;
  const pending = join(dirname(requested), basename(requested) + '.' + process.pid + '.tmp');
  const publish = () => {
    try {
      const snapshot = { pid: process.pid, updatedAt: Date.now(), jobs: getJobs(),
        cacheDirectory: process.env.VIDEO_ANALYSIS_CACHE_DIR ?? '', httpPort: getHttpPort() };
      writeFileSync(pending, JSON.stringify(snapshot), 'utf8');
      renameSync(pending, requested);
    } catch {
      try { rmSync(pending, { force: true }); } catch {}
    }
  };
  publish();
  setInterval(publish, 750).unref();
}
