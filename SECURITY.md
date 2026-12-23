# Security

Please report security problems privately through GitHub: **Security → Report a vulnerability** on this repository. Don't open a public issue, and don't send real mail or passwords.

Only the newest release gets fixes while Outlookout is at 0.x.

What we care most about: a message running code or reaching the app, mail or passwords leaving the computer, attachments opening without a clear choice, and anything that damages or loses stored mail.

Good to know:

- Passwords and sign-in tokens are encrypted by Windows (DPAPI) or the macOS Keychain. **Mail itself is not encrypted by Outlookout**; use BitLocker or FileVault, as you should for any mail program.
- Finding server settings for a new account may ask Mozilla's public directory about your address's domain, never the address itself.
- Uninstalling Outlookout leaves your mail on the computer, in `%LOCALAPPDATA%\Outlookout` or `~/Library/Application Support/Outlookout`. Removing an account inside Outlookout deletes the copy of its mail there. A file that was damaged and set aside in `quarantine` can still hold some, so delete that folder too if it matters.
