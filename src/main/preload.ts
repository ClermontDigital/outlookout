import { contextBridge, ipcRenderer } from 'electron';

// The only bridge between the interface and the rest of the app: one request channel, one event channel.
contextBridge.exposeInMainWorld('outlookout', {
  call: (method: string, args: unknown[]) => ipcRenderer.invoke('call', method, args),
  on: (fn: (event: unknown) => void) => {
    const listener = (_: unknown, event: unknown) => fn(event);
    ipcRenderer.on('event', listener);
    return () => { ipcRenderer.removeListener('event', listener); };
  },
  /** Turn a dropped File into a path; the page itself never sees the file system. */
  platform: process.platform,
});
