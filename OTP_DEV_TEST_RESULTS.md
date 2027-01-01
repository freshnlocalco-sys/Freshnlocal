# WhatsApp OTP — status, 24 Nov 2026

**It works end to end.** A real login request now goes
Supabase → our hook → InstantBroadcast → WhatsApp, and Supabase answers 200.
Nothing is committed in either repo; both are still on `dev`.

## What you need to know first

**You personally still cannot sign in by OTP**, and it is a data problem, not a
code one. Eight live accounts share your number — five of them `customer` —
so the trigger refuses to guess which one is you. Five are stored as
`06355972285` with a leading zero, which is why earlier counts of this group
were wrong:

| phone as stored | role | points | email |
|---|---|---|---|
| `06355972285` | customer | 44 | furfur2258@gmail.com |
| `6355972285` | customer | 0 | freshnlocalco1@gmail.com |
| `06355972285` | customer | 0 | mummuswami@gmail.com |
| `06355972285` | customer | 0 | mohitswami4004@gmail.com |
| `06355972285` | customer | 0 | mohitswami22555@gmail.com |
| `6355972285` | horeca_admin | 186 | horeca@gmail.com |
| `06355972285` | admin | 192 | mohitswami855@gmail.com |
| `6355972285` | admin | 630 | freshnlocalco@gmail.com |

The November merge skipped this group entirely, because its rule is "skip any
group containing a non-customer role" — which protected your two admin accounts
and the horeca account, correctly, but left the five customers duplicated.

To sign in with this number, **exactly one** of those five customer rows must
remain live. The admin and horeca rows can stay exactly as they are; the
trigger never looks at them. This is your data and your call, so I have not
touched it.

There is also an unconfirmed auth user sitting on your number from testing. If
you enter one of the codes now on your WhatsApp you will get a valid session
with **no profile behind it** — correct behaviour given the five duplicates,
but it will look broken. Sort the duplicates first.

## Setup

All eleven checks pass (`node scripts/verifyOtpSetup.mjs`). Migrations run,
Phone provider on, Send SMS hook registered and verified live.

The dev hook URL is a `cloudflared` quick tunnel:
`https://vault-often-prototype-moss.trycloudflare.com/api/auth/sms-hook`.
**It dies when that process stops and a restart issues a different URL**, which
then has to be re-pasted into the Supabase hook. In production this goes away —
the hook points at `https://<your-domain>/api/auth/sms-hook` permanently.

## Two failures worth remembering

**"Hook requires authorization token" means almost nothing.** Supabase reports
*any* hook failure with that message. The real cause was that our server was
rejecting the signature, visible only in our own log as `no signature matched`.
Do not trust that error text; read the server log.

**And the reason the signature failed was a restart that never happened.**
Killing the parent `tsx` process left its child holding port 3001, the new
process died on `EADDRINUSE`, and the old one kept serving with the old secret.
It looked exactly like a Supabase config problem. **After changing `.env`,
check the log says `Server running` and has no `EADDRINUSE`** — the port
answering is not proof the new process owns it.

## Bugs found and fixed

1. **A slow send was billed up to three times.** The hook aborted at 4s and
   returned 503; Supabase retries a 503 three times; and the aborted request
   had *already* been billed and delivered (measured). Timeouts are now
   reported as `uncertain`, not `transient`, and answer 200.
2. **The budget did not fit.** Two throttle round trips plus a send overran
   Supabase's five seconds. Now one round trip — the allowance is spent before
   the send. A failed send therefore costs one of three attempts.
3. **Provider timeout 4s → 3.5s → 2.5s.** 3.5s still overran in a real login:
   `hook_timeout`, while the WhatsApp arrived anyway, so the customer got a
   code *and* an error.
4. **A foreign number was told "too many code requests"** — now "not an Indian
   mobile number".
5. **No production route existed.** `server.ts` is not deployed. There was no
   `api/auth/sms-hook.ts`, so the hook would have 404'd in production and every
   login would have failed. Added — with `bodyParser` off, because Vercel's
   body helper destroys the exact bytes the signature covers.
6. **The profile offered OTP customers a password reset** they have no password
   for, rendering "...reset link to ." behind a disabled button.

The hook's logic now lives in `handleSmsHook()` with two thin transports over
it (`server.ts` for dev, `api/auth/sms-hook.ts` for production), so behaviour
cannot drift between them. Typecheck clean.

## Verified

Delivery through the live hook; account linking (one match → link, none →
create, several → refuse); a real customer linked, seeing its own 14 orders,
146 points and address through its own token, then unlinked; seven RLS checks
including points not being client-writable and both points RPCs denied;
throttle lockout at three; session persistence; sign-out.

Balance 49.85 → 48.95 (six test messages, ₹0.90).

## Left to do

1. Decide what to do about the five duplicate customer rows on your number.
2. Then sign in at `http://localhost:3001` and confirm the code works, is
   single-use, and that a fourth resend is refused.
3. Before deploying: set `SUPABASE_SMS_HOOK_SECRET`, `IB_*`, `SUPABASE_URL`
   and `SUPABASE_SERVICE_ROLE_KEY` in Vercel, and repoint the Supabase hook at
   the real domain.
