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
  /** Whether something works for an account. ask: once someone has allowed it with accounts.allow. no: not for this kind of account. */
  'accounts.can': (id: string, what: T.Permission) => Promise<'yes' | 'ask' | 'no'>;
  /** Opens the system browser to ask. Resolves once it has been allowed; rejects with a plain-language reason if it wasn't. */
  'accounts.allow': (id: string, what: T.Permission) => Promise<void>;
  /** Opens a mailbox that the person signed in to this account has been let into. */
  'accounts.addShared': (accountId: string, email: string, name?: string) => Promise<T.Account>;
  'accounts.update': (id: string, patch: { name?: string; position?: number }) => void;
  'accounts.remove': (id: string) => Promise<void>;
  /** What would be lost by removing it now, along with the shared mailboxes it opens: mail that hasn't been sent, drafts and messages that no server has (or not in their latest version), and other changes the server hasn't had yet. */
  'accounts.unsaved': (id: string) => { mail: number; kept: number; changes: number };

  'folders.list': () => T.Folder[];
  'folders.create': (accountId: string, parentId: number | null, name: string) => T.Folder;
  'folders.rename': (id: number, name: string) => void;
  /** To another folder of the same account, or null for the top level. */
  'folders.move': (id: number, parentId: number | null) => number | null;
  /** To Deleted Items with everything in it. For good if it's there already. */
  'folders.delete': (id: number) => number | null;
  'folders.favorite': (id: number, on: boolean) => void;
  'folders.markAllRead': (id: number) => void;
  /** Permanently deletes everything in the folder. */
  'folders.empty': (id: number) => void;

  'messages.layout': (q: T.MessageQuery) => T.ListLayout;
  'messages.page': (q: T.MessageQuery, offset: number, limit: number) => T.MessageRow[];
  /** Goes up whenever messages in this list come, go or change. The same before and after means that what was read in between belongs together. */
  'messages.version': (q: T.MessageQuery) => number;
  /** The folders these messages are in, each once. */
  'messages.folders': (ids: number[]) => number[];
  /** Position of a message inside a query's result, or -1. head: of its conversation's own row, also when that is open. */
  'messages.locate': (q: T.MessageQuery, id: number, head?: boolean | 'around') => number;
  /** Ids for a contiguous range (shift-click, select all). A conversation's row stands for all its messages in this list. */
  'messages.ids': (q: T.MessageQuery, offset: number, limit: number) => number[];
  /** The ids from one row to another, both included, wherever they are by now. head: the row of its conversation. None if one of the two has gone. */
  'messages.between': (q: T.MessageQuery, from: { id: number; head: boolean }, to: { id: number; head: boolean }) => number[];
  /** Those of these messages that are still in the folder the list is about. */
  'messages.still': (q: T.MessageQuery, ids: number[]) => number[];
  /** These messages by themselves, as rows of a list, newest first. */
  'messages.rows': (ids: number[]) => T.MessageRow[];
  'messages.grouping': () => { ready: boolean; share: number };
  'messages.get': (id: number) => Promise<T.MessageDetail | null>;
  /** quiet: an automatic change (opened long enough), so Undo skips over it. */
  'messages.setRead': (ids: number[], read: boolean, quiet?: boolean) => void;
  /** This and the four below return what to give messages.undo to take back exactly this, or null if there is nothing to take back.
   *  when: dates that are left out stay as they are. Clearing the flag clears them. */
  'messages.setFlag': (ids: number[], flag: T.FlagState, when?: Partial<T.FollowUp>) => number | null;
  'messages.setCategories': (ids: number[], categories: string[]) => void;
  /** Gives them all this category, or takes it off if they all have it. null takes off every category. */
  'messages.categorize': (ids: number[], name: string | null) => void;
  'messages.move': (ids: number[], folderId: number) => number | null;
  'messages.copy': (ids: number[], folderId: number) => number | null;
  'messages.archive': (ids: number[]) => number | null;
  'messages.junk': (ids: number[], junk: boolean) => number | null;
  /** To Deleted Items. true: for good. 'needed': for good only what is in Deleted Items or the Outbox already. Without it that stays where it is. */
  'messages.delete': (ids: number[], forGood?: boolean | 'needed') => number | null;
  /** What undo would take back, as in "Delete 2 messages". */
  'messages.undoable': () => string | null;
  /** Takes back the last move, delete, read, flag or category change, or the one with this number. Returns what was undone. */
  'messages.undo': (id?: number) => { id: number; label: string } | null;
  'messages.source': (id: number) => Promise<string>;

  /** attach: messages to put in a new one as files. */
  'compose.create': (input: { mode: T.ComposeMode; sourceId?: number; accountId?: string; mailto?: string; to?: T.Address[]; attach?: number[] }) => Promise<T.Draft>;
  'compose.load': (id: number) => Promise<T.Draft>;
  'compose.save': (draft: Omit<T.Draft, 'attachments' | 'savedAt'>) => T.Draft;
  'compose.attach': (id: number, files: { name: string; mime: string; data: Uint8Array; cid?: string }[]) => T.Draft;
  'compose.detach': (id: number, attachmentId: number) => T.Draft;
  'compose.file': (id: number, attachmentId: number) => { name: string; mime: string; data: Uint8Array };
  /** Queues for sending. The person can still pull it back for undoSendSeconds. at: the moment to send it, in ms, instead of now. */
  'compose.send': (id: number, at?: number) => Promise<{ outboxId: number; sendAfter: number }>;
  /** Another moment for a message that waits in the Outbox, or null to send it now. */
  'compose.reschedule': (outboxId: number, at: number | null) => void;
  /** Pull a queued message back out of the Outbox; it becomes a draft again. */
  'compose.recall': (outboxId: number) => Promise<T.Draft | null>;
  'compose.retry': (outboxId: number) => void;
  /** Window closed: keep the draft and upload it to the server's Drafts folder. */
  'compose.close': (id: number) => void;
  'compose.discard': (id: number) => void;

  /** What would stay behind if Outlookout closed now. Leaves out mail waiting for a time someone chose, and mail that was refused. */
  'outbox.unsent': () => Promise<T.Unsent[]>;
  /** Sends that mail now, without the wait in which it can be pulled back. */
  'outbox.sendNow': () => void;

  'attachments.read': (messageId: number, index: number) => Promise<{ name: string; mime: string; data: Uint8Array }>;
  'body.html': (messageId: number, opts: { images?: boolean; dark?: boolean; print?: boolean; find?: string[] }) => Promise<string>;
  /** Several messages to print, as one document. */
  'body.print': (messageIds: number[]) => Promise<string>;
  'body.part': (messageId: number, cid: string) => Promise<{ mime: string; data: Uint8Array } | null>;

  'contacts.list': (search?: string) => T.Contact[];
  'contacts.save': (c: T.ContactInput) => T.Contact;
  'contacts.delete': (id: number) => void;
  'contacts.suggest': (prefix: string) => T.Address[];
  /** People in the organisation's directory whose names or address start with this, best first. Without an account: from all that have a directory,
   *  and nobody when it can't be asked. With one: rejects with the reason, and no text gives the first of everyone, by name.
   *  complete: false when there may be others, because there are too many or a directory couldn't be reached. Then nobody is "the only one". */
  'directory.search': (text: string, accountId?: string) => Promise<{ people: T.DirectoryPerson[]; complete: boolean }>;
  /** The one with this address, or null. */
  'directory.person': (address: string) => Promise<T.DirectoryPerson | null>;
  /** As the server has them now. */
  'replies.get': (accountId: string) => Promise<T.AutomaticReplies>;
  /** Resolves to what the server made of it, and only once it has: nothing is saved for later. Only what differs from seen, or else from what is known, is sent. null: all of it. */
  'replies.set': (accountId: string, r: T.AutomaticReplies, seen?: T.AutomaticReplies | null) => Promise<T.AutomaticReplies>;
  /** As they were when the server was last asked, without asking it now. null: never yet. */
  'replies.known': (accountId: string) => T.AutomaticReplies | null;
  /** The accounts that answer mail by themselves at the moment, as far as is known. */
  'replies.on': () => string[];
  'groups.list': () => T.ContactGroup[];
  /** Without an id it is new. */
  'groups.save': (g: Omit<T.ContactGroup, 'id'> & { id?: number }) => T.ContactGroup;
  'groups.delete': (id: number) => void;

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
  /** What was searched for, newest first. Kept with the mail, because it says as much about people. */
  'searches.list': () => string[];
  'searches.add': (text: string) => string[];

  'settings.get': () => T.Settings;
  'settings.set': (patch: Partial<T.Settings>) => T.Settings;

  'key.status': () => T.KeyStatus;
  /** The recovery key, in nine groups of four. */
  'key.show': () => string;
  /** The person has it somewhere else now. */
  'key.kept': () => void;
  /** Only while the engine is locked. Both reject with a plain-language reason. */
  'key.enter': (recoveryKey: string) => Promise<void>;
  /** Begins with an empty mailbox. The locked one is kept in a folder beside it. */
  'key.startOver': () => Promise<void>;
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
  'host.compose': (input: { mode: T.ComposeMode; sourceId?: number; accountId?: string; mailto?: string; to?: T.Address[]; attach?: number[] }) => Promise<void>;
  /** The answer to the question about unsent mail: quit now, or carry on. */
  'host.quit': (go: boolean) => void;
  /** Closes the window that asked. */
  'host.closeWindow': () => void;
  /** Clipboard actions for ribbon buttons; pages have no clipboard access of their own. */
  'host.edit': (action: 'cut' | 'copy' | 'paste' | 'pasteAndMatchStyle') => void;
  'host.copyText': (text: string) => Promise<void>;
  /** Brings the main window forward and gives it a command. */
  'host.inMain': (command: string) => void;
  'host.openLink': (url: string) => Promise<void>;
  'host.openAttachment': (messageId: number, index: number) => Promise<void>;
  /** Returns the saved path, or null when cancelled. index null saves every attachment to a folder. */
  'host.saveAttachment': (messageId: number, index: number | null) => Promise<string | null>;
  /** The same for a file attached to a message that is being written. */
  'host.openAttached': (draftId: number, attachmentId: number) => Promise<void>;
  'host.saveAttached': (draftId: number, attachmentId: number) => Promise<string | null>;
  /** folder: a folder of them instead. */
  'host.pickFiles': (kind: 'attach' | 'image' | 'pst' | 'mbox' | 'eml' | 'theme', folder?: boolean) => Promise<{ path: string; name: string; mime: string; data?: Uint8Array }[]>;
  'host.pickSave': (suggested: string, kind: 'mbox' | 'folder' | 'theme') => Promise<string | null>;
  'host.saveText': (suggested: string, text: string) => Promise<string | null>;
  'host.print': (messageId: number | number[]) => Promise<void>;
  /** Moves the message on screen by this many pages. "end" when it can't go further, null when it isn't on screen (yet). */
  'host.turnPage': (messageId: number, pages: number) => Promise<'moved' | 'end' | null>;
  /** Marks these words in the message on screen and shows the nth of them, counted from 0 and going round. No words clears the marks. */
  'host.findInMessage': (messageId: number, words: string, nth: number) => Promise<{ count: number; at: number } | null>;
  'host.showDataFolder': () => void;
  /** What the mail engine said last, for windows that weren't there yet. */
  'host.engine': () => { state: T.EngineState; message?: string };
  /** Closes the app the usual way and opens it again. */
  'host.restart': () => void;
  'host.update': () => T.UpdateStatus;
  'host.checkUpdate': () => Promise<T.UpdateStatus>;
  /** Closes Outlookout the usual way, installs what is ready and starts it again. */
  'host.installUpdate': () => void;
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
