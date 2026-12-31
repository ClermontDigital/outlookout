# Security

Please report security problems privately through GitHub: **Security → Report a vulnerability** on this repository. Don't open a public issue, and don't send real mail or passwords.

Only the newest release gets fixes while Outlookout is at 0.x.

What we care most about: a message running code or reaching the app, mail or passwords leaving the computer, attachments opening without a clear choice, and anything that damages or loses stored mail.

Good to know:

- Passwords and sign-in tokens are encrypted by Windows (DPAPI) or the macOS Keychain. So is the key to the mail, and all mail on the disk is encrypted with that key. [How](docs/ARCHITECTURE.md#encryption), and [what it doesn't protect against](docs/RECOVERY.md#what-encryption-does-and-what-it-doesnt): above all programs that run as you, and somebody who uses the computer while you're signed in. Keep BitLocker or FileVault on as well.
- Anyone who has the recovery key and a copy of the mail folder can read the mail. It's shown in *Options → Security* without asking for a password, because whoever is there can read the mail anyway.
- Outlookout looks for a new version of itself once a day, and installs it when it's closed. It asks `github.com`, `githubusercontent.com` and `sigstore.github.io`, and sends nothing about you or your computer (like any website, they see its internet address). You can switch it off in *Options → General*.
- A new version is only installed with proof from GitHub, through [Sigstore](https://www.sigstore.dev), that this repository's own Build workflow made it from the `main` branch, and only if it's newer than any seen before. Changing the files of a release, or standing between a computer and GitHub, isn't enough to get something installed. It can hold a new version up, though.
- On Windows, the spelling checker gets its dictionary for your language from Google's servers the first time it's needed. What you write is never sent: the checking happens on your computer. On a Mac the system's own checker is used.
- Finding server settings for a new account may ask Mozilla's public directory about your address's domain, never the address itself.
- Uninstalling Outlookout leaves your mail on the computer, in `%LOCALAPPDATA%\Outlookout` or `~/Library/Application Support/Outlookout`. Removing an account inside Outlookout deletes the copy of its mail there. A file that was damaged and set aside in `quarantine` can still hold some, so delete that folder too if it matters.
