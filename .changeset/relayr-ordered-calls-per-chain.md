---
"@bananapus/nana-sdk-core": minor
---

Run several forwarded calls on one chain in one Relayr bundle. `signReviewedForwardRequests` signs a chain's calls at consecutive forwarder nonces and returns one entry per chain (`relayrForwardEntry`: an `executeBatch` for several, in the order given). `relayrForwardRequests` reads such an entry, `relayrSignedRequests` takes one saved nonce per request, an expired session whose requests on a chain were signed at consecutive nonces can be signed again, `verifyRelayrDestination` proves a batch only when every request logged its success, and `simulateRelayrForwardEntry` checks the same before payment.
