import "server-only";

import { z } from "zod";

import { isTrialing, type AgencyPlanState } from "@/config/plans";
import { db } from "@/lib/db";
import type { EmailKind, EmailPayloads } from "@/lib/email";
import type { RateLimitStore } from "@/lib/rate-limit";
import { PostgresRateLimitStore } from "@/lib/rate-limit-postgres";

/**
 * The only way a workspace may send email to its clients or invitees: invoices,
 * reminders, proposals, invites, automation emails and recurring auto-send.
 * Sign-up, password reset, billing and public-form email do not go through here
 * and are not counted.
 *
 * Checks, in order: exactly one valid recipient, a verified sender, the
 * workspace's daily limit. All must pass before anything is sent.
 *
 * The counter always uses the shared "RateLimitHit" table, not the store
 * behind `rateLimit()`: that one is per server instance and forgets counters
 * after an idle hour, so it cannot hold a daily limit. If the table cannot be
 * reached, the email is refused (fails CLOSED).
 */

/** Emails per workspace per UTC day. */
export const EMAIL_LIMITS = {
  free: 20,
  trial: 50,
  paid: 300,
  /** Workspaces younger than NEW_WORKSPACE_DAYS. */
  newUnpaid: 10,
  newPaid: 50,
} as const;

export type EmailLimitBand = keyof typeof EMAIL_LIMITS;

export const NEW_WORKSPACE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const EMAIL_REFUSED = {
  recipient: "The email was not sent: the recipient must be one valid email address.",
  unverified:
    "The email was not sent: please verify your email address first. Check your inbox for the verification link.",
  limit:
    "The email was not sent: your workspace has reached today's email limit. Sending resumes after midnight UTC.",
  unavailable: "The email was not sent: email limits could not be checked. Please try again in a few minutes.",
  delivery: "The email could not be delivered. Please try again.",
} as const;

export type EmailRefusal = keyof typeof EMAIL_REFUSED;

export type AgencyEmailResult = { ok: true } | { ok: false; reason: EmailRefusal; error: string };

export function emailLimitBand(state: AgencyPlanState & { createdAt: Date }, now: number): EmailLimitBand {
  const paid = state.subscriptionStatus === "active" && state.planTier !== "free";
  if (now - state.createdAt.getTime() < NEW_WORKSPACE_DAYS * DAY_MS) return paid ? "newPaid" : "newUnpaid";
  if (paid) return "paid";
  return isTrialing(state, now) ? "trial" : "free";
}

/** One counter per workspace, so changing plan mid-day does not reset it. */
export function emailLimitKey(agencyId: string): string {
  return `email:agency:${agencyId}:day`;
}

const recipientSchema = z.string().trim().max(254).email();

/** The single address in `to`, or null for a list, a display name or anything else. */
export function singleRecipient(to: unknown): string | null {
  const parsed = recipientSchema.safeParse(to);
  return parsed.success ? parsed.data : null;
}

/**
 * The person responsible for the email must have a verified address. When that
 * person is unknown or has left the workspace (automations and subscriptions
 * outlive their creator), a verified owner is required instead.
 */
async function isSenderVerified(agencyId: string, senderId: string | null): Promise<boolean> {
  if (senderId) {
    const sender = await db.user.findFirst({ where: { id: senderId, agencyId }, select: { emailVerified: true } });
    if (sender) return sender.emailVerified;
  }
  return (await db.user.count({ where: { agencyId, role: "owner", emailVerified: true } })) > 0;
}

function refuse(agencyId: string, kind: EmailKind, reason: EmailRefusal): AgencyEmailResult {
  // Ids and reason only: never log the recipient.
  console.warn(JSON.stringify({ scope: "agency-email", event: "refused", agencyId, kind, reason }));
  return { ok: false, reason, error: EMAIL_REFUSED[reason] };
}

/**
 * Send one email on behalf of a workspace. Never throws. `agencyId` must come
 * from the session or from a row already scoped to that agency, never from
 * input. The limit is consumed before sending, so a failed delivery counts.
 */
export async function sendAgencyEmail<K extends EmailKind>(
  sender: { agencyId: string; userId: string | null },
  kind: K,
  to: string,
  data: EmailPayloads[K],
  store: RateLimitStore = new PostgresRateLimitStore(db),
): Promise<AgencyEmailResult> {
  const { agencyId, userId } = sender;

  const recipient = singleRecipient(to);
  if (!recipient) return refuse(agencyId, kind, "recipient");

  try {
    if (!(await isSenderVerified(agencyId, userId))) return refuse(agencyId, kind, "unverified");

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: { planTier: true, subscriptionStatus: true, trialEndsAt: true, createdAt: true },
    });
    if (!agency) return refuse(agencyId, kind, "unavailable");

    const limit = EMAIL_LIMITS[emailLimitBand(agency, Date.now())];
    const hit = await store.hit(emailLimitKey(agencyId), limit, DAY_MS);
    if (!hit.ok) return refuse(agencyId, kind, "limit");
  } catch (err) {
    console.error("[agency-email] check failed, email refused:", err instanceof Error ? err.message : err);
    return refuse(agencyId, kind, "unavailable");
  }

  const { sendEmailSafe } = await import("@/lib/email");
  const sent = await sendEmailSafe(kind, recipient, data);
  return sent.ok ? { ok: true } : { ok: false, reason: "delivery", error: EMAIL_REFUSED.delivery };
}
