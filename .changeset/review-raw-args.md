---
"@bananapus/nana-sdk-core": minor
---

`transactionReviewJson` (and so a review model's `rawJson` and the audit prompt's payload) now names each call's `contract`, `function` signature and raw `args` by ABI name, beside its calldata. The function and arguments appear only when they encode to exactly the call's `data`; `contract` is the app's own name for the destination. The JSON-RPC fields are unchanged.
