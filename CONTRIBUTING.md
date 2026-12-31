# Contributing

```sh
npm install
npm run dev -- --demo   # sample mailbox, rebuilds as you edit; reload the window to see changes
npm run typecheck
npm test                # store, sync, parsing: a few minutes
npm run test:encrypted  # the same, with every mailbox encrypted
npm run test:imap       # against a real Dovecot server; needs Docker
npm run test:ui         # drives the real app
```

On a quick computer some mistakes never show. `OUTLOOKOUT_SLOW=40 npm run test:ui` makes the mail engine take 40 milliseconds for every answer, and `TZ=Etc/GMT+12` (or another zone) in front of a test shows whether it only works at this time of day.

A few things we hold to:

- **Never risk someone's mail.** Changes under `src/engine/store` or `src/engine/sync` need a test that would fail without them, including what happens if the app is killed halfway.
- **Don't use real mail in tests, screenshots or bug reports.** The sample mailbox has plenty.
- **Write for people, not programmers.** Every message a user can see should say what happened and what to do, in plain words.
- **Colours come from the theme.** No fixed colours in stylesheets.
- **Permissive licences only** for anything that ships in the app. `npm run notices` checks.

New settings, windows and server types are easier to land if you open an issue first.
