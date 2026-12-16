import { DeviceRpcClient } from './device-rpc.js';
import { BrowserMediaClient } from './media-client.js';
import { t, setText } from './i18n.js';

const modal = document.getElementById('media-modal');
if (modal) {
  const source = document.getElementById('media-source'), status = document.getElementById('media-status');
  const play = document.getElementById('media-play'), stop = document.getElementById('media-stop');
  const video = document.getElementById('media-video-track'), audio = document.getElementById('media-audio-track');
  const states = { connecting: 'Connecting…', connected: 'Playing', failed: 'Playback failed' };
  let sources = [], generation = 0;
  const rpc = new DeviceRpcClient({ onClose: () => { void viewer.stop({ notify: false }); play.disabled = false; stop.disabled = true; } });
  const viewer = new BrowserMediaClient({ rpc, element: document.getElementById('media-player'), onState: (state, error) => {
    setText(status, () => error ?? t(states[state] ?? state));
    play.disabled = state !== 'failed'; stop.disabled = state === 'failed';
  } });
  function selection() {
    const selected = sources.find(item => item.id === source.value);
    video.disabled = !selected?.video; video.checked = Boolean(selected?.video);
    audio.disabled = !selected?.audio; audio.checked = Boolean(selected?.audio);
    play.disabled = !selected;
  }
  document.getElementById('devices-media').addEventListener('click', async () => {
    const current = ++generation;
    modal.hidden = false; play.disabled = true; setText(status, () => t('Loading media sources…'));
    try {
      const result = await rpc.call('media.source.list');
      if (current !== generation) return;
      sources = result.sources;
      source.replaceChildren(...sources.map(item => new Option(item.name, item.id)));
      selection();
      setText(status, () => t(sources.length ? 'Select a media source and play.' : 'Configure V4L2 / ALSA media sources on the Terminal host.'));
    } catch (error) { if (current === generation) setText(status, () => error.message); }
  });
  source.addEventListener('change', selection);
  play.addEventListener('click', async () => {
    const tracks = [video.checked && 'video', audio.checked && 'audio'].filter(Boolean);
    if (!tracks.length) { setText(status, () => t('Select video, audio or both.')); return; }
    try { await viewer.start(source.value, tracks); } catch { /* 状态由播放器显示 */ }
  });
  stop.addEventListener('click', async () => { await viewer.stop(); play.disabled = false; stop.disabled = true; setText(status, () => t('Stopped')); });
  modal.querySelectorAll('[data-media-close]').forEach(button => button.addEventListener('click', async () => {
    ++generation; modal.hidden = true; await viewer.stop(); rpc.close(); stop.disabled = true;
  }));
  window.addEventListener('pagehide', () => rpc.close());
}
