/**
 * Browser check of the email limits through the real UI, on an already built app.
 *
 *   npm run build:app     (with NEXT_PUBLIC_APP_URL=http://localhost:3211)
 *   EMAIL_LIMITS_TEST_DATABASE_URL=postgresql://... node tests/email-limits/browser.mjs
 *
 * Local Postgres and a fake Resend API only. Needs Google Chrome (CHROME_PATH).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaClient } from "@prisma/client";
import puppeteer from "puppeteer-core";

import { startResendStub } from "./resend-stub.mjs";

const url = process.env.EMAIL_LIMITS_TEST_DATABASE_URL;
if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("Needs a local throwaway Postgres; refusing to run.");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = "http://localhost:3211";
const stub = await startResendStub();
const db = new PrismaClient({ datasources: { db: { url } } });
const app = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", "3211"], {
  cwd: path.join(root, "apps/app"),
  stdio: ["ignore", "ignore", "inherit"],
  env: {
    ...process.env, NODE_ENV: "production", DATABASE_URL: url, DIRECT_URL: url,
    NEXT_PUBLIC_APP_URL: BASE, BETTER_AUTH_URL: BASE, BETTER_AUTH_SECRET: "local-e2e-secret-with-at-least-32-characters",
    RESEND_API_KEY: "re_test_stub", RESEND_BASE_URL: stub.url, LEMONSQUEEZY_API_KEY: "", NEXT_PUBLIC_POSTHOG_KEY: "", NEXT_PUBLIC_SENTRY_DSN: "",
  },
});
let browser;
let failed = false;
let page;
const step = async (name, fn) => { await fn(); console.log(`ok - ${name}`); };

try {
  for (let i = 0; ; i++) {
    if (await fetch(`${BASE}/login`).then((r) => r.ok, () => false)) break;
    if (i > 60) throw new Error("app did not start");
    await new Promise((r) => setTimeout(r, 500));
  }
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
  page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  await page.setViewport({ width: 1400, height: 1000 });

  const open = (p) => page.goto(BASE + p, { waitUntil: "networkidle2" });
  const button = (name) => page.locator(`::-p-xpath(//button[normalize-space()=${JSON.stringify(name)}])`);
  const toast = (text) => page.waitForFunction((t) => [...document.querySelectorAll("[data-sonner-toast]")].some((e) => e.textContent.includes(t)), {}, text);
  const email = `browser-${Date.now()}@example.test`;
  const VERIFY = "verify your email address", LIMIT = "reached today's email limit", DOWN = "limits could not be checked";
  let agencyId, clientId, key;
  const used = async () => Number((await db.$queryRaw`SELECT "count" FROM "RateLimitHit" WHERE "key" = ${key}`)[0]?.count ?? 0);
  const sentToClients = () => stub.messages.filter((m) => m.to !== email && String(m.to) !== email).length;

  const createInvoice = async () => {
    await open("/invoices/new");
    await page.select("#clientId", clientId);
    await page.locator('input[placeholder="Design services"]').fill("Work");
    await page.locator('input[step="0.01"]').fill("10");
    await page.locator('form button[type="submit"]').click();
    await toast("Invoice created");
  };
  const remind = async () => {
    await open("/dashboard");
    // The menu of this client's invoice; the starter workspace has sample ones too.
    await page.locator('::-p-xpath((//button[normalize-space()="Actions"][ancestor::*[contains(., "INV-")][1][contains(., "Test Client")]])[1])').click();
    await page.locator('::-p-xpath(//*[@role="menuitem"][contains(., "Send Reminder")])').click();
  };
  const invite = async (to) => {
    await open("/team");
    await page.locator("#invite-name").fill("Mate");
    await page.locator("#invite-email").fill(to);
    await button("Send invite").click();
    await toast("Invite created");
  };
  const sendProposal = async () => {
    const p = await db.proposal.create({ data: { agencyId, clientId, name: "P" } });
    await open(`/proposals/${p.id}`);
    await button("Send").click();
  };

  await step("sign-up works and its emails are not counted", async () => {
    await open("/signup");
    await page.locator("#name").fill("Browser Test");
    await page.locator("#email").fill(email);
    await page.locator("#password").fill("Browser-Test-123");
    await page.locator('form button[type="submit"]').click();
    await page.waitForFunction(() => !location.pathname.startsWith("/signup"));
    agencyId = (await db.user.findUniqueOrThrow({ where: { email } })).agencyId;
    key = `email:agency:${agencyId}:day`;
    clientId = (await db.client.create({ data: { agencyId, name: "Test Client", email: "client@example.test" } })).id;
    assert.ok(stub.messages.length >= 1);
    assert.equal(await used(), 0);
  });
  const automation = await db.automation.create({
    data: { agencyId, name: "Mail", triggerType: "MANUAL", actions: [{ type: "create_client", name: "X", email: "x@example.test" }, { type: "send_email", subject: "s", message: "m" }] },
  });
  const runAutomation = async () => {
    await open(`/automations/${automation.id}`);
    await button("Run Now").click();
    await page.waitForSelector('[role="dialog"]');
    await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === "Run automation").click());
  };

  await step("unverified: invoice saved but not emailed, with a notice", async () => { await createInvoice(); await toast(VERIFY); });
  await step("unverified: reminder refused", async () => { await remind(); await toast(VERIFY); });
  await step("unverified: automation refused", async () => { await runAutomation(); await toast("verify your email"); });
  assert.equal(sentToClients(), 0);

  await db.user.update({ where: { email }, data: { emailVerified: true } });
  await step("verified: all five paths deliver and are counted", async () => {
    await createInvoice();
    await remind(); await toast("Reminder sent");
    await invite("mate1@example.test");
    await sendProposal(); await toast("Proposal sent");
    await runAutomation(); await toast("Automation ran successfully");
    assert.equal(sentToClients(), 5);
    assert.equal(await used(), 5);
  });

  await step("a server action cannot reach another workspace's invoice", async () => {
    const other = await db.agency.create({ data: { name: "Other" } });
    const c = await db.client.create({ data: { agencyId: other.id, name: "Victim", email: "victim@example.test" } });
    const foreign = await db.invoice.create({ data: { agencyId: other.id, clientId: c.id, number: "INV-X", total: 1 } });
    let swapped = 0;
    const swap = (req) => {
      if (req.method() !== "POST" || !req.headers()["next-action"]) return req.continue();
      swapped++;
      return req.continue({ postData: JSON.stringify([foreign.id]) });
    };
    await page.setRequestInterception(true);
    page.on("request", swap);
    await remind(); await toast("Invoice not found");
    page.off("request", swap);
    await page.setRequestInterception(false);
    assert.equal(swapped, 1);
    assert.equal(sentToClients(), 5);
  });

  await db.$executeRaw`UPDATE "RateLimitHit" SET "count" = 9 WHERE "key" = ${key}`;
  await step("the 10th email is sent, the 11th refused on every path", async () => {
    await remind(); await toast("Reminder sent");
    await remind(); await toast(LIMIT);
    await createInvoice(); await toast(LIMIT);
    await invite("mate2@example.test"); await toast(LIMIT);
    await sendProposal(); await toast(LIMIT);
    await runAutomation(); await toast("one or more actions failed");
    assert.equal(sentToClients(), 6);
  });

  await db.$executeRawUnsafe('ALTER TABLE "RateLimitHit" RENAME TO "RateLimitHit_gone"');
  try {
    await step("limit table unavailable: email refused, sign-up still works", async () => {
      await remind(); await toast(DOWN);
      assert.equal(sentToClients(), 6);
      const res = await fetch(`${BASE}/api/auth/sign-up/email`, {
        method: "POST", headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ name: "Two", email: `two-${email}`, password: "Browser-Test-123" }),
      });
      assert.equal(res.status, 200);
    });
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "RateLimitHit_gone" RENAME TO "RateLimitHit"');
  }
} catch (err) {
  failed = true;
  console.error("FAILED:", err);
  if (page && process.env.SHOT) await page.screenshot({ path: process.env.SHOT }).catch(() => {});
  if (page) console.error(page.url(), (await page.evaluate(() => document.body.innerText).catch(() => "")).slice(0, 600));
} finally {
  await browser?.close();
  app.kill();
  await db.$disconnect();
  await stub.close();
}
process.exit(failed ? 1 : 0);
