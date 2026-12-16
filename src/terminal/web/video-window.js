import { createVideoController } from './video-controller.js';
import { DeviceRpcClient, decodeDeviceFrame } from './device-rpc.js';
import { t, onLanguageChange } from './i18n.js';

const updateTitle = () => { document.title = `${t('Video')} - endlesst-terminal`; };
updateTitle(); onLanguageChange(updateTitle);

const params = new URLSearchParams(window.location.search);
let videoFrameHandler = null;

// 独立视频窗口自己持有 RPC 连接：二进制帧必须解码后交给视频控制器，
// 否则直播画面只在主窗口可见。
const rpc = new DeviceRpcClient({
  onBinary: (data) => {
    try {
      videoFrameHandler?.(decodeDeviceFrame(data));
    } catch {}
  },
});

const videoController = createVideoController({
  root: document,
  mode: 'window',
  desktopBridge: globalThis.endlessDesktop || null,
  rpc,
  sessionId: params.get('sessionId') || '',
  sharedSessionId: params.get('sharedSessionId') || undefined,
  streamOptions: params.has('width') && params.has('height') ? { width: Number(params.get('width')), height: Number(params.get('height')) } : {},
  initialDeviceId: params.get('deviceId') || '',
  initialLive: params.get('live') === '1',
  onFrame: (handler) => { videoFrameHandler = handler; },
});

void videoController.init();
