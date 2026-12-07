---
"@bananapus/nana-sdk-core": patch
---

The raw payload's reading of each call (`contract`, `function`, `args`) is now made by the review model, not by `transactionReviewJson` itself. A model's `rawJson`, and the audit prompt built from a model, are unchanged. `transactionReviewJson(request)` alone gives the exact fields again, and takes an optional `describe` to add fields beside each call's `data`. Pages that only queue or label a review no longer load the ABI decoder: about 6 KiB gzip off every juicebox.money page.
