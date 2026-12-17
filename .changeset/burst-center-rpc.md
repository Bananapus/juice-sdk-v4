---
"@bananapus/nana-sdk-core": minor
---

`createPacedJBCenterLimiter` no longer spaces requests 125 ms apart. A page load's reads start at once, up to 16 in flight, and at most 480 start in any 60 seconds: the same minute's total as before, below Center's 600, so pages load in a few round trips instead of one request per 125 ms. Background reads stop at 432 a minute; a limiter's `run`, and `createJBCenterRpcProvider` through its new `priority` option, take priority reads for what someone waits on: they start ahead of waiting requests, may use 4 slots past the cap and the remaining 48 of the minute. `createJBCenterLimiter` takes a new optional `perMinute` budget. Limiter waits now count elapsed time, so a wall-clock change cannot stretch or skip them.
