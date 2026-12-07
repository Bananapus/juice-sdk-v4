---
"@bananapus/nana-sdk-core": minor
---

`transactionReviewJson` (and so a review model's `rawJson` and the audit prompt's payload) now names each call's `contract`, `function` signature and raw `args` by ABI name, beside its calldata. The function is the ABI item the selector names and the arguments are decoded from the call's own `data`, shown only when they encode back to exactly it; `contract` is the app's own name for the destination. The JSON-RPC fields are unchanged.
