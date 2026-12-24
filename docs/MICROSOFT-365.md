# Setting up Microsoft 365

Microsoft only lets an app read mail if the app is registered with Microsoft first. Registering is free, takes about ten minutes, and gives you an **application (client) ID**. There are two jobs, usually for different people:

1. **Whoever builds or distributes Outlookout** registers it once.
2. **An administrator of each organisation** approves it once for their people.

If your IT team gave you an ID, skip to [Put the ID into Outlookout](#put-the-id-into-outlookout). If you set this up for version 0.1, see [Coming from version 0.1](#coming-from-version-01).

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
   | `MailboxSettings.ReadWrite` | Reads the mailbox's time zone, so all-day events fall on the right day, and shows and changes automatic replies |
   | `User.ReadBasic.All` | Looks people up in your organisation, as in Outlook's Global Address List. It covers names, mail addresses, sign-in names and photos, and usually nothing else: see [Who you can look up](#who-you-can-look-up). Not asked for at personal addresses, which have no organisation |
   | `offline_access` | Stays signed in |
   | `openid`, `profile`, `email` | Finds the name and address of the person signing in |

   Signing in asks for all of those. Add these three as well. Outlookout asks for them only when someone opens a [shared mailbox](#shared-mailboxes):

   | Permission | What Outlookout does with it |
   |---|---|
   | `Mail.ReadWrite.Shared` | Reads, files, flags and deletes mail in mailboxes the person has been given access to |
   | `Mail.Send.Shared` | Sends mail from those addresses, if the person is allowed to |
   | `Calendars.ReadWrite.Shared` | Shows and changes the calendars of those mailboxes, if the person is allowed to |

These are all *delegated* permissions. Outlookout can only do what the signed-in person can do. It opens that person's own mailbox, and the shared ones they choose to open and have been given access to in Exchange. Approving the permissions gives nobody access to a mailbox they couldn't open before.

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
https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=YOUR-CLIENT-ID&scope=openid%20profile%20email%20offline_access%20https%3A%2F%2Fgraph.microsoft.com%2FUser.Read%20https%3A%2F%2Fgraph.microsoft.com%2FMail.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FMail.Send%20https%3A%2F%2Fgraph.microsoft.com%2FCalendars.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FContacts.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FTasks.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FMailboxSettings.ReadWrite%20https%3A%2F%2Fgraph.microsoft.com%2FUser.ReadBasic.All%20https%3A%2F%2Fgraph.microsoft.com%2FMail.ReadWrite.Shared%20https%3A%2F%2Fgraph.microsoft.com%2FMail.Send.Shared%20https%3A%2F%2Fgraph.microsoft.com%2FCalendars.ReadWrite.Shared&redirect_uri=http%3A%2F%2Flocalhost&state=outlookout
```

The link covers everything in both tables. They sign in, check the list and select **Accept**. **The browser then says it can't reach the page. That's expected**: Microsoft sends it to `localhost`, where nothing is listening. If the address bar contains `admin_consent=True` and no `error=`, it worked.

When someone signs in to Outlookout before this has been done, Outlookout shows them the finished link to pass on. Once it has been done, nobody is asked for a permission again, also not when they open a shared mailbox.

If you'd rather not approve shared mailboxes for everyone, take the three permissions that end in `.Shared` out of the link. Everything else works without them.

The administrator needs to be a *Cloud Application Administrator*, *Application Administrator* or higher. To limit who can use Outlookout, they can open **Enterprise apps** > **Outlookout** > **Properties**, turn on **Assignment required**, and choose people or groups. To withdraw approval, they delete Outlookout from **Enterprise apps**.

### Coming from version 0.1

Version 0.2 can do more, so it needs more permissions: `MailboxSettings.ReadWrite` in place of `MailboxSettings.Read`, `User.ReadBasic.All`, and the three for shared mailboxes.

1. **Whoever registered Outlookout** adds them under **API permissions**, as in step 7 above. Leave `MailboxSettings.Read` there until nobody uses 0.1 any more.
2. **The administrator of each organisation** opens the new link above and accepts once more. The old approval stays valid for what it covered.

The ID stays the same, and nobody has to sign in again because of the update. Until the new approval is given, mail, calendar, contacts and tasks go on as before. Only automatic replies, looking people up and shared mailboxes ask for permission when someone first uses them, and if your organisation doesn't let people approve apps themselves, they have to wait for you. Someone who signs in anew before then sees the message that Outlookout needs approval.

### Why approval is usually needed

None of these permissions needs an administrator by its nature. But each organisation decides what its people may approve for themselves, and Microsoft's recommended setting, which is the default for new organisations, doesn't let them approve apps that read mail, calendars, contacts or tasks. A few well-known mail apps, such as Apple Mail and Thunderbird, are [exempted by name](https://learn.microsoft.com/entra/identity/enterprise-apps/manage-app-consent-policies). Outlookout isn't one of them.

Using IMAP doesn't avoid this: Microsoft restricts that permission in the same way. Personal Outlook.com accounts have no administrator, so their owners approve Outlookout themselves.

## Who you can look up

Type part of a name in To, Cc or Bcc, in a meeting, in **People** or in the **Address Book**, and Outlookout also looks in your organisation's directory. It's called *Global Address List*, as in Outlook, but it isn't quite the same list:

- **Names and addresses only, as a rule.** `User.ReadBasic.All` doesn't cover titles, departments, offices or phone numbers. The permission that does needs an administrator, so Outlookout doesn't ask for it. Outlookout doesn't show photos.
- **No distribution lists and no mail contacts.** Type their address in full, or add them to your own contacts.
- **People hidden from Outlook's list can show up here.** Microsoft doesn't tell Outlookout who is hidden.
- **A name typed without an address** is only taken as it is when one person has exactly that name. If it only fits part of someone's name, you see who was filled in before anything is sent. If it could be several people, or a directory couldn't be reached, you choose.

## Shared mailboxes

Someone who has access to a mailbox such as info@contoso.com opens it with **Open shared mailbox…**: right-click their own address in the folder pane, or go to **Options** > **Accounts**, or **File** > **Open & Export**. It needs a work or school account.

**What to give people**, in the [Exchange admin center](https://admin.exchange.microsoft.com) under **Recipients** > **Mailboxes** > the mailbox > **Mailbox delegation**:

| Permission | What it's for |
|---|---|
| **Read and manage (Full Access)** | Opening the mailbox. Always needed, also for sending |
| **Send as**, or **Send on behalf** | Sending from its address. With *Send on behalf*, people see who wrote it. For a shared mailbox, that one may have to be set with [PowerShell](https://learn.microsoft.com/exchange/recipients-in-exchange-online/manage-permissions-for-recipients) |

- It can take a while before Microsoft acts on a change. If a mailbox doesn't open just after you gave access, try again later.
- A mailbox that is hidden from the address lists can't be opened or sent from this way. That is Microsoft's rule.
- Sharing a single folder isn't enough. Outlookout needs access to the whole mailbox.
- **Sent mail** is filed in the shared mailbox, where everyone who works in it can see it. If your organisation has it filed only with the person who sent it, that's where it is.
- **Files of 3 MB or more** can be sent from a shared mailbox, but Microsoft [doesn't let apps keep them in one](https://learn.microsoft.com/graph/known-issues). So such a message is put together in the sender's own mailbox and goes out from the shared address. The complete copy is then in the sender's own Sent Items. The one in the shared mailbox names the large files instead of having them in it. To have complete copies there as well, let Exchange [save a copy of what people send](https://learn.microsoft.com/exchange/recipients-in-exchange-online/manage-user-mailboxes/automatically-save-sent-items-in-delegator-s-mailbox) from that mailbox. A draft with a file that large is only on the computer it was written on, and Outlookout says so.
- **The calendar** of the mailbox shows up if the person may see it. Contacts, tasks and automatic replies of a shared mailbox don't: Microsoft gives other people no access to these.
- **Other people work in it too.** So it isn't part of All Inboxes or the number on the icon, new mail in it isn't announced, its flags aren't in anyone's Tasks, its events don't remind anyone, and people's own rules leave it alone. A reminder someone adds to a message in it comes only on their own computer.
- **When access ends**, Outlookout says so and keeps what is already on the computer, along with changes that haven't been sent yet, until the person closes the mailbox. If you take access away for security, remember that the computer still has a copy.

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
- **What's included.** Your own mailbox and the shared ones you open, the main calendar of each from 6 months ago to 18 months ahead, your contacts, and your To Do lists. Not yet: other calendars, online archives and public folders.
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
13. Turn automatic replies on in Outlookout with a time range, look at them in Outlook on the web, and turn them off there. Compare the start and end: in [Microsoft's own example](https://learn.microsoft.com/graph/api/user-update-mailboxsettings), 18:00 UTC is sent and the answer says 02:00 UTC. Outlookout shows what the answer says, so if the times differ from the ones you chose, that is where it comes from.
14. Look up a colleague you've never written to, and compare the address with the one in Outlook. Try part of a name that several people share as well: you should be asked who you mean.
15. Open a shared mailbox you have full access to. Its folders and mail should appear, and its calendar. Leave Outlookout open for an hour and check that mail arriving in it still shows up, and that a new event made by someone else does too.
16. Read, flag, move and delete a message in the shared mailbox, and look at it in Outlook on the web. Then empty its Deleted Items.
17. Answer from the shared mailbox. The answer should come from its address, arrive once, and appear once in the Sent Items of the shared mailbox. Do it again with an attachment larger than 3 MB: that one should come from the same address, and never be in your own Drafts for longer than sending takes.
18. Try a shared mailbox you may open but not send from, one you have no access to, and an address that doesn't exist. Each should say what is wrong. The message you couldn't send should be in the Outbox.
19. Take the access to a shared mailbox away, wait until Outlookout says so, and give it back. All mail should still be there, and a message you marked in between should be marked in Outlook as well.
