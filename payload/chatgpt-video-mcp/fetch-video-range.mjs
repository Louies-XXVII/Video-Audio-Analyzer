import { fetchWindowsSection, nativeFormatAtHeight, publicHttpsUrl } from './linked-video.mjs';

export async function fetchVideoRange(ytDlp, canonical, directory, start, end, { maxHeight, signal } = {}) {
  let url;
  try { url = publicHttpsUrl(canonical); }
  catch { return { status: 'range_unavailable' }; }
  const preferred = nativeFormatAtHeight(undefined, { maxHeight: maxHeight ?? 720 });
  const format = maxHeight === undefined ? preferred + '/' + nativeFormatAtHeight() : preferred;
  return fetchWindowsSection(ytDlp, url, directory, start, end, format, signal, 'linked');
}
