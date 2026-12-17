---
"@bananapus/nana-sdk-core": minor
---

`createPacedJBCenterLimiter` no longer spaces requests 125 ms apart. A page load's reads start at once, up to 16 in flight, and at most 480 start in any 60 seconds: the same minute's total as before, below Center's 600, so pages load in a few round trips instead of one request per 125 ms. `createJBCenterLimiter` takes a new optional `perMinute` budget.
