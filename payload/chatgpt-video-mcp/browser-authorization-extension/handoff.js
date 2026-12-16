(() => {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return;
  const ticket = /^\/video-analysis-browser-authorization\/([a-f0-9]{48})$/.exec(location.pathname)?.[1];
  const port = location.port;
  if (!port || !ticket || document.querySelector('meta[name="video-analysis-browser-authorization"]')?.content !== ticket) return;

  const extension = globalThis.browser ?? globalThis.chrome;
  void extension.runtime.sendMessage({ action: 'open-authorization', port, ticket }).catch(() => {});
})();
