# Workspace email limits

Every email a workspace sends to clients or invitees goes through `sendAgencyEmail()` in `src/server/services/agency-email.ts`. New workspace email must use it too; a test enforces this.

## Checks, in order

1. The recipient is exactly one valid address.
2. The sender has a verified email address.
3. The workspace is under its daily limit.

| Email | Whose address must be verified |
|---|---|
| New invoice, reminder, proposal, team invite | The signed-in user |
| Automation email | The automation's creator, and the user who saves, enables or runs it |
| Recurring invoice | The subscription's creator, and the user who selects "Generate now" |

If the creator has left the workspace, a verified owner is required instead.

## When an email is refused

- The invoice, proposal or invite is still saved and its link still works.
- The user sees why the email was not sent. Refused automation emails appear in the run history, and refused recurring invoices in the activity feed.
- Refused emails are not queued or retried.

## Daily limit

- Limits depend on the workspace's plan and age. They are defined in `EMAIL_LIMITS`.
- The count is shared by all users of a workspace and resets at 00:00 UTC. Changing plan does not reset it.
- Sign-up, verification, password reset, billing and public-form emails are not counted.
- Counts are stored in the `RateLimitHit` table. If it cannot be reached, workspace email is refused; signing up, logging in and saving work continue.

## Tests

How to run them is at the top of each file in `tests/email-limits/` and `tests/auth/`. They need a local throwaway Postgres and use a fake Resend API, so no email is sent.

Deployment, verification and rollback steps are kept in Sarion's internal runbook.
