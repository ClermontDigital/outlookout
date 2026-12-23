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

To check that a file is the one built here, compare it with `SHA256SUMS.txt`, or run `gh attestation verify <file> --repo ClermontDigital/outlookout`.
