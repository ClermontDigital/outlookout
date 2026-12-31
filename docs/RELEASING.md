# Making a release

1. Raise the version: `npm version 0.2.0 --no-git-tag-version`, and commit it with your changes. It has to be three numbers, higher than every version before.
2. Merge to `main`.

That's all. The [Build workflow](../.github/workflows/build.yml) runs every test on Windows and macOS, makes the installers, installs and starts each one it can on a clean machine, lets an older version update itself to a newer one, asks the code of the release before whether it would take this one, and publishes them as a [release](https://github.com/ClermontDigital/outlookout/releases). If the version in `package.json` is already out, it only tests. If anything fails, nothing is published.

The download buttons in the README always point at the newest release, because the file names carry no version.

## What installed copies do with it

From 0.2.0 on, Outlookout looks for a new release once a day and installs it when it's closed ([how that works](ARCHITECTURE.md#updates)). So a release reaches everybody within a few days, without anyone choosing it. 0.1.0 can't do that yet: people who have it install the next version by hand, once.

- **Whoever can change `main` can run code on every computer with Outlookout on it.** Protect the branch: changes only through reviewed pull requests, also for administrators, and two-factor sign-in for everybody with write access.
- **If a release turns out bad, make a new one with a higher version.** Deleting the bad one only stops it from spreading. Nobody goes back to an older version by themselves, because a release that is older than one a copy has already seen is ignored.
- **A version that changes the layout of the mail store** (a new entry in `MIGRATIONS`) can't be undone by installing the one before: that one says the mailbox was used by a newer version, and leaves it alone. Say so in `.github/release-notes.md`, as it did for 0.2.0 and 0.3.0. After a release without one, the version before can be installed over it again.
- **If the `check` job fails, nobody gets the release.** Installed copies wouldn't have taken it, and it stays a draft. *Re-run all jobs* throws the draft away and makes a new one with a new proof. *Re-run failed jobs* only looks at the same proof again.

Installed copies recognise a release by the things below. They can't be told about a change afterwards. If one of them has to change, first release a version that accepts both, and give people time to get it. The workflow only asks the code of the release before. Copies older than that say after a month that they can't look for new versions any more.

| What | Where |
|---|---|
| The repository's name and its number at GitHub | `src/shared/brand.ts` |
| The workflow's file name, `build.yml`, and the branch, `main` | `src/main/update-trust.ts` |
| `Outlookout-Update.json`, and what is in it | `scripts/update-file.mjs` |
| The names of the installers | `electron-builder.yml` |
| On Windows: the app's id, which the installer's entry in the registry is named after, and what the installer is started with | `electron-builder.yml`, `src/main/update-install.ts` |
| On a Mac: the app's id, and that it ends with 0 when started with `--trial` | `src/main/update-install.ts`, `src/main/main.ts` |

Something else comes a version late: `customRemoveFiles` in `build/installer.nsh` is run by the uninstaller of the version that's being replaced. Everything else in there is run by the new installer.

To try it out:

- `node scripts/try-update.ts` builds two versions and lets one update to the other. On a Mac it stays in a folder of its own. On Windows it only runs on GitHub, because it really installs Outlookout.
- `node scripts/check-update.ts` reads the newest release as installed copies do, and says whether they'll take it.

## Before the installers are built

Two repository variables (*Settings → Secrets and variables → Actions → Variables*) are built into the app. Neither is a secret.

| Variable | What it does |
|---|---|
| `OUTLOOKOUT_MS_CLIENT_ID` | Lets people sign in to Microsoft 365. [How to get one](MICROSOFT-365.md) |
| `OUTLOOKOUT_GOOGLE_CLIENT_ID` | Lets people sign in to Gmail in their browser. Without it they need an app password |

## Signing

The installers aren't signed yet, so Windows and macOS warn before opening them, and some companies' computers refuse to. It takes an Apple Developer membership for the Mac, and a code-signing certificate or Azure Artifact Signing for Windows. `electron-builder.yml` says what to change for the Mac. Updates work the same with and without.

Until then every version is a different program to the Mac's keychain, so the Mac asks for the person's password after each update before Outlookout can open the mail and read the saved sign-ins. A real certificate ends that. So does one you make yourself, at no cost, as long as every version is signed with the same one. It doesn't take away the warning at the first start, and its key would have to be kept as a secret of this repository.
