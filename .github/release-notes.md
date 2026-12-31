**New in 0.3.0: your mail is encrypted on your computer**

- **Everything Outlookout keeps is encrypted**: messages, the message list, search, calendar, contacts, tasks and backups. Windows or your Mac's keychain holds the key, so your mail opens by itself when you're signed in to your computer.
- **Damage shows at once.** Every 4 KB of a mail file now has its own seal. A disk fault or another program changing the file is noticed as soon as that part is read, and only the messages it hit are affected, even if it hits one of the places that lead to all the others. Anything your mail server still has is downloaded again.
- **Save your recovery key**: *Options → Security → Show recovery key*. You need it if Windows or macOS is installed again, a password is reset by an administrator, or you move your mail to another computer. Mail that is only on this computer can't be opened without it, and nobody can make a new one. [More about the recovery key](https://github.com/ClermontDigital/outlookout/blob/main/docs/RECOVERY.md).
- **An empty message list is repaired.** If a power cut emptied the file with the message list, 0.2.0 started with an empty mailbox. Now the list is restored from its backup or from the stored messages.
- **What you click stays as you clicked it.** A flag, category or read mark could jump back for a moment while the list was being updated, and a second click then acted on the old state.
- **Finding words in a message (F4) keeps trying.** If the message was still being opened, the search could stay without an answer.
- **A way in without the app.** With the recovery key, a small script gets every readable message out of a mailbox as an ordinary `.eml` file.
- **Typed work isn't lost unasked.** A half-filled contact, group or appointment now asks before another part of Outlookout takes its place.
- **Smaller fixes.** A meeting answer isn't sent twice after a dropped connection. With IMAP, one change the server keeps refusing no longer holds up the changes after it. A task's notes changed on your phone aren't overwritten by the old ones. A date typed without a year means the nearest one, so "5 Jan" in December is next month. Two pasted addresses with only a space between them are two people.
- **Office files from mail open in Protected View.** If Outlookout can't mark a Word, Excel or PowerPoint attachment as coming from the internet, it doesn't open it and says so. You can still save it.

**What happens to the mail you have**

- The first time you open 0.3.0, it only makes the key. Your mail is encrypted from the second time on, once Outlookout knows that your computer gives the key back. The message list is done as Outlookout opens, and the rest follows while you work.
- It needs free disk space: about as much as your message list takes, and at least 1.2 GB for the rest. If there isn't enough, your mail stays as it was, and it's tried again later.
- **You can't go back to 0.2.0 with the same mail.** 0.2.0 says that a newer version used the mailbox and changes nothing, and 0.3.0 opens it again.

Encryption doesn't protect against programs that run as you, or against somebody using your computer while you're signed in. Attachments you open and mail you export aren't encrypted. Keep BitLocker or FileVault on as well.

Microsoft 365 has been tested against a stand-in for Microsoft's servers, and not yet with a real organisation. So try it with a test mailbox first.

**Known problems**

- Dates and times follow the language Windows is shown in, not the regional format. With English (United States) as display language you see 12/31/2026 even if your region is Australia.
- With IMAP accounts (not Microsoft 365): a message you send through Gmail can take up to five minutes to show in Sent Items, and its Bcc line isn't kept there. Rules run again on a message that another device moves back into the Inbox. A reply to an invitation may not update the organiser's calendar.
- Not tried yet: a real screen reader, touch and pen on a Surface, Windows on ARM, and a mailbox of a million messages on Windows (on a Mac it was).

**Download**

| Your computer | File |
|---|---|
| Windows 10 or 11 | `Outlookout-Windows-x64.exe` |
| Windows on an ARM processor (Snapdragon) | `Outlookout-Windows-arm64.exe` |
| Mac with an Apple chip (most since late 2020), macOS 13 or later | `Outlookout-Mac-arm64.dmg` |
| Mac with an Intel chip, macOS 13 or later | `Outlookout-Mac-x64.dmg` |

**Your computer will warn you the first time**, because these files aren't signed with a paid certificate yet.
- **Windows:** choose *More info*, then *Run anyway*.
- **Mac:** open Outlookout once and close the warning. Then go to *System Settings → Privacy & Security*, scroll down, and choose *Open Anyway*.

**If you have 0.2.0, it updates by itself** when you close it. If you have 0.1.0, install this version over it by hand, once. Your mail and accounts stay.

- **Mac:** after an update your Mac may ask for the password you unlock it with, so that the new version can open your mail. Choose *Always Allow*. If you say no, Outlookout tells you that your mail is locked. Nothing is lost: choose *Try again*, or enter your recovery key.
- **If this version doesn't start:** your mail is safe. Outlookout looks for a newer version that repairs it, and you can also get one from the [list of releases](https://github.com/ClermontDigital/outlookout/releases).

To check that a file is the one built here, compare it with `SHA256SUMS.txt`, or run `gh attestation verify <file> --repo ClermontDigital/outlookout`.
