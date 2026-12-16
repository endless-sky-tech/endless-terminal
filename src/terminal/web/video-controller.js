import { t, setText, onLanguageChange } from './i18n.js';
const VIDEO_DEVICE_STORAGE_KEY = 'endless-terminal.video-device.v1';
const VIDEO_CAPTURES_STORAGE_KEY = 'endless-terminal.video-captures-expanded.v1';
const VIDEO_CHANNEL_NAME = 'endless-terminal.video-window.v1';
const MAX_CAPTURE_ITEMS = 20;
const VIDEO_STATUS_POLL_INTERVAL_MS = 750;
const VIDEO_STATUS_START_GRACE_MS = 2500;
const VIDEO_RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000];
const VIDEO_NON_RETRYABLE_ERRORS = new Set(['FORBIDDEN', 'INVALID_ARGUMENT', 'INVALID_REQUEST', 'METHOD_NOT_FOUND', 'UNAVAILABLE', 'RESOURCE_BUSY', 'SESSION_NOT_FOUND', 'STREAM_NOT_FOUND']);

export function createVideoController(options = {}) {
  const root = options.root || document;
  const mode = options.mode === 'window' ? 'window' : 'dock';
  const desktopBridge = options.desktopBridge || null;
  const rpc = options.rpc;
  const sessionId = options.sessionId || new URLSearchParams(globalThis.location?.search || '').get('sessionId') || '';
  const streamOptions = options.streamOptions || {};
  const fixedDeviceId = options.initialDeviceId || '';
  const controllerId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  const videoDeviceSelect = root.getElementById('video-device-select');
  const btnVideoRefresh = root.getElementById('btn-video-refresh');
  const btnVideoLive = root.getElementById('btn-video-live');
  const btnVideoCapture = root.getElementById('btn-video-capture');
  const btnVideoFocus = root.getElementById('btn-video-focus');
  const btnVideoFullscreen = root.getElementById('btn-video-fullscreen');
  const btnVideoPopout = root.getElementById('btn-video-popout');
  const btnVideoCapturesToggle = root.getElementById('btn-video-captures-toggle');
  const videoLiveSection = root.querySelector('.video-live-section');
  const videoLiveImg = root.getElementById('video-live-img');
  const videoLiveEmpty = root.getElementById('video-live-empty');
  const videoCapturesSection = root.querySelector('.video-captures-section');
  const videoCapturesList = root.getElementById('video-captures-list');
  const videoCapturesCount = root.getElementById('video-captures-count');
  const videoStatus = root.getElementById('video-status');

  let videoDevices = options.devices || [];
  let disposed = false;
  let exclusivePaused = false;
  let sourceSessionId;
  let pendingClose = Promise.resolve();
  let unsubscribeDesktop = null;
  const listeners = new AbortController();
  const captureRecords = [];
  let videoCaptureBusy = false;
  let videoLiveActive = false;
  let videoLiveBusy = false;
  let focusActive = false;
  let initialized = false;
  let detached = false;
  let detachedLive = false;
  let popupRef = null;
  let popupPoll = null;
  let preferredDeviceId = options.initialDeviceId || loadString(VIDEO_DEVICE_STORAGE_KEY);
  let resumeAfterExclusive = false;
  let videoStatusPollTimer = null;
  let videoReconnectTimer = null;
  let videoReconnectAttempt = 0;
  let videoConnectionStartedAt = 0;
  let videoLastFrameAt = 0;
  let videoConnectionGeneration = 0;
  let videoStreamId = null;
  let videoLiveObjectUrl = null;
  let videoFrameSinkRegistered = false;
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(VIDEO_CHANNEL_NAME) : null;

  function setVideoStatus(message, kind = '') {
    setText(videoStatus, () => message);
    videoStatus.classList.toggle('live', kind === 'live');
    videoStatus.classList.toggle('error', kind === 'error');
  }

  function selectedDeviceId() {
    return fixedDeviceId || videoDeviceSelect?.value || '';
  }

  function persistSelectedDevice() {
    const deviceId = selectedDeviceId();
    try {
      if (deviceId) localStorage.setItem(VIDEO_DEVICE_STORAGE_KEY, deviceId);
      else localStorage.removeItem(VIDEO_DEVICE_STORAGE_KEY);
    } catch {}
  }

  function renderVideoDevices() {
    const current = preferredDeviceId || selectedDeviceId();
    if (!videoDeviceSelect) { updateVideoControls(); return; }
    videoDeviceSelect.replaceChildren(new Option(t('Select device...'), ''));
    for (const device of videoDevices) {
      const option = document.createElement('option');
      option.value = device.id;
      option.textContent = device.name;
      videoDeviceSelect.appendChild(option);
    }

    if (videoDevices.some((device) => device.id === current)) {
      videoDeviceSelect.value = current;
    } else if (videoDevices.length === 1) {
      videoDeviceSelect.value = videoDevices[0].id;
    }
    preferredDeviceId = selectedDeviceId();
    persistSelectedDevice();
    updateVideoControls();
    options.onDevicesChanged?.(getDevices(), selectedDeviceId());
  }

  function updateVideoControls() {
    options.onConnectionChanged?.(videoLiveActive || detachedLive);
    const unavailable = videoDevices.length === 0 || !selectedDeviceId();
    btnVideoCapture.disabled = videoCaptureBusy || unavailable || detached;
    if (btnVideoRefresh) btnVideoRefresh.disabled = videoCaptureBusy || videoLiveBusy || detached;
    btnVideoLive.disabled = (!videoLiveActive && (videoLiveBusy || unavailable)) || detached;
    if (videoDeviceSelect) videoDeviceSelect.disabled = Boolean(fixedDeviceId) || videoLiveBusy || detached;
    btnVideoLive.classList.toggle('active', videoLiveActive);
    setText(btnVideoLive, () => videoLiveActive ? t('Stop') : t('Live'));
    if (btnVideoFocus) {
      btnVideoFocus.classList.toggle('active', focusActive);
      setText(btnVideoFocus, () => focusActive ? t('Restore') : t('Focus'));
    }
  }

  function translateSessionControls() {
    if (!sessionId || mode === 'window') return;
    for (const [id, label] of [['btn-video-capture', 'Capture'], ['btn-video-fullscreen', document.fullscreenElement === videoLiveSection ? 'Exit full' : 'Fullscreen'], ['btn-video-popout', 'Pop out'], ['video-preview-empty', 'No captures']]) {
      const element = root.getElementById(id); if (element) setText(element, () => t(label));
    }
    for (const [selector, label] of [['.video-panel-title', 'UVC Video'], ['.video-captures-toggle > span:first-child', 'Captures']]) {
      const element = root.querySelector(selector); if (element) setText(element, () => t(label));
    }
    updateVideoControls();
  }
  const unsubscribeLanguage = onLanguageChange(() => {
    translateSessionControls();
    const placeholder = videoDeviceSelect?.options?.[0];
    if (placeholder?.value === '') placeholder.textContent = t('Select device...');
  });

  function releaseLiveObjectUrl() {
    if (!videoLiveObjectUrl) return;
    URL.revokeObjectURL(videoLiveObjectUrl);
    videoLiveObjectUrl = null;
  }

  function renderLiveFrame(frame) {
    if (!videoLiveActive || frame.streamId !== videoStreamId) return;
    videoLastFrameAt = Date.now();
    clearVideoReconnect();
    videoReconnectAttempt = 0;
    const url = URL.createObjectURL(new Blob([frame.payload], { type: 'image/jpeg' }));
    videoLiveImg.src = url;
    // 上一帧的 object URL 已不再被引用，立即释放，避免长时间运行累积内存。
    if (videoLiveObjectUrl && videoLiveObjectUrl !== url) URL.revokeObjectURL(videoLiveObjectUrl);
    videoLiveObjectUrl = url;
    void rpc.call('stream.credit', { streamId: videoStreamId, credits: 1 }).catch(() => {});
    videoLiveImg.hidden = false;
    videoLiveEmpty.hidden = true;
    setVideoStatus(t('Live'), 'live');
  }

  async function connectLiveImage(generation) {
    if (!videoLiveActive || generation !== videoConnectionGeneration) return false;

    const deviceId = selectedDeviceId();
    const oldStreamId = videoStreamId;
    videoStreamId = null;
    stopVideoStatusPolling();
    if (oldStreamId) await rpc.call('stream.close', { streamId: oldStreamId }).catch(() => {});
    if (!videoLiveActive || generation !== videoConnectionGeneration) return false;
    // stream.open 已负责复用或启动采集；重订阅不能重启共享的摄像头。
    const stream = options.sharedSessionId
      ? await rpc.call('session.join', { sessionId: options.sharedSessionId })
      : await rpc.call('stream.open', { kind: 'video', deviceId, ...streamOptions });
    sourceSessionId = stream.sessionId;
    options.onSessionBound?.(sourceSessionId);
    if (!videoLiveActive || generation !== videoConnectionGeneration) {
      await rpc.call('stream.close', { streamId: stream.streamId }).catch(() => {});
      return false;
    }
    if (stream.width && stream.height) Object.assign(streamOptions, { width: stream.width, height: stream.height });
    videoStreamId = stream.streamId;
    if (!videoFrameSinkRegistered) {
      options.onFrame?.(renderLiveFrame);
      videoFrameSinkRegistered = true;
    }
    videoConnectionStartedAt = Date.now();
    videoLastFrameAt = 0;
    videoLiveImg.hidden = true;
    releaseLiveObjectUrl();
    videoLiveImg.removeAttribute('src');
    setText(videoLiveEmpty, () => t('Waiting for video frames...'));
    videoLiveEmpty.hidden = false;
    startVideoStatusPolling();
    return true;
  }

  async function startLiveFeed() {
    if (disposed || videoLiveBusy || videoLiveActive) return false;
    const deviceId = selectedDeviceId();
    if (!deviceId || videoDevices.length === 0) return false;
    const generation = ++videoConnectionGeneration;
    videoLiveActive = true;
    videoLiveBusy = true;
    updateVideoControls();
    setVideoStatus(t('Starting live'));
    setText(videoLiveEmpty, () => t('Starting live feed...'));
    videoLiveEmpty.hidden = false;

    try {
      if (!await connectLiveImage(generation)) return false;
      broadcastState();
      return true;
    } catch (err) {
      if (generation !== videoConnectionGeneration) return false;
      handleVideoConnectionError(err, t('Unable to start live feed'));
      broadcastState();
      return videoLiveActive;
    } finally {
      if (generation === videoConnectionGeneration) {
        videoLiveBusy = false;
        updateVideoControls();
      }
    }
  }

  function stopLiveFeed(settings = {}) {
    const wasActive = videoLiveActive;
    videoLiveActive = false;
    videoLiveBusy = false;
    videoConnectionGeneration += 1;
    const oldStreamId = videoStreamId;
    videoStreamId = null;
    if (oldStreamId) pendingClose = rpc.call('stream.close', { streamId: oldStreamId }).catch(error => { if (error.code !== 'STREAM_NOT_FOUND') throw error; });
    void pendingClose.catch(() => {});
    videoConnectionStartedAt = 0;
    videoLastFrameAt = 0;
    videoReconnectAttempt = 0;
    stopVideoStatusPolling();
    clearVideoReconnect();
    releaseLiveObjectUrl();
    videoLiveImg.removeAttribute('src');
    videoLiveImg.hidden = true;
    setText(videoLiveEmpty, () => settings.emptyMessage || t('Live feed off'));
    videoLiveEmpty.hidden = false;
    setVideoStatus(settings.status || t('Idle'), settings.kind || '');
    updateVideoControls();
    if (settings.broadcast !== false && wasActive) broadcastState();
    return wasActive;
  }

  function startVideoStatusPolling() {
    stopVideoStatusPolling();
    videoStatusPollTimer = setTimeout(() => void pollVideoStreamStatus(), 250);
  }

  function stopVideoStatusPolling() {
    if (!videoStatusPollTimer) return;
    clearTimeout(videoStatusPollTimer);
    videoStatusPollTimer = null;
  }

  async function pollVideoStreamStatus() {
    videoStatusPollTimer = null;
    if (!videoLiveActive || detached) return;
    const generation = videoConnectionGeneration;

    try {
      const deviceId = selectedDeviceId();
      const body = await rpc.call('video.stream.status', deviceId ? { deviceId } : {});
      if (generation !== videoConnectionGeneration) return;
      renderLiveStreamStatus(body.stream || {});
    } catch (err) {
      if (generation === videoConnectionGeneration) handleVideoConnectionError(err, t('Video status unavailable'));
    } finally {
      if (videoLiveActive && !detached && generation === videoConnectionGeneration && !videoStatusPollTimer) {
        videoStatusPollTimer = setTimeout(
          () => void pollVideoStreamStatus(),
          VIDEO_STATUS_POLL_INTERVAL_MS,
        );
      }
    }
  }

  function renderLiveStreamStatus(stream) {
    if (!videoLiveActive) return;
    if (stream.active && stream.state === 'live') {
      // 采集进程正常不代表本窗口仍有订阅；连接中断后只重建 RPC 出口。
      if (Date.now() - (videoLastFrameAt || videoConnectionStartedAt) >= VIDEO_STATUS_START_GRACE_MS) {
        scheduleVideoReconnect(t('No video frames received'));
        return;
      }
      if (!videoLastFrameAt) return;
      videoLiveImg.hidden = false;
      videoLiveEmpty.hidden = true;
      setVideoStatus(t('Live'), 'live');
      broadcastState();
      return;
    }

    videoLiveImg.hidden = true;
    videoLiveEmpty.hidden = false;
    if (stream.active && stream.state === 'reconnecting') {
      const attempt = Number(stream.reconnectAttempt) || 1;
      const message = stream.message || '';
      setText(videoLiveEmpty, () => t("Reconnecting video (attempt {0})...{1}", { 0: attempt, 1: message ? ` ${message}` : '' }));
      videoLiveEmpty.title = message;
      setVideoStatus(t('Reconnecting'));
      return;
    }
    if (stream.active && stream.state === 'starting') {
      setText(videoLiveEmpty, () => t('Waiting for video frames...'));
      setVideoStatus(t('Starting live'));
      return;
    }

    setText(videoLiveEmpty, () => t('Reconnecting video...'));
    setVideoStatus(t('Reconnecting'));
    if (Date.now() - videoConnectionStartedAt >= VIDEO_STATUS_START_GRACE_MS) {
      scheduleVideoReconnect(t('Video stream is no longer active'));
    }
  }

  function scheduleVideoReconnect(message) {
    if (!videoLiveActive || detached || videoReconnectTimer) return;
    videoLiveImg.hidden = true;
    setText(videoLiveEmpty, () => message ? t("Reconnecting video... {0}", { 0: message }) : t('Reconnecting video...'));
    videoLiveEmpty.title = message || '';
    videoLiveEmpty.hidden = false;
    setVideoStatus(t('Reconnecting'));
    const delayMs = VIDEO_RECONNECT_DELAYS_MS[
      Math.min(videoReconnectAttempt, VIDEO_RECONNECT_DELAYS_MS.length - 1)
    ];
    videoReconnectAttempt += 1;
    videoReconnectTimer = setTimeout(() => {
      videoReconnectTimer = null;
      void reconnectLiveImage();
    }, delayMs);
  }

  function clearVideoReconnect() {
    if (videoReconnectTimer) clearTimeout(videoReconnectTimer);
    videoReconnectTimer = null;
    videoLiveEmpty.title = '';
  }

  function handleVideoConnectionError(err, fallback) {
    const message = errorMessage(err, fallback);
    if (VIDEO_NON_RETRYABLE_ERRORS.has(err?.code)) {
      stopLiveFeed({ status: message, kind: 'error', emptyMessage: message });
      return;
    }
    scheduleVideoReconnect(message);
  }

  async function reconnectLiveImage() {
    if (!videoLiveActive || videoLiveBusy) return;
    const generation = ++videoConnectionGeneration;
    videoLiveBusy = true;
    updateVideoControls();
    try {
      await connectLiveImage(generation);
    } catch (err) {
      if (generation === videoConnectionGeneration) handleVideoConnectionError(err, t('Unable to reconnect video'));
    } finally {
      if (generation === videoConnectionGeneration) {
        videoLiveBusy = false;
        updateVideoControls();
      }
    }
  }

  function toggleLiveFeed() {
    if (videoLiveActive) stopLiveFeed();
    else void startLiveFeed();
  }

  function addCaptureToGallery(capture) {
    if (!capture?.captureId || videoCapturesList.querySelector(`[data-capture-id="${CSS.escape(capture.captureId)}"]`)) return;
    const img = document.createElement('img');
    img.className = 'capture-thumb';
    img.dataset.captureId = capture.captureId;
    img.src = capture.dataBase64 ? `data:${capture.mimeType || 'image/jpeg'};base64,${capture.dataBase64}` : '';
    img.alt = `${capture.deviceName} - ${capture.createdAt}`;
    img.title = `${capture.deviceName} · ${Math.max(1, Math.round(capture.bytes / 1024))} KB`;
    videoCapturesList.prepend(img);
    captureRecords.unshift(capture);
    if (captureRecords.length > MAX_CAPTURE_ITEMS) captureRecords.pop();
    while (videoCapturesList.children.length > MAX_CAPTURE_ITEMS) {
      videoCapturesList.lastElementChild?.remove();
    }
    setText(videoCapturesCount, () => String(videoCapturesList.children.length));
  }

  async function refreshVideoDevices(settings = {}) {
    if (!settings.silent) setVideoStatus(t('Scanning'));
    try {
      const body = options.devices ? { devices: options.devices } : await rpc.call('video.list');
      if (disposed) return [];
      videoDevices = Array.isArray(body.devices) ? body.devices : [];
      renderVideoDevices();
      if (!settings.silent) {
        const count = videoDevices.length;
        setVideoStatus(count ? `${count} device${count === 1 ? '' : 's'}` : t('No devices'));
      }
      return getDevices();
    } catch (err) {
      videoDevices = [];
      renderVideoDevices();
      if (!settings.silent) setVideoStatus(errorMessage(err, t('Video unavailable')), 'error');
      return [];
    }
  }

  async function captureVideoFrame() {
    if (disposed || videoCaptureBusy || detached) return;
    const deviceId = selectedDeviceId() || undefined;
    videoCaptureBusy = true;
    updateVideoControls();
    setVideoStatus(t('Capturing'));

    try {
      const body = await rpc.call('video.capture', { deviceId, format: 'jpg', quality: 90 });
      if (disposed) return;
      addCaptureToGallery(body.capture);
      broadcast('video:capture', { capture: body.capture });
      setVideoStatus(`${body.capture.deviceName} · ${Math.max(1, Math.round(body.capture.bytes / 1024))} KB`, videoLiveActive ? 'live' : '');
    } catch (err) {
      setVideoStatus(errorMessage(err, t('Capture failed')), 'error');
    } finally {
      videoCaptureBusy = false;
      updateVideoControls();
    }
  }

  function setCapturesExpanded(expanded, settings = {}) {
    videoCapturesSection.classList.toggle('collapsed', !expanded);
    btnVideoCapturesToggle.setAttribute('aria-expanded', String(expanded));
    if (settings.persist !== false) {
      try { localStorage.setItem(VIDEO_CAPTURES_STORAGE_KEY, expanded ? '1' : '0'); } catch {}
    }
    options.onLayoutChanged?.();
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === videoLiveSection) await document.exitFullscreen();
      else await videoLiveSection.requestFullscreen();
    } catch (err) {
      setVideoStatus(errorMessage(err, t('Fullscreen unavailable')), 'error');
    }
  }

  function toggleFocus() {
    if (!btnVideoFocus) return;
    focusActive = !focusActive;
    options.onFocusChange?.(focusActive);
    updateVideoControls();
  }

  async function openDetachedWindow() {
    if (disposed || mode !== 'dock') return;
    if (detached) {
      await focusDetachedWindow();
      return;
    }

    if (focusActive) toggleFocus();

    const state = { sessionId, sharedSessionId: options.sharedSessionId, deviceId: selectedDeviceId(), live: videoLiveActive, ...streamOptions };
    const shouldResumeInline = videoLiveActive;
    if (disposed) return;
    const url = buildVideoWindowUrl(state);
    let opened = false;

    try {
      if (desktopBridge?.isDesktop && typeof desktopBridge.openVideoWindow === 'function') {
        const result = await desktopBridge.openVideoWindow(state);
        opened = !!result?.opened;
      } else {
        popupRef = window.open(url, `endlesst-video-${sessionId}`,  'popup,width=960,height=600');
        opened = !!popupRef;
      }
    } catch {}

    if (disposed) {
      if (desktopBridge?.isDesktop) desktopBridge.closeVideoWindow(sessionId);
      popupRef?.close(); return;
    }
    if (!opened) {
      setVideoStatus(t('Popup blocked'), 'error');
      if (shouldResumeInline) void startLiveFeed();
      return;
    }

    detached = true;
    detachedLive = state.live;
    setVideoStatus(t('Video window open'), 'live');
    options.onDetachedChange?.(true);
    updateVideoControls();
    startPopupMonitor();
  }

  async function focusDetachedWindow() {
    if (disposed || !detached) return;
    if (desktopBridge?.isDesktop && typeof desktopBridge.openVideoWindow === 'function') {
      await desktopBridge.openVideoWindow({ sessionId, deviceId: selectedDeviceId(), live: detachedLive, ...streamOptions });
      return;
    }
    if (popupRef && !popupRef.closed) popupRef.focus();
    else handleDetachedClosed();
  }

  function handleDetachedClosed(message = {}) {
    if (disposed || !detached) return;
    const shouldResume = typeof message.live === 'boolean' ? message.live : detachedLive;
    if (message.deviceId) selectDevice(message.deviceId, { restart: false, broadcast: false });
    detached = false;
    detachedLive = false;
    popupRef = null;
    stopPopupMonitor();
    options.onDetachedChange?.(false);
    updateVideoControls();
    if (shouldResume) void startLiveFeed();
    else setVideoStatus(t('Idle'));
  }

  function startPopupMonitor() {
    stopPopupMonitor();
    if (desktopBridge?.isDesktop || !popupRef) return;
    popupPoll = setInterval(() => {
      if (popupRef?.closed) handleDetachedClosed();
    }, 500);
  }

  function stopPopupMonitor() {
    if (!popupPoll) return;
    clearInterval(popupPoll);
    popupPoll = null;
  }

  function selectDevice(deviceId, settings = {}) {
    if (!videoDeviceSelect || !deviceId || !videoDevices.some((device) => device.id === deviceId)) return;
    const changed = videoDeviceSelect.value !== deviceId;
    videoDeviceSelect.value = deviceId;
    preferredDeviceId = deviceId;
    persistSelectedDevice();
    updateVideoControls();
    options.onSelectedDeviceChanged?.(deviceId);
    if (settings.broadcast !== false) broadcastState();
    if (changed && videoLiveActive && settings.restart !== false) {
      stopLiveFeed({ status: 'Switching device', broadcast: false });
      void startLiveFeed();
    }
  }

  function broadcast(type, payload = {}) {
    channel?.postMessage({ type, sessionId, sourceId: controllerId, ...payload });
  }

  function broadcastState() {
    broadcast('video:state', {
      owner: mode,
      deviceId: selectedDeviceId(),
      live: videoLiveActive, sourceSessionId,
    });
  }

  function handleChannelMessage(event) {
    const message = event.data || {};
    if (disposed || message.sourceId === controllerId || message.sessionId !== sessionId) return;
    if (message.type === 'video:capture') addCaptureToGallery(message.capture);
    if (message.type === 'video:captures') for (const capture of [...message.captures].reverse()) addCaptureToGallery(capture);

    if (mode === 'dock') {
      if (message.type === 'video:window-ready') broadcast('video:captures', { captures: captureRecords });
      if (message.type === 'video:state' && message.owner === 'window' && detached) {
        if (message.sourceSessionId) { sourceSessionId = message.sourceSessionId; options.onSessionBound?.(sourceSessionId); }
        detachedLive = !!message.live;
        if (detachedLive && !videoLiveActive) void startLiveFeed();
        if (!detachedLive && videoLiveActive) stopLiveFeed({ broadcast: false });
        if (message.deviceId) selectDevice(message.deviceId, { restart: false, broadcast: false });
        setVideoStatus(detachedLive ? t('Live in video window') : t('Video window open'), detachedLive ? 'live' : '');
        updateVideoControls();
      }
      if (message.type === 'video:window-closed') handleDetachedClosed(message);
      return;
    }

    if (message.type === 'video:exclusive-pause') {
      resumeAfterExclusive = stopLiveFeed({ status: 'Paused for calibration' });
    }
    if (message.type === 'video:exclusive-resume' && resumeAfterExclusive) {
      resumeAfterExclusive = false;
      void startLiveFeed();
    }
    if (message.type === 'video:request-close') window.close();
  }

  function pauseForExclusiveOperation() {
    exclusivePaused = true;
    if (detached) {
      const state = { shouldResume: detachedLive };
      stopLiveFeed({ broadcast: false }); detachedLive = false;
      broadcast('video:exclusive-pause');
      return state;
    }
    return { shouldResume: stopLiveFeed({ status: 'Paused for calibration' }) };
  }

  function resumeAfterExclusiveOperation(state) {
    exclusivePaused = false;
    if (disposed || !state?.shouldResume) return;
    if (detached) broadcast('video:exclusive-resume');
    else void startLiveFeed();
  }

  function getDevices() {
    return videoDevices.map((device) => ({ ...device }));
  }

  function getDeviceLabel(deviceId) {
    return videoDevices.find((device) => device.id === deviceId)?.name || deviceId;
  }

  async function init() {
    if (initialized) return;
    initialized = true;
    translateSessionControls();
    const capturesExpanded = loadString(VIDEO_CAPTURES_STORAGE_KEY) === '1';
    setCapturesExpanded(capturesExpanded, { persist: false });

    btnVideoRefresh?.addEventListener('click', () => void refreshVideoDevices());
    btnVideoLive.addEventListener('click', toggleLiveFeed);
    btnVideoCapture.addEventListener('click', () => void captureVideoFrame());
    btnVideoFocus?.addEventListener('click', toggleFocus);
    btnVideoFullscreen.addEventListener('click', () => void toggleFullscreen());
    btnVideoPopout.addEventListener('click', () => {
      if (mode === 'window') window.close();
      else void openDetachedWindow();
    });
    btnVideoCapturesToggle.addEventListener('click', () => {
      setCapturesExpanded(videoCapturesSection.classList.contains('collapsed'));
    });
    videoDeviceSelect?.addEventListener('change', () => {
      preferredDeviceId = selectedDeviceId();
      persistSelectedDevice();
      updateVideoControls();
      options.onSelectedDeviceChanged?.(preferredDeviceId);
      broadcastState();
      if (videoLiveActive) {
        stopLiveFeed({ status: 'Switching device', broadcast: false });
        void startLiveFeed();
      }
    });
    videoLiveImg.addEventListener('error', () => {
      if (!videoLiveActive || !videoLiveObjectUrl) return;
      scheduleVideoReconnect(t('Live feed disconnected'));
    });
    document.addEventListener('fullscreenchange', () => {
      const fullscreen = document.fullscreenElement === videoLiveSection;
      setText(btnVideoFullscreen, () => fullscreen ? t('Exit full') : t('Fullscreen'));
      btnVideoFullscreen.classList.toggle('active', fullscreen);
    }, { signal: listeners.signal });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && focusActive && !document.fullscreenElement) toggleFocus();
    }, { signal: listeners.signal });
    channel?.addEventListener('message', handleChannelMessage);

    if (mode === 'dock' && typeof desktopBridge?.onVideoWindowClosed === 'function') {
      unsubscribeDesktop = desktopBridge.onVideoWindowClosed(id => { if (id === sessionId) handleDetachedClosed(); });
    }
    if (mode === 'window') {
      window.addEventListener('pagehide', () => {
        broadcast('video:window-closed', { deviceId: selectedDeviceId(), live: videoLiveActive });
      });
    }

    await refreshVideoDevices({ silent: true });
    if (disposed) return;
    if (options.initialDeviceId) selectDevice(options.initialDeviceId, { restart: false });
    if (mode === 'window') {
      broadcast('video:window-ready', { deviceId: selectedDeviceId() });
      if (options.initialLive) await startLiveFeed();
    }
  }

  return {
    init,
    start: startLiveFeed,
    async dispose() {
      if (disposed) return;
      disposed = true;
      broadcast('video:request-close');
      if (detached && desktopBridge?.isDesktop) desktopBridge.closeVideoWindow(sessionId);
      popupRef?.close(); stopPopupMonitor();
      stopLiveFeed({ broadcast: false });
      listeners.abort(); unsubscribeLanguage(); unsubscribeDesktop?.(); channel?.close();
      await pendingClose;
    },
    refreshDevices: refreshVideoDevices,
    getDevices,
    getDeviceLabel,
    getSelectedDeviceId: selectedDeviceId,
    selectDevice: (id) => selectDevice(id, { restart: false }),
    isLive: () => videoLiveActive,
    getSessionId: () => sourceSessionId,
    connectionClosed() { if (videoLiveActive) { videoStreamId = null; scheduleVideoReconnect(t('RPC connection closed')); } },
    followsSource: () => !exclusivePaused && !videoLiveBusy && (videoLiveActive || detachedLive),
    isDetached: () => detached,
    focusDetachedWindow,
    pauseForExclusiveOperation,
    resumeAfterExclusiveOperation,
  };
}

function buildVideoWindowUrl(state) {
  const params = new URLSearchParams();
  if (state.sessionId) params.set('sessionId', state.sessionId);
  if (state.sharedSessionId) params.set('sharedSessionId', state.sharedSessionId);
  if (state.width) params.set('width', String(state.width));
  if (state.height) params.set('height', String(state.height));
  if (state.deviceId) params.set('deviceId', state.deviceId);
  if (state.live) params.set('live', '1');
  const query = params.toString();
  return `/video.html${query ? `?${query}` : ''}`;
}

function loadString(key) {
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
}

function errorMessage(err, fallback) {
  return err instanceof Error && err.message ? err.message : fallback;
}
