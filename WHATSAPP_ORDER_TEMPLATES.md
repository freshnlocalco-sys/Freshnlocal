# WhatsApp order-update templates: submit these to Meta

2 Dec 2026 · For the Fresh N Local WhatsApp Business account (WABA 453053869652978), sent through InstantBroadcast.

**You need 5 templates**, one for each moment the customer hears from us. All 5 are **Utility**, in **English**, and each uses 4 variables or fewer.

| # | Template name | When it is sent | Variables | Header |
|---|---|---|---|---|
| 1 | `fnl_order_received` | Order placed | 4 | none |
| 2 | `fnl_order_packing` | Packing starts (invoice attached) | 3 | **Document** (the invoice PDF) |
| 3 | `fnl_order_dispatched` | Order leaves the store | 3 | none |
| 4 | `fnl_order_delivered` | Order delivered | 2 | none |
| 5 | `fnl_order_cancelled` | Order cancelled by the shop | 3 | none |

Only website and hotel customers get these messages. Swiggy, Zepto and Zomato orders don't: the marketplace owns that customer, and we don't have their phone number.

---

## Before you submit: Meta's rules, so the templates get approved quickly

1. **Category: Utility.** Each message is about one specific order the customer placed. No offers, discounts, "shop again" or "rate us" lines. Any of those makes Meta re-classify the template as **Marketing**, which costs more and can be rejected.
2. **A variable can't be the first or last thing in the body.** Every body below starts and ends with fixed text.
3. **No two variables side by side** (`{{1}} {{2}}`). There is always fixed text between them.
4. **Enough fixed text for the number of variables.** A short body with many variables gets rejected as "too many parameters for the message length". The bodies below have plenty of fixed text.
5. **Give a sample value for every variable** when you submit. The samples are in each section. Use made-up customers, never a real one.
6. **Plain wording.** At most 1 or 2 emojis, no ALL-CAPS shouting, no link shorteners.
7. **A variable's value can't contain a new line, a tab, or more than 4 spaces in a row.** Meta refuses the send (error 132018). So the item list in template 1 goes on **one line**, separated by commas, and is cut to about 500 characters with "and N more items" at the end.
8. **Template names** are lowercase letters and underscores only (as above). Language: **English (en)**.

---

## 1. `fnl_order_received`: order placed

**Category:** Utility · **Language:** English · **Header:** none · **Footer:** `Fresh N Local Co.`

**Body**
```
Hi {{1}}, thank you for ordering from Fresh N Local Co.

We have received your order {{2}}.
Items: {{3}}
Order total: {{4}}

We will start preparing your order soon and will message you again when it is packed and on its way.
```

| Variable | What goes in | Sample for Meta |
|---|---|---|
| `{{1}}` | Customer's first name | `Riya` |
| `{{2}}` | Order number | `FNL-343911` |
| `{{3}}` | Items and units on one line | `Strawberry 160 g x1, Banana 6 Pc x1, Pineapple Chunks 250 g x2` |
| `{{4}}` | Total with payment mode | `₹1027 (Cash on Delivery)` |

---

## 2. `fnl_order_packing`: packing started, invoice attached

**Category:** Utility · **Language:** English · **Header:** **Document** (upload any sample PDF when you submit) · **Footer:** `Fresh N Local Co.`

**Body**
```
Hi {{1}}, your order {{2}} is being packed now.

Your invoice for {{3}} is attached to this message. We will let you know as soon as your order leaves our store.
```

| Variable | What goes in | Sample for Meta |
|---|---|---|
| `{{1}}` | Customer's first name | `Riya` |
| `{{2}}` | Order number | `FNL-343911` |
| `{{3}}` | Invoice amount | `₹1027` |

**Two things to check before we build this one:**

- The document header needs the invoice as a **PDF file at a public link** when we send it. The new ERP "Download PDF" button makes a PDF on the computer you print from, not a file on a server. So automatic sending needs one more piece: the server makes the PDF and stores it, then passes its link with the message.
- So far we have only confirmed that InstantBroadcast's send call (`/api/v2/send_templet`) takes body variables (`exampleArr`). We have not yet confirmed that it accepts a document link for the header. We need to check their API spec, or ask them, before we rely on this template.

If either answer is no, submit this text-only version instead and send the invoice separately:
```
Hi {{1}}, your order {{2}} is being packed now. Your invoice total is {{3}}.

We will let you know as soon as your order leaves our store.
```

---

## 3. `fnl_order_dispatched`: out for delivery

**Category:** Utility · **Language:** English · **Header:** none · **Footer:** `Fresh N Local Co.`

**Body**
```
Hi {{1}}, good news! Your order {{2}} has been dispatched and is on its way to you.

Amount to pay on delivery: {{3}}

Please keep your phone reachable so our delivery partner can contact you.
```

| Variable | What goes in | Sample for Meta |
|---|---|---|
| `{{1}}` | Customer's first name | `Riya` |
| `{{2}}` | Order number | `FNL-343911` |
| `{{3}}` | Amount due, or "Nothing, already paid" | `₹1027` |

---

## 4. `fnl_order_delivered`: delivered

**Category:** Utility · **Language:** English · **Header:** none · **Footer:** `Fresh N Local Co.`

**Body**
```
Hi {{1}}, your order {{2}} has been delivered.

If anything in your order is missing or not right, reply to this message and we will help you.
```

| Variable | What goes in | Sample for Meta |
|---|---|---|
| `{{1}}` | Customer's first name | `Riya` |
| `{{2}}` | Order number | `FNL-343911` |

Leave out "rate us" and "order again". Those make it a Marketing template.

---

## 5. `fnl_order_cancelled`: cancelled by the shop

**Category:** Utility · **Language:** English · **Header:** none · **Footer:** `Fresh N Local Co.`

**Body**
```
Hi {{1}}, we are sorry to tell you that your order {{2}} has been cancelled.

Reason: {{3}}

If you already paid for this order, the full amount will be refunded to you. Reply to this message if you have any questions.
```

| Variable | What goes in | Sample for Meta |
|---|---|---|
| `{{1}}` | Customer's first name | `Riya` |
| `{{2}}` | Order number | `FNL-343911` |
| `{{3}}` | Reason, in one line | `the items you ordered are out of stock today` |

Write the reason so it reads naturally after "Reason:". Keep it short and polite.

---

## How a message is sent (for the build, after Meta approves)

The send call fills the variables in order:
```
POST https://api.instantbroadcast.in/api/v2/send_templet
{ "sendTo": "+91…", "templetName": "fnl_order_dispatched", "exampleArr": ["Riya", "FNL-343911", "₹1027"], "token": "<from .env, never in code>" }
```

Which event sends which template:

| Template | Website order | Hotel order |
|---|---|---|
| 1 received | Website, when the order is placed | ERP, when the pasted order is saved |
| 2 packing | ERP, first line moves to *Packing In Progress* | same |
| 3 dispatched | ERP, order moves to *Out For Delivery* | same |
| 4 delivered | ERP, order marked *Delivered* (or *Collected* for pickup) | same |
| 5 cancelled | Where the order is cancelled, with the reason typed by staff | same |

Each message is sent **once per order per template** (recorded so a retry or a status flip-back never sends it twice). It is sent only to the phone on the order, never to the phones of staff accounts.
