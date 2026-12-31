import type { SearchWord } from './found.ts';

export type AccountKind = 'graph' | 'imap' | 'local';
export type FolderRole = 'inbox' | 'drafts' | 'sent' | 'trash' | 'junk' | 'archive' | 'outbox';

export interface Address { name: string; address: string }

export interface AccountStatus {
  state: 'idle' | 'syncing' | 'offline' | 'auth' | 'error';
  /** Plain-language text, shown in the status bar as is. */
  message?: string;
  progress?: { done: number; total: number };
  lastSync?: number;
}

export interface ServerConfig { host: string; port: number; security: 'tls' | 'starttls' | 'none'; username: string }

export interface AccountConfig {
  imap?: ServerConfig;
  smtp?: ServerConfig;
  /** How imap/smtp sign in. Graph accounts are always microsoft. */
  auth?: 'password' | 'microsoft' | 'google';
  /** A shared mailbox: the account whose sign-in opens it. Its email is the mailbox's own address. */
  sharedFrom?: string;
  /** What the organisation calls a shared mailbox. Its mail goes out under that name, whatever somebody calls it here. */
  sharedName?: string;
}
/** Things Microsoft 365 offers beyond mail. A person, or their administrator, may have to allow one before it works. */
export type Permission = 'replies' | 'directory' | 'shared';

export interface Account {
  id: string; kind: AccountKind; email: string; name: string;
  config: AccountConfig; status: AccountStatus; position: number;
  /** Of a shared mailbox whose calendar can't be opened (none) or only be looked at (read). */
  calendar?: 'none' | 'read';
}

export interface Folder {
  id: number; accountId: string; parentId: number | null; name: string; role: FolderRole | null;
  total: number; unread: number; favorite: boolean; position: number;
  /** Deleted Items on a server that keeps no folders in there: of a deleted folder only the mail is left. */
  flat?: boolean;
}

export type FlagState = 0 | 1 | 2; // none, flagged, complete
export type Importance = 0 | 1 | 2; // low, normal, high

export interface MessageRow {
  id: number; accountId: string; folderId: number;
  subject: string; fromName: string; fromAddr: string; to: string;
  received: number; size: number; preview: string;
  isRead: boolean; flag: FlagState; isAnswered: boolean; isForwarded: boolean; isDraft: boolean;
  importance: Importance; hasAttachments: boolean; categories: string[];
  /** In the Outbox: the moment somebody chose for it to go. */
  sendAt?: number;
  /** Follow-up: the days it starts and is due (their first moment), and when to remind. */
  flagStart: number | null; flagDue: number | null; remindAt: number | null;
  /** In a list of conversations: this is the newest of several. */
  conversation?: Conversation;
  /** In a list of conversations: this is one of those in an open one. elsewhere: it is in another folder. */
  within?: { id: number; elsewhere: boolean };
}
/** ids: its messages in this list, newest first. The counts are of those. others: how many more are in other folders. people: whoever is in it, there too, last one first. */
export interface Conversation {
  id: number; ids: number[]; others: number; people: string[]; open: boolean;
  unread: number; attachments: number; important: number; categories: Record<string, number>;
  /** Those with a flag, and those where the follow-up is done. */
  flagged: number[]; done: number[];
}
export type FollowUp = Pick<MessageRow, 'flagStart' | 'flagDue' | 'remindAt'>;

export interface AttachmentInfo { index: number; name: string; mime: string; size: number; inline: boolean; blocked: boolean }

export interface MessageDetail extends MessageRow {
  toList: Address[]; ccList: Address[]; bccList: Address[]; replyTo: Address[];
  attachments: AttachmentInfo[];
  /** ready: body can be shown at outlookout://mail/<id>. pending: being downloaded, wait for a body-ready event. */
  body: 'ready' | 'pending' | 'unavailable';
  bodyError?: string;
  /** Why this message is nowhere but on this computer, if the server wouldn't have it. */
  onlyHere?: string;
  hasRemoteImages: boolean;
  invite: (InviteInfo & InviteState) | null;
  /** Set for messages waiting in the Outbox. */
  outbox?: { state: 'queued' | 'sending' | 'failed' | 'uncertain'; error?: string; sendAfter: number; /** The moment somebody chose for it, rather than the short wait that lets you undo. */ sendAt?: number;
    /** The server was asked whether it has gone, and nobody can tell. */ unclear?: boolean };
}

/** Mail that hasn't left yet. */
export interface Unsent { id: number; subject: string; to: string; sending: boolean; error?: string }

export type MessageFilter = 'all' | 'unread' | 'flagged' | 'attachments' | 'important';
export type MessageSort = 'date' | 'from' | 'subject' | 'size';

export interface MessageQuery {
  /** folder id, or 'inboxes' for every account's inbox together. */
  folder: number | 'inboxes';
  filter: MessageFilter; sort: MessageSort; desc: boolean;
  /** Outlook search syntax: from: to: subject: hasattachment:yes is:unread received:last week category:"Blue category" in:Projects */
  search?: string;
  scope?: 'folder' | 'account' | 'all';
  /** Also look in Junk Email and Deleted Items when searching a whole mailbox. */
  everywhere?: boolean;
  /** One row for each conversation. Only together with sort 'date' and without a search; otherwise this and the next two change nothing. */
  conversations?: boolean;
  /** Also show what is in other folders of the same conversation, except in Junk Email and Deleted Items. */
  others?: boolean;
  /** The conversations that are open: each has a row for every message below its own. */
  open?: number[];
  /** A message that stays in a list of unread ones or of conversations though it no longer fits the filter, because it is being read. Not for a search. */
  keep?: number;
}

/** count: rows, those of opened conversations included. conversations: without them. */
export interface ListGroup { key: string; label: string; count: number; conversations?: number }
export interface ListLayout {
  total: number; groups: ListGroup[]; conversations?: number;
  /** Which rows are followed by the messages of an open conversation, from the top down, and how many of those there are. */
  opened?: { row: number; lines: number }[];
  /** What messages.version said when this was read. */
  version?: number;
  /** For a search: the words to mark, what wasn't understood, and how many more are in Junk Email and Deleted Items. */
  found?: { words: SearchWord[]; notes: string[]; aside: number };
}

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

export interface DraftAttachment { id: number; name: string; mime: string; size: number; cid?: string }

export interface Draft {
  id: number; accountId: string; mode: ComposeMode; sourceId: number | null;
  to: Address[]; cc: Address[]; bcc: Address[];
  subject: string; html: string; importance: Importance; readReceipt: boolean;
  attachments: DraftAttachment[]; savedAt: number;
}

export interface Contact {
  id: number; accountId: string; name: string; company: string; title: string;
  emails: string[]; phones: { label: string; number: string }[]; address: string; notes: string;
}
export type ContactInput = Omit<Contact, 'id'> & { id?: number };
/** People who are written to together. Kept on this computer, for all accounts. */
export interface ContactGroup { id: number; name: string; members: Address[] }

/** Someone in the organisation's directory. What the organisation doesn't tell is empty. */
export interface DirectoryPerson {
  accountId: string; id: string; name: string; address: string; title: string; department: string; office: string; company: string;
  phones: { label: string; number: string }[];
}

/** Out of office. */
export interface AutomaticReplies {
  /** scheduled: from start to end, and off again after that. Whether they go out right now: shared/replies.ts. */
  status: 'off' | 'on' | 'scheduled'; start: number | null; end: number | null;
  /** Who outside the organisation gets an answer. */
  outsiders: 'none' | 'contacts' | 'all';
  /** HTML. */
  inside: string; outside: string;
  /** Somebody's own account, with no organisation around it. There is one text, in inside, and everybody gets it. */
  personal?: boolean;
}

/** Where a newer version of Outlookout stands. */
export interface UpdateStatus {
  /** off: switched off, or this copy can't, and then message says why. ready: installed when Outlookout closes. installing: about to close for it.
   *  manual: there is one, but it has to be installed by hand. Without a version, it couldn't be found out for so long that somebody should look. */
  state: 'off' | 'current' | 'checking' | 'downloading' | 'ready' | 'installing' | 'manual' | 'failed';
  /** The newer one. */
  version: string | null;
  /** 0 to 1. */ progress: number | null;
  /** Plain language: why, for failed, manual and off, and what to expect, for ready. */
  message: string | null; checked: number | null;
}

export interface Attendee { name: string; address: string; response: 'none' | 'accepted' | 'tentative' | 'declined' | 'organizer' }

export interface CalendarEvent {
  id: number; accountId: string; subject: string; location: string; notes: string;
  start: number; end: number; allDay: boolean;
  showAs: 'free' | 'tentative' | 'busy' | 'oof' | 'elsewhere';
  category: string; reminderMinutes: number | null; attendees: Attendee[]; organizer: string;
  recurring: boolean; isMeeting: boolean;
  /** For a series, or one date of it: what the whole series goes by. null when that isn't known here. */
  seriesId: number | null;
  /** null when it doesn't repeat. */
  repeat: Repeat | null;
  /** To a meeting someone else called: what was answered. null for anything of your own. */
  response: 'none' | Answer | null;
  /** The organizer has called it off. */
  cancelled: boolean;
}
export type EventInput = Omit<CalendarEvent, 'id' | 'recurring' | 'isMeeting' | 'organizer' | 'seriesId' | 'repeat' | 'response' | 'cancelled'> & { id?: number; repeat?: Repeat | null };
export type Answer = 'accepted' | 'tentative' | 'declined';
/** Which dates of a series are meant. The whole series has an id of its own. */
export type SeriesPart = 'one' | 'following';

/** How an event repeats. Days and dates are those on the clock where the series was made. */
export interface Repeat {
  /** other: in a way that is shown correctly but can't be described here. Saving it back leaves it as it is. */
  every: 'day' | 'week' | 'month' | 'year' | 'other'; interval: number;
  /** Weeks: the days it falls on, 0 for Sunday. With nth: the day that is counted, or several to choose from, such as Monday to Friday. */
  days: number[];
  /** Months and years: the nth of those days, -1 for the last. null goes by the date instead. */
  nth: number | null;
  /** Day of the month. In a month that is too short, its last day. */
  date: number;
  /** Years: 1 to 12. */
  month: number;
  /** The last day it may fall on, as 2027-03-31, or how many times. Neither: no end. */
  until: string | null; count: number | null;
}
/** A series as a whole. Its times are those of its first date. */
export interface EventSeries extends CalendarEvent {
  /** How many of its dates were changed or deleted by themselves. They go back to the pattern when that changes. */
  changed: number;
  /** Whose clock it goes by, when that isn't this computer's. */
  zone: string | null;
}

export interface InviteInfo {
  uid: string; method: 'REQUEST' | 'CANCEL' | 'REPLY' | 'PUBLISH'; subject: string; location: string;
  start: number; end: number; allDay: boolean; organizer: string; recurring: boolean;
}
/** Where an invitation stands now, which can be further on than the message about it. */
export interface InviteState {
  answer: Answer | null;
  /** What it is in the calendar, if it's there. */
  eventId: number | null;
  /** A later message about the same meeting has come: changed it, or called it off. */
  since: 'changed' | 'cancelled' | null;
}

/** Something to be reminded of: an event now, and anything else with a time to be reminded at. */
export interface Reminder {
  /** Names the reminder, not just the thing: another date of a series, or a new time, is another reminder. */
  key: string;
  kind: 'event' | 'task' | 'message'; id: number; subject: string; location: string;
  /** When it starts or is due. */
  start: number; end: number; allDay: boolean;
}

export interface Task {
  id: number; accountId: string; subject: string; notes: string; due: number | null;
  done: boolean; importance: Importance;
  /** Set when this row is a flagged email shown in the to-do list. */
  messageId: number | null;
}
export type TaskInput = Omit<Task, 'id' | 'messageId'> & { id?: number };

export interface Category { name: string; color: string }

export interface Rule {
  id: number; name: string; enabled: boolean; position: number; stop: boolean;
  conditions: { from?: string; to?: string; subject?: string; body?: string; hasAttachment?: boolean };
  actions: { moveTo?: number; markRead?: boolean; flag?: boolean; category?: string; delete?: boolean };
}
export type RuleInput = Omit<Rule, 'id' | 'position'> & { id?: number };

export interface Signature { id: string; name: string; html: string }

export interface Settings {
  /** id of a built-in theme, or of an entry in customThemes. */
  theme: string;
  customThemes: Theme[];
  skin: SkinId;
  density: 'compact' | 'normal' | 'roomy';
  /** Menus, panels and pages glide instead of jumping. Always off if the computer asks for less motion. */
  animations: boolean;
  ribbon: 'classic' | 'simplified';
  readingPane: 'right' | 'bottom' | 'off';
  folderPaneWidth: number; listWidth: number; listHeight: number;
  /** Percent. zoom is for the text of messages only; textSize for everything in every window. */
  zoom: number; textSize: number;
  folderPaneOpen: boolean;
  remoteImages: 'ask' | 'always';
  markReadSeconds: number;
  undoSendSeconds: number;
  notifications: boolean;
  signatures: Signature[];
  /** By account id: which signature new messages start with, and which one replies and forwards do. */
  signatureFor: Record<string, { new: string | null; reply: string | null }>;
  replyFont: string; replySize: number;
  weekStart: 0 | 1; workStart: number; workEnd: number;
  /** The list shows conversations rather than single messages. With what belongs to them in other folders, or without. */
  conversations: boolean; conversationsElsewhere: boolean;
  /** Newer versions are looked for and downloaded by themselves, and installed when Outlookout closes. */
  updates: boolean;
  microsoftClientId: string; googleClientId: string; googleClientSecret: string;
}

// ---- appearance -------------------------------------------------------------------------------

export type SkinId = 'modern' | 'classic' | 'soft';

/** Every colour the interface uses. Skins change shape and spacing; themes change only these. */
export interface ThemeColors {
  titleBg: string; titleFg: string; searchBg: string; searchFg: string;
  accent: string; accentHover: string; accentFg: string; link: string;
  appBg: string; paneBg: string; listBg: string; readingBg: string;
  ribbonBg: string; railBg: string; railFg: string; railActive: string;
  text: string; text2: string; text3: string; border: string;
  hover: string; selected: string; selectedInactive: string; unread: string;
  flag: string; danger: string; infoBg: string; infoBorder: string;
}
export interface Theme { id: string; name: string; base: 'light' | 'dark'; colors: ThemeColors; font?: string }

// ---- mailbox health ---------------------------------------------------------------------------

export interface HealthEvent { at: number; level: 'ok' | 'info' | 'repair' | 'problem'; text: string }
export interface HealthStatus {
  dataDir: string; indexBytes: number; contentBytes: number; searchBytes: number;
  messages: number; bodies: number; indexed: number;
  contentFiles: { n: number; bytes: number; ok: boolean }[];
  backups: { file: string; at: number; bytes: number; verified: boolean }[];
  lastCheck: number | null; checking: boolean; events: HealthEvent[];
}

export interface JobProgress {
  id: string; kind: 'import' | 'export'; label: string;
  done: number; total: number | null; state: 'running' | 'done' | 'failed' | 'cancelled'; message?: string;
}

export interface Detected {
  kind: 'microsoft' | 'google' | 'imap' | 'unknown'; provider: string;
  config: AccountConfig; note?: string;
  /** Microsoft only lets registered apps sign in, and this copy of Outlookout doesn't have its registration's ID. */ needsId?: boolean;
}

export type EngineState = 'ready' | 'restarting' | 'repairing' | 'locked';
/** How the mail on this computer is protected. */
export interface KeyStatus {
  /** on: all of it is encrypted. going: what is left from before is being encrypted. next: it begins when the app is next opened. off: this computer can't keep a key. */
  state: 'on' | 'going' | 'next' | 'off';
  /** Why it isn't encrypted. */ why?: string; /** Files that anyone can still read. */ left: number;
  /** When the recovery key was last saved somewhere else. */ kept: string | null; /** Messages that are only on this computer. */ alone: number;
  /** The key that was saved earlier is no longer the one in use. */ changed?: boolean;
}

export type OutlookoutEvent =
  | { type: 'folders' }
  | { type: 'accounts' }
  | { type: 'messages'; folderIds: number[] }
  /** Nothing in these folders has changed but which messages belong together. */
  | { type: 'conversations'; folderIds: number[] }
  /** How far putting conversations together is, from 0 to 1. Until it's ready, lists have a row for each message. */
  | { type: 'grouping'; ready: boolean; share: number }
  | { type: 'body-ready'; id: number }
  | { type: 'new-mail'; messages: MessageRow[] }
  | { type: 'settings'; settings: Settings }
  | { type: 'calendar' } | { type: 'contacts' } | { type: 'tasks' }
  | { type: 'job'; job: JobProgress }
  | { type: 'health' }
  /** An account's automatic replies are different now. on: whether they go out at the moment. */
  | { type: 'replies'; accountId: string; on: boolean }
  | { type: 'update'; update: UpdateStatus }
  /** What is due now, soonest first. fresh: the keys of those that have only just come up. */
  | { type: 'reminders'; due: Reminder[]; fresh: string[] }
  /** locked: the mail is encrypted and the key can't be had. */
  | { type: 'engine'; state: EngineState; message?: string }
  | { type: 'link-hover'; url: string }
  | { type: 'command'; command: string }
  /** A shortcut pressed while focus was inside a message body. mod is Ctrl, or Cmd on a Mac. */
  | { type: 'key'; key: string; mod: boolean; shift: boolean; alt: boolean; ctrl: boolean }
  | { type: 'show'; what: 'message' | 'event' | 'task'; id: number };
