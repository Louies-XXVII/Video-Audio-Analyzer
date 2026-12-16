import { randomUUID } from 'node:crypto';
import { monitorStatusPath } from './monitor-status.mjs';
import { writePrivateFile, authorizationHost } from './site-authorization.mjs';

export function isVideoAuthorizationStatus(status) {
  return status === 'auth_required' || status === 'auth_expired' || status === 'authentication_required';
}

export function requiresVideoLogin(message) {
  return /\b(?:authentication (?:is )?required|login_required|session (?:has )?expired|(?:sign|log)[ -]?in|(?:signed|logged) in|age[ -]restricted|HTTP(?: Error)? 401)\b|pass.{0,40}--cookies/i.test(message) ||
    /\b(?:confirm|verify|prove)\b.{0,40}\b(?:not (?:a )?(?:bot|robot)|(?:a )?human)\b|\b(?:human verification|captcha)(?: is)? required\b|\b(?:complete|pass|requires?) (?:a |the )?(?:human verification|captcha)\b/i.test(message) ||
    /(?:请(?:先|重新)?|需要(?:先)?|必须(?:先)?|尚未|未)登[录陆]|登[录陆]后(?:观看|播放|获取|继续|查看)|(?:会话|登录状态)(?:已)?(?:过期|失效)|(?:请(?:先)?|需要|必须)(?:完成)?(?:人机|真人)(?:身份)?验证|(?:确认|验证).{0,16}(?:不是|并非)机器人/.test(message);
}

export function createVideoAuthorizationAlerts(statusFile = process.env.VIDEO_ANALYSIS_MONITOR_STATUS) {
  const status = monitorStatusPath(statusFile);
  if (!status) return () => {};
  const target = status.replace(/\.json$/i, '.auth.json');
  const entries = new Map();
  const lifetime = 300_000;
  let writing = false;
  async function publish() {
    if (writing) return;
    const updatedAt = Date.now();
    for (const [url, item] of entries) if (item.expires <= updatedAt) entries.delete(url);
    if (!entries.size) return;
    writing = true;
    try {
      const requests = [...entries.values()].map(({ id, url, host }) => ({ id, url, host }));
      await writePrivateFile(target, JSON.stringify({ pid: process.pid, updatedAt, requests }));
    } catch {
      // A local monitor write failure must not affect the MCP reply.
    } finally {
      writing = false;
    }
  }
  setInterval(publish, 750).unref();
  return (url, canonical = url) => {
    try {
      authorizationHost(url);
      const host = authorizationHost(canonical);
      if (entries.size >= 16 && !entries.has(url)) entries.delete(entries.keys().next().value);
      const present = entries.get(url);
      entries.set(url, { id: present?.id ?? randomUUID(), url, host, expires: Date.now() + lifetime });
      void publish();
    } catch {
      // URLs which cannot be used for local authorization need no prompt.
    }
  };
}
