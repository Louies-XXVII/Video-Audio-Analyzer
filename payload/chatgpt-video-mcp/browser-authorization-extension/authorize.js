void (async () => {
  const extension = globalThis.browser ?? globalThis.chrome;
  const site = document.getElementById('site');
  const status = document.getElementById('status');
  const grant = document.getElementById('grant');
  const fragment = /^#([1-9]\d{0,4}):([a-f0-9]{48})$/.exec(location.hash);
  if (!fragment || Number(fragment[1]) > 65535) {
    status.textContent = '请在监视器里点击「保存授权」，开始一次新的请求。';
    return;
  }
  const [, port, ticket] = fragment;
  history.replaceState(null, '', location.pathname);

  const userAgent = navigator.userAgent;
  const browser = userAgent.includes('Edg/') ? 'edge' : userAgent.includes('Firefox/') ? 'firefox' : 'chrome';
  const endpoint = 'http://127.0.0.1:' + port + '/video-analysis-browser-authorization/api';
  async function request(action, extra = {}) {
    const reply = await fetch(endpoint, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ticket, browser, ...extra }),
    });
    const body = await reply.json();
    return reply.ok ? body : { ok: false, code: body?.code };
  }
  const reportFailure = code => request('fail', { code }).catch(() => {});

  async function closeAuthorizationTab() {
    window.close();
    if (window.closed) return;
    try {
      const tab = await extension.tabs.getCurrent();
      if (!window.closed && Number.isInteger(tab?.id)) await extension.tabs.remove(tab.id);
    } catch {
      status.textContent = '已保存。可以关闭此标签页并返回监视器。';
    }
  }

  async function inspect() {
    const reply = await request('inspect');
    if (reply?.ok !== true || typeof reply.url !== 'string') return;
    const target = new URL(reply.url);
    const httpsPort = Number(target.port || 443);
    if (target.protocol !== 'https:' || target.hostname !== reply.host ||
        target.username || target.password || (httpsPort !== 443 && (httpsPort < 1024 || httpsPort > 65535))) return;
    target.search = '';
    target.hash = '';
    return target;
  }

  function exportCookie(cookie, target) {
    if (typeof cookie.domain !== 'string' || typeof cookie.name !== 'string' ||
        typeof cookie.value !== 'string' || typeof cookie.path !== 'string' || !cookie.path.startsWith('/') ||
        cookie.partitionKey != null || cookie.partitionKeyOpaque || cookie.firstPartyDomain) return;
    const domain = cookie.domain.replace(/^\./, '').toLowerCase();
    if (target.hostname !== domain &&
        (cookie.hostOnly !== false || !target.hostname.endsWith('.' + domain))) return;
    if (target.pathname !== cookie.path &&
        !target.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : cookie.path + '/')) return;
    const expires = Number.isFinite(cookie.expirationDate) ? cookie.expirationDate : 0;
    if (expires && expires <= Date.now() / 1000) return;
    return {
      domain: cookie.hostOnly === false ? '.' + domain : domain,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path,
      httpOnly: cookie.httpOnly === true,
      secure: cookie.secure === true,
      expires,
    };
  }

  try {
    const target = await inspect();
    if (!target) {
      status.textContent = '保存请求已失效。请回到监视器重新点击「保存授权」。';
      return;
    }
    site.textContent = target.host;
    // Host permissions use the hostname. The cookie query uses the exact inspected URL.
    const permission = { origins: ['https://' + target.hostname + '/*'] };

    async function save() {
      status.textContent = '正在保存此网站的授权。';
      // A permission dialog can outlive the monitor request. Recheck before reading.
      const current = await inspect();
      if (current?.href !== target.href) {
        status.textContent = '保存请求已失效。请回到监视器重新点击「保存授权」。';
        return;
      }

      const records = await extension.cookies.getAll({ url: target.href });
      const cookies = records.map(cookie => exportCookie(cookie, target)).filter(Boolean);
      if (!cookies.length) {
        status.textContent = '此浏览器没有找到该网站可保存的 Cookie。请确认在当前浏览器登录后，再回监视器重试。';
        await reportFailure('authorization_no_cookies');
        return;
      }
      const reply = await request('save', { cookies });
      if (reply?.ok === true) {
        status.textContent = '已保存。可以返回监视器。';
        setTimeout(closeAuthorizationTab, 800);
      } else {
        status.textContent = '授权未保存。请回到监视器查看提示或重新发起保存。';
      }
    }

    if (await extension.permissions.contains(permission)) {
      await save();
      return;
    }

    status.textContent = '浏览器将请求访问该主机的 HTTPS 页面，包含此主机的其他端口。确认后只保存与本次请求地址匹配的 Cookie。';
    grant.hidden = false;
    grant.addEventListener('click', async () => {
      grant.hidden = true;
      try {
        if (await extension.permissions.request(permission)) await save();
        else {
          status.textContent = '尚未授予此网站权限。请回到监视器重新点击「保存授权」。';
          await reportFailure('authorization_site_permission_denied');
        }
      } catch {
        status.textContent = '保存未完成。请回到监视器重新发起保存。';
      }
    });
  } catch {
    status.textContent = '无法完成保存。请在监视器检查浏览器连接，再重新发起保存。';
  }
})();
