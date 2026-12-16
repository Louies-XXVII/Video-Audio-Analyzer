import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export const CONFIRM_OVER_SECONDS = 3600;
const PENDING_MS = 15 * 60_000;
const APPROVED_MS = 24 * 60 * 60_000;
const LIMIT = 64;
const pending = new Map();
const decisions = new Map();
let listener;

function remember(store, key, value) {
  for (const [id, item] of store) {
    if (item.expires <= Date.now()) store.delete(id);
  }
  if (store.size >= LIMIT && !store.has(key)) store.delete(store.keys().next().value);
  store.set(key, value);
}

function escapeHtml(text) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(text).replace(/[&<>"']/g, char => entities[char]);
}

function page(res, status, title, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=UTF-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>${title}</title><style>body{font:16px system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1.25rem;line-height:1.6}
    .url{overflow-wrap:anywhere}button{font:inherit;padding:.5rem 1rem;margin:1rem .75rem 0 0}</style>
    <main><h1>${title}</h1>${html}</main></html>`);
}

function serveApproval(req, res) {
  const address = listener.server.address();
  const host = `127.0.0.1:${address.port}`;
  if (req.headers.host !== host) return page(res, 403, '链接无效', '<p>请使用插件给出的本机链接。</p>');
  const route = /^\/confirm\/([A-Za-z0-9_-]{32})(?:\/(approve|decline))?$/.exec(req.url ?? '');
  const item = route && pending.get(route[1]);
  if (!item || item.expires <= Date.now()) {
    return page(res, 404, '确认链接已过期', '<p>请回到对话，再发起一次分析。</p>');
  }

  if (req.method === 'GET' && !route[2]) {
    const minutes = Math.floor(item.duration / 60);
    const seconds = Math.floor(item.duration % 60);
    return page(res, 200, '确认分析长视频', `
      <p><strong>${escapeHtml(item.title)}</strong></p>
      <p>${minutes} 分 ${seconds} 秒</p>
      <p class="url">${escapeHtml(item.canonical)}</p>
      <p>同意后，「视频分析」可以在 24 小时内分析这条视频的片段。</p>
      <form method="post">
        <button type="submit" formaction="/confirm/${route[1]}/approve">同意分析</button>
        <button type="submit" formaction="/confirm/${route[1]}/decline">暂不分析</button>
      </form>`);
  }

  if (req.method !== 'POST' || !route[2] || req.headers.origin !== `http://${host}`) {
    return page(res, 403, '确认失败', '<p>请在确认页面点击按钮。</p>');
  }
  pending.delete(route[1]);
  const approved = route[2] === 'approve';
  remember(decisions, item.canonical, { approved, expires: Date.now() + (approved ? APPROVED_MS : PENDING_MS) });
  return approved
    ? page(res, 200, '已同意分析', '<p>请返回 ChatGPT，继续刚才的请求。</p>')
    : page(res, 200, '已取消分析', '<p>插件将跳过这条视频。</p>');
}

function startListener() {
  if (!listener) {
    const server = createServer(serveApproval);
    const ready = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    listener = { server, ready };
    ready.catch(() => { listener = undefined; });
    server.unref();
  }
  return listener.ready;
}

export async function longVideoApproval({ canonical }, duration, title) {
  if (duration <= CONFIRM_OVER_SECONDS) return null;
  const decision = decisions.get(canonical);
  if (decision?.expires > Date.now()) {
    return decision.approved ? null : { status: 'confirmation_declined', message: '用户已选择暂不分析这条视频。' };
  }
  const port = await startListener();
  let token = [...pending.entries()].find(([, item]) => item.canonical === canonical && item.expires > Date.now())?.[0];
  if (!token) {
    token = randomBytes(24).toString('base64url');
    remember(pending, token, { canonical, title: String(title || '公开视频').slice(0, 250), duration,
      expires: Date.now() + PENDING_MS });
  }
  return {
    status: 'confirmation_required',
    title,
    durationSeconds: duration,
    approvalUrl: `http://127.0.0.1:${port}/confirm/${token}`,
    message: '视频超过 60 分钟。请将确认链接显示给用户，让用户在运行插件的电脑浏览器里确认。用户确认并要求继续后，重新执行原请求。',
  };
}
