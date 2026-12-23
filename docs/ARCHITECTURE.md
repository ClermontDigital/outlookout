# How Lookout is built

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

The engine is plain Node with no Electron imports, so all of it runs in ordinary tests. If it crashes, the windows stay open and it's started again.

## The mail store

Three kinds of file, each with a different job (`src/engine/store`):

| File | Holds | If it's damaged |
|---|---|---|
| `mail.db` | Folders, message headers, flags, drafts, calendar, contacts, and changes waiting to be sent | Restored from the newest good backup, then topped up from the content files |
| `content/0001.db`, `0002.db`… | The messages themselves, compressed, each with a SHA-256 checksum. A new file starts at about 1 GB | Everything still readable is copied out; the rest is downloaded again |
| `search.db` | Full-text index | Deleted and rebuilt |

All are SQLite databases in write-ahead-log mode. The first two use `synchronous=FULL` and, on macOS, `fullfsync`, because an ordinary sync there leaves data in the drive's own cache.

Rules the code keeps to:

1. **Content before reference.** A message's content is on disk before the index mentions it. A crash in between leaves an unused copy, never a message that points at nothing.
2. **One owner.** Files are opened with an exclusive lock, so a second copy of Lookout can't write to them.
3. **Local disk only.** Mail lives in `%LOCALAPPDATA%\Lookout` or `~/Library/Application Support/Lookout`, never the roaming profile, which may be a network share.
4. **Check after a crash.** A normal exit leaves a marker. If it's missing, the index is checked before use.
5. **Backups are proved.** Every backup gets a full integrity check before it's kept. Because it's a page-for-page copy, that checks the live index too.
6. **Never delete a damaged file.** It's moved to `quarantine/`.
7. **The content files can rebuild the index.** Each item records its account, folder and state, and accounts and settings are also kept in `profile.json`.

What this can't protect: mail that exists *only* on this computer and sits in the exact part of a disk that failed. Synced mail is downloaded again; imported archives should be backed up like any other files.

## Sync

Every change is applied to the local store at once and queued in the `ops` table in the same transaction. Each account's loop sends queued changes in order, then fetches what's new, then waits. A message with changes still queued ignores what the server says about it, so nothing you did is undone by a slow connection.

- **Microsoft 365** uses Microsoft Graph delta queries with immutable ids. The position is saved after every page, so an interrupted download carries on where it stopped.
- **IMAP** compares message numbers, uses IDLE for new mail and CONDSTORE where the server has it, and copes with renumbered folders by matching on Message-ID.
- **Sending** marks a message as sending on disk first. If Lookout stops before hearing back, it asks you to check rather than risk sending twice.

## Showing mail safely

Messages are shown in a frame with its own address (`lookout://mail/<id>`), no scripts, no forms, no access to the app and a content policy that blocks remote content until you allow it. The interface pages run sandboxed with context isolation, and the main process accepts requests only from them. HTML that goes into the editor when you reply is cleaned with DOMPurify first.

## Appearance

A **theme** is 28 colours (`src/shared/themes.ts`). A **skin** changes shape and layout, and responds to `data-skin` in the stylesheets. To add a theme, add an entry to `THEMES`, or make one in the app and export it.

## Renaming

The product name comes from `src/shared/brand.ts`, `electron-builder.yml`, `package.json` and the window title in `src/renderer/index.html`.
