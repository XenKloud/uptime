# Xenkloud uptime

Checks every Xenkloud address every 5 minutes from GitHub, outside our data centre. When an address
stops answering, an issue titled "Down: <name>" opens (GitHub notifies you); when it answers again,
the issue is closed with how long it was down.

- `targets.json`: generated from the site manifests in the Platform repo. Refresh it after adding or
  removing a domain: `npx tsx scripts/uptime-targets.ts > ../uptime/targets.json` from the Platform repo.
- `extra-targets.json`: addresses that aren't in the manifests (Emit, CliniqSync). Edit by hand.
- `expect`: `up` means the server answered below 500 (a redirect or 404 still counts as up);
  `healthy` means a health route answered 2xx.

An address counts as down only after two failed tries 20 seconds apart, so a single slow answer
doesn't open an issue.

## Status page (status.xenkloud.com)

After each check, `status.mjs` rebuilds the public status page from the issues and publishes it to
GitHub Pages, only when something changed. It runs outside our servers, so it stays up when they don't.

- `components.json`: the services the page shows and which addresses each one covers. Customers' own
  sites are checked but never shown.
- Outages come from the "Down: …" issues the checker opens and closes. Nothing to do by hand.
- To tell people what's happening, open an issue with the label `incident`: its text and your comments
  appear on the page as updates; close it when it's resolved. Only issues and comments by the repo's
  owner or members appear.
- `feed.xml`: an Atom feed of incidents and outages (linked as "subscribe by RSS"), rebuilt with the page.
- A component may have its own `since` in `components.json`: no history is shown from before it was checked.
- Tests: `node --test test/status.test.mjs`

## Email updates

People subscribe on the status page; the Monitor service keeps the list (double opt-in, consent recorded,
one-click unsubscribe). After each check, `notify.mjs` emails them what changed since the page was last
published, through our Email Service. If that can't be reached either, the email goes on the next run, and
the RSS feed has it meanwhile. An encrypted copy of the list sits in the Actions cache for when the Monitor
service can't be reached.

- Secrets: `STATUS_EXPORT_TOKEN` (the same as the Monitor service's), `STATUS_LIST_KEY` (64 hex characters),
  `STATUS_EMAIL_KEY` (an Email Service key allowed to send from status@xenkloud.com). Nothing is sent until
  all three are set; the form shows once `components.json` has `"email_updates": true`.
- Tests: `node --test test/notify.test.mjs`
