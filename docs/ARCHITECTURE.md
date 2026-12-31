# How Outlookout is built

```
 windows (sandboxed web pages)        src/renderer
        │  one request channel, one event channel
 main process: windows, dialogs, OS   src/main
        │
 mail engine: a separate process      src/engine
        ├─ store/      index, content files, search, backups
        ├─ sync/       Microsoft Graph, IMAP and SMTP, sign-in
        ├─ importers/  PST, MBOX, EML
        └─ manager.ts  one loop per account
```

The engine is plain Node with no Electron imports, so all of it runs in ordinary tests. If it crashes, or stops answering for 45 seconds, the windows stay open and it's started again.

## The mail store

Three kinds of file, each with a different job (`src/engine/store`):

| File | Holds | If it's damaged |
|---|---|---|
| `index.db` | Folders, message headers, flags, drafts, calendar, contacts, and changes waiting to be sent | Restored from the newest good backup, then topped up from the content files |
| `content/0001.db`, `0002.db`… | The messages themselves, compressed, each with a SHA-256 checksum. A new file starts at about 1 GB | Everything still readable is copied out; the rest is downloaded again |
| `search.db` | Full-text index | Deleted and rebuilt |
| `profile.sealed`, `calendar.sealed` | Second copies of accounts, folders, rules and settings, and of the calendar, contacts and tasks kept only on this computer | Written again from the index |

The first three are SQLite databases in write-ahead-log mode, and all of them are [encrypted](#encryption). The first two use `synchronous=FULL` and, on macOS, `fullfsync`, because an ordinary sync there leaves data in the drive's own cache.

Rules the code keeps to:

1. **Content before reference.** A message's content is on disk before the index mentions it. A crash in between leaves an unused copy, never a message that points at nothing.
2. **One owner.** Files are opened with an exclusive lock, so a second copy of Outlookout can't write to them. `mail.db` is held open for the same reason: it was the index before 0.3.0, and is now an almost empty file that tells older versions to leave this mailbox alone.
3. **Local disk only.** Mail lives in `%LOCALAPPDATA%\Outlookout` or `~/Library/Application Support/Outlookout`, never the roaming profile, which may be a network share.
4. **Check after a crash.** A normal exit leaves a marker. If it's missing, the index is checked before use.
5. **Only proven damage starts a repair.** That means SQLite reporting a corrupt file, or a checksum that doesn't match. A full disk, a locked file or a refused permission is *not* damage: everything stays where it is and is tried again. Nor is a missing content file, which an antivirus program may have taken: Outlookout says so, fetches what a server also has, keeps every reference, and reads the file again when it's back. Its number is never reused.
6. **Nothing is given up before its replacement is safe.** The old file is set aside only once the restored one is recorded on disk, so a crash during a repair just means repairing again. Repairs run while the app is in use.
7. **Backups are proved.** Every backup gets a full integrity check before it's kept. Because it's a page-for-page copy, that checks the live index too.
8. **Damaged files are kept.** They're moved to `quarantine/`. Damaged content files stay there; of damaged indexes, the newest few are kept.
9. **An empty index isn't a new mailbox.** A power cut can leave a file with nothing in it. If anything else of the mailbox is there, that counts as damage, and the index is restored.
10. **The content files can rebuild the index.** Each item records its account, folder and state, and accounts, folders, rules, contact groups and settings are also kept in `profile.sealed`; what is in the calendar, contacts and tasks only here is in `calendar.sealed`. Unsent mail comes back as a draft, never as something that might be sent twice. A content file that wasn't there during a rebuild is gone through when it turns up.
11. **No message can stop the app twice.** Messages being read are noted on disk (`careful.ts`). One that crashes or hangs the engine is left alone from then on, and shown as unreadable.
12. **A removed account is really removed**, from the index, the content files, the search index and the backups. The exception is a damaged file already in `quarantine/`, which can still hold its mail.

What this can't protect: mail that exists *only* on this computer and sits in the exact part of a disk that failed. Synced mail is downloaded again; imported archives should be backed up like any other files.

## Encryption

Everything in the mail folder that says anything about the mail is encrypted (`store/keys.ts`, `db.ts`, `sealing.ts`). [Your recovery key](RECOVERY.md) is about what that means for people.

- **Every page is sealed.** SQLite comes from [SQLite3 Multiple Ciphers](https://github.com/utelle/SQLite3MultipleCiphers), and each page of 4 KB is encrypted with ChaCha20 and has a Poly1305 tag. So a page that is damaged or forged is noticed when it's read, before anything is done with what's on it. Ordinary SQLite only notices damage that breaks its own structure. What the tag can't show is that a page, or a whole file, is an older one of the same mailbox.
- **One secret for each mailbox**, 160 random bits. The index, the search file and each content file have keys of their own, worked out from the secret with HKDF, so a page from one can't pass for a page of another. The index shares its key with its backups. The recovery key is the secret itself in letters, with four more that find typing mistakes.
- **`key.json` holds the secret**, locked by the computer's safe (`safeStorage`: DPAPI on Windows, the keychain on a Mac), in three places: the mail folder, `backup/` and `content/`. On Windows the app's own note of how that safe is opened is kept with it, because losing `Local State` must not mean losing the mail (`src/main/safe.ts`).
- **A key has to prove itself first.** A mailbox that is there already is only encrypted once a later start of the app has opened its key. Whatever is wrong with the safe then shows before anything depends on it. Without a safe the mail stays as it was, and Options says so.
- **Getting there costs no downtime and no trust.** The index is encrypted at the start, under another name, and takes the old one's place in one step. The content files follow one by one while the app is in use. Each item is checked against its checksum on the way, and the old file is used until the new one is complete. An item keeps its row number, because a search through the file may be going on. If encrypting the index ends the app twice, the mail stays as it was for a day, so that it can be used. `test/unit/sealed.test.ts` kills the app before every single change it makes to the disk.
- **What isn't encrypted isn't trusted.** Once the encrypted index exists, an index, a backup, an account list or a search file that anyone could read counts as damaged and is set aside. Otherwise somebody could put one there and have the mail written into it. The exceptions are the backups that the conversion wrote down in `before.sealed`, until there is an encrypted one, and content files, because throwing away real mail would be worse than taking in a message somebody planted.
- **An old mailbox copied over a new one** is what people do on a new computer, so its `mail.db` is never just deleted. If nothing has been done with the encrypted mailbox yet, the old one takes its place and is encrypted. Otherwise the old index goes to `quarantine/` as `copied-…`, and the content files are gone through for mail the index doesn't know.
- **A key that can't be opened is not damage.** `Locked` stops everything before a single file has been touched, and the window asks for the recovery key. So does a key that belongs to other mail.
- **Damage is not a missing key.** A file that has lost its beginning can't say whether it's encrypted, so up to 32 of its other pages are asked (`judge` in `firstpage.ts`): with the key by their tags, and without it by whether they look like pages of a database.
- **Damage stays small.** One wrong byte would make a whole page unreadable, with everything on it. So a content file that is known to be damaged is read without checking the tags: every item has a checksum of its own, and only the item that was hit is lost. If the first page is hit, which SQLite needs for opening the file, it's made again (`firstpage.ts`). If one of the pages is hit that lead to all the others, every page is read by itself and its items are taken from there (`salvage.ts`).
- **Small files** (`*.sealed`) use AES-256-GCM, and so do files in `quarantine/`, in pieces of 1 MB.
- **Not encrypted:** `key.json`, which only says which key it is; the marks for a clean exit; `reading`, with the checksums of messages that are being read at that moment; and file names. File sizes and dates show roughly how much mail there is and when it came.

`scripts/open-mailbox.ts` gets the mail out with nothing but the content files and the recovery key.

## Folders, copies and search

- **A deleted folder moves under Deleted Items** with everything in it, and Undo or moving it brings it back. Some servers can't keep folders in there. For those only the mail goes to Deleted Items and the folder is removed, and Undo makes it again under its old number, so rules still find it.
- **A rule whose folder is deleted does nothing at all**, and Mailbox Health says so. Half a rule could mark mail as read that nobody would see.
- **Nothing is deleted for good unasked.** `messages.delete` leaves alone what is in Deleted Items already, unless the call says that someone was asked about it. So a second press of Delete, or a list that hasn't caught up yet, can't destroy anything.
- **Copies share one stored item.** Its label lists each copy that no server could bring back under `also`, so a rebuild makes them again. A copy deleted after the last backup returns if that backup has to be used: that's better than the chance of losing real mail.
- **Search** (`store/query.ts`) turns what was typed into a query, plus the words to mark and a note for anything it didn't understand. Dates are read in the order this computer uses. Searching a whole mailbox leaves out Junk Email and Deleted Items, and says how many more are in there.

## Conversations

- **Which messages belong together** is worked out one message at a time (`store/threads.ts`). Microsoft says so itself, and that settles it. Elsewhere a message joins the one it answers, by Message-ID, In-Reply-To and References, as long as the subject is about the same thing. `names` remembers ids that were only mentioned, so mail can arrive in any order. Senders choose those ids, so a conversation never holds more than 250 messages, and the next one starts another.
- **Only for those who look at them** (`store/grouping.ts`). Keeping conversations writes about as much again as storing the mail does. So with the view off there are no triggers for it and its tables are empty; all that is recorded is `messages.thread_key`: what Microsoft calls the conversation, or the first message this one mentions. The rest is read from the messages themselves, where they have been downloaded. Turning the view on goes through all mail in steps of about 15 ms and rests as long as each took. How far it is gets saved in the same transaction, so it carries on after a crash, and mail that comes meanwhile goes in at once. Until all is done the list has a row for each message, and the status bar says how far it is. Then the rows come together like any others that turn out to belong together, so what is selected stays exactly that. Turning the view off takes the triggers and everything in the tables out within a minute. The next time starts from the messages themselves, so nothing that happened in between can be missing.
- **The database keeps the list.** `grouped` says which conversation each message is in, with what a list shows of it. `conversations` has one line for each conversation in a folder, and for each filter, with its newest message. Triggers keep both in the same transaction as the messages, as with the folder counts. So neither the size of the folder nor of the mailbox matters to opening it, and nothing can be out of step after a crash or a repair.
- **The engine places every row** (`store/conversations.ts`). An open conversation has a row for each of its messages, counted and paged like any other, so the list in the window (`mail/list.ts`) has one way of dealing with rows. What someone selects is always the messages themselves: mail that joins a conversation later isn't deleted with it. A closed conversation is selected as a whole, but one message that was clicked or asked for by name never brings the others along: its conversation is opened around it. `test/unit/mail-list-live.test.ts` runs that list against the real engine, with random clicks and random delays.

## Sync

Every change is applied to the local store at once and queued in the `ops` table in the same transaction. Each account's loop sends queued changes in order, then fetches what's new, then waits. A message with changes still queued ignores what the server says about it, so nothing you did is undone by a slow connection.

- **Microsoft 365** uses Microsoft Graph delta queries with immutable ids. The position is saved after every page, so an interrupted download carries on where it stopped. A folder's counts show that something changed in it, but not when a draft was rewritten or one message came as another went. So the Inbox, Drafts and the folders in use are asked every time, and all others in turn, within Microsoft's limits.
- **Drafts** can be changed on two devices at once. Outlookout remembers which version of the server's copy it has, and only replaces or deletes that version. If there is a newer one, both are kept, and the one written here gets the category "From this computer". A draft that is opened and closed without a change sends nothing.
- **IMAP** compares message numbers, uses IDLE for new mail and CONDSTORE where the server has it, and copes with renumbered folders by matching on Message-ID, size, time, subject and sender together.
- **Sending** marks a message as sending on disk first. If Outlookout stops before hearing back, it asks you to check rather than risk sending twice. `send()` resolves as soon as the server has taken a message, and the first thing after that is moving it from the Outbox to Sent Items. Anything slow, such as looking for the server's own copy, belongs in the queued change that follows. A time chosen with Send later is kept as `sendAt` in the envelope: a due time far ahead without it means the clock was wrong, and the message goes at once.
- **A message the server won't hand over** is asked for again after 5 minutes, 30 minutes, 2 hours, 8 hours, and then daily, and at once when someone opens it. A folder or account that refuses everything rests for a while (`refusals.ts`), so it never holds up the others.
- **Mail only this computer has** and mail whose number the server is changing both have no `remote_id`. `was_there` tells them apart: 1 means the server has had it, so if it's gone there it can go here too. With 0 it's never deleted by a sync.
- **Undo** is a list of actions in `mailstore.ts`, each with the messages it was about, so a notice can take back its own action even when others came after it. What rules do never goes on it.

### Shared mailboxes

A mailbox opened with someone's own sign-in is an account of its own, with its own folders, queue and outbox. `config.sharedFrom` names the account whose sign-in opens it.

- **Other people work in it too.** What follows from that is decided in one place, `isShared` in `src/shared/accounts.ts`, and its twin for SQL, `OWN` in `store/db.ts`: no All Inboxes, badge, notifications, reminders of events or rules, and no contacts or tasks kept in it. Anything new that goes through all accounts should ask there.
- **Requests** are written for `/me`. `graph-http.ts` sends them to `/users/{address}` instead, also inside batches.
- **A refusal isn't believed at once.** When access ends, Microsoft may answer that a message or folder doesn't exist. So after a 403, 404 or 410, `open()` asks for the mailbox itself, and then the question is asked once more. If the mailbox doesn't open, the error is `closed`: nothing is deleted here, queued changes wait, and it's tried again every 10 minutes.
- **Sending** needs a permission of its own, and the copy can be filed with the sender or nowhere. `went()` looks in both mailboxes before it says that a message didn't go. `filed()` waits a few seconds for the server's copy, and counts only what is in Sent Items. If no copy turns up, ours is added there, and `twice()` takes ours away again if the server's comes later. Files that need an upload session can only be added to a message in the person's own mailbox, so `send()` hands those messages to a provider for that one. It checks that From is the shared address before it sends.
- **What Microsoft doesn't document** for other people's mailboxes has a second way: lists instead of delta queries for mail and calendar, and an ordinary delete instead of `permanentDelete`.
- **Removing** the account that opens a mailbox removes the mailbox from this computer in the same transaction.

## The calendar

- **A repeating event is one row**, the *master*: its first date, its rule as iCalendar writes it, and the time zone whose clock it goes by, so nine o'clock stays nine o'clock when the clocks change. For a calendar kept on this computer the dates are worked out as they're looked at (`repeat.ts`, `store/calendar.ts`), so a series without an end takes no space. Only a date changed by itself gets a row, and deleted ones are listed in the master.
- **Microsoft 365 lists the dates itself**, and each has a row. `graph-repeat.ts` translates the rule both ways.
- **Every date has an id that lasts**, made from its series and the day it was planned for. It stays the same when that date is changed or moved.
- **Changing "this and following"** ends the series before that date and starts a new one.
- **An imported series keeps its rule** if Outlookout can also show and edit that rule. Otherwise its dates become separate events, up to two years ahead.
- **Invitations** (`invites.ts`) are matched to one entry by the meeting's id. The `invites` table holds the newest version seen and your answer, also for meetings that aren't in the calendar, so an older message never undoes a newer one.
- **Reminders** (`reminders.ts`) come from sources: the calendar, flagged mail, and anything else that can say what's due. Each source stores what was dismissed or put off, so a restart changes nothing.

**Follow-up dates** (`flag_start`, `flag_due`) are days without a time, so they stay on the same day when the computer changes time zone. Microsoft 365 keeps them with the message. IMAP only knows whether a message is flagged, so there the dates live in the index and, for a rebuild, in the label of the message's content.

## Looking people up

`directory.ts` asks Microsoft 365 who works at the organisation: Outlook's Global Address List.

- **It never waits in your way.** Contacts and recent addresses come at once, and people from the directory follow below them. A field asks one question at a time, and only the newest answer counts (`newest.ts`).
- **It's kept in memory only**, for ten minutes, and never on disk. Two accounts of one organisation are asked once.
- **Silence or a reason.** While you type, a directory that can't be reached or isn't allowed simply finds nobody. In the Address Book, where you chose it, you're told why. Only a 403 from Microsoft counts as not allowed.
- **It only asks for `User.ReadBasic.All`**, which covers names, mail addresses, sign-in names and photos. Most organisations will show no titles, departments, offices or phone numbers. If Microsoft sends them they're shown, and columns nobody has anything in are left out.
- **It isn't quite Outlook's list.** Microsoft's `/users` has no distribution lists and no mail contacts, and doesn't say who is hidden from Outlook's list, so those people show up here.
- **What it says is other people's text.** Characters that hide or turn text around are taken out, long lines are cut, and a name that looks like another address is never chosen for you.
- **A message only goes to somebody you typed in full, or saw and chose.** A name without an address is looked up when you leave the field or send, like Outlook's Check Names (`lookup.tsx`). A person with exactly that name is taken. Somebody who only fits part of it is filled in, and if you haven't had time to see that, sending stops once to show you. With several, or when a directory couldn't be reached or had more people than it sent, you choose.
- **The suggestions keep to what you see.** The highlight stays on a person, not on a place in the list, and Enter takes nobody from a list that belongs to what you typed before.

## Automatic replies

Microsoft's servers send them, so they go out whether or not Outlookout is open. `replies.ts` keeps what was last heard for each account in `kv` (`graph:<account>:replies`) and works out from the clock when they start and stop, so the bar at the top is right at once after a restart and without a connection.

- **A change is never queued.** It counts once the server has confirmed it, and otherwise the person is told that it couldn't be saved. After a failure the server is asked again soon, because the change may have arrived all the same. Quitting waits up to four seconds for one that is on its way.
- **Only what somebody changed is sent**, compared with what the dialog showed them. So a text written on a phone in the meantime stays. After a failure nobody knows what is there, and then all of it is sent.
- **Changes made elsewhere** are noticed by asking at the start, every 15 minutes, and when the computer wakes or someone presses Send/Receive. An answer that was under way during a change is thrown away. If the server refuses to say, nothing is claimed any more: the bar goes, and the server is left alone for six hours unless somebody asks.
- **Times** are always sent as UTC, and read in whatever zone the answer names.
- **The text** is cleaned like quoted mail before it reaches the editor. If nobody changes it, it goes back exactly as it came.
- **Shared mailboxes and other providers** can't be set from here. `dialogs/RepliesTiles.tsx` says where they can.

## Showing mail safely

Messages are shown in a frame with its own address (`outlookout://mail/<id>`), no scripts, no forms, no access to the app and a content policy that blocks remote content until you allow it. The interface pages run sandboxed with context isolation, and the main process accepts requests only from them. HTML that goes into the editor when you reply is cleaned with DOMPurify first.

Paging with the space bar and finding words need to look inside that frame, which our own page can't do. The main process does it through the browser's debugging interface (`src/main/message-frame.ts`): it attaches for one call, runs a few lines of ours in a separate world the message can't reach, and gets numbers back, never text. The message itself still can't run anything.

## Updates

An update runs with everything a person can do on their computer, so most of this is about not being fooled (`src/main/update*.ts`).

**What is believed.** The Build workflow writes a list with the version and each installer's size and SHA-256, and GitHub vouches for it through Sigstore. Both are in the release as `Outlookout-Update.json`. A copy believes the list only if the certificate was made out to `build.yml` on `main` in this repository, by its number as well as its name, and the proof is about exactly these bytes. It checks this itself, with Sigstore's keys built in. No key of ours exists that could leak or get lost.

- **Sigstore's keys change** every now and then. Before something new is believed, today's are fetched from Sigstore's own repository on GitHub, each set vouched for by the one before. So a copy that wasn't used for years still finds its way, and a key that was taken back doesn't count. One of a kind this version can't read is left out. If nobody can be asked, or none can be read, the built-in ones have to do.
- **Never an older one.** The newest version ever proved is remembered, and an answer with less is taken for an old one that somebody repeats.
- **Only GitHub is asked**, over https, and redirects are followed only there. The session has no cookies and says nothing but "Outlookout".

**When.** A few minutes after the start and then about once a day, at a different time for everybody. The download goes on where it was cut off. One that arrives damaged twice isn't fetched again. The installer is started when Outlookout has closed everything on being asked to quit, never while the computer shuts down: ended while it replaces the files, it could leave something that doesn't work. The file is checked again right before. All of it needs 1.5 GB of free space for a moment, and without that nothing is begun.

**On Windows** it's the ordinary installer without questions. Ours differs from electron-builder's in a few things (`build/installer.nsh`): it keeps the old files until the new ones are unpacked, and counts whether they all are (`build/unpack.nsh`). If they aren't, if something is in use, or if it's cut short before that, the old version is as it was, and it's tried again at the next closing. Somebody who opens Outlookout meanwhile gets the new version a moment later. One part of this, `customRemoveFiles`, is run by the uninstaller of the version that's being replaced, and the rest by the new installer. So a change to that part only helps from the version after the one it came with.

**On a Mac** the new app is copied next to the old one while Outlookout is still open. Then it's checked, and started once out of sight with an empty folder (`--trial`), so a version that can't run on this computer never replaces one that can. When Outlookout has ended, the two change places in one step. The old one stays, hidden, until the new one has run for a minute.

**If it can't be done**, for example because an administrator installed Outlookout, the bar says why and offers the download page. It also does when nothing has come of looking for a month: the first failure is at least 30 days ago, nothing worked since, and it failed on at least five different days on which there was a connection. So a holiday or a computer that is offline doesn't count. An installation that comes to nothing five times is left to the person too. Somebody who goes back to an older version isn't updated again until there's one after the version they left.

What this can't do: notice that a new version starts but doesn't work well. For that there's the next release, or the one before, installed by hand.

## Appearance and movement

A **theme** is 28 colours (`src/shared/themes.ts`). A **skin** changes shape and layout, and responds to `data-skin` in the stylesheets. To add a theme, add an entry to `THEMES`, or make one in the app and export it.

**Movement** lives in `styles/motion.css` and `lib/motion.ts`. It never delays anything: what you asked for is there at once and usable while it moves. It's off when the computer asks for less movement, or in Options.

## Renaming

The name, the app's identity and the address of the instructions are in `src/shared/brand.ts`; the installers get theirs from `electron-builder.yml` and `package.json`. It is also used in texts, in the `outlookout://` addresses inside the app and in settings for building, always spelled as `Outlookout`, `outlookout` or `OUTLOOKOUT`, so one search and replace over the repository changes all of it. Installed copies look for updates under the old name, though: [Releasing](RELEASING.md#what-installed-copies-do-with-it) says what to do first.

The data folder is named after the app. Once people have mail in it, a new name also has to move that folder.
