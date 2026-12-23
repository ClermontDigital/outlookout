# Making a release

1. Raise the version: `npm version 0.2.0 --no-git-tag-version`, and commit it with your changes.
2. Merge to `main`.

That's all. The [Build workflow](../.github/workflows/build.yml) runs every test on Windows and macOS, makes the installers, installs and starts each one it can on a clean machine, and publishes them as a [release](https://github.com/ClermontDigital/outlookout/releases). If the version in `package.json` is already out, it only tests. If anything fails, nothing is published.

The download buttons in the README always point at the newest release, because the file names carry no version.

## Before the installers are built

Two repository variables (*Settings → Secrets and variables → Actions → Variables*) are built into the app. Neither is a secret.

| Variable | What it does |
|---|---|
| `OUTLOOKOUT_MS_CLIENT_ID` | Lets people sign in to Microsoft 365. [How to get one](MICROSOFT-365.md) |
| `OUTLOOKOUT_GOOGLE_CLIENT_ID` | Lets people sign in to Gmail in their browser. Without it they need an app password |

## Signing

The installers aren't signed yet, so Windows and macOS warn before opening them, and some companies' computers refuse to. It takes an Apple Developer membership for the Mac, and a code-signing certificate or Azure Artifact Signing for Windows. `electron-builder.yml` says what to change for the Mac.
