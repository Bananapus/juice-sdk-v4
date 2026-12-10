# One read per look for a held write, one retry for a rate-limited query (2026-11-16)

Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`. From jango's request of 2026-11-16 to audit every web client's network use ("yes, do them all" after the findings list).

## Plan refinement

- **Objective:** A held write costs one hold read per poll however many views show it, a held Safe proposal costs one service request per read, a hidden tab asks nothing at the slow pace, and a rate-limited indexer query is retried once instead of twice within a second. Success: two views of one held write make 4 reads a minute instead of 12, and a held proposal's read makes 1 service request instead of 2.
- **System fit:** Owners: `review/heldWrite.ts` (the view timer and the shared follower), `review/writeHold.ts` (the Safe state read), `safeService.ts` (`lookAtSafeProposalEnd`, `listPendingSafeTransactions`), `utils/bendystraw.ts` (`requestBendystraw`). Consumers get it by a version bump. What the hold proves, settles, releases or offers as an exit is unchanged: the follower's checked reads now reach its views directly, so a view still hides an exit only on a checked answer.
- **Reuse and simplicity:** The follower already reads at the view's pace; its views subscribe to those reads instead of repeating them. `lookAtSafeProposalEnd` takes the record its caller just read as an optional last argument; no new export. The expiry proof in `writeRecovery.ts` keeps its own fresh read. Left alone: the unshared `detach` follower and the per-read RPC count, each a larger change to the send path.
- **Evidence and unknowns:** Read at origin/main (6.10.1): the view's interval and `followHeldWrite` both call `handle.state` every poll; `inspect` reads the proposal with `proposalOf` and again inside `lookAtSafeProposalEnd`; `requestBendystraw` retries a 429 at 250 and 750 ms; `listPendingSafeTransactions` retries any failed page. In the hold, `passed` and `live` are handled alike and `expired` is verified again by `verifyReviewedWriteExpiry`, so a record read a moment earlier decides nothing alone. Unknown: whether Bendystraw sends `Retry-After` (without it the one retry waits the longest configured delay).
- **Verification:** Four tests that fail on main (confirmed by reverting the source): read counts for two views with a follower, checked answers reaching a view, the hidden pause, one service request per held-proposal read, 5xx-only page retry, one 429 retry no sooner than `Retry-After`. `npm run check`, Codex passes until clean, then both Next clients' checks on the packed tarball before release.
- **Resource budget:** One writer in `.worktrees/sdk-safe-polling`, one patch release. Replan if a consumer suite shows a view depending on its own timer while a follower runs.

- [x] source changes and tests
- [x] changeset, `npm run check` (exit 0, against a Sticky checkout at the commit the fixture pins)
- [x] Codex passes: pass 1 six findings (four fixed: a null record is read again, the hidden pause never applies to a direct write, the 429 retry is counted apart, a 408 page retries; two left as contrived: views of one reservation with different clients, HTTP-date `Retry-After`), pass 2 one fixed (the hidden pause applies only to a proposal not yet executed), pass 3 clean
- [ ] consumers on the packed tarball
- [ ] release (jango's word)

# Held Safe proposals stop spending the service rate limit (2026-11-16)

Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`. Reported by jango on revnet.money: the Safe queue card never loads, Center answers 429 on `multisig-transactions/<hash>/`.

## Plan refinement

- **Objective:** A tab with many Safe proposals in its activity list no longer exhausts Center's Safe budget (120 per minute per caller, 5 per second shared), so the queue card loads. Success: a held proposal sent more than a minute ago costs one execution poll a minute instead of twelve and gets no fast looks; 429 retries of requests refused together spread out.
- **System fit:** Owner is `review/heldWrite.ts` `followHeldWrite` (cadence of the follower every client mounts per held write) and `safeService.ts` (`waitForSafeExecutionHash` interval, `serviceFetch` 429 retry). Consumers revnet.money, juicebox.money and the other SDK clients get it by a version bump; Juicescan has no SDK. What the hold proves, settles or releases is unchanged: only when it asks.
- **Reuse and simplicity:** Freshness reads the record's existing `submittedAt ?? firstSeenAt` clock, so no caller passes anything new and a reload shortly after a send stays fast. `pollingIntervalMs` also takes a function of the poll index; no new export. The second service read inside one hold state read is left as is: removing it touches the proof path.
- **Evidence and unknowns:** Read at origin/main (6.10.0): `followHeldWrite` starts a 5 s `waitForSafeExecutionHash` per held proposal plus 15 looks 4 s apart, each look reading the service up to twice; Center `app.ts` limits; jango's screenshot (about 10 distinct hashes repeating, `X-RateLimit-Remaining: 37` of 120 with `Retry-After: 1`, so the shared budget refused). Unknown: jango's actual activity list, and whether the page-load burst alone still trips 5 per second with many proposals.
- **Verification:** New tests that fail on main: a stale held proposal passes a 60 s interval for every poll and pauses the slow pace after its first look; a fresh one keeps 5 s for 15 polls; a 429 retry waits Retry-After plus the random part. `npm run check` in the SDK, then both Next clients' checks on the packed tarball before release.
- **Resource budget:** One writer in `.worktrees/sdk-safe-polling`, one patch release. Replan if a test shows a caller depends on the 5 s poll for an old proposal.

- [x] cadence in `followHeldWrite`, function interval in `waitForSafeExecutionHash`, jitter in `serviceFetch`
- [x] tests, changeset, `npm run check` (exit 0)
- [x] PR #317. revnet's `pay-submission-boundary` suite on the packed tarball caught a regression: a direct payment still confirming after a minute went slow too. The slow pace now applies to Safe proposals only.
- [ ] release and client bumps (jango said go ahead, 2026-11-16)

# Client parity rules into the SDK (2026-11-13)

Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`. jango's rulings of 2026-11-13: rules that lived in one client move here as the full general version (Juicescan ports inline), ERC-20 pays authorize through Permit2, one `.jb` draft format for the three clients.

## Plan refinement

- **Objective:** juicebox.money and revnet.money answer four questions from one SDK home each: what an ERC-20 pay needs from the payer (Permit2), which buyback hook and router terminal a project really uses, what a revnet cash out nets after the revnet fee, and how a `.jb` draft reads and writes. Success: both clients delete their own copies and their checks pass on the packed tarball.
- **System fit:** Owners: `v6/permit2.ts` and `utils/hook.ts` (pay authorization and its metadata entry), `v6/pay.ts` and `v6/terminals.ts` (hook and router resolution, absorbing the private `directBuybackHookOf` and `resolvedBuybackHookOf`), `v6/cashOut.ts` (revnet fee), a new `v6/draft.ts` (`.jb`). Signing stays with `signReviewed({ kind: "permit2" })` and sending with the reviewed run; nothing here signs or sends. Consumers: jbm `PayPanel`, `MultiChainBuybackRouterCard`, `MarketSection`, `OwnersTab`, `lib/cashOut.ts`; revnet `V6PayCard`, `BuybackRouterCard`, `market/lib.ts`, `feeHelpers.ts`.
- **Reuse and simplicity:** Reuses `permit2TypedData`, `readPermit2Allowance`, `shouldUsePermit2Signature`, `createHookMetadata`, `resolveRouterPath`, `isV6Deployment`, `getCashOutQuote`. New exports only where no home exists. The two revnet.money buyback resolvers and jbm's raw registry reads collapse into one function.
- **Evidence and unknowns:** Contract sources read: `JBMultiTerminal._acceptFundsFor` and `_transferFrom` (1066-1110, 2053-2071), `JBRouterTerminalGateway._acceptFundsFor` (653-715), `JBRouterTerminal` `_PERMIT2_ID` (279, 1144), `JBMetadataResolver.getId` (287-298), `JBSingleAllowance`, `REVOwner.beforeCashOutRecordedWith` (242-444), `JBBuybackHookRegistry` (559-576), `JBOmnichainDeployer` (466, 487). Unknown: whether CTDeployer ever delegates to a buyback hook (treated as none, as both clients do today). Not yet proven live: a Permit2 pay against the deployed terminal; planned as a simulation with a state override before the clients ship.
- **Verification:** Unit tests per export, written to fail without the rule (table rebuild equals packing together, tuple decodes as `JBSingleAllowance`, each resolution case in the research table, the contract's fee rounding `count - count/40`). `npm run check`, pack, both clients' full checks on the tarball, Codex passes until clean, then the live simulation.
- **Resource budget:** One writer in `.worktrees/parity-sdk`, one release. Order: Permit2 pay, resolution, revnet fee, `.jb`. Replan if the reviewed run cannot carry a payment whose metadata is signed after review.

- [x] Permit2 pay: `addToHookMetadata`, `readPermit2PayAuthorization`, `planErc20PayAuthorization`, `addPermit2PayMetadata`, tests
- [x] `resolveProjectBuybackHook` (direction aware, omnichain and REVOwner aware, every hook generation), `resolveProjectRouterTerminal` (directory gated)
- [x] revnet cash out fee: `revnetCashOutFeeApplies`, `cashOutCountAfterRevnetFee`, `getCashOutQuote` option
- [x] `.jb` draft format, version 2 (rulings of 2026-11-14, for 6.8.0): `v6/jbDraft.ts` holds the schema, the strict reader with defaults for keys left out, the per-kind rules and the empty-row helpers; each site maps its own form and refuses what it cannot express with `jbDraftUnsupported`. `jbDraft.vectors.json` pins the format; Juicescan runs the same vectors against its hand port. No version 1 import.
- [x] changeset, `npm run check` (exit 0), pack, Codex passes (pass 1 four findings fixed, pass 2 one fixed, pass 3 clean), live Permit2 pay simulation on Base (multi terminal and router registry succeed, three controls revert)
- [ ] every consumer green on the packed tarball: juicebox.money pay suites pass, full checks of juicebox.money and revnet.money still to run

# Lost-lock keep in one SDK home (2026-11-10)

Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`, lesson "2026-11-10: Fix ordering, not interruptions" in `/Users/jango/Documents/jb/v6/evm/tasks/lessons.md` (lock fixtures grant asynchronously). Design base: 6.2.0 lock fencing (#295).

## Plan refinement

- **Objective:** A wallet answer (hash, sped-up hash, definite 4001) that arrives after the site's IndexedDB lease lapsed is no longer dropped. It is applied under a fresh lock of the same name, only while nobody else took that lock since (and while a caller's own match holds), or not at all, leaving the record as the lost lock left it so recovery still shows. One SDK home; clients get it by passing `locks` as today.
- **System fit:** Owner is `review/locks.ts` (the lease knows its own owner token, so "nobody took it since" is a compare-and-set there). Consumers: `send.ts` (`onUnsent`, `onSubmitted`, `onConfirmed`, shared by `sendReviewed`, `resumeReviewed`, `completeReviewedStep`), `relayrSend.ts` (`onSent`, including the sped-up mined hash), `safeRelayr.ts` `fund()` (its private `late`/`keep` moves onto the shared one). `signReviewed`/`signReviewedForwardRequests` return signatures to the caller and save nothing themselves; the caller saves under `keepOutcome`. The SDK's own hold/journal writes are unchanged (record compare, unfenced on purpose).
- **Reuse and simplicity:** One export, `keepOutcome(locks, write, later = write)`, generalizing juicescan `requestKeeping`, plugin `persist(onLost)`, Sticky `withBridgeLock` keep and revnet `keptOutcomes`. The lease reclaims with the same owner token, so the old handle reads as held again during the reconcile and site closures that captured `lock` work unchanged. Release expires the lease record instead of deleting it so a reclaim can tell "untouched since". No new handle member; `LockHandle` type unchanged.
- **Evidence and unknowns:** 6.2.0 source at origin/main 501c89a; client keeps read in `.worktrees/adopt-{juicescan,plugin,sticky,revnet,homerun}`. Unknown: whether any existing test depends on lease deletion or on `onUnsent` being skipped after a loss (expected to change: it is now kept).
- **Verification:** Failing-first tests on the real lease (fake IndexedDB, async grants): after the pre-wallet save, the lease lapses, then hash saved under the fresh lock; 4001 runs `onUnsent` under the fresh lock; another tab took the lock (newer attempt) leaves it untouched; reclaim unavailable leaves the record unchanged; Relayr sped-up mined hash saved under the fresh lock; `fund()` tests on real leases. Then `npm run check` serially (Node 22.23.4), pack core, plugin `npm run check` on the tarball from a scratch copy.
- **Resource budget:** One writer in `.worktrees/sdk-keep`. Edits: `locks.ts`, `send.ts`, `relayrSend.ts`, `safeRelayr.ts`, tests, changeset. Replan if reclaim-by-owner breaks an existing lease test semantics or the package budget needs a raise beyond a few hundred bytes.

- [x] failing tests (send, relayrSend, safeRelayr, locks)
- [x] `keepOutcome` + lease reclaim in locks.ts
- [x] send.ts, relayrSend.ts, safeRelayr.ts onto it
- [x] added scope from the coordinator: shared lines (`REVIEW_STOPPED_LINE`, `LOCK_LOST_LINE`), useReviewedRun follow rules (own reservation only, refused runs adopt nothing, own success closes a retry, dismissed last step remembered), `attachHash` `hashCheck`, `lapsingLocksForTests`
- [x] changeset (minor core), `npm run check`, pack, plugin and jbm checks on tarball
- [x] draft PR with per-client deletion map

## Review

- Failing first: every new test was run against origin/main's code (or with the guard removed) and failed; mutation checks on the retake rule, `untouched`, relayr `onUnsent`, the refused-reservation rule and the final-gate settlement check each broke a test.
- The Safe flag in `holdOf` was dropped: no SDK test fails because of it (a hold's key ignores the Safe mode); Homerun's failure was its fixture counting the `:settled-by` key.
- Codex pass 1 (FIX-FIRST, 1 High, 3 Medium), each fixed with a failing-first test: own-success matched by reservation and hold, never call bytes (refreshed retry); bound to the sending account; the extra `open` increment removed (dismiss and discard work after a closed success); a reclaim retakes its own live lease before taking a free one (staggered nested expiry).
- Codex pass 2 (FIX-FIRST, 1 High, 2 Medium), each fixed with a failing-first test: one `heldSteps` home for the step-to-hold mapping (`follow` and `ownSuccess`), so a dismissed Safe batch closes on its MultiSend success; only the action's last step closes it, for an action of the same step count; a followed receipt's completion forwards `locks` and `attemptScoped`.
- Codex pass 3 (FIX-FIRST, 1 High, 2 Medium), each fixed with a failing-first test: `ownSuccess` matches through the final step's hold only (a refreshed `[approve, payment]` retry closes as done, the step-count condition removed); one keeper per handle for every backend, native Web Locks included (`fencedLocks`), kept outcomes queued behind any work under the same name instead of `ifAvailable`, last holder stamped per name; `onConfirmed`'s claim given back on drop and its success acknowledged only once told.
- Codex pass 4 (FIX-FIRST, 2 Medium), each fixed with a failing-first test: `keepOutcome` queues an outcome at once when any of its locks already ended (a fast confirmation no longer runs ahead of a submission's replay); `completeReviewedStep` returns `undelivered`, and the hook keeps it pending, unacknowledged, until the form's next run tells it under fresh locks.
- Codex pass 5 (FIX-FIRST, 4 Medium), roots fixed with failing-first tests and a seeded property test (24 cases, both backends, one or two submissions, refresh, dismiss, retry): `onConfirmed` delivery is a tri-state on the hold's claim and every acknowledging path reads it (send, resume, completion, competing claims, the hook's own-success close, which now always completes under its run's locks); dismiss keeps the form's own-write memory; teardown queues every kept outcome in insertion order before any runs.
- Codex pass 6 (FIX-FIRST, 1 Medium, 1 Low), each with a failing-first test: one `endStep` helper ends a step for `send`, `resumeReviewed` and `completeReviewedStep`, telling its notice and recording it done in the journal only once delivered, so an earlier step's undelivered notice is told before any later step is sent and a held step's prior hashes are never its own; the property test checks every step (32 cases, two-step sequences lapsing at each step).
- Codex pass 7 (FIX-FIRST, 1 Medium, 1 Low), each with a failing-first test: the hook's own-success `close` holds the run open and keeps the form's ownership through one try/finally on every exit, released only once its done has rendered (a dismiss during its receipt reread is refused, and a reopen closes again instead of sending); `completeReviewedStep` returns the journal's hashes, so a dismissed sequence's closed retry is done with `[approval, payment]`; the property test adds dismiss and reopen during that reread and checks done's hashes (36 cases).
- Codex pass 8 (FIX-FIRST, 1 Medium, 1 Low), each with a failing-first test: a receipt's `ended()` ends `failed` (`LockLostError`) when its notice is kept behind a lock its run lost, so awaiting it inside that lock's scope never deadlocks, the notice told once the scope ends; the action's hashes are kept on each step's hold success (`keepHashes`/`hashesOf`) and every done reads them there, whatever deleted the journal; the property test adds `ended()` awaited in scope with a liveness invariant, a dismissed wait completed in the background, and a sequence lagging only at its last step (40 cases).
- Codex pass 9 (FIX-FIRST, 1 High, 1 Medium, 1 Low), each with a failing-first test: the form's ownership is a map per account and reservation, each entry cleared only when its own done shows (two payments on one runner no longer erase each other's replay protection); `ended()` ends `failed` (`ConfirmationQueuedError`) whenever its notice is queued behind the run's own locks' work, lost or held, whoever owns the claim; `endStep` saves the full hash list on the hold before the journal changes, and a shorter list never overwrites a longer one; the property test adds two intents on one runner, a retry under a fresh lock while the old follow recovers, and concurrent completions (46 cases, 5 of the 6 new ones fail on 47d1651).
- Codex pass 10 (FIX-FIRST, 2 Medium, 1 Low; one root: a recovered result rebuilt from partial sources), each with a failing-first test: every sent step's outcome (account, step, the call as sent, earlier hashes, signatures) is saved on its hold with its reservation before the wallet opens, and every recovered done and callback is built from it; `keepHashes`/`hashesOf` and the journal-derived hash fallbacks are gone; the property test adds refreshed calldata under one intent, signed actions and an unscoped completion handed nothing, with the invariant that every recovered callback's call and every recovered end's hashes and signatures are the original run's (52 cases; all 6 new fixed cases fail on 74a463e); the extended test also found that a replaced run's undelivered last step skipped `keepOwn`, so every later retry was refused by its own success: ownership is now kept whichever run is showing.
- Codex pass 11 (FIX-FIRST, 2 High, both a second wallet send), each with a failing-first test: ownership entries are keyed by the sending account carried on every watched and awaiting target (a dismissal after an account switch no longer files it under the other account), and every writer goes through one forward-only merge (`mergeOwn`: owned then shown, dismissing runs never dropped), so an undelivered recovery no longer erases a dismissal's run marker; each run reads its account once; the property test adds account switches (in the wallet, around a dismiss, after the first run) and a lease lapsing during a paused onConfirmed, and `mergeOwn` has its own never-backwards property test. The hook's Safe-mode reads in continuations count only while the wallet still speaks for the run's account, and a waiting dismissal's entry comes from the run's own owner; the property model retries while the last step is still held (seed 0x1234 case 1, a dismissed Safe proposal's follow ending with its view, failed on 04a7837 too).
- Codex pass 12 (FIX-FIRST, 1 Medium): the onConfirmed claim and its delivery state moved from the latest settlement to each reservation's record (found by the settlement's hash), so a newer settlement of the same intent never resets an older one's; Codex's repro and four fixed property cases (another form replacing the settlement before the reopen) fail on 826136b.
- Codex pass 13 (FIX-FIRST, 2 Medium): completeReviewedStep matches the journal by reservation, not the completing action's index (a shortened reopen cleared nothing); a confirmation claim carries a claimant token, renewed every minute while its delivery runs and ended only by it, so only an abandoned claim lapses. Both regressions fail on 2423ec7; the property test adds shorter reopens, a six-minute onConfirmed and a journal-gone-after-done invariant.
- The Safe-proposal dismiss test passes on main for delivery (`onDismissedSettled`), and fails on main for the same-call retry (refused instead of closing as done).

# Run wrapper behavior into useReviewedRun (2026-11-09)

Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`. Parallel PR #295 owns locks, send and writeHold; this change stays in `review/react/useReviewedRun.ts` and `review/runStatus.ts`.

## Plan refinement

- **Objective:** jbm, Sticky, revnet and Homerun stop re-deriving four run rules in their `useReviewedAction` wrappers: a `stopped` status (a cancel after a sent step, with `lastSubmittedStep`, told once through `onStopped`), one `dismiss()` for a run awaiting a held step (earlier step: end the continuation, follow detached, `onDismissedSettled` refreshes reads; last step: stop waiting, keep following), a run that threw is free to start again, and `busy` false while the run only follows a held step's hold (`following`). Core holds logic only; clients keep their lines.
- **System fit:** `reviewedRunStatus` owns the status word and `useReviewedRun` owns the run lifecycle; the four wrappers are the consumers and only map state to their own copy. Locks, send, sequence and hold internals are unaffected.
- **Reuse and simplicity:** Extends `useReviewedRun`'s options and result (no new hook). Reuses the existing cancel-told-after-render effect, `followHeldWrite` for the detached follow, `openStepHold`, and the `ended()` abandon path. Client preparation (jbm sequencing, Homerun/revnet saved-sequence discard) stays client-side; noted as a follow-up.
- **Evidence and unknowns:** Wrapper heads read: jbm af967671 (with ccf70c0f, f40c7393, 37b9194f), Sticky c2ece7f/1ccf709, revnet and Homerun at their sm worktrees. Whether core's completed-step record makes an automatic continuation count as sent is checked by test.
- **Verification:** Failing tests first in `useReviewedRun.test.tsx` and `runStatus.test.ts` for each rule, including the resumed-run stop and the cancel of an automatic continuation; then type-check, core vitest, check:package, check:review-react, format:ratchet, dead-code:check, check:generated; PR CI build-and-test green; packed tarballs.
- **Resource budget:** One writer in `.worktrees/sdk-run-wrapper`; edits limited to two source files, their tests and a changeset. Replan if a rule needs send.ts or writeHold.ts (PR #295 territory).

- [x] failing tests for stopped, dismiss, freed run, busy/following (seen failing: 9; the freed-run test passed once its held expectation was right, so core already frees a run that threw)
- [x] implement in runStatus.ts and useReviewedRun.ts
- [x] changeset (minor core), gates, PR, CI, tarballs
- [x] per-client mapping (in the PR body)

## Review

Core vitest 3644 pass; type-check, check:review-react, format:ratchet, dead-code:check, check:generated pass. check:package passes 8 B under the packed ceiling after trimming internal comments; PR #295 will need the ceiling raised on rebase. Client preparation (jbm `sequenceCalls`, Homerun and revnet saved-sequence discard) stays client-side: a fifth duplicated rule for a later SDK round.

# State machines, SDK wave 1 (2026-11-09)

Brief: `/private/tmp/claude-501/-Users-jango-Documents-jb-v6-evm/841613e6-d825-45ae-bbd3-8d81a47b700b/scratchpad/sm/BRIEF.md`, items sdk-1, 2, 3, 4, 5, 8, 9, 11, 17, 18 of `sdk.md` there, plus the display-phase mapping asked by jbm-14, homerun-4 and sticky-5. Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`.

## Plan refinement

- **Objective:** Fix the Relayr bundle hook that never stops on lowercase states, the false "none" from React contexts, and the poll listener leak; add additive single-owner exports (run status and busy, connect status, named unions) so clients stop deriving the send lifecycle three ways. No breaking field changes.
- **System fit:** Core `review` owns the send lifecycle (`ReviewedProgress`, `HeldWriteView`); one pure `reviewedRunStatus` there maps it to the status every client shows, and `useReviewedRun` exposes it. React contexts own read loading; connect owns sign-in state. Clients keep rendering.
- **Reuse and simplicity:** Reuse core `relayrProgress`/`relayrStateIs*` in the React hook; collapse three local copies of the dependent-loading rule into one helper in `contexts/types.ts`; status words reuse `ReviewedProgress` and `HeldWritePhase` vocabulary. Refactors (sdk-8, 9, 17) are separate commits from fixes.
- **Evidence and unknowns:** Each FIX starts with a failing test. Signa 0.4.0 does not export its `isSettledPayment`; the passkey set gains `refused` to match it and the export is requested from Signa.
- **Verification:** Focused vitest per change, then full `npm run check` serially (Node 22.23.4, npm 10.9.9), two Codex passes, packed tarballs for consumer gating.
- **Resource budget:** One writer in the `sm-sdk` worktree; package budget overruns are reported, not raised. Replan if a change would break an existing field.

- [x] sdk-11, sdk-1, sdk-2 fixes with regression tests
- [x] sdk-3 + display phase + onCancelled; sdk-4; sdk-5
- [x] sdk-8, sdk-9, sdk-17, sdk-18 refactors
- [x] changeset, `npm run check`, Codex x2, draft PR, tarballs

## Review

Every gate in `npm run check` passes except `check:package`: core is over its ceilings by 1,975 B packed, 14,893 B unpacked and 8 files (the new `review/runStatus` module's ESM/CJS outputs). The ceilings were not raised. Two Codex passes found six issues, all fixed with regression tests: onCancelled after a sent step or on a resumed sequence, an uncontained onCancelled, isPolling stuck after a rerender past the deadline, the `JBSuckerMovement` interface-to-union break (now `JBSuckerMovementByStatus`), and a self-reviewing wallet's run left busy in review.

## Round 2 plan refinement (SDK_SPEC.md A to G)

- **Objective:** Finish the batched spec so each client deletes its copy with no behavior change: `lastSubmittedStep` (A), saved-attempt `clear`/`onDone`/`onRetired`/`recheckMs` (B), one review queue (C), fee buyback review (D), Relayr launch journal and Safe Relayr controller view (E), `useStartOnce` (F), `useMobileWallet` (G), plus light `review/locks` and `review/machines` subpaths.
- **System fit:** Pure machines in core `review` (React-free, on a light subpath); thin hooks in `review/react`; the fee check beside its owner in `v6/feeBuyback`; the Safe view on the controller instance that already shows progress.
- **Reuse and simplicity:** Port the fullest client copy (Sticky's queue, jbm's fee hook, Sticky's recorded-mark effects) and settle differences toward the user. Skip one-client items: the jbm-only pending status union, revnet-only `useRelayrRun`, `payFlow`, `useSentWrites` and `batchTransition`.
- **Evidence and unknowns:** Each machine gets transition tests and a 100% per-file coverage gate. Connect stays deprecated; Signa owns the connect controller.
- **Verification:** Focused vitest, full `npm run check` with pinned env (check:package expected over its ceilings, jango raises them), two Codex passes, packed tarballs.
- **Resource budget:** One writer in `sm-sdk`; replan if a client copy cannot be replaced without a behavior change.

- [x] A to G as scoped above, light subpaths and graph gate
- [x] changeset, `npm run check`, Codex (10 passes), PR update, tarballs. Review: all gates pass but check:package (ceilings raised separately); metalog items 1 and 2 dropped by ruling, item 3 (gas cap) landed.

# Four-client shared SDK rules

Current independent review follow-up: [Safe proposal uncertainty](safe-proposal-uncertainty-20261009.md) tracks the stale-indexer duplicate-retry regression, shared watcher fix and scoped verification. Root owns combined integration and release authority.

Completed follow-up: [final Relayr wallet refusal](relayr-final-guard-plan.md) records the typed post-persistence guard, failed-before evidence and qualified preview 3. Root owns release integration.

Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, its `README.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`, root `tasks/lessons.md` and latest root `tasks/todo.md`. No descendant SDK instructions. Base main `3a0c156`, core 2.24.5; source JBM `6a0598d`, Revnet `1fcbf1f1`.

## Plan refinement

- **Objective:** Give the four web clients one owner for demonstrated duplicate browser RPC pacing and reviewed Safe execution proof, while preserving existing stronger guards and pending/failed distinctions. Root and app owners migrate consumers; no publishing or wallet mutations.
- **System fit:** Existing core `/jbcenter` owns provider requests/retries and will also own request-start pacing. Existing `/safe-service` owns receipt outcomes and will own the exact reviewed-call binding used when a wallet returns an execution hash. Apps retain wallet identity, journal persistence and UI lifecycle; the shared result supports those apps' confirmation/recovery without granting send or retry authority.
- **Reuse and simplicity:** First moved identical JBM/Revnet pacing into its existing SDK module without behavior changes and proved all 112 focused tests plus 100% rate-limit coverage. Sticky integration then reproduced a queued request timing out at 15 seconds during a 60-second Retry-After. Replace the unpublished duplicate fetch queue with existing limiter admission pacing (default interval zero keeps old callers unchanged); its first-party factory starts requests every 125 ms with no in-flight cap, before each provider timeout starts. Reuse SDK `safeExecutionResult`, `SAFE_EXEC_ABI` and `multiSendCallsOf` for JBM `readSafeAppExecution` and Revnet `safeTransactionRunsCalls`, retaining Revnet's explicit `batch=false` restriction and persisted decimal values. Sticky and Homerun now explicitly adopt JBM pending proposal handling, so extract its pure held-call/deadline, pending lookup and polling helpers unchanged as real shared owners; keep app-specific persistence/UI and Revnet policy in their consumers. Do not add dependencies/modules. Root migrates every existing caller before new consumers enable behavior.
- **Evidence and unknowns:** Sticky launch parity demonstrated that publishSignedIntent could sign a server-selected hash unrelated to the matching envelope, and reference-client drift checks demonstrated missing app chain/view-as/Safe-route guards after awaited persistence; root approved narrow shared fixes in existing publish and contract-write owners with failing regressions. Existing app tests own extraction equivalence; SDK tests own public acceptance/rejection guarantees thereafter. Review exact wrong target/call/value/order/operation and malformed/read-unavailable cases, unique event identity and receipt hash semantics. Core version 2.24.5 is the released baseline; a local tarball is a preview only. Packaging budget changes require measured artifact attribution, never unexplained allowance.
- **Verification:** Run old acceptance tests against the extracted APIs and SDK focused tests, exact export checks, 100 percent per-file coverage, production/test type checks, ESM/CJS builds, package size/file gates, dependency/wallet/format/dead-code gates as applicable. Root runs final physical dependency client builds, browser tests and independent review. Recovery remains unproven when execution content cannot be read or differs; no automatic retry is introduced.
- **Resource budget:** One SDK writer with app owners performing independent migrations. Read-only inventory completes before edits; bounded focused tests precede full package gates. Preserve dirty main checkouts; use physical dependencies and pinned Node. Replan on acceptance-set mismatch, new shared dependency, unexplained package growth, or coupling to app-specific lifecycle.

- [x] Inventory duplicate rules and existing owners; agree API with app owners.
- [x] Extract browser request pacing and carry its acceptance tests; fix demonstrated admission/timeout ordering through the existing limiter.
- [x] Extract reviewed Safe call and execution proof while preserving both batch policies.
- [x] Run SDK checks and attribute package growth; add changeset.
- [x] Handoff exact preview/revisions and independent-review evidence to root.

- [x] Verify root-authorized intent hash identity and final synchronous pre-send guard fixes before final release artifact.

## Review

Pacing's behavior-preserving stage passed 112 focused tests and retained 100% rateLimit coverage. The actual SDK provider regression then failed with `JBCenterTimeoutError` after 15 seconds while its queued fetch waited out a 60-second Retry-After (`/private/tmp/sdk-pacing-timeout-before.log`). Admission now uses the existing queue before the provider starts its network timeout. Four unresolved chain requests start independently, delayed timers cannot release catch-up bursts, abort removes a waiting request, existing finite slots remain supported, and the independent review's timer-overflow finding is fixed by bounding whole-millisecond intervals. The final 43 focused tests retain 100% owner coverage.

The Safe extraction preserves the authenticated service queue, exact ordered call/outer Safe binding, explicit no-batch policy, incomplete proof outcomes, original polling/abort behavior and narrow bigint lifecycle calls. Its 162 focused tests pass with 100% Safe service coverage. The duplicate Relayr matcher is now one generator: 35 pre-extraction tests passed before the new API; all 365 Relayr tests pass, including earlier missing-hash classification before later contradictions. All 22 transaction-message presentation cases pass with a new 100% file coverage gate. Detailed extraction evidence lives in `tasks/relayr-records-plan.md` and `tasks/transaction-message-plan.md`.

The final combined run passes 2,206 core tests, 153 React tests and 35 connect tests. The additional intent fix has 16 focused cases and 100% publish coverage: arbitrary server hash with a matching signing message fails before the signer; mismatched publication fails afterward; the exact prepared-envelope snapshot survives signer-time mutations and matches Center/legacy Unicode and lexical numeric-key hash vectors. The final synchronous write guard has 26 focused cases and 100% contractWrite coverage: account and app scope are checked after the signing phase and every awaited preparation; only an already-persisted intent is cleared on pre-write refusal; ambiguous writer errors retain their recovery lock.

All production/test types and ESM/CJS/React/connect builds pass. Locked physical Node 22.23.1/npm10.9.8 dependencies, protocol comparison against deploy-all `a6ab40c5806b52ff4cb21f9eaefe275e621796f9` and Sticky `b3835db805786e680f5cc27e700d7be660fdba1f`, wallet boundaries, GraphQL regeneration, generated-file comparison, format ratchet, dead-code check, five CLI examples and production audit (zero vulnerabilities) pass. Initial missing deployment environment and default npm-cache permission attempts were setup failures; corrected commands use exact pinned checkout paths and a task-specific cache. A final coverage attempt raced Turbo type-check's implicit regeneration/build and observed transient partial generated modules; `/private/tmp/sdk-client-coverage-generation-race.log` preserves the failure. Completing all regeneration first, then running coverage serially passed all tests, with generated sources unchanged. Build/type commands that can regenerate sources must not run beside source tests.

Package budgets pass after explicit comparison with official core 2.24.5: exactly eight formatter artifacts added and fifty-six existing files modified, +17,359 bytes packed/+85,916 unpacked, no dependencies, bundled tests or unrelated files. Measured core size 1,292,450 packed /20,810,926 unpacked /762 entries; caps retain narrow margins at 1,293,000 /20,812,000 /762. React/connect budgets remain unchanged.

The final qualified preview and source/artifact attribution are in `/private/tmp/sdk-client-reconciliation-qualified-preview/`, including `package-comparison.json`; integrity is `sha512-znySEtMoxnrcJAKNuidcxDRLk8jN7EYjFiHy431uw7P9znnuGqBpnU0y8Cln18hdtyFBrtqM0036x0+lBCMG5g==`, source aggregate SHA-256 `5e9337050a1a4ff7458e1eb90d0baf1d34caf85364903eecd5a7595bf355dcea`. Its version still says 2.24.5 and it is not an official release; `.changeset/shared-web-client-rules.md` requests a minor release. Root owns final app adoption, release and consumer review. Existing viem `instanceof` classification is intentionally preserved, so root's physical integration graph must avoid divergent class copies (or produce a separate failing regression before broadening classification). Final app `beforeSend` callbacks are synchronous as required; the SDK does not await them.

# Native Defifa basic NFT actions (2026-10-12)

Resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/tasks/lessons.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/README.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`. No descendant SDK instructions. Isolated latest-main worktree at `032a717`, core 2.28.0; dirty parent checkouts are preserved.

## Plan refinement

- **Objective:** Let Juicescan and Juicebox Money offer verified native Defifa tier purchases, selected-NFT cash-outs and standard NFT transfers, retaining generic protocol names and explicit native calldata. Supply bounded native holdings discovery without an indexer requirement. No contract changes or public wallet transactions; root owns reviewed release authority.
- **System fit:** Existing getProjectNftInventory authenticates the pinned native clone/deployer/store/project/reporters at a single chain block. New preparation reuses that evidence, native phase and exact token accounting to build reviewed transactions. Consumer engines own fresh account/network validation, approvals, exact simulation, execution journal and receipt recovery. Add-to-balance is independent. Metalog migrates matching metadata/holdings rules to these shared owners after release while preserving explicit delegate bytes and its stronger lifecycle proof.
- **Reuse and simplicity:** Reuse inventory recognition, buildPayTx, buildCashOutTx, build721CashOutMetadata, createHookMetadata, standard ERC721 ABI and native contract simulation. Add only the necessary address/uint16 native pay encoder and shared action preparations. Do not change genericPay/genericCashOut/manageTiers flags or copy deployment constants. Extract the existing Metalog holdings algorithm with regression evidence before its migration; no client-specific curve definitions or new dependencies.
- **Evidence and unknowns:** Native Defifa 1.0.2 decodes pay as address plus ascending repeated uint16 IDs; generic bool true becomes address 1 and can silently delegate votes there. Zero delegates through the configured default or beneficiary; self-paying updates all selected-tier voting delegation. Native mint requires exact price, supports native or ERC20 accounting, and refunds/claims use uint256 token IDs with cashOutCount zero. SCORING is not cash-out-ready; NO_CONTEST requires native activation. Zero settlement-token reclamation can still distribute protocol rewards. Transfer restrictions and receiver behavior are verified by exact simulation, not invented lifecycle policy.
- **Verification:** Native ABI roundtrip and bool/address1 regression; malformed addresses/IDs, sorted repeats, wrong chain/identity/hook, unavailable RPC, pinned reads, phase/ownership/accounting/supply, exact native/ERC20 costs, cash-out metadata and zero-value reward claims. Run scoped tests/types first, then required SDK check, generated/package/format/dependency gates with measured package attribution. Private Anvil qualification uses the built SDK and strict loopback signing only. Consumers verify their review/recovery and desktop/mobile flows independently; hosted checks/publication are separate evidence.
- **Resource budget:** One action owner, focused holdings extraction and app consumer owners; bounded selected-ID reads and paged holdings, no unbounded event scans or deployment probes. No source tests concurrent with ABI-generating builds. Replan if an action needs unsupported lifecycle management or a public transaction.

- [x] Implement native metadata and fresh action preparations with focused regressions.
- [x] Extract and qualify bounded native holdings reader; coordinate consumer migration.
- [x] Pass required SDK checks, attribute package growth, and hand off checked preview.
- [ ] Review private-fork and app integration evidence before root-controlled release.

Native holdings owner refinement: first extract Metalog's cumulative minted-candidate scan unchanged and prove burned-hole, transfer-owner, zero holdings, out-of-snapshot cursor and200-candidate continuation semantics. Then authenticate the SDK reader at one pinned block via existing getProjectNftInventory(tierLimit1); read raw store tier pages with128-visible-tier windows and129th lookahead, cap4096tiers, reject duplicate IDs/repeated cursors/invalid supply. Limit owner checks to1–200candidates per page; only decoded ERC721NonexistentToken counts as a burned hole. Return exact tier/token pairs as well as convenience token IDs so consumers do not copy Defifa's multiplier. Account/hook/project/block and cursor validation remain explicit, no indexer or public-chain writes. Metalog adapts JSON field types after released SDK owner is available, preserving its verified-market/delegate/receipt authorities and historical snapshots. Focused extracted-equivalence tests precede wrapper tests; mechanics owns exports/release gates.

Preparation refinement: shared MAX_DEFIFA_ACTION_NFTS=128 bounds RPC/review work before any RPC (pure metadata encoders retain their valid format). Phase visibility helpers reuse preparation predicates; no transfer phase restriction is invented. Native metadata interpretation uses a behavior-preserving deployment-registry extraction, proved by44 existing inventory tests and commit1bfae19. Canonical NFT transaction verification composes existing Relayr exact-call and reviewed Safe receipt owners. Gift review reports each beneficiary tier delegate accurately; cash-out rewards include actual pinned ERC20 decimals.

## Native actions review

Required `npm run check` passes with Node22.23.1/npm10.9.8 and the pinned deployment checkouts:2,427core,153React and35connect tests, five CLI examples, types, builds, protocol/dependency/dead-code/wallet/import-purity/format/generated/package gates. Native actions have100% statements/lines/functions and98.25% branches; metadata review remains100% covered. Final log: `/tmp/sdk-defifa-basic-check-final.log`. The import-purity gate caught an eager metadata lookup calculation; native lookup interpretation now executes only when called. Local HTTP fixture tests require loopback permission; sandbox EPERM failures were environmental and the authorized final run passes.

Independent review found gifted mint delegation differed from self-payments; the owner now reads and returns exact per-tier recipient delegates, covered by mixed-delegate and input-mutation regressions. The baseline holdings extraction passed five equivalence tests before its authenticated wrapper; the final holdings suite has16 tests. Native current-supply burn semantics do not replace the cumulative minted-ordinal bound. Consumers use the same native phase predicates and128-NFT preparation budget.

Against official core2.28.0, the final package adds24 artifacts from three source modules,19,428bytes packed and146,550bytes unpacked. Only existing decode/index/nftInventory artifacts also change; no dependencies, bundled tests or unrelated files. Measured package:1,356,167bytes packed,21,233,986bytes unpacked,802entries. Detailed comparison: `/tmp/sdk-defifa-basic-package-attribution.json`. The standard preview packer produced an integration archive with source provenance; it is not an official npm release.

Private Base Sepolia Anvil qualification produced13 successful local receipts, including six SDK-prepared native actions checked by the shared canonical/effect verifier: configured/default and explicit-delegate mints, mint-phase refund, transfer, settled zero-ETH protocol-token claim and positive payout. Independent add-to-balance and native governance setup also passed; stale-hook, owner and closed-phase guards rejected. Evidence: `/tmp/defifa-basic-fork-evidence.json`, source SHA256`7d7ac1a86506f42a8ce63d9669b3c863a35f5049573c6669168a27d22c0224a2`, built module SHA256`95841d2b78260a852cbae67d5abc8bcdb4a5910ae2d1be41d9bd9408fbcff51d`. This private run predates the unchanged phase-predicate extraction and new128-NFT adapter bound; the final low-count requests are unchanged, and the final delta is covered by owning regressions. The first fixture omitted one transferred holder's governance vote and was corrected; it was not a production defect. No public-chain transactions, metadata pins or protocol changes occurred.

Root owns app integration, hosted CI, implementation/version PR merges and official publication. Preserve the separate deployment-registry refactor commit and current released versions for rollback.

## Plan refinement

- **Objective:** Let native consumer recovery distinguish a proven failed attempt from unavailable proof, retaining the original evidence and permitting a separately reviewed new intent only after finalized failure. Expose selected-tier unit costs so an unchanged total cannot hide a changed checkout allocation price.
- **System fit:** Keep canonical call/account/Safe authentication in the existing SDK proof owners. Native verification continues returning void on verified success and throwing otherwise; a shared typed error identifies only authenticated finalized failure, so existing success callbacks cannot accidentally accept a returned failure.
- **Reuse and simplicity:** Direct execution already yields RelayrDestinationRevertedError after exact-call proof. Compose that result with verifyReviewedWriteReceipt's existing canonical-finality guard; reuse the same owner's failed Safe result. Add one exported native error class instead of consumer copies or a new verification API. Return the existing selected-tier reads' IDs, counts and effective unit costs without additional RPC reads, name lookups or duplicated price formulas.
- **Evidence and unknowns:** A direct canonical revert may not yet be finalized. A reverted Safe outer executor may leave its proposal executable and must remain pending. An authenticated finalized Safe execution failure consumes the proposal and can release only that attempt. RPC outages, reorgs, wrong calls/accounts and incomplete proof remain unclassified errors.
- **Verification:** Add direct finalized/nonfinal/reorg/wrong-call/RPC-failure regression cases and Safe failed/unknown cases, retaining current success/effect tests. Prove inverse selected-tier price changes keep the total equal but change exposed review evidence, with selected-ID reads still once per tier. Run focused owner tests, independent delta review and the required final SDK check; refresh the consumer preview and package attribution only if final bytes change.
- **Resource budget:** Reuse already fetched transaction/receipt evidence. Add finality reads only for proven failures; no extra success-path RPC work, repeated fork setup, contract edits or public-chain transactions.

- [x] Implement typed finalized native failure through existing proof owners and test recovery boundaries.
- [x] Recheck the final source and prepare the reviewed SDK feature PR for root-owned CI/release.

## Plan refinement

- **Objective:** Recover a previously submitted native NFT action after navigation or reload without preparing or submitting another action, even after its mint/refund phase ended.
- **System fit:** The existing reviewed-write journal retains exact call/account/chain and wallet-returned identity. The native adapter restores its verifier context from that record and authenticated project inventory/terminal at the supplied receipt's historical block; canonical transaction and effects remain the existing verifier's authority. Generic journal namespace/lookup changes are coordinated with root separately.
- **Reuse and simplicity:** First extract the existing native pay/cash-out metadata decode-and-roundtrip rules from the receipt verifier unchanged, with its receipt regressions green in a separate commit. Then reuse those owners, existing ABI definitions, transaction builders, record parser, pinned inventory reader and terminal accounting in the new restoration function. No new journal, stored ABI, phase-dependent preparation, approval or send.
- **Evidence and unknowns:** Native payment/cash-out must bind the saved project, actual settlement token, historical authenticated terminal and native implementation metadata. Transfers bind the authenticated hook and saved holder. Archive RPC outages or lost wallet-returned identity remain pending; a hashless uncertain invocation cannot be matched to an arbitrary old receipt. Safe proposal and execution hashes remain distinct.
- **Verification:** Preserve metadata/effect behavior across extraction, then test restored pay/cash-out/transfer bytes, original account and Safe proposal identity at a pinned historical block. Reject malformed records, wrong project/chain/account/hook/terminal/token/metadata, trailing or unsupported calldata, value mismatch, absent/mismatched hashes and archive errors. Complete independent review and one required final SDK check after all recovery changes stabilize.
- **Resource budget:** One bounded inventory page and historical terminal/accounting reads; no ownership, price, phase-eligibility or simulation calls during recovery. Use the existing receipt/effect proof afterward. No public transactions or repeat fork setup for unchanged successful native calldata.

- [x] Extract native metadata read validation without changing receipt behavior.
- [x] Restore native receipt context from saved exact call plus authenticated historical inventory.
- [x] Coordinate durable journal lookup, final review/checks and refreshed consumer preview.

Recovery source review: metadata extraction5fc0791 preserves the existing104 action/receipt cases. Native restoration then passes133 focused cases, including all three actions after phase closure, original Safe proposal identity, input snapshots, wrong call/metadata/value/project/holder and unavailable historical reads. Typed finalized failure preserves unknown and unfinalized attempts. Independent source review of the preceding phase/budget/selected-price/typed-failure changes passed162 focused cases. Namespace/lookup changes remain in the existing reviewed-write owner with their own extraction and regression record. The earlier complete SDK check is evidence for its recorded commit only; rerun the required combined gate after final production source freezes.

## Final combined release review

At source commit `c537bb0`, required `npm run check` passes 2,494 core, 153 React and 35 connect tests (2,682 package tests), plus five CLI checks. Types, builds, coverage, protocol/dependency/dead-code/import-purity/format/wallet-boundary/generated/package gates all pass. Native actions, holdings and reviewed-write recovery have 100% lines/statements/functions; branch coverage is 99.1%, 98.94% and 97.63% respectively. Metadata review remains 100% covered. Final log: `/tmp/sdk-defifa-release-check.log`. The preceding preflight failures were a stale existing Web Locks inventory line and formatting of the new namespace plan; both are corrected without changing wallet authority.

Final independent review has no unresolved findings and passes 178 focused action/receipt/journal/import tests. Recovery requires the original wallet-returned identity; an arbitrary historical matching receipt cannot release a hashless uncertain invocation. The saved-call decoder authenticates the native project and terminal at the receipt block, preserves Safe proposal identity and never re-prepares or sends. Namespaces reuse one storage/parser/cache/lock owner, preserving legacy keys and exact adopted-call restrictions. Generic funding and unrelated projects remain independently scoped.

Final package attribution against published core 2.28.0 is +23,082 bytes packed / +180,785 bytes unpacked / +24 artifacts from three modules, with no dependencies, removed files, bundled tests or unrelated artifacts. Measured size is 1,359,821 bytes packed / 21,268,221 bytes unpacked / 802 entries. Existing decode, writeRecovery, index and nftInventory artifacts also change. Evidence: `/tmp/sdk-defifa-final-package-attribution.json`.

The checked integration preview is `/tmp/sdk-defifa-final-preview/bananapus-nana-sdk-core-2.29.0-preview.defifa-basic.0b0809ae7b0d.tgz`; source digest `0b0809ae7b0d4988d98a0c4288603503f1e5ba39931e655823e46b845b2cf054`, artifact SHA256 `755dad1b83b92283bc21c6b4570cd8268cb170a75d7cd38351993524e7e2eb93`. Both app owners received its manifest and stable APIs. It is a preview, not the official npm release. The private 13-receipt proof above remains scoped to its recorded earlier direct-wallet artifact; final budget/selected-review/recovery changes and Safe paths are qualified by their owning regressions and final checks, not claimed as a repeat fork run. Root owns hosted CI, implementation/version PR merges and official publication.

# Saved-attempt recovery engine (2026-10-14)

Resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`, root `tasks/lessons.md`. No descendant SDK `AGENTS.md` or SDK `tasks/lessons.md` exists. Branch `feat/saved-attempt-recovery` from `feat/held-write-hook` at `1d7c0fc` (PR #232, in review; rebase when it merges). Rule: the recovery rule's Invariants A to D; audits joint round 3 and Homerun invariants.

## Plan refinement

- **Objective:** One framework-free SDK engine that answers, for any saved attempt (launch, linked plan, shop update, payer, bridge), exactly one of `held`, `done`, `check` or `none`, so jbm, revnet, Homerun and Sticky stop carrying their own recovery copies. `none` only when the hold proves no reservation was ever made and the app saved no sign of a send; every exception, refused or unreadable adoption, empty discovery or missing record is `check`. `retire` persists the user's exit, the user's check action or a followed settlement under the hold's locks, and `canDiscard` refuses while held or while an unfollowed success shows. React gets a thin `useSavedAttempt`.
- **System fit:** Outcome (one recovery behavior in four apps) → capability (`createSavedAttemptRecovery` in core `/review`, next to `createWriteHold` and `createHeldWriteView`) → evidence (each namespace's hold state, reservation id and settlement; adoption of a saved hash; the app's `authenticate` domain check) → prepared action (held exit through the hold, the check action through `retire`) → authority (the hold's lock per namespace key; the app keeps its journal and UI) → verified result (`done` carries the authenticated hash and the app's value) → learning (regressions named after the audit scenarios). Unaffected: sends, the hold's internals, Relayr and Safe service owners.
- **Reuse and simplicity:** Reuse `hold.open` (per namespace), `state`, `peek`, `adopt` (with `declined`), `attachSafeNonce`, `acknowledge`, `hold.durable()`, `createBrowserWriteRecovery(...).withLock` for the namespace keys' locks and `createHeldWriteStorage` for the retirement record. Reuse `HELD_EXIT_LABEL`; add only the check line, warning and the "I checked it. ..." label builder (Sticky's existing copy). No changes to `writeHold.ts`/`writeRecovery.ts` (the base PR is still moving). Retirement is one storage record per attempt, bound to a fingerprint of the hold evidence it retired (reservation ids, settlement hashes, saved hash), so a later reservation or settlement is never swallowed (Invariant D).
- **Evidence and unknowns:** The namespace scope ignores the Safe flag, so one handle per namespace covers both wallet kinds. A wallet rejection leaves the reservation's latest marker, so the hold alone can't tell it from a send whose settlement save failed. Root ruling C' (2026-10-14): the SDK's own drop of a reservation on a definite rejection or an abort before the wallet opened retires the attempt, so `rejected()` now saves `<key>:rejected` and recovery reads every-reservation-rejected as `none` with `retired: "rejected"`; an unsaved marker stays `check`. A failed settlement proven by the hold is `done` with `result: "failed"` (the app records it, retires it and may build a fresh attempt). Retirement and hold must share storage; the factory defaults to the hold's default storage and locks and documents passing the same custom ones.
- **Verification:** Red-first regressions, generic forms of: missing hold with a started send (jbm 1), recovery before preparation needs only saved inputs (jbm 2, revnet 4, HR 4), settled success + empty authentication never sends (revnet 3), refused/unreadable adoption and thrown discovery are `check` (Sticky 5, HR 1-3), check action persisted across instances/tabs (HR 6), exit retired only once released, and a settlement found during exit followed (HR 5), unauthenticated completion reaches check (HR 7), held/settled success blocks discard (HR 8-9), success after retirement wins (D), settled-before-resume, reload between hash save and journal save, main-era record. 100% coverage thresholds on both new modules, changeset, README, full `npm run check` on Node 22.23.1/npm 10.9.8.
- **Resource budget:** One writer, no subagents. Focused vitest runs on the new files, then one full `npm run check`. Replan if the engine needs a hold internal change, or the fingerprint rule can't express a scenario.

- [x] Plan and refinement gate.
- [x] Red tests for every audit scenario (core).
- [x] `savedAttempt.ts` engine + copy constants; tests green, 100% coverage.
- [x] `useSavedAttempt` (React) + tests, 100% coverage.
- [x] README, changeset, public surface, budgets; full `npm run check`.
- [ ] Push branch, open draft PR.

## Review

Red first: the 33 core scenarios ran against a missing engine (no tests collected), then passed with it; C' flipped the rejection scenario from `check` to `none` (`retired: "rejected"`) and added marker-refused and unreadable-marker cases. Core `savedAttempt.ts` and React `useSavedAttempt.ts` are 100% statements/branches/functions/lines with per-file thresholds. Full `npm run check` passes on Node 22.23.1/npm 10.9.8 with pinned deploy-all `a6ab40c` and Sticky `b3835db` checkouts: 2,872 core, 167 React and 35 connect tests, protocol, wallet boundaries (writeRecovery lock site moved to line 1670), knip, format ratchet, GraphQL, types, builds, examples, package budgets and generated-file gates. Budgets rose by the measured new artifacts: core 1,531,109 B packed / 22,166,095 B unpacked / 866 entries (+8), React 1,820,661 B unpacked.

Rulings: a hold-proven final revert is `done` with `result: "failed"` (the app records it and may build a fresh attempt); `canDiscard` blocks only held attempts and unfollowed successes, not a followed or failed one; retirement binds to the hold evidence it saw (reservation ids, settlement hashes, saved hash), so a later reservation or settlement is never covered (Invariant D); in memory-only storage a check action lasts in the tab only, and `none` without a reservation requires durable holds. The base PR's README repeats its Adoption bullet; left for its owner.

## Review round 1 (Codex on 5fb94cc, root rulings)

Red first: 6 new core and 4 new React regressions failed before the fixes. (1) A settled success that the app can't authenticate is now `done` with `authenticated: false` and its hash, not a retirable check. Only `{ by: "settled" }` retires an unfollowed success, and `canDiscard` stays false until then. A mutation that dropped the guard failed 4 cases. (2) The rejection marker is matched by reservation id across every namespace, so a rejected send with legacy mirrors retires. (3) React callbacks are bound to the lifecycle (attempt, recovery and client) they were rendered for; a stale `retire` is refused before the engine is called (mutation checked). (4) React shows only the latest request of the mounted lifecycle, and StrictMode's first-mount answer is dropped. In core, a check whose hold evidence moved while `authenticate` ran is evaluated again (up to 3 passes), and its `evidence` is the one it evaluated. (5) `retire` returns `{ retired: true, durable }`, so tab-only retirement is distinct. Both new modules are still at 100% coverage.

## Review round 2 (Codex on c28f9c3)

Red first: 3 core and 2 React regressions failed before the fixes. (1) React callbacks are guarded by the lifecycle last rendered, which is set during render, and by mount state. A stale `retire` is therefore refused from the next attempt's first layout effect, including a child's, while the current attempt can retire from its own commit. A render React discards fails closed until the next commit. (2) Each pass fingerprints the same snapshot it evaluated. When the passes are exhausted, recovery re-reads the settlements, and a success returns `done` with `authenticated: false` (mutation checked). (3) The new optional `HeldWriteStorage.durableAt(key)` reports the durability of the retirement's own commit; storage without it falls back to `durable()`.

## Review round 3 (Codex on 54c770b, root rulings)

Red first: 4 new core regressions plus the changed `durableAt` fallback case failed before the fixes. (1) An authenticated success is saved per attempt and hold evidence (`nana-sdk:saved-attempt:success:`), under the locks (or written anyway when they're busy, since it can only refuse). Check and exit retirements refuse while it shows, and so does `canDiscard`. A tab whose own check can't show it gets `done` with `authenticated: false` (its `hash` is now optional). An optional `confirmRetirable()` is awaited under the lock; false or a throw refuses. (2) Retirement now calls `assertReadable()` on every namespace journal; it strict-reads the record, its release marker, the settlement and the latest marker. It also reads the retirement and success markers strictly, so any failed read or parse refuses. `createHeldWriteStorage.getItemStrict` throws when browser storage is present but unreadable, and uses tab memory only when there is no browser storage at all. An existing test changed as a result: an unreadable store's check action is now refused until the store reads again. (3) Without `durableAt`, `durable` is false. (4) `none` needs `saved.started === false` with no hash or nonce evidence; otherwise `authenticate` runs, then the attempt falls to check.

## Review round 4 (Codex on c485934, root rulings)

Red first: 6 new core regressions and the new React warned-exit case failed before the fixes. (1) A proven success marker overrides every retirement but `settled`. (2) `confirmRetirable()` is now required on `SavedAttemptScope`; check and exit retirements refuse unless it returns true. The marker stays as an extra guard. (3) Ruling: a failed durable commit still retires in the tab, with `durable: false`, and apps show `SAVED_ATTEMPT_TAB_ONLY_LINE`. (4) `none` without a reservation now also needs strict reads that prove none. (5) `canDiscard` uses the strict snapshot, and any unresolved read returns false. (6) Ruling: when reads of storage that exists keep throwing, a retirement returns `reason: "unreadable"`. Only then is the warned `force: "unreadable"` exit available. It retires in this tab alone, in the engine's own tab map, and only if a strict read fails again inside it; when storage reads, the ordinary retirement applies.

## Final round (Codex on c15c64b)

Red first: 3 core regressions and 1 React regression failed before the fixes. (1) `useSavedAttempt` keeps the lifecycle's identity but reads the latest rendered attempt, and so its newest `authenticate` and `confirmRetirable`, through a ref for both recover and retire. (2) The rejected-`none` path also needs strict reads across every namespace; any read that can't be resolved stays `check`. (3) The forced, warned exit no longer reads the hold. It refuses for a success proved in this tab (kept in the engine's tab set whatever storage does), awaits `confirmRetirable`, and commits the tab-only retirement. Recovery consults that retirement for the check it was made on. The engine's lock order now uses the hold's comparator.

Rebased onto main `e021cad` (#232 squash-merged): the budgets conflict was resolved to measured sizes; wallet-boundary lines 1744 and 817 are unchanged. The full `npm run check` passes: 2,915 core, 177 React and 35 connect tests.

# Away success never a dead end (6.3.1, 2026-11-10)

Workspace resources: `/Users/jango/Documents/jb/v6/evm/AGENTS.md`, `/Users/jango/Documents/jb/v6/evm/workflow/ponytail/SKILL.md`, `/Users/jango/Documents/jb/v6/evm/docs/PLAN_REFINEMENT.md`. Found by Homerun `test/reviewed-action-gates.test.tsx` (mejango/homerun #77).

## Plan refinement

- **Objective:** A payment under an intent that confirmed while its form was away never leaves a fresh runner stuck on "This went through while you were away." The exact call shows it with Send it again (sent once after); another form's different call is never adopted, and is never stuck either.
- **System fit:** Owner of the refusal is the send gate in `send.ts` (any unacknowledged success of the intent's hold); owner of what a refused form shows is `useReviewedRun`'s `follow`. The gate stays: letting a different call through re-sends a refreshed-calldata retry (the seeded property test's refreshed cases fail with it). `follow` matches a clear hold's success by the reservation's saved outcome (`outcomeOf`, pass 10); another call's success is shown with Send it again from run state, never followed or completed.
- **Reuse and simplicity:** `decodeOutcome` and `handle.acknowledge` reused; one predicate `sentOtherCall` in `sequence.ts` beside the outcome codec. No new export from the package index.
- **Evidence and unknowns:** origin/main 3a5e12f (6.3.0). Tried the gate change first: it broke property cases 32 and 48 (double send of a refreshed retry), so it was reverted.
- **Verification:** Two hook regressions and a seeded remount phase in the property test (fresh runner after background success, same or other call; liveness: every refusal offers Send it again, its call sent once after), all failing on origin/main sources. Full `npm run check` on Node 22.23.4 with the CI-pinned artifacts; Homerun's test against the packed tarball.
- **Resource budget:** One writer in `.worktrees/sdk-keep`; edits in `useReviewedRun.ts`, `sequence.ts`, tests, changeset. Replan if Codex finds the shown-not-adopted state reachable as a dead end.

- [x] failing tests (two hook regressions, remount property phase)
- [x] follow matches the clear-hold success by its outcome; another call's shown with Send it again
- [x] changeset (patch core), `npm run check`, pack, Homerun test on tarball (fails on 6.3.0, passes on the pack)
- [x] draft PR #300
- [x] Codex pass 1 (FIX-FIRST, 1 Medium): an exact-match historic success put in `watched` became owned on dismiss and closed a changed payment as done with the old hash. Fixed with a failing-first test: every historic intent success is shown from run state, never followed; `sentOtherCall` removed.
- [ ] Codex until MERGE

## Signa-only protocol evidence extraction (2026-11-11)

## Plan refinement

- **Objective:** Remove Signa's inherited MCP dependency while preserving modeled Juicebox outcome verification through the existing core SDK; no SDK publication or app migration.
- **System fit:** Center prepares protocol actions, Signa owns account authority and canonical execution evidence, and the SDK owns pure interpretation of that evidence. Host validation, signatures, secret tokens, databases and workers remain outside the SDK.
- **Reuse and simplicity:** Extract only the existing modeled verifier into core/v6/operationEvidence, reuse core ABIs and deployment histories, and switch both Center and Signa callers to this one owner. No new package or dependencies.
- **Evidence and unknowns:** Latest SDK 6.3.1 contains builders and deployment histories but no full modeled verifier. Both services' current/retired router, gateway and buyback addresses match SDK histories. Center has newer controller token/URI and omnichain outcome checks than Signa, so Center is the extraction baseline; exact interpretation parity against each service's existing cases is the acceptance gate.
- **Verification:** Compare the extracted verifier against the original through the existing plan suite, add direct valid/mismatched/unsupported evidence checks, run core tests and full type-check including test types, build and pack the SDK. Center and Signa consume the packed artifact during integration verification.
- **Resource budget:** One module and existing package exports, bounded extraction of the existing modeled verifier, no transport or normalization rewrite. Replan if SDK ABI differences change accepted outcome evidence.
- [x] Extract modeled verification to core and add focused tests/changeset.
- [x] Verify equivalence, run core checks, build and pack for service consumers.

### Review

- Extracted the latest Center verifier superset to `@bananapus/nana-sdk-core/v6/operation-evidence` and `/v6`, with structural types and no new dependencies, server tokens, RPC or storage. Both service callers use this owner.
- Current/retired deployment sets match both original service catalogs across 42 contract/chain/service combinations. Original Signa suite 71/71 and Center suite 90/90 pass with deep old/new result comparison against the actual packed SDK. Direct SDK regressions cover 21 positive, spoofed/mismatched and strict pool-key cases.
- Core final suite: 123 files, 3,844 tests passed under Node 22.23.4 with loopback access. Core source and test type-check, ESM/CJS builds, React/connect builds, package/browser import budgets, protocol fixture verification, dead-code, formatting, wallet-boundary, review-react and generated-output gates pass. Initial sandbox suite was invalidated by loopback EPERM; final rerun is green. Initial import-time ABI parsing was corrected to static ABI literals and the module-load gate passes.
- Existing SDK dependency tree was cloned from sdk-keep after confirming zero lockfile package-entry differences; own source outputs were rebuilt. The incomplete cold install was stopped and its generated files removed.
- Candidate `/private/tmp/signa-only-sdk-pack/bananapus-nana-sdk-core-6.3.1.tgz`: SHA1 `bab8f2fb99b4b1a64a43cd27d082eb1a1c99e965`, 1,920,350 B packed, 25,043,455 B unpacked, 1,931 entries. Archive budgets increased only for the new module/eight artifacts; browser import limits unchanged.
- Status-only Changesets plan `/private/tmp/signa-sdk-release-plan.json`: core 6.4.0, react 68.0.0 by existing dependent-version policy, connect unchanged 0.6.1. No versioning or publication performed. Services verify with the local pack; registry pins await the separately authorized release.

- Final release checks: all-workspace source/test type-check passed (6/6 uncached Turbo tasks); full coverage passed with core 3,844, React 165 and connect 35 tests; examples passed 5/5; final aggregate build passed (3/3 uncached tasks). Node 22.23.4/npm 10.9.9, serial package execution, at most two Vitest workers and exact CI deployment artifact revisions. Dependency graph, production audit (zero vulnerabilities) and committed-schema GraphQL generation also passed.
- Coverage remains at the existing floors: core 96.25% lines/statements, 96.17% branches and 99.26% functions. The extracted verifier itself has 31.12% line and 64.28% branch coverage in its 21 owner tests; permanent Center/Signa semantic suites plus the exact differential checks provide broader extraction evidence. No thresholds were lowered.
- Final build comparison found identical runtime files and verifier declarations across the existing candidate's 1,931 entries. Four existing declaration files differ only in equivalent TypeScript union-member ordering; the integration candidate remains unchanged. Full packed-candidate consumer checks and the separately authorized SDK release remain pending.

## SDK build runtime Node 26.13.1 (2026-11-12)

## Plan refinement

- **Objective:** Upgrade the SDK's development, CI and release runtime to exact Node 26.13.1 with bundled npm 11.20.0, as requested; preserve published library versions, consumer compatibility and dependency resolutions.
- **System fit:** The private workspace owns build-tool pins, existing CI proves the unchanged SDK on the new runtime, and the normal reviewed PR path updates release tooling. Root owns the eventual merge; no changeset, package publication or service deployment is introduced.
- **Reuse and simplicity:** Reuse .nvmrc, packageManager, private workspace engines and existing workflow npm assertions. Update current contributor docs and lock-root engine metadata only; retain every library manifest, source file and dependency entry.
- **Evidence and unknowns:** Fresh main is 7fce09a6c765c516ff3a67369e2c567bbb3b09aa. The official temporary Node 26.13.1 binary reports npm 11.20.0. Existing published artifacts and consumer gates are already verified; compatibility of this SDK toolchain change must be demonstrated by normal CI, not inferred from the version number.
- **Verification:** Run the plan checker, inspect the bounded diff, assert all non-root lock entries and published package/source paths are unchanged, and run formatting checks. Require exact-head normal PR CI, including locked install, audit, protocol/generated boundaries, coverage, types, builds, examples and package budgets. Replan on failures or changed generated output; coordinate any heavy local diagnosis with root.
- **Resource budget:** One isolated current-main worktree and one focused PR. Prefer required remote CI over competing local full builds. Do not repeat seven consumer gates for unchanged SDK source/dependencies unless new evidence warrants them; no dependency upgrades or speculative test infrastructure.

- [x] Update private workspace runtime pins and active contributor documentation.
- [ ] Verify unchanged dependency/library scope and required exact-head CI.
- [ ] Commit and open a reviewable PR for root, with final validation evidence.

### Local review

The diff changes eight files: private tooling pins, both workflow npm assertions, current contributor docs and this record. JSON comparison confirms every dependency resolution and non-root lock entry is unchanged; all published package manifests, source, generated bindings, tests and changesets are unchanged. Node 26.13.1 reports bundled npm 11.20.0. Formatting and whitespace checks pass after normalizing one extra blank line in this plan. Independent read-only review found no issues. Normal exact-head CI remains the release gate; no local install or heavy build was started.

## 2026-11-13: Trusted-site Safe API through Center

## Plan refinement

- **Objective:** Center keeps SAFE_API_KEY server-side and proxies Safe Transaction Service requests from its existing trusted sites; revnet and juicebox.money use the proxy, eliminating browser-key setup. Success includes authenticated upstream calls, exact response/status propagation and no key exposure.
- **System fit:** Existing Center /v1 origin policy and Store budgets govern the new narrow proxy; SDK owns Safe endpoint selection and retry behavior; both client roots opt into their existing Center environment. Signing, Safe hash verification and execution stay in existing owners. Deployment/key configuration are separate from tested local code; user supplies key via server environment.
- **Reuse and simplicity:** Reuse fixed Safe chain prefixes and existing origin/rate-limit/body/fetch patterns. Add a narrow SDK configuration point rather than app-local Safe transports or persisted localStorage mutations. No arbitrary target URLs, no new dependency, no server-side transaction signing.
- **Evidence and unknowns:** Current origin/main Center f6b033b and SDK641e385 are newer than dirty local checkouts; use isolated worktrees. Installed SDK requests directly and retries monthly429. Safe API docs confirm bearer auth and account quotas. Center trusts exact configured origins; origin checks are browser policy, not cryptographic caller authentication, so shared/per-client limits remain necessary.
- **Verification:** Proxy tests cover allowed/denied origins, endpoint/method/path validation, credential forwarding and non-disclosure, redirects, upstream errors, size/time limits and budgets. SDK tests cover opt-in routing, preserved default/custom routes and monthly-quota no-retry. Run relevant checks and both full client suites before any proposed push; no publishing or main pushes without approval.
- **Resource budget:** Delegate Center implementation and SDK implementation separately after this plan gate; parent integrates paired clients and reviews boundaries. Reuse dependencies only with matching lockfiles; serialize heavy gates. Replan on missing auth/hosting capability rather than broadening proxy access or exposing the key.

- [ ] Implement and test bounded Center Safe proxy.
- [x] Implement SDK opt-in routing and quota retry handling.
- [ ] Integrate revnet and juicebox.money together, verify with candidate SDK.
- [ ] Review changes and document exact deployment/key activation steps and outstanding authorization.

### SDK implementation and preliminary verification

- Added `configureSafeServiceProxy(baseUrl, { origin? })` to the safe-service export. Explicit proxy root is configured once per app; per-chain local overrides stay authoritative. Optional server Origin is exact and only forwarded within configured proxy root. Browser-local API key is sent only to direct Safe HTTPS API requests.
- Monthly-quota429 bodies are returned without transient retries; single-proposal reads expose existing bounded service detail. Execution observation/recovery behavior is unchanged.
- Node26.13.1, clean exact-lock dependency tree copied from node26131-sdk (identical lockfile and zero installed package-version mismatches). Failed sandbox npm download changed no manifests. Production+test typecheck passed; ESM/CJS build passed;125 focused Safe tests passed.
- Candidate: /tmp/sdk-safe-api-candidate/bananapus-nana-sdk-core-6.5.0.tgz SHA256 d3c8e74b7ce4a13f2ebd299a9f493f5ba85efcd285ac47a1ae7f379c1d68e90f. Parent handles paired consumer checks; no release/push performed.

### SDK final verification

- Complete core suite passed:123 files,3868 tests,134.19seconds on Node26.13.1, with local-network permission and `--maxWorkers=2`; no test deadlines changed. Log /tmp/sdk-safe-api-core-suite-final.log. This final run supersedes sandbox port failures and default-worker CLI/worker-update timeouts under host load.
- Final test-only TypeScript check passed after adding the public export allowlist and quota-message assertions. Production typecheck, ESM/CJS build,125 focused Safe tests, formatting and diff checks passed. Parent integration of SDK -> Center -> mocked Safe passed and both client routing suites passed before their full gates.
- API/source/candidate frozen. No push, publication, deployment or key configuration performed by this agent. Execution observers retain their existing pending/recovery polling policy; only per-request monthly retries were removed.
- Dependency layout: APFS-cloned `node_modules`, `packages/core/node_modules`, `packages/connect/node_modules`, `packages/react/node_modules` from clean `.worktrees/node26131-sdk`; relative workspace symlinks retained, lockfiles byte-identical, installed package versions checked against the lock (zero mismatches). No npm install changed consumer dependency versions.

## 2026-11-14: Combine Safe proxy with SDK main before release

## Plan refinement

- **Objective:** Merge current SDK main a6b690f into PR308, preserving both Safe proxy and Permit2/project-hook/router/cash-out helpers; deliver a tested combined candidate for root's authorized merge and automated release.
- **System fit:** Existing SDK export, formatting, type, build and package gates own acceptance; root coordinates all consumer checks and owns PR/version-PR merges and publishing. This agent only integrates, verifies and pushes the reviewed PR branch.
- **Reuse and simplicity:** Use an ordinary merge, preserve both changesets and existing helpers, resolve only actual conflicts, and format the existing journal instead of weakening the formatting gate.
- **Evidence and unknowns:** origin/main a6b690f adds PR307 helpers after prior candidate641e385; prior consumer evidence must be rerun against the combined artifact. PR308 failed only journal formatting according to root.
- **Verification:** Run root format:ratchet, focused affected tests, full core tests with2workers and unchanged deadlines, types, builds and relevant root gates. Repack core and report exact hash; root validates every required consumer before publishing.
- **Resource budget:** Reuse unchanged exact-lock dependency tree, return combined artifact promptly after build, and coordinate heavy tests with root to avoid concurrent host-load failures.

- [x] Merge current origin/main without rebase or force.
- [ ] Format journal, run gates and build combined candidate.
- [ ] Commit and push PR fixes; root owns merge and release.

### Combined candidate and CI preparation

- Merged a6b690f normally into the Safe proxy branch at85b2e33 after journal formatting fix9659b90. Both minor changesets and all PR307 helpers remain present. Lockfile and dependencies are unchanged.
- Combined ESM/CJS candidate: /tmp/sdk-safe-api-combined-candidate/bananapus-nana-sdk-core-6.5.0.tgz, SHA25691b1f6405530cf81760b28622f572f1b9ced87ea306577078c07cf388087eb41. Parent distributes this exact artifact for all required consumer checks.
- Root format:ratchet, deps:check, wallet:check, dead-code:check, pinned protocol parity and GraphQL generation checks passed. Focused combined regressions passed243 tests across9 files. Full local SDK suite was stopped for exclusive consumer test slots; exact-head cloud CI remains the complete release gate.
- Measured combined artifact1,938,367 B packed /25,165,777 B unpacked /1,939 entries. Relative to PR307, Safe routing adds4,475 B packed and22,847 B unpacked with no new files or dependencies. Updated only core packed/unpacked limits to1,945,000 /25,190,000, retaining6,633 /24,223 B of headroom for generated release notes. Browser import and entry-count limits are unchanged.
- Root type-check requires build-time pinned contract checkout paths, unlike the direct package compile. Set PROTOCOL_DEPLOYMENTS_DIR to deploy-all-main8ff50c2 and STICKY_DEPLOYMENTS_DIR to isolated sticky-sdk-safe-source fce29cc for local root gates.

## Plan refinement

- **Objective:** Keep the signing route behind the scenes when a user reviews a Juicebox transaction. Ask about intended outcomes only when they are still unclear.
- **System fit:** The SDK builds the pre-sign prompt used by Juicebox Money and Revnet Money. Keep exact signatures, calls, chain IDs and verified-contract checks available to the reviewer. Juicescan owns a separate pre-sign prompt.
- **Reuse and simplicity:** Refine the route-check and intent instructions in the existing prompt builder. Reuse the serialization tests and add a patch changeset for the consumer update.
- **Evidence and unknowns:** The current fixed-length quiz elicited a question about direct, Relayr or Safe signing during a project launch. The payload can establish execution facts, while only the user can confirm a missing goal or preference.
- **Verification:** Inspect representative prompts for a direct call, a signature with resulting calls, and a built review model. Verify their exact payload remains present and technical evidence gaps never become user routing questions.
- **Resource budget:** Limit the code change to pre-sign review copy, its existing tests and release note. After the source merge, verify the generated version PR, merge it, verify the public npm tarball, then update and merge the consuming webclients.

- [x] Revise the generated audit prompt and validate direct and authorization cases.

### Review

The 52 focused review, model, confirmation and contract-audit tests passed, together with core type-checking and changed-file formatting. The regression compares both exported prompt paths to their exact input payload. The release uses the normal Changesets workflow.

## Plan refinement

- **Objective:** Tell the user when a launch payment could not be checked and can be retried, while continuing to refuse unverified payments.
- **System fit:** The SDK's funding preflight runs after destination signatures, before the funding wallet call. Each site's saved-launch flow owns rechecking those signatures and the fee quote.
- **Reuse and simplicity:** Use the existing simulation revert classifier and preserve explicit insufficient-funds evidence. Keep unknown node errors in the non-enumerable cause.
- **Evidence and unknowns:** The Center gateway returns a generic message for many RPC codes. Neither the observed generic message nor the signature deadline identifies the upstream failure.
- **Verification:** Exercise Center's generic response, a connection failure, a contract revert and insufficient funds. Verify the funding wallet stays unopened and a later successful preflight allows payment.
- **Resource budget:** Change the one shared simulator and its two current test suites. Include both fixes in the pending patch release.

- [x] Correct simulation feedback and check the funding flow.

### Review

All 437 simulator and funding flow tests passed, including the real HTTP fixture. A generic RPC failure blocked the wallet, and a subsequent successful check opened it exactly once. Core type-checking passed.

CI on the combined patch passed tests, types, builds and all browser import ceilings. The resulting package measured 1,982,196 B packed and 25,420,945 B unpacked with its original 1,971 files. The core archive baseline includes this measured growth and the upcoming patch notes, following the existing release convention.

## Plan refinement

- **Objective:** A payment or shop purchase skips the optional protocol-fee token estimate and keeps the payment's own confirmation label.
- **System fit:** The optional check is selected by isFeePayingCall before the SDK asks for clients or installs watchers. The transaction review and wallet submission are separate.
- **Reuse and simplicity:** Remove pay from the advisory allowlist. Keep the remaining fee actions eligible, including when reviewed alongside a purchase.
- **Evidence and unknowns:** A generic pay with an unavailable estimate raised an unrelated fee warning on the payment review. Juicebox Money and Revnet use the SDK review hook; Juicescan owns a separate eligibility rule.
- **Verification:** Check that pay starts no advisory reads or subscription and mixed actions still check eligible calls. Run the fee tests, type-check and production artifact budgets.
- **Resource budget:** Scope production changes to one eligibility rule, adapt its existing test fixtures to a payout, and add a patch changeset. Use the normal SDK release sequence.

- [x] Exclude payments from the fee advisory and verify payment-only and mixed reviews.

### Review

All 60 fee-monitor and React review tests passed. Payment-only reviews start no advisory requests or block watcher and retain their own button. A mixed batch obtains advisory context for the payout and cash-out only.

## Plan refinement

- **Objective:** Identify price-based and explicitly configured V6 NFT voting units for all SDK clients, including explicit units equal to the original price.
- **System fit:** The tier read gives effective voting units. JB721TierConfig fixes custom units at uint32 and the tier's AddTier event records the choice. Clients supply a receipt for ambiguous tiers and keep ownership of all network reads and presentation.
- **Reuse and simplicity:** Extend the existing v6 NFT module and its public export. Decode the canonical generated AddTier ABI for the exact hook and tier only.
- **Evidence and unknowns:** The hook store returns price when the custom bit is clear. Equal values within uint32 need event evidence. Missing, malformed, wrong-emitter or contradictory evidence must not claim a mode.
- **Verification:** Cover both uint32 boundaries, inherited and explicit zero, explicit values coincident with price, invalid rows, and receipt filtering. Run the core tests, package type/build checks and source CI before merge.
- **Resource budget:** Two pure helpers, no RPC calls, no new dependencies. Hand off the exported signatures early and let the pending version PR publish the patch.

- [x] Implement the shared helpers and exercise the SDK NFT module.

### Review

The NFT suite passed all 49 tests, including the uint32 limit, ambiguous equality, explicit zero, conflicting input and unrelated receipt logs. The helper decoded `useVotingUnits=false` and returned price-based voting for Ethereum Juicebox SOS tier 1 from its public creation receipt.

Core type checks and both module builds passed. The package dry run on top of #331 measured 1,987,470 bytes packed, 25,427,921 bytes unpacked, and 1,971 entries. The archive baseline includes patch notes.

## Plan refinement

- **Objective:** Protect every prepared issuance token. Apply tolerance only to a buyback quote that contributes to the selected payment. Expose the minimum’s basis to webclients.
- **System fit:** `prepareUserPay` owns terminal preview, route proof and minimum. `prepareBestUserPay` selects or simulates that prepared route. Confirmations, audit copy and wallets consume the same minimum; the terminal enforces the beneficiary delta at execution. Keep failures retryable and contract submission unchanged.
- **Reuse and simplicity:** Use existing spec decoding, mint entitlement, slippage floor and settlement calculation. Preserve explicit hook protection. Avoid market detection by configured hook name, price guesses or route labels.
- **Evidence and unknowns:** Ethereum SOS pays 100 project tokens for 0.01 ETH with and without tier 1, while core 6.11.2 prepared 99. Its NFT hook forwards zero. Market swaps, no-op specs, failed reads and converted payments need distinct coverage.
- **Verification:** Verify 100 with/without NFT metadata; custom tolerance and zero issuance; strict buyback floors, mint components, no-op and malformed specs; router quote/simulation and fallback; existing errors, all core tests, build, checked source PR. Release owner coordinates merge/version/publish.
- **Resource budget:** Patch core and its current route tests, docs and changeset. Reuse fixtures and validate against the public pinned SOS block without signing or sending anything.

- [x] Implement protected issuance and buyback-only tolerance, verify locally and prepare the patch release source PR.

### Review

The new SDK returned a minimum of 100 GLAMSTERDAMNED with and without tier 1 for the same 0.01 ETH SOS payment at Ethereum block 26,601,424. Previously it returned 99 in both cases. All 183 targeted payment, route and failure tests passed, as did core type checks and the ESM build. The changeset requests a core patch.

All 4,033 core tests passed. The release dry run includes the generated 6.11.3 changelog and passes all public entry point and archive budgets with the repository’s pinned Node version. The core archive measures 25,434,877 bytes unpacked in both the source and release check. Only its unpacked ceiling changed.

## Plan refinement

- **Objective:** Let clients explain a proven 100% fungible cash-out tax for an ordinary wallet.
- **System fit:** SDK reads one block of canonical protocol state, clients display the outcome, and existing preview and write paths retain authority over quotes and transactions.
- **Reuse and simplicity:** Reuse the current ruleset reader and both existing deployer read ABIs. Keep one policy diagnostic. Extract the existing protected direct-sale candidate so a separate real market quote remains usable when treasury cash-outs are disabled.
- **Evidence and unknowns:** The canonical terminal store and controller share RULESETS. The official deployer can override the tax for bridges and through active downstream hooks. Unknown deployments or failed reads need an actual preview.
- **Verification:** Exercise no-hook, delegated hooks, bridge holder, unsupported terminal, missing evidence and same-block reads. Run core tests, type checks, builds and release CI.
- **Resource budget:** Query downstream state only for the current omnichain deployer at 100% tax. Use mocked fixtures and the normal patch release process.

- [x] Implement the two public readers and test their policy, quote and failure boundaries.
- [ ] Verify publication after the source and generated release pull requests merge.

### Review

The 218 affected core tests, core type checks and ESM/CJS builds passed. A one-wei pool quote retains a positive minimum. The package dry run measured 2,000,604 bytes packed and 25,454,087 bytes unpacked across 1,979 files.
