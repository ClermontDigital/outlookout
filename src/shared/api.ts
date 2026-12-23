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
  'messages.setFlag': (ids: number[], flag: T.FlagState) => void;
  'messages.setCategories': (ids: number[], categories: string[]) => void;
  'messages.move': (ids: number[], folderId: number) => void;
  'messages.archive': (ids: number[]) => void;
  'messages.junk': (ids: number[], junk: boolean) => void;
  /** To Deleted Items, or for good when permanent or already there. */
  'messages.delete': (ids: number[], permanent?: boolean) => void;
  /** Reverts the last move, delete, read or flag change. Returns what was undone. */
  'messages.undo': () => string | null;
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

  'attachments.read': (messageId: number, index: number) => Promise<{ name: string; mime: string; data: Uint8Array }>;
  'body.html': (messageId: number, opts: { images?: boolean; dark?: boolean; print?: boolean }) => Promise<string>;
  'body.part': (messageId: number, cid: string) => Promise<{ mime: string; data: Uint8Array } | null>;

  'contacts.list': (search?: string) => T.Contact[];
  'contacts.save': (c: T.ContactInput) => T.Contact;
  'contacts.delete': (id: number) => void;
  'contacts.suggest': (prefix: string) => T.Address[];

  'events.range': (start: number, end: number) => T.CalendarEvent[];
  'events.get': (id: number) => T.CalendarEvent | null;
  /** The whole series an event belongs to. With following: from this date on, as a series of its own would be. */
  'events.series': (id: number, following?: boolean) => T.EventSeries;
  /** Words from the title, place, people or notes. A series is found once, by its next date. */
  'events.search': (text: string) => T.CalendarEvent[];
  /** Saving a series by its own id changes all of it. */
  'events.save': (e: T.EventInput, part?: T.SeriesPart) => T.CalendarEvent;
  'events.delete': (id: number, part?: T.SeriesPart) => void;
  /** Puts back what was deleted last, if it was this. null if that's no longer possible. */
  'events.restore': (id: number) => T.CalendarEvent | null;
  /** Answer a meeting from the calendar. */
  'events.respond': (id: number, response: T.Answer) => Promise<void>;
  /** Resolves to false when this was already the answer, so nobody was written to again. */
  'invites.respond': (messageId: number, response: T.Answer) => Promise<boolean>;

  'reminders.list': () => T.Reminder[];
  'reminders.snooze': (keys: string[], until: number) => void;
  'reminders.dismiss': (keys: string[]) => void;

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
  /** Shows a message, an event or a task where it is, in the main window. */
  'host.showItem': (what: 'message' | 'event' | 'task', id: number) => void;
  /** The window with everything that is due. */
  'host.showReminders': () => void;
  /** Opens a new, reply or forward window in one step. */
  'host.compose': (input: { mode: T.ComposeMode; sourceId?: number; accountId?: string; mailto?: string; to?: T.Address[] }) => Promise<void>;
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
