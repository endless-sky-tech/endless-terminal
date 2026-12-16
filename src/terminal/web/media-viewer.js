import { DeviceRpcClient } from './device-rpc.js';
import { BrowserMediaClient } from './media-client.js';

const status = document.getElementById('status'), play = document.getElementById('play'), stop = document.getElementById('stop');
const source = document.getElementById('source'), video = document.getElementById('video-track'), audio = document.getElementById('audio-track');
const settings = new URLSearchParams(location.search);
const rpcUrl = new URL('./ws', location.href); rpcUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'; rpcUrl.search = '';
const rpc = new DeviceRpcClient({ url: rpcUrl.href, onClose: () => { void viewer.stop({ notify: false }); status.textContent = '连接已断开'; play.disabled = true; stop.disabled = true; } });
const viewer = window.mediaViewer = new BrowserMediaClient({ rpc, element: document.getElementById('player'), onState: (state, error) => {
  status.textContent = error ?? ({ connecting: '正在连接…', connected: '正在播放', failed: '播放失败' }[state] ?? state);
  play.disabled = state !== 'failed'; stop.disabled = state === 'failed';
} });
let sources = [];
function select() {
  const selected = sources.find(item => item.id === source.value), tracks = settings.get('tracks')?.split(',');
  for (const [kind, checkbox] of [['video', video], ['audio', audio]]) {
    checkbox.disabled = !selected?.[kind]; checkbox.checked = Boolean(selected?.[kind] && (!tracks || tracks.includes(kind)));
  }
  play.disabled = !selected;
}
try {
  sources = (await rpc.call('media.source.list')).sources;
  source.replaceChildren(...sources.map(item => new Option(item.name, item.id)));
  if (settings.has('sourceId')) source.value = settings.get('sourceId');
  select(); status.textContent = sources.length ? '点击播放开启音视频。' : '请在 Terminal 本机配置音视频源。';
} catch (error) { status.textContent = error.message; }
source.addEventListener('change', select);
play.addEventListener('click', async () => {
  const tracks = [video.checked && 'video', audio.checked && 'audio'].filter(Boolean);
  if (!tracks.length) { status.textContent = '请至少选择视频或音频。'; return; }
  try { await viewer.start(source.value, tracks, settings.get('transportPolicy') ?? 'all'); } catch { /* 播放器已显示错误 */ }
});
stop.addEventListener('click', async () => { await viewer.stop(); play.disabled = false; stop.disabled = true; status.textContent = '已停止'; });
window.addEventListener('pagehide', () => rpc.close());
