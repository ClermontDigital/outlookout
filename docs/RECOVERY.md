# Your recovery key, and getting mail back

Outlookout encrypts the mail it keeps on your computer. Windows or your Mac's keychain holds the key, so normally you never see any of this: you sign in to your computer, and your mail opens.

## Save your recovery key

*Options → Security → Show recovery key*. It looks like this: `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`.

Keep it somewhere other than on that computer, such as in a password manager or on paper. **If you look after other people's computers, save the key of each one when you set it up.** Nobody can make a new one later: not you, and not us.

You need it when the computer can't open the key by itself any more. That can happen when

- Windows or macOS is installed again, or the mail folder is copied to another computer
- an administrator resets the password, instead of you changing it yourself
- on a Mac, the login keychain is deleted or reset.

Mail that is still on your mail server isn't lost without the key, because it can be downloaded again. Mail that is only on this computer is, for example an imported `.pst`.

## "Your mail is locked"

Outlookout shows this when it can't open the key. Nothing has been changed by then.

1. Choose **Try again** first. If your Mac asks whether Outlookout may use its keychain, choose **Always Allow**. It can ask again after each update.
2. If that doesn't help, enter your recovery key. From then on your mail opens by itself again.
3. If you don't have it, choose **I don't have the recovery key**. Outlookout starts with an empty mailbox, and downloads what is on the server once you add your account again. The locked mail stays in a folder called `locked-` and the date, inside the mail folder.

## Where the mail is

| | |
|---|---|
| Windows | `%LOCALAPPDATA%\Outlookout\Mail` |
| Mac | `~/Library/Application Support/Outlookout/Mail` |

To back it up, close Outlookout and copy the whole folder.

To move it to another computer:

1. Close Outlookout on both computers.
2. If there is a `Mail` folder on the new computer already, rename it, for example to `Mail-old`. **Don't copy one mailbox over another**, because files with the same name would be replaced.
3. Copy the whole `Mail` folder from the old computer to the same place on the new one.
4. Start Outlookout there and enter the recovery key of the old computer. Mail from before 0.3.0 opens without one.

If an old mailbox from before 0.3.0 has been copied over one that is in use, its messages are added, in the folder *Recovered* if their account isn't there. Its accounts have to be added again. Its contacts, tasks and appointments aren't added: to get them, open the old mailbox [next to the one you use](#opening-an-old-mailbox-next-to-the-one-you-use), or follow the steps above.

## Opening an old mailbox next to the one you use

This works for a copy from another computer, and for a `locked-…` folder.

1. Make a new folder, for example `OldMail` on your desktop. Copy the old mail folder into it and call the copy `Mail`.
2. Start Outlookout with that folder:
   - Windows, in PowerShell: `& "$env:LOCALAPPDATA\Programs\Outlookout\Outlookout.exe" "--data=$HOME\Desktop\OldMail"`
   - Mac, in Terminal: `open -n -a Outlookout --args "--data=$HOME/Desktop/OldMail"`
3. Enter the recovery key of the **old** mailbox.
4. To move mail across, export a folder there and import it in your own mailbox.

If the old mailbox still has accounts in it, it will also fetch their new mail.

## Without the app

If Outlookout itself can't open a mailbox, this gets the messages out as `.eml` files, which almost every mail program opens. It needs [Node.js](https://nodejs.org) 24 or later and [the code](../README.md#run-it-from-the-code).

```sh
node scripts/open-mailbox.ts <mail folder> <empty folder>
```

It asks for the recovery key and only reads the mail folder. It works without the index, and a damaged message is left out while all others are saved. It also writes accounts, folders and settings to `profile.json`, and what is in your calendar, contacts and tasks only on this computer to `calendar.json`. **What it writes isn't encrypted**, so delete it when you're done.

## What encryption does, and what it doesn't

It protects your mail if somebody gets the disk, the computer while you're signed out, or a copy of the mail folder. It also shows damage at once, because every 4 KB of a file has its own seal.

- **It doesn't protect against programs that run as you**, or against somebody who uses the computer while you're signed in.
- **It doesn't protect against somebody who can change files on your computer**, for example by putting back an older copy of the mail folder or replacing Outlookout itself. BitLocker or FileVault does, while the computer is off.
- **Mail from before 0.3.0** was stored without encryption. Outlookout replaces those files by encrypted ones, but a disk can keep traces of deleted files for a while. Only BitLocker or FileVault covers those, so keep them switched on.
- **Attachments you open** are written to a temporary folder for the other program, without encryption. Outlookout deletes them when it closes, or at its next start. What you save or export isn't encrypted either.
- **Notifications** show the sender, the subject and the first words of a message, and Windows or macOS can keep them for a while. You can turn them off in *Options → Notifications*.
- **If you copy the recovery key**, Windows' clipboard history can keep it, if you have that turned on.
- **If your computer has no safe place for the key**, your mail stays unencrypted, and *Options → Security* says so.
