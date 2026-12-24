**New in 0.2.0**

- **Shared mailboxes.** Open info@ or accounts@ next to your own mailbox, answer from its address, and see its calendar.
- **Your organisation's address list.** Type part of a colleague's name to find them, even if they aren't in your contacts.
- **Automatic replies** for when you're away, with a different text for people outside your organisation.
- **Conversations.** Turn them on in the View tab to see messages that belong together as one row.
- **Updates.** Outlookout now keeps itself up to date, and you can turn that off.
- **A Solar Juice theme.**
- **Fixed:** Enter could pick a suggestion that belonged to what you had typed before, so mail could go to somebody else. If you stay on 0.1.0, check the To line before you send.
- **Fixed:** With Microsoft 365, a message over 3 MB could be shown as sent when it hadn't gone. This could happen when you chose *Send again* after the connection dropped, or when the disk was full. Now a message only counts as sent when there is a sent copy of it, and Outlookout asks you if it can't tell.
- **Fixed:** When you had selected several messages and one of them was moved on another device, the selection could change to a message you hadn't chosen.
- **Fixed:** Insert could mark a message as complete instead of flagging it.
- **Fixed:** In the *Unread* list, the message you were reading could still look unread or disappear from the list, and messages you had already read could stay.

Shared mailboxes, the address list and automatic replies work with Microsoft 365. They need new permissions, which an administrator may have to approve: [Setting up Microsoft 365](https://github.com/ClermontDigital/outlookout/blob/main/docs/MICROSOFT-365.md). They have been tested against a stand-in for Microsoft's servers, and not yet with a real organisation. So try them with a test mailbox first.

**Mail on your disk isn't encrypted by Outlookout yet.** That is planned for the next version. Until then, use BitLocker or FileVault.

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

**From 0.2.0 on, Outlookout keeps itself up to date.** It gets new versions in the background and installs them when you close it. If you have 0.1.0, install this version over it by hand, once. Your mail and accounts stay.

- **Mac:** after an update your Mac may ask for the password you unlock it with, so that the new version can use your saved sign-in. Choose *Always Allow*. If you say no, your mail is still there, and you only have to sign in to your account again.
- **If this version doesn't start:** your mail is safe. Outlookout looks for a newer version that repairs it, and you can also get one from the [list of releases](https://github.com/ClermontDigital/outlookout/releases).
- **You can't go back to 0.1.0 with the same mail.** This version keeps track of conversations in its mail index, and 0.1.0 can't open that. It says so and changes nothing, and 0.2.0 opens your mail again.

To check that a file is the one built here, compare it with `SHA256SUMS.txt`, or run `gh attestation verify <file> --repo ClermontDigital/outlookout`.
