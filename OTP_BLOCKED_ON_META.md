# Why no WhatsApp codes arrive — and what to tell Meta

> **Update, 26 Nov 2026: resolved.** Delivery started working with `verification_status` still `NOT_VERIFIED`, so business verification was **not** the blocker, and the diagnosis below is wrong on that point. The one field that changed was `messaging_limit_tier`, which went from TIER_250 to TIER_2K. That fits a brand-new number whose early sends were held, then released. A real login on 9265410753 then worked end to end: Supabase sent the code through the hook, WhatsApp delivered it, the customer signed in, and the trigger linked the existing `mihir@dmindai.com` account, with its 24 points, 2 orders and 1 address and no duplicate created.

24 Nov 2026.

## The finding

Ten test messages went to three different numbers. Every one came back
`"success": true` with a message id and `message_status: "accepted"`, every one
was charged — and **not one was delivered**.

`GET /api/user/get_meta_keys` on InstantBroadcast says why:

```
connection_status      CONNECTED
verification_status    NOT_VERIFIED      <-- the cause
quality_rating         UNKNOWN           <-- fills from DELIVERED traffic; still blank after 10 sends
messaging_limit_tier   TIER_250
display_phone_number   +91 91060 70032
```

Your WhatsApp Business account was created on 23 November and has never
completed **Meta Business Verification**. An unverified business is allowed to
call the API — so you get an accepted response, a `wamid` and a charge — but
Meta does not deliver those messages to ordinary recipients.

**Acceptance is not delivery, and InstantBroadcast bills on acceptance.** A
balance deduction proves the provider took the message, not that anyone
received it. Read the logs with that in mind.

## Details you will be asked for

```
Business account ID   1416742091526426
WABA ID               453053869652978
Phone number ID       954869028479617
App ID                4185896304997476
Display number        +91 91060 70032
Display name          Fresh N Local Co
Template              authentication1  (APPROVED, AUTHENTICATION, en_US)
```

## What to ask, and of whom

**Meta (Business Manager):** complete Business Verification for business
account `1416742091526426`. Document upload, typically a few days.

**InstantBroadcast support:** they are the BSP and receive Meta's delivery
webhooks, so they can see the real per-message failure reason — you cannot.
There is no per-message status endpoint in their 306-path API; only
`/api/broadcast/get_broadcast_logs`, which does not cover single template sends.
Ask them:

1. The delivery status and failure reason for the sends to `919265410753`,
   `919909763290` and `916355972285` on 24 Nov.
2. Whether an unverified number has an allowed-recipients list you can add test
   numbers to in the meantime.
3. A refund for the ten accepted-but-undelivered messages (₹1.50). Their API
   already refunds rejected sends — `"refunded": true` — so there is precedent.

## You are not blocked on development

Supabase **test phone numbers** skip delivery entirely: Supabase accepts a fixed
code without calling the hook or any provider. Everything except real WhatsApp
delivery can be verified that way — and everything else already has been.

Authentication → Sign In / Providers → Phone → "Test Phone Numbers and OTPs":

```
919265410753=123456
```

`9265410753` has exactly **one** live customer account (`mihir@dmindai.com`,
24 points), so signing in links it and you keep that history. No duplicates to
untangle, unlike `6355972285`.

## State of the work

Everything on our side is built, tested and working. The tunnel has been
stopped — it exposed the whole dev server publicly and served no purpose while
Meta is pending. To bring it back:

```
cloudflared tunnel --url http://localhost:3001
```

It prints a **new** URL each time, which must then be re-pasted into the
Supabase hook (Authentication → Hooks → Send SMS). In production none of this
applies: the hook points at `https://<your-domain>/api/auth/sms-hook`.

Nothing is committed. Both repos are on `dev`. Balance ₹48.35.
