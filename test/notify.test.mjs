import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { changes, compose, emailServiceSender, forSubscriber, open, samples, seal, sendAll, when } from "../notify.mjs";

const comp = (name, status) => ({ name, about: name, status, uptime: 100, days: [] });
const page = (o = {}) => ({ region: "Canada", since: "2026-11-26", components: [comp("Sites", "up"), comp("Databases", "up"), comp("Console", "up")], outages: [], incidents: [], ...o });
const list = { unsubscribe_url: "https://monitor.api.xenkloud.com/monitor/v1/status-updates/unsubscribe", subscribers: [{ email: "ada@example.com", token: "t1" }, { email: "cy@example.com", token: "t2" }] };

test("nothing to say on the first run or when nothing changed", () => {
  assert.deepEqual(changes(null, page()), []);
  assert.deepEqual(changes(page(), page()), []);
  assert.equal(compose([]), null);
});

test("several services down at once make one email, with when each went down", () => {
  const next = page({
    components: [comp("Sites", "down"), comp("Databases", "down"), comp("Console", "up")],
    outages: [{ component: "Sites", started: "2026-12-23T02:42:00Z", ended: null }, { component: "Databases", started: "2026-12-23T02:44:00Z", ended: null }],
  });
  const c = compose(changes(page(), next));
  assert.equal(c.subject, "Sites and Databases are down");
  assert.equal(c.mail.tone, "down");
  assert.deepEqual(c.mail.facts, [["Sites", `Down since ${when("2026-12-23T02:42:00Z")}`], ["Databases", `Down since ${when("2026-12-23T02:44:00Z")}`]]);
  assert.equal(when("2026-12-23T02:42:00Z"), "Dec 22, 9:42 PM ET", "Eastern Time");
});

test("coming back says for how long it was down", () => {
  const prev = page({ components: [comp("Sites", "down"), comp("Databases", "up"), comp("Console", "up")] });
  const next = page({ outages: [{ component: "Sites", started: "2026-12-23T02:42:00Z", ended: "2026-12-23T02:56:00Z" }] });
  const c = compose(changes(prev, next));
  assert.equal(c.subject, "Sites is working again");
  assert.equal(c.mail.tone, "ok");
  assert.match(c.mail.facts[0][1], /after 14 min$/);
});

test("incident notes: new, an update, and resolved, each in its own words", () => {
  const inc = (o) => ({ title: "Slow deploys", state: "investigating", started: "2026-12-23T01:00:00Z", resolved: null, updates: [{ at: "2026-12-23T01:00:00Z", text: "Builds are queuing; we're adding capacity." }], ...o });
  const opened = compose(changes(page(), page({ incidents: [inc()] })));
  assert.deepEqual([opened.subject, opened.mail.label, opened.mail.paragraphs], ["Investigating: Slow deploys", "Investigating", ["Builds are queuing; we're adding capacity."]]);
  const more = inc({ updates: [...inc().updates, { at: "2026-12-23T01:20:00Z", text: "Capacity added; queue draining." }] });
  assert.equal(compose(changes(page({ incidents: [inc()] }), page({ incidents: [more] }))).subject, "Update: Slow deploys");
  const done = { ...more, state: "resolved", resolved: "2026-12-23T01:40:00Z" };
  const r = compose(changes(page({ incidents: [more] }), page({ incidents: [done] })));
  assert.deepEqual([r.subject, r.mail.tone], ["Resolved: Slow deploys", "ok"]);
});

test("each subscriber gets their own unsubscribe link, and a repeated run doesn't send the same email twice", async () => {
  const c = compose(changes(page(), page({ components: [comp("Sites", "down"), comp("Databases", "up"), comp("Console", "up")] })));
  const m = forSubscriber(c, list.subscribers[0], list.unsubscribe_url);
  assert.equal(m.unsubscribeUrl, `${list.unsubscribe_url}?token=t1`);
  assert.ok(m.html.includes(`${list.unsubscribe_url}?token=t1`) && m.text.includes(`Unsubscribe: ${list.unsubscribe_url}?token=t1`));
  assert.match(m.html, /subscribed to email updates at status\.xenkloud\.com/);
  const calls = [];
  const post = async (url, init) => (calls.push({ url, init }), { status: calls.length === 1 ? 202 : 409 });
  const send = emailServiceSender("key", "https://emit.test/api/v1/emails", post);
  await send("Xenkloud Status <status@xenkloud.com>", m);
  await send("Xenkloud Status <status@xenkloud.com>", m);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual([body.from, body.to, body.subject], ["Xenkloud Status <status@xenkloud.com>", "ada@example.com", "Sites is down"]);
  assert.equal(calls[0].init.headers.authorization, "Bearer key");
  assert.equal(calls[0].init.headers["idempotency-key"], calls[1].init.headers["idempotency-key"], "the same email, the same key: the service sends it once");
  const other = forSubscriber(c, list.subscribers[1], list.unsubscribe_url);
  await send("x", other);
  assert.notEqual(calls[2].init.headers["idempotency-key"], calls[0].init.headers["idempotency-key"]);
  await assert.rejects(emailServiceSender("key", "u", async () => ({ status: 403, json: async () => ({ error: "sender_not_allowed" }) }))("x", m), /403 sender_not_allowed/);
});

test("one failed send doesn't stop the others", async () => {
  const c = compose(changes(page(), page({ components: [comp("Sites", "down"), comp("Databases", "up"), comp("Console", "up")] })));
  const to = [];
  const r = await sendAll(c, list, async (_from, m) => {
    if (m.to === "ada@example.com") throw new Error("throttled");
    to.push(m.to);
  }, "x");
  assert.deepEqual([r.sent, r.failed, to], [1, 1, ["cy@example.com"]]);
});

test("the list's copy is unreadable without the key, and tampering is caught", () => {
  const key = randomBytes(32).toString("hex");
  const sealed = seal(list, key);
  assert.ok(!sealed.includes("ada") && !Buffer.from(sealed, "base64").toString().includes("ada"));
  assert.deepEqual(open(sealed, key), list);
  assert.throws(() => open(sealed, randomBytes(32).toString("hex")));
  const raw = Buffer.from(sealed, "base64");
  raw[raw.length - 1] ^= 1;
  assert.throws(() => open(raw.toString("base64"), key));
});

test("a test send has one of each kind of email", () => {
  assert.deepEqual(samples().map((c) => c.subject), ["Sites and XK Functions are down", "Sites and XK Functions are working again", "Investigating: Slower deploys from GitHub"]);
});
