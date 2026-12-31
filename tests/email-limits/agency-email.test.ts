/**
 * Workspace email limits against a real, LOCAL Postgres and a fake Resend API.
 *
 *   EMAIL_LIMITS_TEST_DATABASE_URL=postgresql://... \
 *     npx tsx --conditions=react-server --test tests/email-limits/agency-email.test.ts
 *
 * The database needs this repo's migrations plus the RateLimitHit table that
 * production already has.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { PrismaClient } from "@prisma/client";

import { startResendStub, type ResendStub } from "./resend-stub.mjs";

const url = process.env.EMAIL_LIMITS_TEST_DATABASE_URL;
if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) {
  throw new Error("EMAIL_LIMITS_TEST_DATABASE_URL must point at a local throwaway Postgres; refusing to run.");
}

const DAY = 86_400_000;
type Svc = typeof import("@/server/services/agency-email");
let stub: ResendStub;
let svc: Svc;
let db: PrismaClient;
let seq = 0;

before(async () => {
  stub = await startResendStub();
  process.env.DATABASE_URL = url;
  process.env.RESEND_API_KEY = "re_test_stub";
  process.env.RESEND_BASE_URL = stub.url;
  svc = await import("@/server/services/agency-email");
  ({ db } = await import("@/lib/db"));
});
after(async () => {
  await db.$disconnect();
  await stub.close();
});
beforeEach(() => {
  stub.messages.length = 0;
  stub.attempts = 0;
  stub.failNext = 0;
});

async function workspace(opts: { ageDays?: number; paid?: boolean; trial?: boolean; verified?: boolean } = {}) {
  const n = `${process.pid}-${++seq}`;
  const agency = await db.agency.create({
    data: {
      name: "Test",
      createdAt: new Date(Date.now() - (opts.ageDays ?? 0) * DAY),
      planTier: opts.paid ? "growth" : "free",
      subscriptionStatus: opts.paid ? "active" : opts.trial ? "trialing" : "canceled",
      trialEndsAt: opts.trial ? new Date(Date.now() + 5 * DAY) : null,
    },
  });
  const owner = await db.user.create({
    data: { agencyId: agency.id, name: "O", email: `o-${n}@example.test`, emailVerified: opts.verified ?? true, role: "owner" },
  });
  const client = await db.client.create({ data: { agencyId: agency.id, name: "C", email: `c-${n}@example.test` } });
  return { agencyId: agency.id, userId: owner.id, clientId: client.id, clientEmail: client.email! };
}
const payload = { subject: "s", message: "m" };
const send = (w: { agencyId: string; userId: string | null }, to = "c@example.test") =>
  svc.sendAgencyEmail({ agencyId: w.agencyId, userId: w.userId }, "automationNotification", to, payload);
const counters = (agencyId: string) =>
  db.$queryRaw<{ count: number }[]>`SELECT "count" FROM "RateLimitHit" WHERE "key" = ${svc.emailLimitKey(agencyId)}`;

describe("limits by workspace", () => {
  for (const [name, opts, limit] of [
    ["new, unpaid (trial)", { trial: true }, 10],
    ["new, paid", { paid: true }, 50],
    ["existing, free or expired", { ageDays: 30 }, 20],
    ["existing, trial", { ageDays: 8, trial: true }, 50],
    ["existing, paid", { ageDays: 30, paid: true }, 300],
  ] as const) {
    it(`${name}: ${limit} concurrent sends delivered, the rest refused`, async () => {
      const w = await workspace(opts);
      const results = await Promise.all(Array.from({ length: limit + 15 }, () => send(w)));
      assert.equal(results.filter((r) => r.ok).length, limit);
      assert.ok(results.every((r) => r.ok || r.reason === "limit"));
      assert.equal(stub.messages.length, limit);
    });
  }

  it("the new-workspace limit ends exactly 7 days after creation", () => {
    const createdAt = new Date(0);
    const s = { planTier: "free", subscriptionStatus: "canceled", trialEndsAt: null, createdAt } as const;
    assert.equal(svc.emailLimitBand(s, 7 * DAY - 1), "newUnpaid");
    assert.equal(svc.emailLimitBand(s, 7 * DAY), "free");
  });

  it("two server instances share one counter", async () => {
    const { PostgresRateLimitStore } = await import("@/lib/rate-limit-postgres");
    const other = new PrismaClient({ datasources: { db: { url } } });
    const store = new PostgresRateLimitStore(other);
    const w = await workspace();
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        svc.sendAgencyEmail(w, "automationNotification", "c@example.test", payload, i % 2 ? store : undefined),
      ),
    );
    await other.$disconnect();
    assert.equal(results.filter((r) => r.ok).length, 10);
    assert.equal(stub.messages.length, 10);
  });

  it("workspaces do not share a counter, upgrading keeps the count, yesterday does not count", async () => {
    const [a, b] = [await workspace(), await workspace()];
    const today = Math.floor(Date.now() / DAY) * DAY;
    await db.$executeRaw`INSERT INTO "RateLimitHit" VALUES (${svc.emailLimitKey(b.agencyId)}, ${new Date(today - DAY)}, 999)`;
    for (let i = 0; i < 10; i++) assert.ok((await send(a)).ok);
    assert.equal((await send(a)).ok, false);
    assert.ok((await send(b)).ok);
    await db.agency.update({ where: { id: a.agencyId }, data: { planTier: "growth", subscriptionStatus: "active" } });
    const more = await Promise.all(Array.from({ length: 60 }, () => send(a)));
    assert.equal(more.filter((r) => r.ok).length, 50 - 11); // the refused 11th attempt also counted
  });
});

describe("recipients", () => {
  it("lists, display names and header injection are refused, uncounted and unsent", async () => {
    const w = await workspace();
    const bad: unknown[] = [
      ["a@example.test", "b@example.test"], ["a@example.test"], "a@example.test,b@example.test",
      "a@example.test, b@example.test", "a@example.test;b@example.test", "a@example.test b@example.test",
      "X <a@example.test>", "a@example.test\r\nBcc: b@example.test", "", null, { email: "a@example.test" },
    ];
    for (const to of bad) {
      const r = await send(w, to as string);
      assert.equal(!r.ok && r.reason, "recipient", JSON.stringify(to));
    }
    assert.equal(stub.attempts, 0);
    assert.equal((await counters(w.agencyId)).length, 0);
  });
});

describe("verified sender", () => {
  it("an unverified sender is refused and uses no allowance", async () => {
    const w = await workspace({ verified: false });
    const r = await send(w);
    assert.equal(!r.ok && r.reason, "unverified");
    assert.equal((await counters(w.agencyId)).length, 0);
  });

  it("an unverified member cannot rely on a verified owner", async () => {
    const w = await workspace();
    const m = await db.user.create({ data: { agencyId: w.agencyId, name: "M", email: `m-${w.agencyId}@example.test`, role: "member" } });
    assert.equal((await send({ ...w, userId: m.id })).ok, false);
  });

  it("without a known sender, a verified owner of the same workspace is required", async () => {
    const [ok, no] = [await workspace(), await workspace({ verified: false })];
    assert.ok((await send({ ...ok, userId: null })).ok);
    assert.equal((await send({ ...no, userId: null })).ok, false);
    assert.equal((await send({ ...no, userId: ok.userId })).ok, false); // verified, but in another workspace
  });
});

describe("failures", () => {
  it("fails closed when the store throws or its table is missing", async () => {
    const w = await workspace({ ageDays: 30, paid: true });
    const down = { hit: async () => { throw new Error("down"); } };
    const r = await svc.sendAgencyEmail(w, "automationNotification", "c@example.test", payload, down);
    assert.equal(!r.ok && r.reason, "unavailable");
    await db.$executeRawUnsafe('ALTER TABLE "RateLimitHit" RENAME TO "RateLimitHit_gone"');
    try {
      const r2 = await send(w);
      assert.equal(!r2.ok && r2.reason, "unavailable");
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "RateLimitHit_gone" RENAME TO "RateLimitHit"');
    }
    assert.equal(stub.attempts, 0);
  });

  it("a rejected delivery is reported and still counted once", async () => {
    const w = await workspace();
    stub.failNext = 99;
    const r = await send(w);
    assert.equal(!r.ok && r.reason, "delivery");
    assert.equal(Number((await counters(w.agencyId))[0]!.count), 1);
  });
});

describe("background senders", () => {
  const automation = (w: { agencyId: string }, createdBy: string | null, actions: object[]) =>
    db.automation.create({ data: { agencyId: w.agencyId, name: "A", triggerType: "Client Created", actions, createdBy } });
  const email = { type: "send_email", ...payload };

  it("many email steps and parallel triggers stay within the limit; the run log says why", async () => {
    const { runAutomationsForActivity } = await import("@/server/services/automation-engine");
    const w = await workspace();
    const a = await automation(w, w.userId, Array(6).fill(email));
    await Promise.all(Array.from({ length: 4 }, () =>
      runAutomationsForActivity({ agencyId: w.agencyId, triggerType: "Client Created", clientId: w.clientId })));
    assert.equal(stub.messages.length, 10);
    const runs = await db.automationRun.findMany({ where: { automationId: a.id } });
    assert.ok(runs.some((r) => r.status === "failed" && JSON.stringify(r.logs).includes(svc.EMAIL_REFUSED.limit)));
  });

  it("refuses an unverified creator, and a recipient list smuggled in through create_client", async () => {
    const { runAutomationsForActivity } = await import("@/server/services/automation-engine");
    const [u, v] = [await workspace({ verified: false }), await workspace()];
    await automation(u, u.userId, [email]);
    await automation(v, v.userId, [{ type: "create_client", name: "L", email: "a@example.test,b@example.test" }, email]);
    await runAutomationsForActivity({ agencyId: u.agencyId, triggerType: "Client Created", clientId: u.clientId });
    await runAutomationsForActivity({ agencyId: v.agencyId, triggerType: "Client Created" });
    assert.equal(stub.attempts, 0);
  });

  it("recurring billing still creates the invoice when the email is refused, and leaves a note", async () => {
    const { generateForSubscription } = await import("@/server/services/recurring-billing");
    const w = await workspace();
    const sub = await db.subscription.create({
      data: { agencyId: w.agencyId, clientId: w.clientId, name: "S", amount: 5, frequency: "MONTHLY", nextBillingDate: new Date(), createdBy: w.userId },
    });
    assert.ok((await generateForSubscription(sub.id)).ok);
    assert.equal(stub.messages.length, 1);
    await db.$executeRaw`UPDATE "RateLimitHit" SET "count" = 10 WHERE "key" = ${svc.emailLimitKey(w.agencyId)}`;
    assert.ok((await generateForSubscription(sub.id)).ok);
    assert.equal(stub.messages.length, 1);
    assert.equal(await db.invoice.count({ where: { agencyId: w.agencyId } }), 2);
    assert.equal(await db.activity.count({ where: { agencyId: w.agencyId, title: "Invoice Not Emailed" } }), 1);
  });
});

it("nothing else in the app may import the email sender", () => {
  const root = path.resolve(__dirname, "../..");
  // System and public-form email only. Workspace email belongs in agency-email.ts.
  const allowed = [
    "src/app/api/billing/webhook/route.ts", "src/app/api/contact/route.ts", "src/app/api/dev/email-test/route.ts",
    "src/app/api/leads/free-sample/route.ts", "src/app/api/leads/newsletter/route.ts", "src/lib/auth.ts",
    "src/server/actions/scorecard.ts", "src/server/services/agency-email.ts",
  ];
  const found = ["src", "apps/app/src", "apps/marketing/src"].flatMap((dir) =>
    readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
      .map((f) => `${dir}/${f.replaceAll("\\", "/")}`)
      .filter((f) => /\.tsx?$/.test(f) && !f.startsWith("src/lib/email/"))
      .filter((f) => /["'](@\/lib\/email(\/index|\/providers[^"']*)?|resend)["']/.test(readFileSync(path.join(root, f), "utf8"))),
  );
  assert.deepEqual(found.sort(), allowed.sort());
});
