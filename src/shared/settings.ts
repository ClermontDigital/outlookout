import type { Settings } from './types.ts';

/** What applies until someone chooses otherwise, and as long as what they chose can't be read. */
export const DEFAULT_SETTINGS: Settings = {
  theme: 'colorful', customThemes: [], skin: 'modern', density: 'normal', animations: true, ribbon: 'classic', readingPane: 'right',
  folderPaneWidth: 230, listWidth: 380, listHeight: 320, zoom: 100, textSize: 100, folderPaneOpen: true, remoteImages: 'ask', markReadSeconds: 0, undoSendSeconds: 10,
  notifications: true, signatures: [], signatureFor: {}, replyFont: 'Aptos, Calibri, "Segoe UI", sans-serif', replySize: 11,
  weekStart: 1, workStart: 8, workEnd: 17, conversations: false, conversationsElsewhere: true, updates: true, microsoftClientId: '', googleClientId: '', googleClientSecret: '',
};
