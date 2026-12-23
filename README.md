<img src="build/icon.svg" width="96" alt="">

# Lookout

Lookout is a free, open-source email, calendar and contacts app for **Windows** and **macOS**. It looks and works the way Outlook users expect, and it stores mail in a way that is built not to corrupt.

It exists because people with busy mailboxes keep losing days to damaged `.ost` and `.pst` files, repair tools, and "delete the file and download everything again".

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mail-dark.webp">
  <img src="docs/images/mail.webp" alt="Lookout's mail window: the ribbon along the top, then folders, the message list and an open message side by side">
</picture>

> **Status: early (0.1).** Try it with sample mail first, and keep your existing mail program until you're comfortable. See [what isn't done yet](#not-done-yet). Until the first release, the code is on the [`v0.1` branch](https://github.com/ClermontDigital/lookout/tree/v0.1).

## Why the mail store is different

| In Outlook (classic) | In Lookout |
|---|---|
| Everything is in one data file, limited to 50 GB by default | A small index, plus message content in separate files of about 1 GB. No overall limit |
| Damage anywhere can stop the whole file opening | Damage stays in the file it happened to |
| You find out when it won't open | Every message has a checksum that is verified each time it's read |
| Repair means running a tool, or deleting the file and starting again | Lookout checks itself after a crash, restores or salvages what it needs, and downloads any gaps again |
| Search breaks and has to be rebuilt by hand | The search index can be thrown away at any time and rebuilds itself |

The tests damage these files on purpose, and kill the app over and over in the middle of writing, on every change. [How it works](docs/ARCHITECTURE.md).

## What it does

- **Mail**: Microsoft 365 and Outlook.com, Gmail, and any IMAP provider, side by side. Ribbon, folder pane, reading pane, flags, categories, rules, signatures, and Outlook's search words (`from:`, `hasattachment:yes`, `received:last week`) and keyboard shortcuts.
- **Works offline.** Everything you do happens at once and is sent when there's a connection.
- **Moves your old mail in.** Import `.pst` files (including damaged ones, as far as they can be read), `.mbox` and `.eml`. Export to `.mbox` or `.eml` whenever you like.
- **Calendar, People and Tasks**, kept in step with Microsoft 365.
- **Undo** for deletes, moves and sent mail.
- **Themes and skins**: nine themes, three skins, or make your own from one colour and share it as a file.
- **Private.** No tracking, no ads, no Lookout server. Remote pictures are blocked until you ask for them.

## What it looks like

These pictures are of the sample mailbox (`npm run demo`).

**Replying**, in its own window:

<img src="docs/images/compose.webp" width="720" alt="A reply being written, with the message ribbon, the address fields and the original message quoted below">

**Calendar**:

<img src="docs/images/calendar.webp" alt="The calendar showing a work week, with two small months and the list of calendars at the side">

**Themes and skins**: the Clermont Digital theme, and the Forest theme with the Classic 2016 skin.

| | |
|---|---|
| <img src="docs/images/mail-clermont.webp" alt="The mail window in the Clermont Digital theme: navy, cream and red"> | <img src="docs/images/mail-classic.webp" alt="The mail window in the Forest theme with the Classic skin: green, with square edges and the app switcher at the bottom"> |

## Try it

You need [Node.js](https://nodejs.org) 24 or later.

```sh
git clone --branch v0.1 https://github.com/ClermontDigital/lookout.git
cd lookout
npm install
npm run demo    # sample mailbox, nothing to sign in to
npm start       # your own mail
```

Installers: `npm run dist:mac` makes a `.dmg` and `npm run dist:win` makes a Windows setup `.exe`; both land in `release/`. They aren't code-signed yet, so Windows and macOS will warn before opening them.

**Microsoft 365** needs a one-time app registration by whoever builds Lookout, and usually an approval from each organisation's administrator. [Setting up Microsoft 365](docs/MICROSOFT-365.md).

## Not done yet

- Shared mailboxes, other people's calendars, and public folders
- Conversation view, and encrypted or signed mail (S/MIME)
- On-premises Exchange (IMAP works if your server offers it)
- Calendar and contacts for accounts that aren't Microsoft 365 stay on this computer
- Automatic updates, and signed installers

## Contributing

Bug reports and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE). The software Lookout includes is listed with its licences in `THIRD-PARTY-NOTICES.txt`, which is generated for each build. Icons are Microsoft's [Fluent System Icons](https://github.com/microsoft/fluentui-system-icons), also MIT.

Lookout is an independent project. It isn't made, endorsed or supported by Microsoft. Outlook, Microsoft 365 and Exchange are trademarks of Microsoft.
