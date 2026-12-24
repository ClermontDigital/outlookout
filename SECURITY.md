# Security

Please report security problems privately through GitHub: **Security → Report a vulnerability** on this repository. Don't open a public issue, and don't send real mail or passwords.

Only the newest release gets fixes while Outlookout is at 0.x.

What we care most about: a message running code or reaching the app, mail or passwords leaving the computer, attachments opening without a clear choice, and anything that damages or loses stored mail.

Good to know:

- Passwords and sign-in tokens are encrypted by Windows (DPAPI) or the macOS Keychain. **Mail itself is not encrypted by Outlookout**; use BitLocker or FileVault, as you should for any mail program.
- Outlookout looks for a new version of itself once a day, and installs it when it's closed. It asks `github.com`, `githubusercontent.com` and `sigstore.github.io`, and sends nothing about you or your computer (like any website, they see its internet address). You can switch it off in *Options → General*.
- A new version is only installed with proof from GitHub, through [Sigstore](https://www.sigstore.dev), that this repository's own Build workflow made it from the `main` branch, and only if it's newer than any seen before. Changing the files of a release, or standing between a computer and GitHub, isn't enough to get something installed. It can hold a new version up, though.
- Finding server settings for a new account may ask Mozilla's public directory about your address's domain, never the address itself.
- Uninstalling Outlookout leaves your mail on the computer, in `%LOCALAPPDATA%\Outlookout` or `~/Library/Application Support/Outlookout`. Removing an account inside Outlookout deletes the copy of its mail there. A file that was damaged and set aside in `quarantine` can still hold some, so delete that folder too if it matters.
