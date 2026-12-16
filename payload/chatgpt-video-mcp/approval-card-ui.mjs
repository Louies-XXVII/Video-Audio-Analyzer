import { App } from '@modelcontextprotocol/ext-apps';

const card = document.querySelector('main');
const title = document.querySelector('#video-title');
const details = document.querySelector('#details');
const form = document.querySelector('form');
const checkbox = document.querySelector('#confirm');
const submit = document.querySelector('#submit');
const cancel = document.querySelector('#cancel');
const message = document.querySelector('#message');
const output = document.querySelector('#output');
const app = new App({ name: '视频分析确认', version: '1.0.0' });
let token = null;
let finished = false;
let busy = false;

function time(seconds) {
  const value = Math.floor(seconds);
  return [Math.floor(value / 3600), Math.floor(value / 60) % 60, value % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}

function syncButtons() {
  checkbox.disabled = busy || finished;
  submit.disabled = busy || finished || !checkbox.checked;
  cancel.disabled = busy || finished;
}

function responseData(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find(item => item.type === 'text')?.text;
  try { return JSON.parse(text); } catch { return {}; }
}

app.ontoolresult = result => {
  const data = responseData(result);
  const approvalToken = result._meta?.longVideoApprovalToken;
  if (data.status !== 'confirmation_required' || !approvalToken || token === approvalToken) return;
  token = approvalToken;
  title.textContent = data.title;
  const range = data.operation?.type === 'clip'
    ? ` · 请求片段 ${time(data.operation.startSeconds)}–${time(data.operation.endSeconds)}`
    : ' · 整段分析';
  details.textContent = `总时长 ${time(data.durationSeconds)}${range}`;
  checkbox.checked = false;
  busy = false;
  finished = false;
  message.textContent = '';
  output.replaceChildren();
  form.hidden = false;
  card.hidden = false;
  syncButtons();
};

function showResult(result, data) {
  if (data.jobId) {
    message.textContent = '已启动后台分析。';
  } else {
    message.textContent = '片段分析完成。';
  }
  let frameIndex = 0;
  for (const item of result.content ?? []) {
    if (item.type !== 'image' || item.mimeType !== 'image/jpeg') continue;
    const frame = document.createElement('figure');
    const image = document.createElement('img');
    image.alt = '视频画面样本';
    image.src = `data:image/jpeg;base64,${item.data}`;
    frame.append(image);
    if (Number.isFinite(data.frameTimes?.[frameIndex])) {
      const caption = document.createElement('figcaption');
      caption.textContent = time(data.frameTimes[frameIndex]);
      frame.append(caption);
    }
    frameIndex += 1;
    output.append(frame);
  }
  if (data.segments?.length) {
    const transcript = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '查看转写';
    transcript.append(summary);
    for (const segment of data.segments) {
      const paragraph = document.createElement('p');
      paragraph.textContent = `${time(segment.startSeconds)} ${segment.text}`;
      transcript.append(paragraph);
    }
    output.append(transcript);
  }
}

async function decide(approve) {
  if (!token || busy || finished || (approve && !checkbox.checked)) return;
  busy = true;
  syncButtons();
  message.textContent = approve ? '正在分析…' : '正在取消…';
  try {
    const result = await app.callServerTool({ name: 'decide_long_video', arguments: { token, approve } });
    const data = responseData(result);
    if (data.status === 'busy') {
      message.textContent = data.message;
      return;
    }
    finished = true;
    form.hidden = true;
    if (data.status === 'confirmation_declined' || data.status === 'confirmation_expired') {
      message.textContent = data.message;
      return;
    }
    const blocked = result.isError || !data.url && !data.jobId;
    if (blocked) {
      message.textContent = '这次未能完成提取。';
    } else {
      showResult(result, data);
    }
    // The card holds the result even if this host does not support automatic continuation.
    try {
      const context = (result.content ?? []).filter(item => item.type === 'text' || item.type === 'image');
      await app.updateModelContext({ content: context });
      await app.sendMessage({ role: 'user', content: [{
        type: 'text', text: '我已在确认卡同意分析。请用刚才的工具结果继续回答原问题。',
      }] });
    } catch {}
  } catch {
    message.textContent = '确认请求未返回。请重试一次。';
  } finally {
    busy = false;
    syncButtons();
  }
}

checkbox.addEventListener('change', syncButtons);
form.addEventListener('submit', event => {
  event.preventDefault();
  if (event.isTrusted) void decide(true);
});
cancel.addEventListener('click', event => {
  if (event.isTrusted) void decide(false);
});
syncButtons();
void app.connect();
