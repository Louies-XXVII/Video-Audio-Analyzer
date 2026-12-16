import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const RESOURCE_URI = 'ui://video-analysis/confirm-long-video-v1.html';
const CONFIRM_OVER_SECONDS = 3600;
const MAX_ENTRIES = 64;
const APPROVAL_MS = 24 * 60 * 60_000;
const PENDING_MS = 15 * 60_000;
const stringResult = (status, message) => ({ content: [{ type: 'text', text: JSON.stringify({ status, message }) }] });

function remember(map, key, value) {
  for (const [id, item] of map) {
    if (item.expires <= Date.now()) map.delete(id);
  }
  if (map.size >= MAX_ENTRIES && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, value);
}

function getSession(extra) {
  const session = extra?._meta?.['openai/session'];
  return typeof session === 'string' && session && session.length <= 256 ? session : '';
}

export const approvalCardMeta = {
  ui: { resourceUri: RESOURCE_URI },
  'openai/outputTemplate': RESOURCE_URI,
};

export function registerApprovalCard(server, z, isBusy) {
  const pending = new Map();
  const granted = new Map();

  server.registerResource('long-video-confirmation-card', RESOURCE_URI, {},
    async () => ({
      contents: [{
        uri: RESOURCE_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: await readFile(new URL('./approval-card.html', import.meta.url), 'utf8'),
        _meta: { ui: { prefersBorder: true }, 'openai/widgetPrefersBorder': true,
          'openai/widgetDescription': 'An in-conversation approval card. The user decides whether the plug-in may analyze the selected long video.' },
      }],
    }));

  server.registerTool('decide_long_video', {
    description: 'Handle a decision made on the long-video confirmation card.',
    inputSchema: { token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), approve: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { visibility: ['app'] }, 'openai/visibility': 'private', 'openai/widgetAccessible': true },
  }, async ({ token, approve }, extra) => {
    const item = pending.get(token);
    const session = getSession(extra);
    if (!item || item.expires <= Date.now() || (item.session && session !== item.session)) {
      return stringResult('confirmation_expired', '请在当前对话重新发起这一视频分析。');
    }
    if (approve && isBusy()) return stringResult('busy', '另一项提取正在运行，请稍后重试。');

    pending.delete(token);
    if (!approve) return stringResult('confirmation_declined', '你已取消，这次分析没有启动。');
    if (item.session && session === item.session) {
      remember(granted, item.key, { expires: Date.now() + APPROVAL_MS });
    }
    return item.run();
  });

  return function requestApproval({ canonical, duration, title, operation, run }, extra) {
    if (duration <= CONFIRM_OVER_SECONDS) return null;
    const session = getSession(extra);
    const key = JSON.stringify([session, canonical]);
    if (session && granted.get(key)?.expires > Date.now()) return null;
    const token = randomBytes(32).toString('base64url');
    remember(pending, token, { session, key, run, expires: Date.now() + PENDING_MS });
    const display = { status: 'confirmation_required', title: String(title || '公开视频').slice(0, 250),
      durationSeconds: duration, operation };
    return {
      ...stringResult(display.status, '这条视频超过 60 分钟。请等待用户在会话内的确认卡勾选并提交。'),
      structuredContent: display,
      _meta: { longVideoApprovalToken: token },
    };
  };
}
