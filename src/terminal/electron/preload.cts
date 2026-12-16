import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('endlessDesktop', {
  isDesktop: true,
  usesNativeWindowControls: false,
  minimize: () => ipcRenderer.send('window:minimize'),
  toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
  close: () => ipcRenderer.send('window:close'),
  openVideoWindow: (state: { sessionId: string; sharedSessionId?: string; deviceId?: string; live?: boolean; width?: number; height?: number }) => ipcRenderer.invoke('video-window:open', state),
  closeVideoWindow: (sessionId: string) => ipcRenderer.send('video-window:close', sessionId),
  onVideoWindowClosed: (callback: (sessionId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: string) => callback(sessionId);
    ipcRenderer.on('video-window:closed', listener);
    return () => ipcRenderer.removeListener('video-window:closed', listener);
  },
});
