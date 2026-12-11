---
"@bananapus/nana-sdk-core": minor
---

`prepareUserPay` leaves the buyback quote out of a payment to the multi-terminal when the preview returns no buyback spec, since no hook reads it then. The payer's review no longer shows "Buyback hook swap instructions" for projects without a buyback hook. Router payments keep the quote, because a router's preview may not carry the destination's specs. `buildUserPayMetadata` accepts `hook: null` to leave the quote out.
