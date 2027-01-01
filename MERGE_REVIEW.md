# Shared-number merge review

Generated 23 Nov 2026 from live Supabase. 4 numbers, 14 accounts.

**Do not commit this file — it holds customer emails and phone numbers.**

Nothing has been merged. This is the proposal to review first.

---

## Group 1 — +91 6355972285 · 8 accounts · **EXCLUDE FROM MERGE**

This one is not customers. It is your own number across your admin and test
accounts:

| role | email | points |
|---|---|---|
| **admin** | freshnlocalco@gmail.com | 630 |
| **admin** | mohitswami855@gmail.com | 192 |
| **horeca_admin** | horeca@gmail.com | 186 |
| customer | furfur2258@gmail.com | 44 |
| customer | freshnlocalco1@gmail.com | 0 |
| customer | mummuswami@gmail.com | 0 |
| customer | mohitswami4004@gmail.com | 0 |
| customer | mohitswami22555@gmail.com | 0 |

None of the eight has ever ordered. The 1052 points are test points, not a
customer liability.

My earlier "merge, keep the most recently active" rule would have picked
`furfur2258@gmail.com` — a plain customer row — and folded two `admin`
accounts and one `horeca_admin` into it, destroying three staff logins and the
roles that gate AdminDashboard. **That must not run.**

Since you decided staff keep email+password, these accounts need no phone
identity at all. Proposal: **leave all eight exactly as they are.** The OTP
flow simply never issues a session for this number, because the merge script
skips any group containing a non-`customer` role.

If you would rather tidy the test rows later, that is a separate cleanup and
not part of the auth cutover.

---

## The 3 real customer groups

### Group 2 — +91 8758927155 · 68 points · 0 orders

| | email | points | orders | created | last order |
|---|---|---|---|---|---|
| **KEEP** | sabhede76@gmail.com | 44 | 0 | 2026-07-05 14:32 | never |
| merge | siddhiconstruction19@gmail.com | 24 | 0 | 2026-07-05 14:18 | never |

Neither has ordered, so there is no history to reconcile. Clean merge →
**68 points**.

(An earlier draft of this table had the keeper the other way round. That was my
error: the query behind it omitted `created_at`, so the "newest account wins"
tiebreak had nothing to compare and fell back to row order. These two were
created 14 minutes apart on the same day, and `sabhede76@` is the newer one.
The merged total is 68 either way; only which email survives changes.)

### Group 3 — +91 9819517687 · 28 points · 1 order

| | email | points | orders | spend | last order |
|---|---|---|---|---|---|
| **KEEP** | mnshmoradiya@gmail.com | 20 | 1 | ₹742 | 2026-11-22 |
| merge | moradiyayashvi6@gmail.com | 8 | 0 | — | never |

Same surname, one active shopper, one dormant. Clean merge → **28 points**,
1 order.

### Group 4 — +91 9081041418 · 82 points · 2 orders · **worth a second look**

| | email | points | orders | spend | last order |
|---|---|---|---|---|---|
| **KEEP** | diptiksojitra@gmail.com | 20 | 1 | ₹1078 | 2026-11-21 |
| merge | ksojitra2525@gmail.com | 62 | 1 | ₹950 | 2026-11-14 |

Same surname, **both ordered in the last two weeks**, a week apart. This reads
like two people in one household sharing a phone — not one person with a
duplicate account.

Merging is still the only thing phone-OTP can actually deliver: one number
means one login, so after cutover whoever holds the SIM sees both people's
order history and a single 82-point balance. That is a real change for them,
not a cleanup.

Group 3 has the same shape but is harmless, because only one of the two has
ever ordered.

---

## What the script will do

- Skip any group containing a non-`customer` role → **Group 1 untouched**.
- For groups 2–4: sum `points` into KEEP, repoint `web_orders.user_id`,
  `web_addresses.user_id`, `web_reviews`, `web_saved_recipes` and
  `web_recipe_chats` to KEEP, then soft-delete the merged rows
  (`is_deleted = TRUE`, `deleted_by = 'merge: shared phone'`) rather than
  hard-deleting them, so every merge is reversible.
- Write a full JSON backup of all affected rows before changing anything.
- **Dry-run by default.** Nothing is written without `--apply`.

Net effect if all three run: 370 live accounts → 367, and 241 distinct phone
numbers become 241 unambiguous logins.
