// Emails status.xenkloud.com's subscribers about what changed since the page was last published: a service
// going down or coming back, and our incident notes. Runs here, outside our servers, and sends through our
// Email Service; if that's down too, the email waits for the next run, and RSS has it meanwhile.
// The list of confirmed subscribers comes from the Monitor service; an encrypted copy of the last one is kept
// in the Actions cache for when it can't be reached. Several changes at once make one email, not one each.
//   STATUS_SUBSCRIBERS_URL, STATUS_EXPORT_TOKEN   where the list comes from, and the token for it
//   STATUS_LIST_KEY                                64 hex characters: the copy's encryption key
//   STATUS_EMAIL_KEY                               an Email Service key allowed to send from STATUS_FROM
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const STATUS = process.env.STATUS_URL ?? "https://status.xenkloud.com";
const LIST_FILE = ".subscribers.enc";

// ---------- What changed ----------

/** The changes between the published page and the new one. Nothing on the first run (no published page). */
export function changes(prev, next) {
  if (!prev) return [];
  const out = [];
  const before = new Map(prev.components.map((c) => [c.name, c]));
  for (const c of next.components) {
    const was = before.get(c.name);
    if (!was || was.status === c.status) continue;
    const outage = next.outages?.find((o) => o.component === c.name);
    out.push(c.status === "down" ? { kind: "down", component: c, since: outage?.started ?? null } : { kind: "up", component: c, outage: outage ?? null });
  }
  const key = (i) => `${i.started}|${i.title}`;
  const old = new Map(prev.incidents.map((i) => [key(i), i]));
  for (const i of next.incidents) {
    const was = old.get(key(i));
    if (!was) out.push({ kind: i.state === "resolved" ? "resolved" : "incident", incident: i });
    else if (was.state !== "resolved" && i.state === "resolved") out.push({ kind: "resolved", incident: i });
    else if (i.updates.length > was.updates.length) out.push({ kind: "update", incident: i });
  }
  return out;
}

// ---------- How it reads ----------

const TONES = {
  info: { color: "#053ba4", label: "Xenkloud Status" },
  ok: { color: "#1a7f4b", label: "Resolved" },
  down: { color: "#c62828", label: "Outage" },
  watch: { color: "#b26a00", label: "Investigating" },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** The same look as the Monitor service's statusmail.ts: a white card, a coloured band, moderate type. */
export function render(m) {
  const tone = TONES[m.tone];
  const facts = m.facts?.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 20px;border-collapse:collapse;font-size:14px">${m.facts
        .map(([k, v]) => `<tr><td style="padding:8px 0;border-top:1px solid #e6e9ee;color:#5b6675;width:38%">${esc(k)}</td><td style="padding:8px 0;border-top:1px solid #e6e9ee;color:#0f1722">${esc(v)}</td></tr>`)
        .join("")}</table>`
    : "";
  const button = m.button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 8px"><tr><td style="border-radius:6px;background:${tone.color}"><a href="${esc(m.button.url)}" style="display:inline-block;padding:10px 18px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none">${esc(m.button.text)}</a></td></tr></table>`
    : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(m.title)}</title></head>
<body style="margin:0;padding:0;background:#f4f6f9">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;font-family:${FONT}"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="padding:0 4px 14px;font-size:15px;color:#0f1722"><b style="color:#053ba4">Xenkloud</b> <span style="color:#6b7787">Status</span></td></tr>
<tr><td style="background:#ffffff;border:1px solid #e2e6ea;border-radius:10px;overflow:hidden">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="background:${tone.color};padding:10px 24px;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#ffffff">${esc(m.label ?? tone.label)}</td></tr>
<tr><td style="padding:22px 24px 18px">
<h1 style="margin:0 0 12px;font-size:19px;line-height:1.35;font-weight:600;color:#0f1722">${esc(m.title)}</h1>
${m.paragraphs.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#2c3746">${esc(p)}</p>`).join("")}
${facts}${button}
</td></tr></table></td></tr>
<tr><td style="padding:16px 8px 0;font-size:12px;line-height:1.6;color:#6b7787">${m.footer.map(esc).join("<br>")}${
    m.unsubscribeUrl ? `<br><a href="${esc(m.unsubscribeUrl)}" style="color:#6b7787">Unsubscribe</a>` : ""
  }</td></tr>
</table></td></tr></table></body></html>`;
  const text = [
    `${m.label ?? tone.label}: ${m.title}`,
    "",
    ...m.paragraphs.flatMap((p) => [p, ""]),
    ...(m.facts?.length ? [...m.facts.map(([k, v]) => `${k}: ${v}`), ""] : []),
    ...(m.button ? [`${m.button.text}: ${m.button.url}`, ""] : []),
    "--",
    ...m.footer,
    ...(m.unsubscribeUrl ? [`Unsubscribe: ${m.unsubscribeUrl}`] : []),
  ].join("\n");
  return { html, text };
}

/** "Dec 22, 9:42 PM ET": Eastern Time, where most of our customers are. */
export const when = (iso) =>
  `${new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Toronto" })} ET`;
const lasted = (a, b) => {
  const m = Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 60_000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
const names = (list) => (list.length <= 2 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);

/** One email for everything that changed in this run: its subject and what it says. */
export function compose(events) {
  if (!events.length) return null;
  const down = events.filter((e) => e.kind === "down");
  const up = events.filter((e) => e.kind === "up");
  const notes = events.filter((e) => ["incident", "update", "resolved"].includes(e.kind));
  const tone = down.length ? "down" : notes.some((e) => e.kind !== "resolved") ? "watch" : "ok";
  const button = { text: "View the status page", url: STATUS };

  // A single incident note reads as itself: its title and the latest words.
  if (events.length === 1 && notes.length === 1) {
    const { kind, incident: i } = notes[0];
    const latest = i.updates.at(-1);
    return {
      subject: `${kind === "resolved" ? "Resolved" : kind === "update" ? "Update" : "Investigating"}: ${i.title}`,
      mail: {
        tone: kind === "resolved" ? "ok" : "watch",
        label: kind === "resolved" ? "Resolved" : kind === "update" ? "Update" : "Investigating",
        title: i.title,
        paragraphs: latest ? [latest.text] : ["We're looking into it."],
        facts: [["Started", when(i.started)], ...(i.resolved ? [["Resolved", when(i.resolved)]] : [])],
        button,
      },
    };
  }

  const paragraphs = [];
  const facts = [];
  if (down.length) {
    paragraphs.push(`We're seeing an outage of ${names(down.map((e) => e.component.name))}. We're working on it and will email again when it's resolved.`);
    for (const e of down) facts.push([e.component.name, e.since ? `Down since ${when(e.since)}` : "Down"]);
  }
  if (up.length) {
    paragraphs.push(down.length ? `${names(up.map((e) => e.component.name))} ${up.length > 1 ? "are" : "is"} working again.` : "The outage is over and everything is running normally again. Thanks for your patience.");
    for (const e of up) facts.push([e.component.name, e.outage?.ended ? `Back at ${when(e.outage.ended)}, after ${lasted(e.outage.started, e.outage.ended)}` : "Working again"]);
  }
  for (const { kind, incident: i } of notes) paragraphs.push(`${kind === "resolved" ? "Resolved" : kind === "update" ? "Update" : "Investigating"}: ${i.title}. ${i.updates.at(-1)?.text ?? ""}`.trim());

  const subject = down.length
    ? `${names(down.map((e) => e.component.name))} ${down.length > 1 ? "are" : "is"} down`
    : up.length
      ? `${names(up.map((e) => e.component.name))} ${up.length > 1 ? "are" : "is"} working again`
      : `Update: ${notes[0].incident.title}`;
  const title = down.length ? subject : up.length ? subject : notes[0].incident.title;
  return { subject, mail: { tone, title, paragraphs, facts, button } };
}

/** One of each kind of email, made up, for a test send. */
export function samples() {
  const comp = (name, status) => ({ name, about: name, status, uptime: 100, days: [] });
  const ok = { region: "Canada", since: "2026-11-26", outages: [], incidents: [], components: [comp("Sites", "up"), comp("XK Functions", "up")] };
  const down = { ...ok, components: [comp("Sites", "down"), comp("XK Functions", "down")], outages: [{ component: "Sites", started: "2026-12-23T02:42:00Z", ended: null }, { component: "XK Functions", started: "2026-12-23T02:43:00Z", ended: null }] };
  const back = { ...ok, outages: [{ component: "Sites", started: "2026-12-23T02:42:00Z", ended: "2026-12-23T02:56:00Z" }, { component: "XK Functions", started: "2026-12-23T02:43:00Z", ended: "2026-12-23T02:57:00Z" }] };
  const note = { title: "Slower deploys from GitHub", state: "investigating", started: "2026-12-23T01:00:00Z", resolved: null, updates: [{ at: "2026-12-23T01:00:00Z", text: "Builds from GitHub are taking longer than usual to start. Sites that are already live are not affected." }] };
  return [compose(changes(ok, down)), compose(changes(down, back)), compose(changes(ok, { ...ok, incidents: [note] }))];
}

/** The finished email for one subscriber, with their own unsubscribe link. */
export function forSubscriber(composed, sub, unsubscribeBase) {
  const unsubscribeUrl = `${unsubscribeBase}?token=${encodeURIComponent(sub.token)}`;
  const { html, text } = render({
    ...composed.mail,
    footer: [`You're getting this because you subscribed to email updates at ${STATUS.replace(/^https:\/\//, "")}.`, "Xenkloud Inc., Canada"],
    unsubscribeUrl,
  });
  return { to: sub.email, subject: composed.subject, html, text, unsubscribeUrl };
}

// ---------- The subscriber list, and its encrypted copy ----------

export function seal(obj, hexKey) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(hexKey, "hex"), iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
export function open(sealed, hexKey) {
  const raw = Buffer.from(sealed, "base64");
  const d = createDecipheriv("aes-256-gcm", Buffer.from(hexKey, "hex"), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
}

async function subscribers(env) {
  try {
    const res = await fetch(env.STATUS_SUBSCRIBERS_URL, { headers: { authorization: `Bearer ${env.STATUS_EXPORT_TOKEN}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const list = await res.json();
    // Rewritten only when the list changed, so the cached copy changes only then.
    const same = existsSync(LIST_FILE) && (() => {
      try {
        return JSON.stringify(open(readFileSync(LIST_FILE, "utf8"), env.STATUS_LIST_KEY)) === JSON.stringify(list);
      } catch {
        return false;
      }
    })();
    if (!same) writeFileSync(LIST_FILE, seal(list, env.STATUS_LIST_KEY));
    return list;
  } catch (err) {
    if (!existsSync(LIST_FILE)) throw new Error(`no subscriber list: ${err.message}, and no copy yet`);
    console.log(`subscriber list unreachable (${err.message}): using the last copy`);
    return open(readFileSync(LIST_FILE, "utf8"), env.STATUS_LIST_KEY);
  }
}

// ---------- Sending ----------

/** Through our Email Service. The idempotency key is the email itself, so a run that's repeated (a check that
 *  ran again before the page was published) doesn't send anyone the same email twice. */
export function emailServiceSender(key, url = "https://app.emitemail.com/api/v1/emails", post = fetch) {
  return async (from, m) => {
    const idem = createHash("sha256").update(`${m.to}\n${m.subject}\n${m.text}`).digest("hex").slice(0, 40);
    const res = await post(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": `status-${idem}` },
      body: JSON.stringify({ from, to: m.to, subject: m.subject, text: m.text, html: m.html }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 202 || res.status === 409) return;
    const body = await res.json().catch(() => ({}));
    throw new Error(`Email Service answered ${res.status} ${body.error ?? ""}`.trim());
  };
}

/** Sends to everyone, a few at a time; one failing doesn't stop the rest. */
export async function sendAll(composed, list, send, from) {
  let sent = 0;
  let failed = 0;
  const queue = [...list.subscribers];
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        try {
          await send(from, forSubscriber(composed, s, list.unsubscribe_url));
          sent++;
        } catch (err) {
          failed++;
          console.log(`not sent to one subscriber: ${String(err.message).slice(0, 200)}`);
        }
      }
    })
  );
  return { sent, failed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  if (!env.STATUS_SUBSCRIBERS_URL || !env.STATUS_EXPORT_TOKEN || !env.STATUS_EMAIL_KEY || !/^[0-9a-f]{64}$/i.test(env.STATUS_LIST_KEY ?? "")) {
    console.log("email updates aren't set up: nothing to send");
    process.exit(0);
  }
  // A test: the three kinds of email, to one confirmed subscriber only (TEST_TO), marked as a test.
  if (env.TEST_TO) {
    const list = await subscribers(env);
    const me = list.subscribers.filter((x) => x.email.toLowerCase() === env.TEST_TO.toLowerCase());
    if (!me.length) throw new Error("TEST_TO isn't a confirmed subscriber: subscribe and confirm on the status page first");
    const send = emailServiceSender(env.STATUS_EMAIL_KEY);
    for (const c of samples()) {
      const r = await sendAll({ ...c, subject: `[Test] ${c.subject}` }, { ...list, subscribers: me }, send, env.STATUS_FROM ?? "Xenkloud Status <status@xenkloud.com>");
      console.log(`test "${c.subject}": ${r.sent ? "sent" : "not sent"}`);
    }
    process.exit(0);
  }
  const next = JSON.parse(readFileSync("_site/status.json", "utf8"));
  const prev = await fetch(`${STATUS}/status.json`, { signal: AbortSignal.timeout(10_000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const list = await subscribers(env);
  const composed = compose(changes(prev, next));
  if (!composed) {
    console.log(`nothing new to email (${list.subscribers.length} subscribers)`);
    process.exit(0);
  }
  const { sent, failed } = await sendAll(composed, list, emailServiceSender(env.STATUS_EMAIL_KEY), env.STATUS_FROM ?? "Xenkloud Status <status@xenkloud.com>");
  console.log(`"${composed.subject}": sent to ${sent}, failed for ${failed}`);
}
