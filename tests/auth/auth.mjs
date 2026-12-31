/**
 * Authentication and server-side authorization checks over HTTP, on a built app.
 *
 *   npm run build:app     (with NEXT_PUBLIC_APP_URL=http://localhost:3211)
 *   AUTH_TEST_DATABASE_URL=postgresql://... node tests/auth/auth.mjs
 *
 * Local Postgres and a fake Resend API only. OLD_USERS may name a JSON file of
 * [{ email, password, cookie }] created by an earlier release, to prove that
 * its accounts and sessions still work.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaClient } from "@prisma/client";

import { startResendStub } from "../email-limits/resend-stub.mjs";

const url = process.env.AUTH_TEST_DATABASE_URL;
if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("Needs a local throwaway Postgres; refusing to run.");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = 3212;
const BASE = `http://localhost:${PORT}`;
const stub = await startResendStub();
const db = new PrismaClient({ datasources: { db: { url } } });
let log = "";
const app = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(PORT)], {
  cwd: path.join(root, "apps/app"),
  env: {
    ...process.env, NODE_ENV: "production", DATABASE_URL: url, DIRECT_URL: url, BETTER_AUTH_URL: BASE,
    BETTER_AUTH_SECRET: "local-e2e-secret-with-at-least-32-characters", RESEND_API_KEY: "re_test_stub", RESEND_BASE_URL: stub.url,
    CRON_SECRET: "local-cron-secret-0123", LEMONSQUEEZY_API_KEY: "", NEXT_PUBLIC_POSTHOG_KEY: "", NEXT_PUBLIC_SENTRY_DSN: "",
  },
});
app.stdout.on("data", (d) => (log += d));
app.stderr.on("data", (d) => (log += d));

const run = Date.now();
const PASSWORD = "Auth-Test-123";
let ip = 0;
const nextIp = () => `198.51.100.${++ip}`;
const jar = (res) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const post = (p, body, { from = nextIp(), origin = BASE, cookie } = {}) =>
  fetch(`${BASE}/api/auth${p}`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/json", origin, "x-forwarded-for": from, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
const get = (p, cookie) => fetch(BASE + p, { redirect: "manual", headers: cookie ? { cookie } : {} });
const session = async (cookie) => (await get("/api/auth/get-session", cookie)).json();
const signIn = (email, password, o) => post("/sign-in/email", { email, password }, o);
const signUp = (email, extra = {}, o) => post("/sign-up/email", { name: "T", email, password: PASSWORD, ...extra }, o);
const mail = (to, re) => stub.messages.filter((m) => String(m.to) === to).map((m) => re.exec(m.text ?? m.html)?.[0]).filter(Boolean).at(-1);
/** Redirected to `to`, by status or by the redirect Next streams into a 200 page. */
const sentAway = async (res, to) => (res.headers.get("location") ?? "").includes(to) || (await res.text()).includes(`NEXT_REDIRECT;replace;${to}`);

let failures = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (err) { failures++; console.log(`NOT OK - ${name}\n`, err); }
};

const ownerEmail = `owner-${run}@example.test`;
const otherEmail = `other-${run}@example.test`;
const memberEmail = `member-${run}@example.test`;
let owner, other, member, ownerRow, otherRow;

try {
  for (let i = 0; !(await fetch(`${BASE}/login`).then((r) => r.ok, () => false)); i++) {
    if (i > 60) throw new Error(`app did not start\n${log}`);
    await new Promise((r) => setTimeout(r, 500));
  }

  if (process.env.OLD_USERS) {
    const [a, b] = JSON.parse(readFileSync(process.env.OLD_USERS, "utf8"));
    await test("sessions and passwords from the previous release still work", async () => {
      for (const u of [a, b]) {
        assert.equal((await session(u.cookie))?.user.email, u.email);
        assert.equal((await get("/dashboard", u.cookie)).status, 200);
        assert.equal((await signIn(u.email, u.password)).status, 200);
        assert.equal((await signIn(u.email, "wrong-password")).status, 401);
      }
    });
  }

  await test("sign-up is open, signs in, and ignores privileged fields", async () => {
    otherRow = null;
    const res2 = await signUp(otherEmail);
    assert.equal(res2.status, 200);
    other = jar(res2);
    otherRow = await db.user.findUniqueOrThrow({ where: { email: otherEmail } });
    const from = nextIp();
    const clean = await signUp(ownerEmail, {}, { from });
    assert.equal(clean.status, 200);
    owner = jar(clean);
    ownerRow = await db.user.findUniqueOrThrow({ where: { email: ownerEmail }, include: { sessions: true } });
    assert.equal(ownerRow.role, "owner");
    assert.equal(ownerRow.emailVerified, false);
    assert.equal(ownerRow.sessions[0].ipAddress, from);
    assert.equal((await get("/dashboard", owner)).status, 200);
    // Trying to join another workspace, or to arrive pre-verified, must not work.
    const evil = `evil-${run}@example.test`;
    await signUp(evil, { agencyId: ownerRow.agencyId, role: "owner", emailVerified: true });
    const row = await db.user.findUnique({ where: { email: evil } });
    assert.ok(!row || (row.agencyId !== ownerRow.agencyId && !row.emailVerified));
  });

  await test("session cookie: HttpOnly, SameSite=Lax, 7 days; no extra Set-Cookie header leaks", async () => {
    const res = await signIn(ownerEmail, PASSWORD);
    const c = res.headers.getSetCookie().find((x) => x.includes("session_token"));
    assert.match(c, /HttpOnly/i); assert.match(c, /SameSite=Lax/i); assert.match(c, /Max-Age=604800/);
    assert.equal(res.headers.get("x-middleware-set-cookie"), null);
  });

  await test("signed-out visitors are sent to login on every protected area", async () => {
    for (const p of ["dashboard", "activity", "automations", "clients", "finance", "invoices", "projects", "proposals", "recurring", "reports", "team", "settings", "time"]) {
      const res = await get(`/${p}`);
      assert.ok([307, 308].includes(res.status) && res.headers.get("location").includes("/login"), p);
    }
  });

  await test("forged and tampered cookies pass middleware but not the server", async () => {
    const tampered = owner.replace(/(session_token=)(.)/, (_, k, ch) => k + (ch === "A" ? "B" : "A"));
    for (const cookie of ["better-auth.session_token=forged", tampered]) {
      assert.equal(await session(cookie), null);
      assert.ok(await sentAway(await get("/clients", cookie), "/login"));
    }
  });

  await test("requests from another origin are refused", async () => {
    assert.equal((await signIn(ownerEmail, PASSWORD, { origin: "https://evil.example", cookie: owner })).status, 403);
  });

  await test("another workspace's client and invoice cannot be opened", async () => {
    const client = await db.client.create({ data: { agencyId: ownerRow.agencyId, name: `Secret-${run}` } });
    const invoice = await db.invoice.create({ data: { agencyId: ownerRow.agencyId, clientId: client.id, number: `SECRET-${run}`, total: 1 } });
    for (const [p, secret] of [[`/clients/${client.id}`, `Secret-${run}`], [`/invoices/${invoice.id}`, `SECRET-${run}`]]) {
      assert.ok((await (await get(p, owner)).text()).includes(secret));
      assert.ok(!(await (await get(p, other)).text()).includes(secret));
    }
  });

  await test("invites: wrong address refused; right one joins as a member without owner access", async () => {
    const invite = await db.teamInvite.create({ data: { agencyId: ownerRow.agencyId, name: "M", email: memberEmail, expiresAt: new Date(Date.now() + 864e5) } });
    assert.equal((await signUp(`x-${memberEmail}`, { inviteToken: invite.token })).status, 400);
    assert.equal((await signUp(memberEmail, { inviteToken: "nope" })).status, 400);
    const res = await signUp(memberEmail, { inviteToken: invite.token });
    assert.equal(res.status, 200);
    member = jar(res);
    const row = await db.user.findUniqueOrThrow({ where: { email: memberEmail } });
    assert.equal(row.agencyId, ownerRow.agencyId);
    assert.equal(row.role, "member");
    assert.equal((await get("/settings/billing", owner)).status, 200);
    assert.ok(await sentAway(await get("/settings/billing", member), "/dashboard"));
  });

  await test("verification: forged token refused, emailed link verifies", async () => {
    await get("/api/auth/verify-email?token=eyJhbGciOiJIUzI1NiJ9.e30.x");
    assert.equal((await db.user.findUniqueOrThrow({ where: { email: ownerEmail } })).emailVerified, false);
    const link = mail(ownerEmail, /http\S+verify-email\?token=[^\s"<)]+/);
    assert.ok(link, "verification email");
    await fetch(link.replaceAll("&amp;", "&"), { redirect: "manual", headers: { cookie: owner } });
    assert.equal((await db.user.findUniqueOrThrow({ where: { email: ownerEmail } })).emailVerified, true);
  });

  await test("password reset: single use, old password stops working", async () => {
    assert.equal((await post("/request-password-reset", { email: otherEmail, redirectTo: "/reset-password" })).status, 200);
    const link = mail(otherEmail, /http\S+reset-password\/[^\s"<)]+/);
    const token = /reset-password\/([^?\s]+)/.exec(link)[1];
    assert.ok((await post("/reset-password", { token: "nope", newPassword: "New-Pass-456" })).status >= 400);
    assert.equal((await post("/reset-password", { token, newPassword: "New-Pass-456" })).status, 200);
    assert.ok((await post("/reset-password", { token, newPassword: "Other-Pass-789" })).status >= 400);
    assert.equal((await signIn(otherEmail, PASSWORD)).status, 401);
    assert.equal((await signIn(otherEmail, "New-Pass-456")).status, 200);
  });

  await test("sign-out ends the session on the server", async () => {
    const cookie = jar(await signIn(ownerEmail, PASSWORD));
    assert.ok(await session(cookie));
    assert.equal((await post("/sign-out", {}, { cookie })).status, 200);
    assert.equal(await session(cookie), null);
  });

  await test("sign-in limits are per client address, not shared", async () => {
    const from = nextIp();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await signIn(ownerEmail, "wrong-password", { from })).status);
    assert.ok(codes.includes(429), codes.join());
    assert.equal((await signIn(ownerEmail, PASSWORD)).status, 200);
  });

  await test("the billing cron refuses callers without its secret", async () => {
    assert.equal((await get("/api/cron/recurring-billing")).status, 401);
  });

  await test("the server log has no schema or client-address warnings", () => {
    assert.doesNotMatch(log, /schema (mismatch|validation)|could not determine a client IP|does not exist in the current database/i);
  });

  if (process.env.SAVE_USERS) writeFileSync(process.env.SAVE_USERS, JSON.stringify([{ email: ownerEmail, password: PASSWORD, cookie: owner }]));
} catch (err) {
  failures++;
  console.error(err);
} finally {
  app.kill();
  await db.$disconnect();
  await stub.close();
}
if (failures) console.log(log.slice(-1500));
process.exit(failures ? 1 : 0);
