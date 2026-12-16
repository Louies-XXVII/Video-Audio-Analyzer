{
  const extension = globalThis.browser ?? globalThis.chrome;

  extension.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== extension.runtime.id || sender.frameId !== 0 || sender.tab?.incognito ||
        typeof sender.tab?.id !== 'number' || message?.action !== 'open-authorization' ||
        typeof message.ticket !== 'string' || !/^[a-f0-9]{48}$/.test(message.ticket)) return;

    let source;
    try { source = new URL(sender.url); } catch { return; }
    if (source.protocol !== 'http:' || source.hostname !== '127.0.0.1' ||
        !source.port || source.port !== message.port ||
        source.pathname !== '/video-analysis-browser-authorization/' + message.ticket) return;

    const url = extension.runtime.getURL('authorize.html') + '#' + source.port + ':' + message.ticket;
    void extension.tabs.update(sender.tab.id, { url }).catch(() => {});
  });
}
