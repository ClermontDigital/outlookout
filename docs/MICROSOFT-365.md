# Setting up Microsoft 365

Microsoft only lets an app read mail if the app is registered with Microsoft first. Registering is free, takes about ten minutes, and gives you an **application (client) ID**. There are two jobs, usually for different people:

1. **Whoever builds or distributes Outlookout** registers it once.
2. **An administrator of each organisation** approves it once for their people.

If your IT team gave you an ID, skip to [Put the ID into Outlookout](#put-the-id-into-outlookout).

> Outlookout's Microsoft 365 support has been tested against a stand-in server written from Microsoft's documentation, not yet against a real Microsoft 365 organisation. Try it with a test mailbox first. See [What to check first](#what-to-check-first).

## Register Outlookout

You need an account in a Microsoft Entra organisation with at least the *Application Developer* role. Microsoft's own instructions: [register an application](https://learn.microsoft.com/entra/identity-platform/quickstart-register-app) and [add a redirect URI](https://learn.microsoft.com/entra/identity-platform/how-to-add-redirect-uri).

1. Sign in to the [Microsoft Entra admin center](https://entra.microsoft.com). Go to **Entra ID** > **App registrations** > **New registration**.
2. **Name**: `Outlookout`. People see this name when they sign in. If Microsoft calls the name invalid (it turns down some that contain its own product names), use another, such as your organisation's name followed by *Mail*. Only the ID matters to the app.
3. **Supported account types**: **Any Entra ID Tenant + Personal Microsoft accounts**, so that both work accounts and Outlook.com can sign in. Choose **Multiple Entra ID tenants** if you only want work and school accounts. *Single tenant* won't work: Outlookout signs in through Microsoft's shared address, which refuses single-tenant apps.
4. Select **Register**, then copy the **Application (client) ID** from the **Overview** page.
5. Under **Manage**, open **Authentication**. On **Redirect URI configuration**, select **Add Redirect URI**, then **Mobile and desktop applications**. Under **Custom redirect URIs** enter exactly:

   ```
   http://localhost
   ```

   No port, no path and no slash at the end. Outlookout uses a different free port each time, and Microsoft ignores the port for `localhost`. Don't add it under *Web* or *Single-page application*, which work differently and will fail.
6. Still in **Authentication**, find the setting to **allow public client flows**, turn it on and save. It tells Microsoft this is a desktop app, which can't keep a secret. Don't create a client secret; Outlookout doesn't use one.
7. Open **API permissions** > **Add a permission** > **Microsoft Graph** > **Delegated permissions**, and add these:

   | Permission | What Outlookout does with it |
   |---|---|
   | `User.Read` | Shows whose account it is |
   | `Mail.ReadWrite` | Reads, files, flags and deletes mail, and saves drafts |
   | `Mail.Send` | Sends mail |
   | `Calendars.ReadWrite` | Shows and changes the calendar, and answers invitations |
   | `Contacts.ReadWrite` | Shows and changes contacts |
   | `Tasks.ReadWrite` | Shows and changes To Do tasks |
   | `MailboxSettings.Read` | Reads the mailbox's time zone, so all-day events fall on the right day |
   | `offline_access` | Stays signed in |
   | `openid`, `profile`, `email` | Finds the name and address of the person signing in |

These are all *delegated* permissions. Outlookout can only do what the signed-in person can do, in that person's mailbox. It can't open anyone else's.

If you give Outlookout to other organisations, consider [publisher verification](https://learn.microsoft.com/entra/identity-platform/publisher-verification-overview). It puts a verified badge on the approval page, which administrators look for.

## Put the ID into Outlookout

Either will do. The first wins if both are set.

- **On one computer**: add a Microsoft address in Outlookout, and it asks for the ID right there. Later it's under **Options** > **Advanced** > **Microsoft application (client) ID**. It's used the next time you sign in. Accounts that are already connected need to sign in again after the ID changes.
- **For everyone who uses your build**: set `OUTLOOKOUT_MS_CLIENT_ID` when building.

  ```sh
  OUTLOOKOUT_MS_CLIENT_ID=00000000-0000-0000-0000-000000000000 npm run build
  ```

  For the GitHub build, add a repository **variable** named `OUTLOOKOUT_MS_CLIENT_ID`. It doesn't need to be a secret: the ID is visible in every copy of the app and gives no access by itself.

## Approve Outlookout for an organisation

An administrator opens this link once, with your ID in place of `YOUR-CLIENT-ID`:

```
https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=YOUR-CLIENT-ID&scope=openid%20profile%20email%20offline_access%20https%3A%2F%2Fgraph.microsoft.com%2FUser.Read%20https%3A%2F%2Fgraph.microsoft.com%2FMail.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FMail.Send%20https%3A%2F%2Fgraph.microsoft.com%2FCalendars.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FContacts.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FTasks.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FMailboxSettings.Read&redirect_uri=http%3A%2F%2Flocalhost&state=outlookout
```

They sign in, check the list and select **Accept**. **The browser then says it can't reach the page. That's expected**: Microsoft sends it to `localhost`, where nothing is listening. If the address bar contains `admin_consent=True` and no `error=`, it worked.

When someone signs in to Outlookout before this has been done, Outlookout shows them the finished link to pass on.

The administrator needs to be a *Cloud Application Administrator*, *Application Administrator* or higher. To limit who can use Outlookout, they can open **Enterprise apps** > **Outlookout** > **Properties**, turn on **Assignment required**, and choose people or groups. To withdraw approval, they delete Outlookout from **Enterprise apps**.

### Why approval is usually needed

None of these permissions needs an administrator by its nature. But each organisation decides what its people may approve for themselves, and Microsoft's recommended setting, which is the default for new organisations, doesn't let them approve apps that read mail, calendars, contacts or tasks. A few well-known mail apps, such as Apple Mail and Thunderbird, are [exempted by name](https://learn.microsoft.com/entra/identity/enterprise-apps/manage-app-consent-policies). Outlookout isn't one of them.

Using IMAP doesn't avoid this: Microsoft restricts that permission in the same way. Personal Outlook.com accounts have no administrator, so their owners approve Outlookout themselves.

## If signing in doesn't work

| Microsoft's code | What it means | What to do |
|---|---|---|
| `AADSTS65001`, `90094`, `90095` | Not approved yet | An administrator opens the approval link |
| `AADSTS50011` | The redirect address doesn't match | Check step 5: `http://localhost`, under *Mobile and desktop applications* |
| `AADSTS7000218` | Microsoft expected a secret | The redirect address is under *Web*, or public client flows are off. See steps 5 and 6 |
| `AADSTS700016` | Microsoft doesn't know that ID | Check it for typing mistakes |
| `AADSTS50194` | The app is registered for one organisation only | Change the account type, step 3 |
| `AADSTS50105` | The person hasn't been given access | An administrator assigns them under **Enterprise apps** |
| `AADSTS53003` | A security rule blocked it | Ask your administrator about Conditional Access |

If Outlookout says it can't reach Microsoft, a firewall or proxy may be in the way. It needs `login.microsoftonline.com`, `graph.microsoft.com`, and, for attachments over 3 MB, `outlook.office.com`.

## Good to know

- **Limits set by Microsoft.** One attachment can be up to 150 MB, though many organisations allow far less. Signed or encrypted messages can't be larger than 3 MB, because splitting one would break the signature.
- **Speed.** Microsoft allows each app 10,000 requests per mailbox every 10 minutes, and four at a time. Outlookout lists the newest mail first. Message contents follow in the background, one request each, so a very large mailbox takes hours to download in full. You can use it meanwhile.
- **Deleting for good.** Emptying Deleted Items uses Microsoft's *permanent delete*, so **Recover Deleted Items** in Outlook won't list those messages. Government and China clouds don't have it, so there the ordinary kind is used.
- **What's included.** Your own mailbox, your main calendar from 6 months ago to 18 months ahead, contacts, and To Do lists. Not yet: shared mailboxes, other calendars, online archives and public folders.
- **Repeating events.** Daily, weekly, monthly and yearly events can be made and changed, one date at a time or all together. Microsoft allows one date to be moved only as far as the dates before and after it. Reminders you dismiss in Outlookout aren't dismissed in Outlook.
- **National clouds.** Outlookout uses the worldwide service. US Government and China organisations have separate addresses, which aren't supported yet.

## What to check first

These depend on behaviour Microsoft doesn't fully document, so try them with a test mailbox:

1. Sign in, and let the inbox finish downloading.
2. Send a message with a Bcc, and check that it arrives and appears once in Sent Items.
3. Send an attachment larger than 3 MB.
4. Mark, flag and move a message in Outlookout, and look at it in Outlook on the web. Then do the reverse.
5. Give a flag the date Next week, and check the start and due dates in Outlook. Take the date off again with No date, then mark the message complete. Outlook should show the same each time.
6. Reply, and check that the reply arrow shows on the original in Outlook.
7. Copy a message into the mailbox from another account. It should not look like a draft.
8. Make an all-day event, and check it's on the right day in both.
9. Accept a meeting invitation, and check that the organiser hears about it.
10. Make an event that repeats every week, move one date, and delete the later ones with **This and all following**. Check both in Outlook, also for a week after the clocks change.
11. Open a draft in Outlookout, change it in Outlook on the web, then change it in Outlookout as well and close it. Both versions should be in Drafts, with Outlookout's marked *From this computer*. Then edit a draft in Outlookout alone: there should be only one.
12. Move a contact to another contact folder in Outlook, and check that it's still in Outlookout.
