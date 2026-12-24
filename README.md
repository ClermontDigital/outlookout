<img src="build/icon.svg" width="96" alt="">

# Outlookout

Outlookout is a free, open-source email, calendar and contacts app for **Windows** and **macOS**. It looks and works the way Outlook users expect, and it stores mail in a way that is built not to corrupt.

It exists because people with busy mailboxes keep losing days to damaged `.ost` and `.pst` files, repair tools, and "delete the file and download everything again".

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mail-dark.webp">
  <img src="docs/images/mail.webp" alt="Outlookout's mail window: the ribbon along the top, then folders, the message list and an open message side by side">
</picture>

[<img src="docs/images/download-windows.svg" height="60" alt="Download for Windows">](https://github.com/ClermontDigital/outlookout/releases/latest/download/Outlookout-Windows-x64.exe) [<img src="docs/images/download-mac.svg" height="60" alt="Download for Mac with an Apple chip">](https://github.com/ClermontDigital/outlookout/releases/latest/download/Outlookout-Mac-arm64.dmg)

Other computers: [Mac with an Intel chip](https://github.com/ClermontDigital/outlookout/releases/latest/download/Outlookout-Mac-x64.dmg) · [Windows on ARM](https://github.com/ClermontDigital/outlookout/releases/latest/download/Outlookout-Windows-arm64.exe) · [all releases](https://github.com/ClermontDigital/outlookout/releases). Your computer will [warn you the first time](#opening-it-the-first-time).

> **Status: early (0.3).** Try it with sample mail first, and keep your existing mail program until you're comfortable. See [what isn't done yet](#not-done-yet).

## Why the mail store is different

| In Outlook (classic) | In Outlookout |
|---|---|
| Everything is in one data file, limited to 50 GB by default | A small index, plus message content in separate files of about 1 GB. No overall limit |
| Damage anywhere can stop the whole file opening | Damage stays in the file it happened to |
| You find out when it won't open | Every message has a checksum that is verified each time it's read |
| Repair means running a tool, or deleting the file and starting again | Outlookout checks itself after a crash, restores or salvages what it needs, and downloads any gaps again |
| Search breaks and has to be rebuilt by hand | The search index can be thrown away at any time and rebuilds itself |
| Mail on the disk can be read by anyone who gets the file | Mail on the disk is encrypted, and opens by itself when you're signed in |

The tests damage these files on purpose, and kill the app over and over in the middle of writing, on every change. [How it works](docs/ARCHITECTURE.md).

## What it does

- **Mail**: Microsoft 365 and Outlook.com, Gmail, and any IMAP provider, side by side. Ribbon, folder pane, reading pane, categories, rules, a signature for each account, contact groups, and Outlook's keyboard shortcuts.
- **Shared mailboxes.** Open info@ or accounts@ next to your own mailbox, answer from its address, and see its calendar.
- **Your organisation's address list.** Type part of a colleague's name to find them, even if they aren't in your contacts.
- **Automatic replies** for when you're away, with a different text for people outside your organisation.
- **Conversations.** Turn them on in the View tab to see messages that belong together as one row, including your own answers from Sent Items. In a big mailbox it takes a moment to put them together, and you can carry on meanwhile.
- **Search that explains itself.** Outlook's search words work (`from:`, `hasattachment:yes`, `received:last week`, `in:Projects`, `size:>5mb`). Found words are marked, each result says which folder it's in, and anything Outlookout didn't understand is named.
- **Folders you can rearrange.** Drag them, or copy mail between them. A deleted folder goes to Deleted Items with everything in it, and you can bring it back.
- **Follow-up flags** with a due date and a reminder. Flagged mail also shows in Tasks.
- **Works offline.** Everything you do happens at once and is sent when there's a connection.
- **Moves your old mail in.** Import `.pst` files (including damaged ones, as far as they can be read), `.mbox` and `.eml`, or a whole folder from Thunderbird or Apple Mail. Export to `.mbox` or `.eml` whenever you like.
- **Calendar, People and Tasks**, kept in step with Microsoft 365. Repeating appointments, reminders with snooze, calendar search, and invitations that remember what you answered.
- **Send later**, at a time you choose, and **undo** for deletes, moves, folders, flags, categories and mail you've just sent. Outlookout asks before you quit with mail still waiting to go.
- **Themes and skins**: ten themes, three skins, or make your own from one colour and share it as a file.
- **Easy to read.** Text from 80% to 150% in every window, and keyboard shortcuts throughout.
- **Keeps itself up to date.** New versions download in the background, are checked, and are installed when you close Outlookout. You can turn this off.
- **Private.** No tracking, no ads, no Outlookout server. Remote pictures are blocked until you ask for them.
- **Encrypted.** All mail on your computer is, and Windows or your Mac's keychain holds the key. Save the [recovery key](docs/RECOVERY.md) for the day you need a new computer.

## What it looks like

These pictures are of the sample mailbox (`npm run demo`).

**Replying**, in its own window:

<img src="docs/images/compose.webp" width="720" alt="A reply being written, with the message ribbon, the address fields and the original message quoted below">

**Conversations**, with one of them open:

<img src="docs/images/conversations.webp" alt="The message list with conversations turned on: messages that belong together are one row, and one of them is open and shows each message in it">

**Calendar**:

<img src="docs/images/calendar.webp" alt="The calendar showing a work week, with two small months and the list of calendars at the side">

**Themes and skins**: the Clermont Digital and Solar Juice themes, and the Forest theme with the Classic 2016 skin.

| | |
|---|---|
| <img src="docs/images/mail-clermont.webp" alt="The mail window in the Clermont Digital theme: navy, cream and red"> | <img src="docs/images/mail-solar-juice.webp" alt="The mail window in the Solar Juice theme: a yellow title bar, near-black app bar and warm white folder pane"> |
| <img src="docs/images/mail-classic.webp" alt="The mail window in the Forest theme with the Classic skin: green, with square edges and the app switcher at the bottom"> | |

## Opening it the first time

The installers aren't signed with a paid certificate yet, so your computer warns you once.

- **Windows:** choose **More info**, then **Run anyway**.
- **Mac:** open Outlookout once and close the warning. Then go to **System Settings → Privacy & Security**, scroll down, and choose **Open Anyway**.

Every installer is built on GitHub from the code you see here. `SHA256SUMS.txt` in each [release](https://github.com/ClermontDigital/outlookout/releases) lists the checksums, and `gh attestation verify <file> --repo ClermontDigital/outlookout` proves where a file came from.

**Microsoft 365** needs a one-time app registration by whoever builds Outlookout, and usually an approval from each organisation's administrator. [Setting up Microsoft 365](docs/MICROSOFT-365.md).

## Run it from the code

You need [Node.js](https://nodejs.org) 24 or later.

```sh
git clone https://github.com/ClermontDigital/outlookout.git
cd outlookout
npm install
npm run demo    # sample mailbox, nothing to sign in to
npm start       # your own mail
```

`npm run dist:mac` and `npm run dist:win` make the installers, in `release/`. [Making a release](docs/RELEASING.md).

## Not done yet

- Colleagues' calendars, and public folders
- Automatic replies for accounts that aren't Microsoft 365 or Outlook.com
- Encrypted or signed mail (S/MIME)
- On-premises Exchange (IMAP works if your server offers it)
- Calendar and contacts for accounts that aren't Microsoft 365 stay on this computer, and meetings in them can't invite people
- Signed installers

## Contributing

Bug reports and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE). The software Outlookout includes is listed with its licences in `THIRD-PARTY-NOTICES.txt`, which is generated for each build. Icons are Microsoft's [Fluent System Icons](https://github.com/microsoft/fluentui-system-icons), also MIT.

Outlookout is an independent project. It isn't made, endorsed or supported by Microsoft. Outlook, Microsoft 365 and Exchange are trademarks of Microsoft.
