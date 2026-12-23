import type * as T from './types.ts';

/** Implemented by the engine process. Every call is asynchronous for the renderer. */
export interface EngineApi {
  'accounts.list': () => T.Account[];
  'accounts.detect': (email: string) => Promise<T.Detected>;
  /** Signs in before saving; rejects with a plain-language reason if it can't. */
  'accounts.addImap': (input: { email: string; name: string; config: T.AccountConfig; password: string }) => Promise<T.Account>;
  /** Opens the system browser. Resolves once the person has finished signing in. */
  'accounts.addOAuth': (input: { provider: 'microsoft' | 'google'; email?: string; name?: string }) => Promise<T.Account>;
  'accounts.reauth': (id: string, password?: string) => Promise<void>;
  /** The person closed the window instead of finishing in the browser. */
  'accounts.cancelSignIn': () => void;
  'accounts.update': (id: string, patch: { name?: string; position?: number }) => void;
  'accounts.remove': (id: string) => Promise<void>;

  'folders.list': () => T.Folder[];
  'folders.create': (accountId: string, parentId: number | null, name: string) => T.Folder;
  'folders.rename': (id: number, name: string) => void;
  'folders.delete': (id: number) => void;
  'folders.favorite': (id: number, on: boolean) => void;
  'folders.markAllRead': (id: number) => void;
  /** Permanently deletes everything in the folder. */
  'folders.empty': (id: number) => void;

  'messages.layout': (q: T.MessageQuery) => T.ListLayout;
  'messages.page': (q: T.MessageQuery, offset: number, limit: number) => T.MessageRow[];
  /** Position of a message inside a query's result, or -1. */
  'messages.locate': (q: T.MessageQuery, id: number) => number;
  /** Ids for a contiguous range (shift-click, select all). */
  'messages.ids': (q: T.MessageQuery, offset: number, limit: number) => number[];
  'messages.get': (id: number) => Promise<T.MessageDetail | null>;
  /** quiet: an automatic change (opened long enough), so Undo skips over it. */
  'messages.setRead': (ids: number[], read: boolean, quiet?: boolean) => void;
  /** This and the four below return what to give messages.undo to take back exactly this, or null if there is nothing to take back. */
  'messages.setFlag': (ids: number[], flag: T.FlagState) => number | null;
  'messages.setCategories': (ids: number[], categories: string[]) => void;
  /** Gives them all this category, or takes it off if they all have it. null takes off every category. */
  'messages.categorize': (ids: number[], name: string | null) => void;
  'messages.move': (ids: number[], folderId: number) => number | null;
  'messages.archive': (ids: number[]) => number | null;
  'messages.junk': (ids: number[], junk: boolean) => number | null;
  /** To Deleted Items, or for good when permanent or already there. */
  'messages.delete': (ids: number[], permanent?: boolean) => number | null;
  /** What undo would take back, as in "Delete 2 messages". */
  'messages.undoable': () => string | null;
  /** Takes back the last move, delete, read, flag or category change, or the one with this number. Returns what was undone. */
  'messages.undo': (id?: number) => { id: number; label: string } | null;
  'messages.related': (id: number) => T.MessageRow[];
  'messages.source': (id: number) => Promise<string>;

  'compose.create': (input: { mode: T.ComposeMode; sourceId?: number; accountId?: string; mailto?: string; to?: T.Address[] }) => Promise<T.Draft>;
  'compose.load': (id: number) => Promise<T.Draft>;
  'compose.save': (draft: Omit<T.Draft, 'attachments' | 'savedAt'>) => T.Draft;
  'compose.attach': (id: number, files: { name: string; mime: string; data: Uint8Array; cid?: string }[]) => T.Draft;
  'compose.detach': (id: number, attachmentId: number) => T.Draft;
  /** Queues for sending. The person can still pull it back for undoSendSeconds. */
  'compose.send': (id: number) => Promise<{ outboxId: number; sendAfter: number }>;
  /** Pull a queued message back out of the Outbox; it becomes a draft again. */
  'compose.recall': (outboxId: number) => Promise<T.Draft | null>;
  'compose.retry': (outboxId: number) => void;
  /** Window closed: keep the draft and upload it to the server's Drafts folder. */
  'compose.close': (id: number) => void;
  'compose.discard': (id: number) => void;

  /** What would stay behind if Lookout closed now. Leaves out mail waiting for a time someone chose, and mail that was refused. */
  'outbox.unsent': () => Promise<T.Unsent[]>;
  /** Sends that mail now, without the wait in which it can be pulled back. */
  'outbox.sendNow': () => void;

  'attachments.read': (messageId: number, index: number) => Promise<{ name: string; mime: string; data: Uint8Array }>;
  'body.html': (messageId: number, opts: { images?: boolean; dark?: boolean; print?: boolean }) => Promise<string>;
  'body.part': (messageId: number, cid: string) => Promise<{ mime: string; data: Uint8Array } | null>;

  'contacts.list': (search?: string) => T.Contact[];
  'contacts.save': (c: T.ContactInput) => T.Contact;
  'contacts.delete': (id: number) => void;
  'contacts.suggest': (prefix: string) => T.Address[];

  'events.range': (start: number, end: number) => T.CalendarEvent[];
  'events.save': (e: T.EventInput) => T.CalendarEvent;
  'events.delete': (id: number) => void;
  'invites.respond': (messageId: number, response: 'accepted' | 'tentative' | 'declined') => Promise<void>;

  'tasks.list': () => T.Task[];
  'tasks.save': (t: T.TaskInput) => T.Task;
  'tasks.delete': (id: number) => void;

  'rules.list': () => T.Rule[];
  'rules.save': (r: T.RuleInput) => T.Rule;
  'rules.delete': (id: number) => void;
  /** Runs one rule over a folder now; returns how many messages it changed. */
  'rules.run': (id: number, folderId: number) => number;
  'categories.list': () => T.Category[];
  'categories.save': (c: T.Category[]) => void;

  'settings.get': () => T.Settings;
  'settings.set': (patch: Partial<T.Settings>) => T.Settings;

  'health.status': () => T.HealthStatus;
  'health.check': () => Promise<T.HealthStatus>;
  'health.backup': () => Promise<T.HealthStatus>;

  'import.start': (kind: 'pst' | 'mbox' | 'eml', paths: string[]) => string;
  'export.start': (folderId: number, format: 'mbox' | 'eml', path: string) => string;
  'jobs.cancel': (id: string) => void;

  'sync.now': (accountId?: string) => void;
}

/** Implemented by the main process: windows, dialogs and the operating system. */
export interface HostApi {
  'host.info': () => { platform: 'darwin' | 'win32' | 'linux'; version: string; dataDir: string; demo: boolean };
  'host.openCompose': (draftId: number) => void;
  'host.openMessage': (id: number) => void;
  /** Opens a new, reply or forward window in one step. */
  'host.compose': (input: { mode: T.ComposeMode; sourceId?: number; accountId?: string; mailto?: string; to?: T.Address[] }) => Promise<void>;
  /** The answer to the question about unsent mail: quit now, or carry on. */
  'host.quit': (go: boolean) => void;
  /** Closes the window that asked. */
  'host.closeWindow': () => void;
  /** Clipboard actions for ribbon buttons; pages have no clipboard access of their own. */
  'host.edit': (action: 'cut' | 'copy' | 'paste' | 'pasteAndMatchStyle') => void;
  'host.openLink': (url: string) => Promise<void>;
  'host.openAttachment': (messageId: number, index: number) => Promise<void>;
  /** Returns the saved path, or null when cancelled. index null saves every attachment to a folder. */
  'host.saveAttachment': (messageId: number, index: number | null) => Promise<string | null>;
  'host.pickFiles': (kind: 'attach' | 'image' | 'pst' | 'mbox' | 'eml' | 'theme') => Promise<{ path: string; name: string; mime: string; data?: Uint8Array }[]>;
  'host.pickSave': (suggested: string, kind: 'mbox' | 'folder' | 'theme') => Promise<string | null>;
  'host.saveText': (suggested: string, text: string) => Promise<string | null>;
  'host.print': (messageId: number) => Promise<void>;
  'host.showDataFolder': () => void;
  'host.setTitleColors': (bg: string, fg: string, page: string) => void;
  'host.setDefaultMailApp': () => boolean;
  'host.setBadge': (unread: number) => void;
  'host.confirm': (opts: { message: string; detail?: string; ok: string; cancel?: string; danger?: boolean }) => Promise<boolean>;
}

export type Api = EngineApi & HostApi;
export type Method = keyof Api;
export type Args<M extends Method> = Parameters<Api[M]>;
export type Result<M extends Method> = Awaited<ReturnType<Api[M]>>;
export type Handlers<A> = { [K in keyof A]: A[K] extends (...a: infer P) => infer R ? (...a: P) => R | Promise<Awaited<R>> : never };
