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
