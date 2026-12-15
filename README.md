# Juice SDK v4

[![npm version](https://img.shields.io/npm/v/@bananapus/nana-sdk-core.svg)](https://www.npmjs.com/package/@bananapus/nana-sdk-core)
[![npm version](https://img.shields.io/npm/v/@bananapus/nana-sdk-react.svg)](https://www.npmjs.com/package/@bananapus/nana-sdk-react)

A JavaScript SDK for building applications on the [Juicebox protocol](https://docs.juicebox.money/) (V4, V5, and V6).

## JB Center

Use the framework-independent JB Center client to prepare and publish undeployed
project intents, include them in search, record verified deployments, and pin
project media. It also provides constrained read-only RPC access without exposing
an upstream provider credential:

```ts
import {
  createJBCenterClient,
  createJBCenterDeploymentCall,
  publishSignedIntent,
} from "@bananapus/nana-sdk-core/jbcenter";

const center = createJBCenterClient();

// Freeze the exact viem request the wallet, Safe, or Relayr will execute.
const deploymentCall = createJBCenterDeploymentCall({
  chainId: launchRequest.chainId,
  address: launchRequest.address,
  abi: launchRequest.abi,
  functionName: launchRequest.functionName,
  args: launchRequest.args,
});

// Prepares the intent, checks Center's envelope and message before the signer
// opens, and publishes what it checked.
const intent = await publishSignedIntent(
  center,
  {
    format: "juicebox.money/v1",
    deploymentVersion: "6",
    chainIds: [launchRequest.chainId],
    deploymentCalls: [deploymentCall],
    jb,
  },
  (message) => walletClient.signMessage({ account, message }),
  { publisher: account.address },
);

// No reconciler credential is needed. Center matches this transaction's
// direct or nested call trace to the publisher's signed deployment call.
await center.recordDeployment(intent.id, {
  chainId: launchRequest.chainId,
  projectId,
  transactionHash,
});

const chainId = await center.rpc<`0x${string}`>(1, {
  method: "eth_chainId",
});
```

### JB Center RPC

The chain-bound provider is structurally compatible with EIP-1193 consumers
such as viem. The request options viem passes, the read's `signal` among them,
go with every try:

```ts
import { custom, createPublicClient } from "viem";
import { mainnet } from "viem/chains";
import { createJBCenterRpcProvider } from "@bananapus/nana-sdk-core/jbcenter";

const publicClient = createPublicClient({
  chain: mainnet,
  transport: custom(createJBCenterRpcProvider(mainnet.id)),
});
```

JB Center load balances reads across nodes that import blocks at slightly
different times. A read pinned to a block one node has imported can land on a
node that has not, which answers JSON-RPC -32001 ("Requested resource not
found." in viem). The provider asks again after 250, 500, 1,000, 2,000 and
2,000 ms (`JBCENTER_BLOCK_LAG_RETRY_DELAYS_MS`; `blockLagRetryDelaysMs` sets
other waits, and `[]` none). Waiting is the only correct answer: reading
`latest` instead would read state older than the block the read pins. Nothing
else is retried, because -32001 is the one answer that changes by itself once
the node catches up: a revert, bad params or a refusal comes back the same, and
a 429 must wait out Center's minute. A wait between tries ends at once when the
read's signal aborts, and a read whose signal has aborted sends nothing. `rpc`
is always one request.

Center counts each origin's requests, every chain's together and refused ones
included: 600 a minute for an allowlisted first-party origin, 120 for any other.
Past that it refuses the rest of the minute with a 429 whose Retry-After says
how long is left. To keep a page within it, create one limiter when the page
loads and give it to every chain's provider:

```ts
import { custom, http } from "viem";
import {
  createJBCenterLimiter,
  createJBCenterRpcProvider,
} from "@bananapus/nana-sdk-core/jbcenter";

// Once per page: at module level in the browser.
const centerLimiter = createJBCenterLimiter({ slots: 2 });

const transport = custom(
  createJBCenterRpcProvider(chainId, { limiter: centerLimiter }),
  { retryCount: 1 },
);

// A transport to Center that does not go through the provider.
const overHttp = centerLimiter.transport(http(rpcUrl));
```

A limiter keeps at most `slots` requests in flight, every chain's together, and
starts them in the order they were made; `slots` has no default. Slots bound
how many requests are in flight, not how many go out a minute: two in flight
send up to 343 a minute at a 0.35 s round trip, under 600 but over 120. Each
try takes its own slot, so a read waiting out a node behind the head holds
none. After a 429 that says how long to wait, nothing starts until that has
passed, a minute at most (`JBCENTER_MAX_RATE_LIMIT_PAUSE_MS`). A request whose
signal aborts while it waits leaves the line unsent; one under way answers to
its own signal and frees its slot when it ends. Without a limiter, requests go
as they are made.

Give the limiter to the provider or wrap one transport with it, once. A
transport that already sends through the limiter, one built on a provider that
has it or one it wraps already, fails each request at once with a TypeError
and sends nothing. A request that asks its own limiter for another after an
await cannot be seen, and would wait on the slot it holds, so a request never
does.

`errorChain`, `isRateLimited` and `retryAfterOf` read a refusal through the
errors viem wraps around it: the chain of causes, whether any link is a 429,
and how many seconds it asked to wait, from the SDK's `retryAfter` or the
Retry-After header on viem's HTTP error.

### Project intents

A published intent (`publishSignedIntent`, above) is firm: JB Center exposes no edit
or withdraw endpoint, so the signed envelope is final the moment it publishes.

Every chain in an intent is launched by exactly one sender - JB Center's
sponsor - so the tokens, suckers and 721 hooks a deployer scopes to its caller
land on the same addresses across chains. Who pays for the gas is a separate
question. `ensureDeployed` runs one intent's chains and picks the payer per
chain: JB Center pays for the chains it sponsors, and `relayPaid` sends the
forward request Center signed for the chains it does not, from the visitor's
own wallet, with Center's sponsor still the sender the launch sees. Apps never
call `requestDeploy` or `requestRelay` directly; `ensureDeployed` does.

```ts
import { ensureDeployed } from "@bananapus/nana-sdk-core/jbcenter";

const projectIdByChainId = await ensureDeployed({
  client: center,
  intent,
  // Only these chains this time; the rest stay undeployed for a later run.
  chainIds: [8453, 1],
  // Sends the chains JB Center does not sponsor. The setup calls go first,
  // from the same wallet, then the forwarder call with its value and gas.
  relayPaid: async (request) => {
    for (const call of request.setup) await sendFromWallet(call);
    const transactionHash = await sendFromWallet(request);
    return { chainId: request.chainId, ...(await readLaunch(transactionHash)) };
  },
  onStep: (step) => console.log(step.chainId, step.status),
});
```

`sponsorableChains` and `unsponsoredChains` split a chain list the way this run
does, so a UI can label each chain "free" or price it from the relay request's
`gas` and `value` before anyone commits. Two visitors who ask for the same
chain get the same forwarder nonce: the second transaction reverts, and the
answer is to run `ensureDeployed` again for that chain.

`selfPaid` is the other sender, and it is a different bargain: it runs the
app's own launch pipeline, which makes the app's wallet the sender. A deployer
that scopes its token and sucker salt to the sender then produces different
addresses on that chain, breaking cross-chain pairing, so reach for `relayPaid`
whenever Center can sign the chain and keep `selfPaid` for launches that do not
pair.

```ts
const projectIdByChainId = await ensureDeployed({
  client: center,
  intent,
  // Runs the app's own launch pipeline for every chain in the run, then
  // reports each result back to Center.
  selfPaid: (calls) =>
    Promise.all(calls.map((call) => runOwnLaunchPipeline(call))),
});
```

`relayPaid` and `selfPaid` are never both given: one run, one payer per chain.

Finishing another wallet's partially self-paid intent produces different
sucker, ERC-20, and 721-hook addresses and breaks cross-chain linking, so only
the wallet that sent the first chain should resume a self-paid intent. A
relay-paid chain carries no such rule: whoever sends it, the forwarder reports
Center's sponsor, so anyone can finish the remaining chains of an intent whose
deployments were all sent through Center. Each recorded deployment says which
it was in `forwarded`, and `ensureDeployed` reads it to pick the run's sender.

Render an intent's frozen calldata without re-decoding it yourself:

```ts
import { decodeDeploymentCall } from "@bananapus/nana-sdk-core/jbcenter";

const launch = decodeDeploymentCall(deploymentCall);
if (launch.flavor === "revnet") {
  // launch.stages, launch.description, launch.accountingContexts
}
```

A chain in an intent can carry more than one call. The last call for a chain is
its launch; every call before it is a setup call that creates a Safe through
the canonical Safe 1.4.1 proxy factory, so a project can be owned by a multisig
that does not exist yet — Safe addresses depend only on the factory, singleton,
initializer and salt nonce, so the creation and the launch can land in either
order. A chain carries at most four calls. `intentCalls` applies that rule once,
for every chain:

```ts
import { intentCalls } from "@bananapus/nana-sdk-core/jbcenter";

for (const [chainId, { setup, launch }] of intentCalls(intent)) {
  for (const call of setup) {
    if (call.decoded.flavor === "safe-create") {
      // call.decoded.address, .owners, .threshold, .saltNonce
    }
  }
  // launch.decoded is whatever the chain's last call decodes to, usually a launch.
}
```

A setup call reads back as `safe-create` only when it is a canonical
`createProxyWithNonce` to the canonical factory for the canonical singleton and
fallback handler, with 1 to 20 unique nonzero owners, a threshold inside the
owner count, and no setup hook or payment. Anything else makes the whole
envelope unreadable, so a client never renders a setup call it cannot name.
`ensureDeployed`'s `selfPaid` callback receives every remaining call, setup
calls included, in the order the intent carries them.

List views merge deployed projects and undeployed intents by creation time
with `mergeSearch`:

```ts
import { mergeSearch } from "@bananapus/nana-sdk-core/jbcenter";

const rows = mergeSearch(deployedProjectRows, searchPage.items);
```

An undeployed intent in a merged list routes to `/intent/<id>` (`intentPath`).
Once `isFullyDeployed` reports every chain deployed, redirect that route to
the project's own page instead of continuing to render the intent view.

A publisher signs JB Center's prepared message, not its own - so
`publishSignedIntent` (above) checks it first, with the app's own signer
passed in; this package never reaches a wallet.

It refuses with a `JBCenterIntentMismatchError` before calling the signer when
JB Center's prepared envelope carries different values than the intent built
locally (`reason: "envelope"` - key order, chain order, and the casing of
addresses and calldata are JB Center's to choose, the values are not), or when
the prepared message is not Center's signing message for that content hash
(`reason: "message"`). What it checked is what it publishes, so an intent the
caller keeps writing to while the signer is open cannot change under it. A
client whose Center asks for another message passes that template as
`expectMessage`.

Search Center's undeployed intents by `owner` - the intent's `jb.owner` - or
by `publisher`, the address that signed it; both are matched without regard to
checksum casing:

```ts
const mine = await center.searchIntents({ owner: account.address });
```

When JB Center declines to sponsor a deploy, show its refusal in fixed
wording rather than a provider's text:

```ts
import { describeCenterRefusal } from "@bananapus/nana-sdk-core/jbcenter";

const refusal = describeCenterRefusal(error);
if (refusal) showNotice(refusal.message);
else throw error;
```

The module's helpers, in full:

| Helper                               | What it does                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `createJBCenterClient`               | Builds the `JBCenterClient` every helper below takes.                                                 |
| `createJBCenterRpcProvider`          | A chain-bound EIP-1193 provider over JB Center's read-only RPC that waits out a node behind the head. |
| `createJBCenterLimiter`              | One page's slots for JB Center's rate limit, shared by every chain's provider.                        |
| `errorChain`                         | An error and what it wraps, outermost first.                                                          |
| `isRateLimited`                      | Whether an error, or anything it wraps, is a 429.                                                     |
| `retryAfterOf`                       | How many seconds a refusal asked to wait.                                                             |
| `createJBCenterDeploymentCall`       | Freezes a typed viem request into the `{ chainId, to, data }` call an intent signs.                   |
| `publishSignedIntent`                | Prepares, checks JB Center's envelope and message, signs with the caller's signer, publishes.         |
| `JBCenterIntentMismatchError`        | Thrown by `publishSignedIntent` before signing; `reason` is `"envelope"` or `"message"`.              |
| `decodeDeploymentCall`               | Reads a frozen call back as a project, 721, omnichain, or revnet launch, or a Safe creation.          |
| `intentCalls`                        | An intent's calls per chain, decoded: the setup calls before it, then the launch.                     |
| `mergeSearch`                        | Interleaves undeployed intent rows into a list of deployed project rows by creation time.             |
| `intentRow`                          | Turns one search item into the row `mergeSearch` merges.                                              |
| `intentPath`                         | The `/intent/<id>` route for an undeployed intent.                                                    |
| `deployedChains`                     | The chain ids an intent has landed on.                                                                |
| `isFullyDeployed`                    | Whether every chain in the intent has landed.                                                         |
| `isSponsorable`                      | Whether JB Center's sponsor covers every chain in the list.                                           |
| `sponsorableChains`                  | The chains in a list JB Center's sponsor covers, in the order given.                                  |
| `unsponsoredChains`                  | The chains in a list JB Center's sponsor does not cover.                                              |
| `ensureDeployed`                     | The pre-step before an intent's first on-chain write: one sender per intent, polled to completion.    |
| `EnsureDeployedError`                | Thrown by `ensureDeployed` when a chain cannot be finished; carries the `chainId`.                    |
| `describeCenterRefusal`              | The fixed sentence for a sponsorship refusal, or `null` when the failure is something else.           |
| `JBCenterRequestError`               | A non-2xx answer from JB Center; carries `status`, `code`, `requestId`, `retryAfter`.                 |
| `JBCenterTimeoutError`               | A request that passed its `timeoutMs`.                                                                |
| `JBCenterRpcError`                   | A JSON-RPC error from the read-only RPC; carries `code` and `data`.                                   |
| `JBCENTER_SPONSORED_CHAIN_IDS`       | The chain ids JB Center's sponsor covers.                                                             |
| `JBCenterClient`                     | The client class `createJBCenterClient` returns.                                                      |
| `JBCENTER_DEFAULT_URL`               | The JB Center origin a client uses when none is given.                                                |
| `JBCENTER_REQUEST_TIMEOUT_MS`        | The default per-request timeout.                                                                      |
| `JBCENTER_DEPLOYMENT_TIMEOUT_MS`     | The timeout a sponsored deploy request is given.                                                      |
| `JBCENTER_PIN_TIMEOUT_MS`            | The timeout a media pin is given.                                                                     |
| `MAX_JBCENTER_RESPONSE_BYTES`        | The largest response body a client reads.                                                             |
| `JBCENTER_RPC_METHODS`               | The JSON-RPC methods JB Center's read-only RPC accepts.                                               |
| `JBCENTER_BLOCK_LAG_RETRY_DELAYS_MS` | The waits before a read a node behind the head could not answer is asked again.                       |
| `JBCENTER_MAX_RATE_LIMIT_PAUSE_MS`   | The longest a 429 pauses a limiter.                                                                   |

## Inline Safe creation

`@bananapus/nana-sdk-core/safe` prepares ordinary Safe 1.4.1 multisigs without
React, a wallet, a relayer, or a hosted account service. Apps supply the owner
addresses and approval threshold, and assign the resulting address to their own
project Owner, Operator, or other role:

```ts
import {
  bundleSafeLaunch,
  checkSafeDeployments,
  resolveSafeAddress,
  verifySafeDeployments,
  verifySafeLaunchSimulation,
  type SafeCall,
} from "@bananapus/nana-sdk-core/safe";

// Persist the nonce and returned plan with the draft so retries use the same Safe.
// publicClients contains a read client for every destination chain.
const owner = await resolveSafeAddress(
  { kind: "create", owners: signerAddresses, threshold: 2, saltNonce },
  publicClients,
);
const plans = owner.plan ? [owner.plan] : [];

// Alternatively, accept an existing address without deploying a new Safe:
const operator = await resolveSafeAddress(
  { kind: "existing", address: existingOperatorAddress },
  [],
);

// Build an app-specific launch using owner.address and operator.address.
// Only bundle calls whose authorization tolerates Multicall3 as msg.sender.
const launchCall: SafeCall = buildAuthenticatedLaunchCall({
  owner: owner.address,
  operator: operator.address,
});
await checkSafeDeployments(publicClient, plans);
const batch = bundleSafeLaunch(launchCall, plans);
const simulation = await publicClient.call({ ...batch, account });
await verifySafeLaunchSimulation(publicClient, plans, simulation.data);

// The app signs/submits `batch`, then waits for a successful receipt.
await verifySafeDeployments(publicClient, plans, {
  blockNumber: receipt.blockNumber,
});
```

Each new configuration accepts 1–50 unique signer addresses and a threshold from
1 through the signer count. `saltNonce` is a 32-byte hex value. Resolution verifies
the canonical Safe factory, singleton, and fallback handler runtimes on every
supplied chain. Safe initialization adds no modules, guards, setup hooks, or
payments. Existing-address resolution normalizes the address; it does not certify
that the supplied address is a Safe.

The same Safe address across chains requires the same ordered signers,
threshold, nonce, initializer, factory, and proxy creation bytecode. Create-mode
resolution rejects differing creation bytecode across the supplied clients. Keep
the plan stable when resuming a launch. Preflight and receipt verification check
the deployed Safe runtime and owner policy; verification errors must prevent an
app from reporting success.

`SAFE_PROXY_CREATION_CODE` pins those proxy creation bytes, so an address can be
predicted from a signed call with no chain read; anything about to be deployed
still reads the factory on each chain.

`bundleSafeLaunch` uses Multicall3 `CALL`, so the launch contract sees Multicall3
as `msg.sender`. Use a sender-independent launch or a forwarded call that already
authenticates its signer. `buildSafeDeploymentTx(chainId, plans)` prepares a
separate deployment transaction when the launch must preserve its original
caller. Deployment calls tolerate retries, so a successful outer simulation
alone is insufficient: verify its inner results and the deployed Safes as shown
above.

Compose and submit one batch per destination chain. A Relayr integration may
fund several chains with one payment, but chains confirm independently; these
batches do not provide atomic execution across chains. The client owns signing,
funding, progress, and recovery.

## Safe authority, queue and distribution checks

The checks web clients run around a project's Safe and its distributions. None
of them signs or sends; every service and RPC answer is read as untrusted.

`@bananapus/nana-sdk-core/safe` reads who controls an address and reproduces a
Safe on another chain:

- `readAuthorityIdentity(client, address, { blockNumber })` is `eoa`,
  `delegated-eoa` (an exact EIP-7702 designator, never a Safe), `contract`, or
  a `safe` with its live policy: a recognized proxy runtime whose slot zero
  names a recognized singleton (`RECOGNIZED_SAFE_RELEASES`), its owners,
  threshold, modules, guard and fallback handler. Every call into the proxy is
  a raw, gas- and return-bounded `eth_call`, made only after slot zero is
  known. An RPC failure is `null`, never an EOA or a Safe.
- `authorityIdentitiesMatch`, `readMatchingAuthorityIdentities` and
  `readCrossChainHandleAuthority` compare an authority across chains: the same
  EOA, or plain Safes (EOA owners, no modules, no guard) with the same policy
  and code. Safe's Ethereum and SafeL2 singletons count as one release.
- `readBoundedSafeNonce` and `readBoundedSafeApprovedHash` read one word each.
- `validateSafeCreationForCurrentPolicy`, `buildSafeProxyFactoryCall` and
  `prepareSafeSameAddressDeployment` reproduce a Safe at its address on
  another chain only when its creation replays today's plain policy, the
  destination address is free, the factory, singleton, owners and fallback
  handler check out there, and a raw simulation returns the Safe's address.
- `packMultiSend`, `encodeMultiSend`, `decodeMultiSend` and `multiSendCallsOf`
  handle MultiSendCallOnly batches of plain calls. Batches are built for
  `MULTI_SEND_CALL_ONLY` (1.3.0). `multiSendCallsOf` reads a batch sent through
  any of `MULTI_SEND_CALL_ONLY_DEPLOYMENTS` (1.3.0 canonical and EIP-155, and
  1.4.1, which Safe{Wallet} uses for a 1.4.1 Safe).

`@bananapus/nana-sdk-core/safe-service` handles Safe transactions and Safe's
transaction service:

Applications can opt into a trusted server proxy at startup with
`configureSafeServiceProxy("https://juicebox.center/v1/safe")`. The SDK appends
the chain prefix and service path. The proxy keeps its API key server-side;
browser-local `jb-safe-api-key` credentials are sent only to Safe's own HTTPS
API, never to the proxy or a custom host. Configuration is module-wide: set it
once for the application, not per user or server request. `null` restores direct
Safe API access, and explicit `jb-safe-tx-base` per-chain overrides take
precedence. Monthly quota refusals are returned without transient-rate-limit
retries; existing proposal observation and recovery behavior is unchanged.
Server callers can pass `{ origin: "https://revnet.money" }` as the second
argument for the proxy's trusted-site policy. The origin must be exact and is
sent only to that proxy root, never to direct Safe requests or other overrides.
Browser callers omit it because the browser supplies its own Origin header.

```ts
import {
  canonicalSafeTxHash,
  listPendingSafeTransactions,
  safeExecutionResult,
} from "@bananapus/nana-sdk-core/safe-service";

// Every row belongs to `safe` and hashes to its advertised safeTxHash.
const queue = await listPendingSafeTransactions(chainId, safe, onchainNonce);

// After an execution: success, failed (ExecutionFailure: the nonce is spent),
// reverted (nothing ran) or unproven, from Safe 1.3 or 1.4 events.
const result = safeExecutionResult(receipt, safe, safeTxHash);
```

It also has `SAFE_TX_TYPES`, `safeTransactionMessage`, `safeTransactionHash`,
`requireSafeExecutionSuccess`, `usableSafeConfirmations`,
`safeExecutionSignatures`, `safeExecutionArgs`, `safeProposalFor`,
`safeBatchProposalFor`, `safeTransactionMatchesCall`, `nextProposalNonce`,
`onchainApprovalStep`, `findPendingSafeTransaction`, `readSafeTransaction`,
`proposeSafeTransaction`, `submitSafeConfirmation`, `fetchSafesOwnedBy`,
`fetchSafeCreation` and `safeTransactionUrl`. Service calls accept a `fetch`
of the app's own and a `signal`, and send the optional `jb-safe-api-key` from
local storage. A 429 is retried up to three times after the wait its
Retry-After asks for (delay-seconds or an HTTP-date) when that is 10 seconds or
less (`SAFE_SERVICE_MAX_RETRY_WAIT_MS`), or after 1, 2 and 3 seconds without
one, and the `signal` ends the wait. A 429 that asks for longer, or whose
Retry-After cannot be read, is handed back at once. `retryRateLimited: false`
hands back the first 429 instead, for a server render that must not wait.

`@bananapus/nana-sdk-core/v6` proves a distribution from its receipt:
`verifyPayoutReceipt` and `verifyReservedDistributionReceipt` require every
reviewed split's exact share, the reviewed ruleset, sender, owner and amounts,
no recipient failure, and, for reserved tokens, burns of only the shares sent
to `0x…dEaD`. Reserved tokens accrue until the distribution runs, so a reserved
receipt may distribute more than was reviewed, never fewer: each share is
checked against the count it distributed, which
`verifyReservedDistributionReceipt` returns. A refusal means: keep the
transaction, and do not distribute the same amounts again.

## Relayr sessions whose bundle won't run as signed

A Relayr session signs one ERC-2771 forward request per call; several on one
chain take consecutive forwarder nonces and run in order. When its
bundle won't run as signed (an unpaid quote released, a payment or a bundle
that reverted, a nonce that moved), `@bananapus/nana-sdk-core/review/relayr`
decides from the chain what the session may do next. These are Juicebox
Money's rules (rulings R104, R114 and R117), framework-free: plain data in,
verdicts out, no storage and no UI copy.

The forwarder is OpenZeppelin's ERC2771Forwarder: a request runs only at its
signer's current nonce and while its deadline is at least the block's
timestamp, and an execute that reverts leaves the nonce unused. Each request
is classified at a canonical finalized block on its chain: dead once the
forwarder's nonce for its signer moved past the saved one (it may have run),
or once its deadline is strictly earlier than that block's timestamp.
Anything that can't be read (an RPC error, a node without the finalized tag,
a block no longer canonical) counts as live.

```ts
import {
  relayrRequestStates,
  relayrRequestsDead,
  relayrRequestsVerdict,
  relayrSessionOutcome,
  relayrSignedRequests,
} from "@bananapus/nana-sdk-core/review/relayr";

// clientFor(chainId) is a PublicClient for that chain.
const requests = relayrSignedRequests(session.publishedEntries, session.nonces);
if (requests) {
  const verdict = relayrRequestsVerdict(
    await relayrRequestStates(clientFor, requests),
  );
  const outcome = await relayrSessionOutcome(verdict, {
    nonces: session.nonces,
    recheck: () => reverifyTheAction(), // omit where it can't run
  });
}

// Ruling R117: another action may sign on these chains once this is true.
const released = await relayrRequestsDead(clientFor, requests);
```

`relayrSessionOutcome` returns one `kind`:

- `hold`: a request can still run and one may already have run. No new
  signature, no new quote and no Discard until `until`.
- `refresh`: a request can still run and none moved. The session may quote or
  pay its saved requests again while they still verify and the action's
  recheck passes, or sign each again at its saved nonce (`nonces`, null when it
  saved none). The forwarder runs one request per nonce, so an old request and
  its refresh never both run. A signature at any other nonce waits until every
  request is dead.
- `re-sign`: every request is dead and unused and the recheck passed. Sign the
  calls again at `nonces`.
- `discard`, with a `reason`: every request is dead. `ran` when a nonce moved
  or the session saved no nonces (one may have run), `changed` when none ran
  and the recheck refuses (its refusal is `error`), and `expired` when none ran
  and no recheck was given, as in an account view, whose action still signs
  them again. Discard ends only the session, never the action's draft.
- `reorg-hold`: every request is dead and none moved, but a finalized nonce is
  below a saved one, as after a reorg drops an earlier forwarded transaction.
  It holds until the nonce catches up. It is also the outcome when `nonces` is
  omitted or empty, or there were no requests: such a session is neither
  discarded nor signed again.
- `unchecked`: the recheck failed because the node could not answer. Its
  cause chain (its first eight errors) holds a transport failure (HTTP, timeout
  or WebSocket) or a JSON-RPC failure (such as -32001, -32005 or -32603), and
  no revert data. That includes a bare revert with no data, transient or not,
  and an app error that wraps such a failure as its `cause`. Nothing is
  decided. Revert data on any code is the chain answering and reads as
  `changed`: Nethermind's `Reverted 0x…`, or hex of at least a 4-byte selector
  in an error's `data`, in a nested `data.data` or in viem's revert `raw`. So
  does an app's own refusal with no such failure in its cause chain.

`nonces` must be the saved nonces of exactly the requests that were
classified, in the same order, since `refresh` and `re-sign` hand them back to
sign at. The recheck resolves when the action's calls still apply and throws
when they don't, and runs only once every request is dead and unused. An
outcome's `error` is never enumerable, so no JSON or log of it shows an RPC
URL's key. A deadline or nonce that can't be read (anything but a safe
integer, decimal or 0x-hex digits, or a bigint) leaves its request live. A
session reserves its signers' forwarder nonces on its chains exactly while one
of its requests is live, never by a device clock or a quote's expiry: requests
that can't be classified never count as dead. `isRelayrDiscardReason` reads a
stored reason back. `relayrDeadlinePassed(client, deadline)` says whether a
canonical finalized block is past a deadline, such as a quote's payment
deadline, and `atCanonicalFinalizedBlock(client, read)` runs any read at that
block.

What each app replaces:

- Juicebox Money: its copies in `src/lib/relayr.ts` (`relayrRequestStates`,
  `relayrRequestsVerdict`, `relayrRequestsDead`, `relayrDeadlinePassed`,
  `atCanonicalFinalizedBlock`, `finalizedForwarderNonce`, `deadSessionNonces`
  and its recheck failure check, `RelayrDiscardReason` and its guard) and
  `savedForwardRequests` in `src/lib/forwarder-authorization.ts`. Its copy
  (`relayrHeldMessage`, `relayrDiscardLine`) now comes from `/review`
  ([Held and released copy](#held-and-released-copy)); its storage stays in
  the app.
- revnet.money: `useReviewedRelayr`'s release of an unpaid quote by the device
  clock (`relayrAuthorizationExpiresAt`) and its signing at the live nonce
  after one. A session holds while one of its requests is live, signs again
  only at its saved nonces, and reserves the forwarder nonce until every
  request is dead.
- Homerun: `fund-launch-relayr`'s inline finalized-block reads
  (`unusedSignaturesExpired`, `originalPaymentExpired` and the expiry check in
  its reconcile). A launch whose nonce moved can never be cancelled there; with
  these rules it ends with the `ran` Discard.

### Request deadlines

Signed requests stay executable for 2 hours by default
(`RELAYR_FORWARDER_DEADLINE_SECONDS`), not 47: a session reserves its
signers' nonces while one of its requests is live (R114 (g), R117), so an
action held behind an abandoned session waits at most 2 hours. `relayrForwarderDeadline({ seconds,
nowSeconds })` is the deadline to sign with; it accepts 1 to 47 hours (Relayr
refuses 48 or more).

A quote's payment window is about 10 minutes, and Relayr needs time to run a
paid bundle before its requests expire. `bindRelayrQuote` records the
earliest request deadline as `requestsDeadline`, and `relayrPaymentDetails`
and `relayrPaymentOptions` refuse an option unless its payment deadline is at
least `RELAYR_REQUEST_RUN_MARGIN_SECONDS` (30 minutes) before it. A quote
saved without `requestsDeadline` is read from its `expectedTransactions`, and
one whose forwarded requests can't be read offers no option. An app that
refreshes signatures before quoting refreshes them once less than the payment
window plus that margin is left, or quotes come back with no payable option.

### Quotes whose payment reverted

When a session's payment reverts onchain, `revertedRelayrQuote` reads the
quote's bundle once, never from a cache, and says what the quote allows (ruling
R104):

- `funded`: Relayr reports a payment, or a call running or run. Another
  payment funded it, so the app proves its destinations and never pays again.
- `payable`: the quote of its latest payment is still open, so the app pays it
  again with exactly the option it used (`relayrRetryOption`), once
  `requireRelayrPaymentRetry` clears it.
- `released`: nothing can fund it any more. Every payment it sent is proven
  canonically reverted (a payment sent through a wallet contract, such as a
  Safe, counts once its own receipt reverted in a canonical block), every
  deadline of those payments and of the quote's options passed at a canonical
  finalized block, and one more read finds the bundle unpaid with every call
  pending. The app then quotes its calls again. The Safe Relayr controller
  releases such a session the same way, `single-session` journals included.

Anything else throws, and the quote holds.

```ts
import {
  relayrPaymentAttemptOutcome,
  relayrRetryOption,
  requireRelayrRetry,
  revertedRelayrQuote,
} from "@bananapus/nana-sdk-core/review/relayr";

// clientFor(chainId) is a PublicClient for that chain.
const { state, records } = await revertedRelayrQuote(clientFor, {
  bundleUuid,
  payments, // every payment sent for the quote, as sentRelayrPayment recorded it
  options, // the quote's payment options
  destinationChainIds,
  account,
});
if (state === "payable") payment = relayrRetryOption(payments, options);

// Right before paying it again: the SDK's retry rule for each option paid.
await requireRelayrRetry(clientFor, { payments, from: account, bundleUuid });

// After a failed payment attempt: "reverted", "unpaid", or null to keep the journal.
const outcome = relayrPaymentAttemptOutcome(error, { sending, paid });
```

After awaited intent persistence, wallet adapters must repeat their live
account, chain, connector, view-as and quote checks synchronously before the
wallet call. Wrap only that guard's refusal in `RelayrPaymentNotSentError`
from `/review/relayr`:

```ts
await onSending();
try {
  assertCurrentWalletAndPayment(); // synchronous; no wallet invocation
} catch (cause) {
  throw new RelayrPaymentNotSentError(cause);
}
let hash;
try {
  hash = await wallet.sendTransaction(request);
} catch (error) {
  throw relayrWalletPaymentError(error);
}
```

The outcome classifier treats this instance like a definite wallet rejection
and preserves prior-payment retry rules. The Safe controller restores its
previous status only while the known payment history is unchanged. Never
wrap persistence failures or wallet calls in this error: they may conceal a
submission. Error names, serialized objects and nested causes do not prove
that nothing was sent. In the actual wallet-call catch, use
`relayrWalletPaymentError` before classifying or rethrowing the result. It
removes the pre-wallet authority from an incorrectly returned typed refusal,
keeping its diagnostics privately outside the rejection cause chain; every
ordinary wallet error, including a definite rejection, is returned unchanged.

`sentRelayrPayment` records a payment as it was mined, and
`relayrSentPaymentsSnapshot` reads a saved list back strictly, at most
`MAX_RELAYR_SENT_PAYMENTS`. `RELAYR_UUID_RE` is a Relayr ID in lower case.
`relayrPaidQuoteOpen` says whether the latest payment's quote can still be paid
at `nowMs`, and `relayrQuotedOptions` lists the options a session keeps, whose
deadlines a release waits out. `requireRelayrRetry` groups the payments sent
for a quote by the option each used and clears the quote for one more payment
only when `requireRelayrPaymentRetry` clears every group.
`proveSavedRelayrPayment` proves a resumed session's latest payment: true once
it succeeded, false while that can't be proven, and on a canonical revert it
runs its `onReverted` and throws. jbm's `relayrQuoteReleased` is not here: it
reads the device clock, and only an account view's line still calls it.

What each app replaces:

- Juicebox Money (27c40e98):
  - `src/lib/relayr-payments.ts`, the whole file: `RELAYR_UUID_RE` (:5),
    `RelayrSentPayment` (:12), `sentRelayrPayment` (:18), `MAX_RELAYR_SENT_PAYMENTS`
    (:38) and `relayrSentPaymentsSnapshot` (:41).
  - `src/lib/relayr.ts`: `requireRelayrRetry` (:1030), `relayrRetryOption`
    (:1050), `proveSavedRelayrPayment` (:1070),
    `relayrPaymentAttemptOutcome` (:1094), `readRelayrBundleIfNamed` (:1287,
    over its `readRelayrBundle`, :1272), `relayrRecordPending` (:1297),
    `relayrBundleFunded` (:1303), `relayrPaidQuoteOpen` (:1392),
    `relayrQuotedOptions` (:1402), `relayrQuoteUnfundable` (:1421) and
    `revertedRelayrQuote` (:1463).
  - Its `readRelayrBundle` stays for `relayrPoll`, which counts Relayr's 404s.
- revnet.money (branch `fix/relayr-session-rules`, 3c29869c),
  `src/hooks/useReviewedRelayr.ts`: `quotedOptions` (:303), `deadlinesPassed`
  (:326), `relayrBundleFunded` (:669), `quoteUnfundable` (:689),
  `revertedRelayrQuote` (:736), `sentPayments` (:939, read into
  `RelayrSentPayment`), `requirePaymentRetry` (:951) and, at 3c29869c, the
  declined payment's `catch` in its send (:1968-1999), whose retry rule is
  :1981-1992. Its `provePayment` (:1197) is the nearest to
  `proveSavedRelayrPayment`, but throws while the proof is unavailable, where
  jbm's resolves false.
- Homerun (branch `fix/relayr-session-rules`, 79672a2):
  - `src/lib/relayr-payments.ts`, a copy of jbm's.
  - `src/lib/relayr.ts`: `requireRelayrRetry` (:467), `readRelayrBundle`
    (:632), `readRelayrBundleIfNamed` (:647), `relayrRecordPending` (:657),
    `relayrBundleFunded` (:663), `relayrRetryOption` (:671),
    `proveSavedRelayrPayment` (:691), `relayrPaymentAttemptOutcome` (:715),
    `relayrPaidQuoteOpen` (:729), `relayrQuotedOptions` (:739),
    `relayrQuoteUnfundable` (:758) and `revertedRelayrQuote` (:800).

## Held writes

User experience comes first: an action is held only where a second run could
cost money the chain would not refuse, and nothing is held forever.

`createBrowserWriteRecovery` holds a wallet write with no confirmed result by
its exact call (account, chain, target, value and calldata). A changed amount
or quote is a different call and is not held; pass a `namespace` to hold a
whole action. Records saved under the old target-and-selector key still hold
their exact call.

```ts
import {
  createBrowserWriteRecovery,
  readReviewedWriteNonce,
  writeExitMessage,
  writeHeldMessage,
  WRITE_EXIT_LABEL,
} from "@bananapus/nana-sdk-core/review";

const journal = createBrowserWriteRecovery({ chainId, account, safe, call });
await journal.withLock(async () => {
  const evidence = await readReviewedWriteNonce(publicClient, account);
  journal.reserve(undefined, evidence); // before the wallet opens
  // ...send, then journal.submitted(hash) or journal.rejected()
});

// Later, for a held write:
const check = await journal.withLock(() =>
  journal.resolve(publicClient, {
    effect: async (chainId) => readTheEffect(chainId),
  }),
);
// The user's exit: show writeHeldMessage("payment") and
// writeExitMessage(record.call, "payment") with a WRITE_EXIT_LABEL button, then
const record = journal.read()!;
journal.abandon(record, { checkedWallet: true }); // needs no lock
```

`resolve` (and the pure `checkReviewedWrite`) reads only the record's chain:
the client's `getChainId()` must match before any proof, the app's `effect`
read included, which receives the saved chain ID. Nothing in it releases a
write; it finds what to track:

- The saved hash's own transaction, while the node knows it, is the write:
  `sent` once mined (its receipt decides, wallet wrappers included), `pending`
  in the mempool. `resolve` saves the nonce it was sent at (`sentNonce`).
- Once the account's nonce is past it at a canonical finalized block, the
  block where it moved holds the transaction that used it. The saved hash
  there is `sent`; the exact call under another hash (a wallet speed-up) is
  adopted only at the nonce the saved hash was sent at (`sentNonce`, from its
  own transaction), never at a nonce read before the wallet opened. Any other
  transaction there stays `pending`: a wrapper, or an EIP-7702 wallet that ran
  code and then cleared its delegation in the same block, may have run the
  call inside it, so no state at block end proves it didn't. A wallet's cancel
  therefore costs the user one tap on the exit.
- `effect` returning true adds `effect: true` to `pending`. It releases
  nothing: an effect can't tell this transaction's result from another's, so
  the user's exit decides (`createWriteHold` shows `looks-done`, with
  `WRITE_HOLD_LOOKS_DONE_LINE` and the exit at once). A Safe write reads no
  effect. Apps that relied on `effect` to release a hold now offer the exit.

Anything else stays `pending`: a Safe write, a hashless write the chain
can't place, or a node without history. The user always keeps the exit:
`abandon` refuses without their confirmation that they checked their wallet,
and for a write that carries value `writeExitMessage` says plainly that sending
again pays twice. `abandon` marks only that exact record (by its ID) as
released and never removes the saved key, so a stale exit in one tab can't
erase a newer write another tab saved. It needs no lock, so it works even when
the cross-tab lock can't be taken, and it accepts what `read()` showed,
including a returned hash kept only in memory after a failed save. New sends
still need `withLock`.

`withLock` uses Web Locks across tabs. Where a browser or wallet webview has
none, the origin's tabs share an IndexedDB lease per action: one readwrite
transaction claims it atomically, the holder renews it while it works, and a
closed tab's lease lapses after 15 seconds. It adds no wait unless another tab
holds the action. With no IndexedDB either, the lock holds within the tab. It
never refuses, and notes the fallback once in the console. `browserLocks()`
returns the same lock manager for an app's own locks.

### Adopting the write hold controller

`createWriteHold` is the one controller around a wallet send. An app's
`useSafeTx` keeps its UI state and wires four calls; the rules above live in
the SDK.

```ts
import {
  createWriteHold,
  WriteHeldError,
  WriteHoldBusyError,
  WriteHoldStaleReviewError,
  WRITE_EXIT_LABEL,
  writeExitMessage,
} from "@bananapus/nana-sdk-core/review";

const holds = createWriteHold({ safeService }); // one per app, at module scope
const hold = holds.open({ chainId, account, safe: viaSafe, call });
const stop = hold.subscribe(showHeld); // every state, this tab's and others'

try {
  await hold.send(publicClient, (gate) =>
    submitReviewedContractWrite({
      ...boundary,
      review: async (request) =>
        review(request, { description: holds.reviewLine() }),
      beforeWrite: () => gate.beforeSend(),
      onWriteSubmitted: (hash) => gate.afterSubmit(hash),
      onWriteRejected: () => gate.onRejected(),
      onBeforeWriteAborted: () => gate.onRejected(),
    }),
  );
} catch (error) {
  if (error instanceof WriteHeldError) showHeld(error.state);
  else if (error instanceof WriteHoldStaleReviewError)
    showError(error.message); // sent from another window: review again
  else if (error instanceof WriteHoldBusyError) showError(error.message);
  else showHeld(await hold.state(publicClient)); // a lost reply stays held
}

// The receipt watcher: a success releases at once, a revert at finality.
await hold.onReceipt(receipt, publicClient);
// A Safe follower may report a proven execution (with its transaction):
await hold.onExecuted(publicClient, executionHash);
// A hash found for a held write with none (the exact call, authenticated):
await hold.attachHash(publicClient, hash); // followed; no exit while pending
// Or that it ended without proof (it gave up, or the service lost it):
await hold.onUnproven(publicClient, proposalHash); // safe-unproven: the exit
// ...but an execution hash reported with onExecuted that the chain can't be
// read for yet (reads fail, before it was ever seen pending or mined) keeps
// the hold, with no exit, for 30 minutes from when it was reported.

// The exit, only on a state with `exit: true`, given the state the user saw:
const { released } = await hold.exit(
  shown,
  { checkedWallet: true },
  publicClient,
);
if (released) resend();
```

`hold.state(client)` is the one answer: `clear` (with how the call's last
write `settled` on authenticated evidence, kept for every tab and reload until
the next write is reserved; never after the user's exit), `pending-known-hash` (no exit, `WRITE_HOLD_PENDING_LINE`),
`held-no-hash` and `dropped-proven` (the exit, with `WRITE_EXIT_LABEL` and
`writeExitMessage(state.record.call)`), `looks-done` (the app's `effect` read
shows it done: the exit at once, nothing released), `held-unchecked` (a hash the node
doesn't know 30 minutes after the wallet returned it: the exit, with
`WRITE_HOLD_UNCHECKED_LINE`), and
`ran-executed` (kept through reload until its result settles it, never a
resend). A hash is dropped only when the node doesn't know it and a canonical
finalized block shows another transaction ran at the nonce it was sent at
(`sentNonce`, from its authenticated transaction); a send reads the account's
nonce first, with one retry, or stops with `WriteHoldNonceError` before the
wallet opens. Only a state from `state()` or `exit()` offers the exit: `peek()`, a
subscriber's replay and every other emitted state keep the status and line
with `exit: false`. Every state carries the record it was read from; `exit` refuses a
snapshot that changed, and asks the chain once more, so a confirmation that
lands meanwhile wins.

A Safe proposal is truly pending only while Safe's service returns it
unexecuted: each such read restarts its 30-minute clock and keeps the exit
away. A Safe nonce that still waits shows only that nothing ran at it, so it
restarts nothing. Once 30 minutes pass since the proposal was sent, adopted or
last listed, with nothing proving it ran, it gets the warned exit
(`held-unchecked`), even when the chain can't be read at all. A follower's
unproven end (the service can't find it) gets its own warned exit, until the
service lists this exact proposal unexecuted again, which undoes it. The same
nonce makes a double execution impossible, so the exit costs little, and a
proposal the service can't find never becomes a dead end.

A legacy hold an intent stood for keeps its settlement through the intent: a
view that saw it held shows its result (`onSettled`, never a release), and an
unacknowledged success still blocks the intent's sends until the user
acknowledges it, which marks it where it was saved. On a fresh load, a legacy
settlement reserved after the intent's own latest reservation counts as the
intent's; an older one stays unannounced, and times that can't be compared
block.

A result of `state()` or `exit()` carries `checked`: `true` when the gate read
the chain under the call's lock, `false` when another tab or flow held the
lock and the result is only the saved record, with its exit hidden. Never let
a `checked: false` result hide an exit you're already showing; ask again.

Cross-tab protection needs shared storage. Holds live in the browser's storage,
or this tab's memory where storage is refused (private browsing, some
webviews): there, tabs can't see each other's holds, sends are never refused
for it, and every held state carries `notice` (`WRITE_HOLD_IN_TAB_LINE`, also
`holds.reviewLine()` for the review) so the user checks their wallet before
repeating one. Both stores are always read, and a memory hold moves into the browser's
storage once it can be written. A send checks, reserves and hands the call to
the wallet under one lock per exact call, so two flows or tabs never both send
it. For a Safe write, `state` follows the proposal itself: a proven expiry
releases, a proven execution is settled from the receipt its canonical log
names, without Safe's service, and a nonce another Safe transaction used is
`safe-replaced`: never released on its own, the exit offered at once.

### Write intents

A write whose calldata regenerates on every retry (a fresh deadline, Permit2
expiration, signature or quote) is held by its intent, not its exact call.
`writeIntentKey(action, params)` is that hold's namespace: the action and the
parameters the user chose, canonically encoded (sorted keys, decimal integers,
exact strings) and hashed behind a readable prefix.

```ts
import { intent, writeIntentKey } from "@bananapus/nana-sdk-core/review";

const namespace = writeIntentKey("pay", {
  projectId: 4n,
  token: intent.address(token), // compared case-blind
  amount,
  memo, // compared exactly: "ABC" and "abc" are different intents
});
const hold = holds.open(
  { chainId, account, safe, call, namespace },
  { legacy: ["jbm:pay:4"] }, // keys an earlier version held it under
);
```

Include the user's chosen inputs and the identity of what is acted on
(project, pool, collection, position, loan). Leave out what restamps on every
review: deadlines, expirations, signatures, nonces and derived quotes. Tag
addresses and hex with `intent.address` and `intent.hex`; plain strings stay
case-sensitive. A number and a bigint are different values (pass amounts as
bigint), and a non-integer number or a sparse array is refused.

When a hold is opened under an intent, the current exact call and every
`legacy` key (an old namespace, or `{ call }` for an old exact call) are
checked too, each alone under its own lock. While one holds an unresolved
write, the intent handle is that hold: its state, its refusal and its own exit,
in place; nothing moves, so an older version's handle keeps working. When the
intent reserves, under every key's lock in one sorted order, it leaves a held
mirror (`mirrorOf`) at each legacy key, so older versions and the exact-call
handle see it held until it settles or exits. Only when
all are clear does the intent's own record apply. Every state carries
`reservation`, the id of the reservation it belongs to (on a clear, the one
that ended), so an observer can ignore a newer reservation it didn't start.

A hold an earlier version saved under calldata the retry can't rebuild (an
old minimum, expiration or deadline) is found with
`{ match: { to, selector } }`: every exact-call write this account saved on
this chain to `to` whose calldata starts with that 4-byte selector, delegated
to exactly like a `{ call }` key. It is looked up when the handle opens, on
every `state()`, `send()` and `exit()`, and again at the final reserve; a
match found there refuses the send and is reached by `state()` and `exit()`
from then on. Pass a match only for writes whose calldata is volatile: it
holds every such call, and a write saved under an intent is found by its
namespace, never by the match. Matching covers holds saved before the
deploy, not a tab still running the old version: one that reserves its own
exact call while this send's wallet is open, with other calldata, isn't
seen. That tab could already send twice before this change; new code never
writes exact-call holds for intent-keyed writes.

```ts
holds.open(
  {
    chainId,
    account,
    safe,
    call,
    namespace: writeIntentKey("cash-out", { projectId }),
  },
  {
    legacy: [
      { match: { to: terminal, selector: toFunctionSelector(cashOutAbi) } },
    ],
  },
);
```

To move a write a previous deploy kept outside these holds into one, read
its state, then `handle.adopt(snapshot, { nonce, fromBlock, submittedAt,
hash }, client)` (a Safe write passes `safe: { safeTxHash }`). A hash is
checked on the chain first: one that is another call, from another account
or on another chain (or a Safe proposal of another call) is refused, adopting
nothing; one the chain can't show is held, with the warned exit 30 minutes
after `submittedAt` (or adoption); a mined one settles on its verified
receipt. It reserves only while nothing is held and no reservation
came since that read (another tab's hold or settlement wins); otherwise it
returns the current state. Under an intent it reserves like a send, under
every legacy key's lock, and mirrors itself at each, so an older version's
handle sees it held. It never sends, settles only on authenticated evidence,
and adopting twice holds once. A Safe proposal adopted before its nonce was known
takes it later with `handle.attachSafeNonce(client, { safeTxHash, nonce })`,
saved only when the call's proposal at that nonce hashes to `safeTxHash`, so
a replacement can be proven. Every Safe-service read inside the hold, body included, is
bounded to 8 seconds; one that times out is unknown, which never releases or
settles.

In tests, import the resets from the test-only entry,
`@bananapus/nana-sdk-core/testing` (never from production code; no other
entry exports them): `resetWriteHoldsForTests()` stops every controller's
settle polls and tab listeners and drops this tab's lock queues and
held-write memory; `resetSafeRelayrForTests()` stops every Safe Relayr watch
and forgets its remembered reviews. Call them in `afterEach`. The same entry
exports `REVIEW_REQUESTS`, one review request per decoder route, for each
client's dialog rendering tests, and `promptReviewForTests(request)`, which
prompts the page's registered review handler exactly as a send does and
returns `{ model, outcome }` (`outcome` is "confirmed" or "cancelled"), so a
dialog test drives the real handler instead of mocking core.

### Shared intents

Every web client keys the same user action the same way, with the builders in
`/review`. The rule: **identity plus explicit user choices; never derived,
quoted, routed or auto-filled values.** Each builder reads only the fields it
names, so an amount, memo, quote, route, deadline or fee passed by mistake
changes nothing. The trade, for every builder: a coarse key may make a second
action of the same kind wait on an unresolved first one (until it settles or
the user takes its explicit exit), but it never sends twice. Nothing is inferred from a string's
shape: each builder tags the parameters whose meaning it knows (addresses,
pools) so they compare case-blind, integers and bigints are one value, and
every other string stays exactly as given. In `launchIntent`'s free-form
`config`, tag addresses and bytes with `intent.address` and `intent.hex`, and
build the config in one place from the frozen form so every retry represents
it the same way.

| Builder                                                                         | Key                                                                                       | What waits                                                    |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `payIntent({ chainId, project, beneficiary })`                                  | every payment to a project: checkout, pay, add to balance. No token, amount, memo or cart | a second payment to the same project for the same beneficiary |
| `cashOutIntent({ chainId, project, holder, beneficiary })`                      | every cash-out of the project's token, whatever the venue. No amount                      | a second cash-out by that holder to that beneficiary          |
| `loanIntent({ chainId, loanId })`                                               | repaying and reallocating one loan                                                        | a second change to that loan                                  |
| `borrowIntent({ chainId, project, holder })`                                    | borrowing against the project's token. No amount                                          | a second borrow by that holder                                |
| `bridgeIntent({ chainId, sucker, token, account })`                             | sending, preparing and syncing through one sucker. No fee                                 | a second bridge step of that token by that account            |
| `syncIntent({ chainId, sucker, account })`                                      | syncing a sucker's accounting, with no token. No fee                                      | a second sync of that sucker by that account                  |
| `redeemIntent({ chainId, project, hook, tokenIds, holder })`                    | redeeming shop items (a set of token ids). No terminal, payout token or minimum           | a second redemption of the same items by that holder          |
| `allowanceIntent({ chainId, project, terminal, token, currency, beneficiary })` | a payout from the surplus allowance line. No amount or minimum                            | a second payout from that line to that beneficiary            |
| `burnIntent({ chainId, project, holder })`                                      | burning the holder's project tokens. No amount                                            | a second burn by that holder                                  |
| `safeBatchIntent({ chainId, safe, calls })`                                     | one batch proposed to a Safe, by its exact calls in order                                 | the same batch to that Safe                                   |
| `approvalIntent(parent, { step, token, spender })`                              | one approval step of a parent action's key                                                | the same approval for that action                             |
| `launchIntent({ chainId, account, config })`                                    | a launch from the user's frozen form input                                                | the same launch, until the form changes                       |
| `liquidityIntent({ chainId, pool, positions })`                                 | changing those positions in one pool (a set: order and repeats don't change the key)      | a second change to the same positions                         |

```ts
import { payIntent } from "@bananapus/nana-sdk-core/review";

holds.open({
  chainId,
  account,
  safe,
  call,
  namespace: payIntent({ chainId, project, beneficiary }),
});
```

### One held write, the same in every app

`useHeldWrite` (React, `@bananapus/nana-sdk-core/review/react`, also
re-exported by `@bananapus/nana-sdk-react`) runs one held write the one way
every app does: its send under the hold, the watch, the follower of its
transaction or Safe proposal, its one line, its exit and the adoption of a
previous deploy's record. Apps supply the hold controller, the call or intent,
the account and client, and their domain callbacks. The entry point imports
React and no wagmi, so apps on any wagmi version use it; React is an optional
peer of core.

```tsx
const write = useHeldWrite({
  hold, // the app's createWriteHold()
  chainId,
  account, // the wallet, or the Safe
  safe,
  namespace: payIntent({ chainId, project, beneficiary }),
  legacy, // keys an earlier version held it under
  call, // the reviewed call, once built
  client, // reads the chain
  adopt: async () => savedJournalEvidence(), // a previous deploy's record, if any
  onSettled: (settled, receipt) => refresh(receipt),
  onReleased: (by) => (by === "user" ? reopenReview() : undefined),
});

<p>{write.line}</p>;
{
  write.warning && <p>{write.warning}</p>;
}
{
  write.exitAction && (
    <button onClick={write.exitAction.run}>{write.exitAction.label}</button>
  );
}
await write.send((gate) => sendThroughWallet(gate));
```

- **Phases:** `clear`, `succeeded` (a success settled while away), `awaiting` (a Safe proposal waiting for signers),
  `confirming`, `held` (the hold's own line, its exit when offered), `settled`
  and `released`. Once a write is confirming it never goes back to awaiting.
- **Lines:** one confirming line for direct and Safe writes,
  `HELD_CONFIRMING_LINE` ("Confirming your transaction."). A direct write that
  stays pending a while shows `WRITE_HOLD_PENDING_LINE`. A settlement shows
  `HELD_SUCCESS_LINE`, `WRITE_HOLD_REVERTED_LINE` or `HELD_EXPIRED_LINE`. A
  release shows `HELD_RELEASED_LINE` ("Released. You can send it again.")
  after the user's exit, or `HELD_RELEASED_ELSEWHERE_LINE` ("This was released
  in another window."): never a result, and never a resend claim.
- **Exit:** `HELD_EXIT_LABEL` ("I checked my wallet") releases the hold only.
  `onReleased("user")` is where the app reopens its review, so a resend always
  shows the values it sends.
- **Watch:** the hold's events, plus a checked read on start, on focus and every
  30 s (15 to 60 s) while held and visible. A read the chain didn't check
  (`checked: false`, an emission or a replay) never hides an exit already
  shown; a checked one does.
- **Follower:** one per reservation in the tab (`followHeldWrite` in core). A
  Safe proposal's execution from Safe's service goes to `onExecuted`, its loss
  to `onUnproven`. It ends only when the hold is clear: authenticated
  settlement or the user's exit, never its own reading of a receipt,
  replacement or expiry.
- **Settlement:** `onSettled(settled, receipt)` fires once, only for what this
  view saw held, and the hold then marks that success acknowledged. A success that settled
  while the page was closed is phase `succeeded`, with
  `HELD_AWAY_SUCCESS_LINE` ("This went through while you were away."): every
  send refuses until the user picks `HELD_SEND_AGAIN_LABEL` ("Send it again",
  `sendAgainAction`), which marks it acknowledged for every reader. The send
  gate is a separate read of current evidence (`hold.unacknowledgedSuccess()`,
  over the intent and its legacy holds), so a result still shown never lets a
  send past another unacknowledged success. It it keeps
  its result, blocks nothing, and a tab that saw it held still shows the
  success, never a release. Sending twice is
  sometimes meant; it just has to be said. It is never announced through
  `onSettled`.
- **Adoption:** with `adopt`, the hook moves a previous deploy's saved record
  - **Adoption:** with `adopt`, the hook moves a previous deploy's saved record
    into the hold (`hold.adopt`) before any send, which waits for it. An adoption
    it couldn't check (`declined: "unreadable"`: the chain unread, a client on another chain, or a lock
    another writer held) refuses the send, and adoption runs again on the next;
    one proven to be another write (`declined: "refused"`) lets it send. A
    provider added later makes a new view, and no send skips it.

When the call is known only at send time (a generic contract write or Safe
transaction), `useHeldSend({ hold, client })` returns `send(input, run)`: each
send runs through the held-write view of its intent (or exact call), made once
and reused, and the hook shows the current send's line, notice, exit and "Send
it again" as `useHeldWrite` does. No app makes a view itself.

```tsx
const held = useHeldSend({ hold, client, onReleased, onSettled });
await held.send({ chainId, account, safe, namespace, call }, (gate) =>
  submit(gate),
);
```

For an app-wide notice, `hold.list({ account, chainId })` (core) lists every
held write for an account, and `useHeldWrites` watches them; `useHeldIntents`
watches a fixed set of actions by their intents. Both feed `HeldWritesNotice`,
whose release button reads `HELD_RELEASE_LABEL` ("I checked my wallet.
Release it"), since a notice has no review to reopen.

### Saved attempts: one recovery rule

`createSavedAttemptRecovery({ hold, storage?, locks? })` (core `/review`)
recovers any saved attempt (a launch, a linked plan, a shop update, a payer, a
bridge) the same way in every app. Pass the hold's own `storage` and `locks`
when it was made with custom ones. Run `recover` right after the app finds a
saved attempt, before any fresh-send preparation (fee reads, uploads,
calldata rebuilds): its inputs are only what was saved.

```ts
const attempts = createSavedAttemptRecovery({ hold, storage });
const attempt = {
  chainId,
  account,
  namespaces: [launchNamespace, ...legacyNamespaces],
  call: savedCall, // when kept: a saved hash is adopted against it
  saved: { started: true, hash, safeTxHash, submittedAt, before },
  confirmRetirable: async () => !journalRecordsSuccess(), // required: Rule E's journal re-read
  authenticate: async (hash) =>
    // The app's domain check of one transaction (or, given none, its search):
    (await launchedBy(hash))
      ? { result: "proven", value: projectId }
      : { result: "unknown" }, // or "not-this"
};
const outcome = await attempts.recover(attempt, client);
```

It returns exactly one outcome:

- `held`: the hold still holds the write (`state`, `handle`). Count nothing;
  show its line and its exit when due. After the user's exit releases it,
  `retire(attempt, { by: "exit" })`.
- `done`: `result: "success"` ran; never send it again. With
  `authenticated: true`, `authenticate` showed it as this attempt (`hash`,
  `value`). With `authenticated: false`, the hold settled it but the app's
  details are unavailable (`hash`, `reason`): record the hash and follow it,
  with "Check again" (`recover`) as its only action. Either way, once recorded,
  `retire(attempt, { by: "settled", hash })`. `result: "failed"` is the hold's
  proven final revert.
- `check`: it can't be shown here. Show `SAVED_ATTEMPT_CHECK_LINE`,
  `SAVED_ATTEMPT_CHECK_WARNING` and one action labelled
  `checkedItLabel("Create again")` ("I checked it. Create again."). That action,
  and only it, runs `retire(attempt, { by: "check", outcome })`.
- `none`: the hold proves no reservation was ever made and the app saved the
  attempt as unsent (`saved.started === false`, with no hash or nonce
  evidence; an omitted field proves nothing) and strict reads show no
  reservation, or the attempt was retired (`retired`). `retired: "rejected"`
  means the SDK dropped every reservation of it (and its legacy mirrors, which
  share its id) on a definite wallet rejection or an abort before the wallet
  opened: nothing can have been sent.

The rules it keeps:

- **Absence of evidence is `check`, never `none`:** a missing hold record with a
  started send, a refused or unreadable adoption, an empty search, holds that
  last only in this tab, and every exception.
- **A settled success always wins:** a success the hold settled is followed
  through `authenticate`; one it can't show is still `done` (`authenticated:
false`), never a check or a send. Only `{ by: "settled" }` retires it.
  Settlements listed in `saved.before` are never this attempt's.
- **Checks are bound to what they evaluated:** a check fingerprints the very
  hold snapshot it evaluated. One whose hold moved while `authenticate` ran is
  evaluated again; one that keeps moving can't be retired by its stale
  action, and a success that settled meanwhile still returns `done`.
- **Retirement lasts:** `retire` is saved under every namespace's hold lock, for
  every tab and reload, and binds to the hold evidence it saw. It is refused
  while anything holds the attempt, when the hold changed since a check was
  shown, while an unfollowed success shows (by anything but `settled`), or
  while a lock is busy: recover again. A later reservation or settlement is
  never covered by it. It returns `{ retired: true, durable }`: `durable:
false` means this retirement was kept only in this tab's memory (the
  storage's `durableAt` says so for its own commit; storage without it reports
  `false`). Show `SAVED_ATTEMPT_TAB_ONLY_LINE` ("This applies to this tab
  only."): another tab or a reload shows the check again, which only asks
  again and never sends. A failed durable commit (a full quota) still retires
  in the tab this way.
- **Unreadable storage:** when the browser has storage but its reads keep
  throwing, a retirement returns `{ retired: false, reason: "unreadable" }`.
  Only then may the app offer the warned exit: `SAVED_ATTEMPT_UNREADABLE_LINE`
  ("This browser can't read its saved transactions. Check your wallet before
  sending again.") with `SAVED_ATTEMPT_CONTINUE_ANYWAY_LABEL` ("I checked my
  wallet. Continue anyway"), which runs
  `retire(attempt, { by: "check", outcome, force: "unreadable" })`. It retires
  in this tab alone, and only if a strict read fails again inside it;
  `useSavedAttempt` exposes it as `unreadableAction`.
- **Rule E:** only a followed settlement (`{ by: "settled" }`) retires a
  success. An authenticated `done` is saved for every tab, so another tab's
  stale check or exit is refused, and a tab whose own check can't show it gets
  `done` with `authenticated: false`, and it overrides any retirement but
  `settled`. Check and exit retirements read the hold fresh and error-aware
  under the locks (an unreadable record, settlement or marker refuses), then
  await the attempt's required `confirmRetirable()`, the app's own journal
  re-read: anything but `true`, or a throw, refuses.
- **Discard:** `canDiscard(attempt)` is false while the attempt is held, or
  while a success it settled, or another tab proved, hasn't been followed, or
  while any of its records can't be read.

`useSavedAttempt({ recovery, attempt, client, checkNext })` (React) recovers on
mount and whenever the attempt or client changes. Only the latest request of
the mounted attempt shows, and `retire` (and the check action) refuse once
the attempt they were rendered for changed, before anything is saved. It gives `outcome`, `recovering`, `recover`, `retire` and
`checkAction` (`line`, `warning`, `label`, `run`) on `check`.

### Safe proposals

`lookAtSafeProposal` and `watchSafeProposal` end a proposal whose nonce another
transaction took. Once the Safe's nonce is past the proposal's at a canonical
finalized block, a search of the Safe's nonce at past blocks finds the block
where that nonce was used, and the Safe's ExecutionSuccess and ExecutionFailure
events there decide: `executed` when one names its safeTxHash (read its receipt
for the result), `replaced` when only others do (propose it again).
`lookAtSafeProposalEnd` and `watchSafeProposalEnd` also return the execution
that log names (`{ executionHash, status }`), and read the chain's proof even
when Safe's service already lists the proposal executed. `passed`
remains while that can't be proven, as on a node without history; the app
keeps showing the proposal with a link to the Safe queue.

### Held and released copy

`/review` exports the lines these states show, so apps stop copying them:
`relayrHeldMessage(until, { action, formatTime })`, `relayrDiscardLine(reason,
{ action, subject, paymentUnmatched })`, `writeHeldMessage`,
`writeExitMessage`, `WRITE_EXIT_LABEL`, `SAFE_PROPOSAL_REPLACED_LINE`,
`SAFE_PROPOSAL_EXECUTED_LINE` and `RELAYR_PAYMENT_RELEASED_LINE`. Each names
the action, never the service, in one short line. `transactionMessage` now
writes "Relayr's" as "the" and a bare "Relayr" as "the network".

## Installation

```bash
# For React applications
npm install @bananapus/nana-sdk-react @bananapus/nana-sdk-core

# For vanilla JavaScript/Node.js
npm install @bananapus/nana-sdk-core
```

Writes go through core's reviewed path: `sendReviewed(action, deps)` from `@bananapus/nana-sdk-core/review` reviews one action, then sends each step (a Safe wallet gets a proposal instead, or the one its Safe already queued for exactly that call), and `signReviewedForwardRequests` signs a Relayr bundle's requests under one review, whose quote `payRelayrReviewed` pays. The React Relayr hooks are deprecated in favor of them. A site journals each step at the wallet boundary through three awaited hooks on the action: `beforeWallet` (after the hold reserves the step and its journal saves it, before the wallet opens; a throw releases it), `onUnsent` (nothing was sent: a gate, the hook, or a 4001) and `onSubmitted` (the hash, with whether it is a Safe proposal and whether it was adopted from the Safe's queue). `payRelayrReviewed` takes `onSending` and `onSent` the same way, and lets a Safe app pay by proposal. A call's `simulationBlockNumber` simulates it on the block where a prerequisite confirmed outside the run took effect.

## Quick Start

### React Application

```tsx
import {
  JBProjectProvider,
  useJBRuleset,
  useTokenCashOutQuoteEth,
} from "@bananapus/nana-sdk-react";
import { formatTokenAmount } from "@bananapus/nana-sdk-core";

function ProjectDashboard() {
  const projectId = 1n;

  return (
    <JBProjectProvider
      projectId={projectId}
      ctxProps={{
        metadata: {
          ipfsGatewayHostname: "jbm.infura-ipfs.io",
        },
      }}
    >
      <ProjectDetails />
    </JBProjectProvider>
  );
}

function ProjectDetails() {
  const { ruleset } = useJBRuleset();
  const { data: cashOutQuote } = useTokenCashOutQuoteEth({
    tokenAmount: 1000000000000000000n, // 1 token
  });

  return (
    <div>
      <h2>Project Ruleset #{ruleset?.cycleNumber}</h2>
      <p>Cash out value: {formatTokenAmount(cashOutQuote)} ETH</p>
    </div>
  );
}
```

### Core Utilities

```javascript
import {
  formatTokenAmount,
  parseTokenAmount,
  ReservedPercent,
  CashOutTaxRate,
  downsampleTimeSeries,
} from "@bananapus/nana-sdk-core";

// Format token amounts for display
const formatted = formatTokenAmount(1000000000000000000n); // "1.0"

// Work with project economics
const reservedRate = new ReservedPercent(10); // 10% reserved tokens
const taxRate = new CashOutTaxRate(2.5); // 2.5% cash out tax

// Fetch complete history first, then retain its visual shape within a chart budget
const chartPoints = downsampleTimeSeries(
  completeHistory,
  3000,
  (point) => point.timestamp,
  (point) => point.price,
);
```

## Packages

| Package                                             | Description                                       | NPM                                                                                                                               |
| --------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| [`@bananapus/nana-sdk-core`](./packages/core)       | Core utilities, contract bindings, and data types | [![npm](https://img.shields.io/npm/v/@bananapus/nana-sdk-core.svg)](https://www.npmjs.com/package/@bananapus/nana-sdk-core)       |
| [`@bananapus/nana-sdk-react`](./packages/react)     | React hooks, contexts, and components             | [![npm](https://img.shields.io/npm/v/@bananapus/nana-sdk-react.svg)](https://www.npmjs.com/package/@bananapus/nana-sdk-react)     |
| [`@bananapus/nana-sdk-connect`](./packages/connect) | Deprecated: moved to `@me.jango/signa`            | [![npm](https://img.shields.io/npm/v/@bananapus/nana-sdk-connect.svg)](https://www.npmjs.com/package/@bananapus/nana-sdk-connect) |

### Core Package Features

- **Contract interactions** - Type-safe contract bindings for all Juicebox contracts
- **Data utilities** - Format, parse, and validate financial data
- **IPFS helpers** - Upload and fetch project metadata
- **Fee calculations** - Compute platform and cash-out fees
- **Address utilities** - Chain-specific contract address resolution

### React Package Features

- **Project context** - `JBProjectProvider` for complete project data
- **Specialized hooks** - Token operations, ruleset management, cross-chain functionality
- **Data contexts** - Chain, contract, metadata, and token contexts
- **Components** - Pre-built components for common UI patterns

## Multi-Chain Support

The Juice SDK supports the following networks:

- **Ethereum** (Mainnet & Sepolia)
- **Optimism** (Mainnet & Sepolia)
- **Base** (Mainnet & Sepolia)
- **Arbitrum** (One & Sepolia)

See https://docs.juicebox.money to learn more.

## Working with Fixed-Point Data

Juicebox contracts use fixed-point math for precision. The SDK provides helper classes:

```javascript
import {
  ReservedPercent,
  CashOutTaxRate,
  RulesetWeight,
} from "@bananapus/nana-sdk-core";

// Create percentage values
const reserved = new ReservedPercent(15); // 15%
const tax = new CashOutTaxRate(2.5); // 2.5%

// Work with weights
const weight = new RulesetWeight(1000000000000000000n); // 1e18

// Convert to/from contract values
const contractValue = reserved.toContractValue(); // 1500 (out of 10000)
const percentage = reserved.formatAsPercent(); // "15%"
```

## API Reference

### Core Utilities

- [Data utilities](./packages/core/src/utils/data.ts) - Fixed-point data types and formatters
- [Contract utilities](./packages/core/src/utils/contracts.ts) - Address resolution and contract helpers
- [IPFS utilities](./packages/core/src/utils/ipfs.ts) - Metadata upload and retrieval
- [Time-series utilities](./packages/core/src/utils/timeSeries.ts) - Shape-preserving chart downsampling

### React Hooks

- [Generated Bendystraw types](./packages/react/src/generated/graphql.ts) - Types generated from the committed schema and reviewed queries
- [Custom hooks](./packages/react/src/hooks/) - Higher-level functionality hooks

## Deployment generations

`jbContractAddress[6]` records only executed deployments on each chain. The
floor-fix buyback hook, router, gateway and ratio feed are deployed on Ethereum,
Optimism, Base, Arbitrum, Sepolia, Base Sepolia and Arbitrum Sepolia. OP Sepolia
has only the ratio feed from this rollout. The canonical ABI exports describe
this executed generation, sourced from Sepolia, with
`jbBuybackHookPreviousAbi`, `jbBuybackHookV1Abi`,
`jbRouterTerminalPreviousAbi`, and `jbRouterTerminalV1Abi` retained for older
interfaces. `jbContractAbiGeneration[6]` identifies which ABI generation each
canonical router or hook uses; `jbContractAddressHistory[6]` preserves retired
addresses for activity and projects that have not migrated. A deployment's
presence does not prove that a project has selected it: use `resolveRouterPath`
and the registry's project-specific hook selection.

Generation reads `PROTOCOL_DEPLOYMENTS_DIR` when set, otherwise each sibling
repository's flat `deployments/<chain>/` tree, then a pinned
`.contract-source/deploy-all-v6` checkout, then npm artifacts when no local tree exists.
Sticky (`StickyDeployer`, `StickyHook`, `StickyDistributor`,
`StickyRewardReceiverFactory`, `StickyAutoStick`) is not in deploy-all-v6 and
has no npm artifacts: generation reads `STICKY_DEPLOYMENTS_DIR` when set,
otherwise a `mejango/sticky` checkout at `../extensions/sticky`, then a pinned
`.contract-source/sticky` checkout, and fails when none exists.

`STICKY_SOURCE_COLLECTOR_DEPLOYMENTS` is generated from that pinned checkout's
verified collector export, covering every supported source/home pair within each
network environment. Recognition is deployment evidence: call
`verifyStickyCollectorRoute` to check the live runtime, bindings, destination pool
and transport before preparing a source allocation. A deployed family does not prove that a particular pool or transport lane is ready.

Missing records in a selected tree stay absent; malformed records fail the
build. Hook, router, gateway and ratio-feed artifacts (including retained
generations) must identify the expected contract and chain and contain a successful
mined receipt with transaction and block hashes. CI pins the deployment source independently of npm publication. After
an executed rollout, regenerate and review the source pin and fixture together:

```sh
export PROTOCOL_DEPLOYMENTS_DIR=../deploy-all-v6 STICKY_DEPLOYMENTS_DIR=../extensions/sticky
npm run generate --workspace @bananapus/nana-sdk-core
node --import tsx scripts/check-v6-protocol.ts --update-fixture
npm run protocol:check
```

`buildBuybackPayMetadata` emits the three-word quote for hook 1.4.0 under the
selected hook's `pay` metadata ID. It defaults `skipSplits` to false. A zero
minimum uses the oracle floor and its mint fallback; an explicit minimum remains
a settlement guarantee.

## Development

### Prerequisites

- Node.js 26.13.1 (`nvm use` reads the repository pin)
- npm 11.20.0

### Setup

```bash
# Use the pinned Node/npm toolchain from .nvmrc and package.json.
nvm use

# Install exact locked dependencies
npm ci

# Build all packages
npm run build

# Run tests
npm run test

# Run coverage and type safety gates
npm run test:coverage
npm run type-check

# Verify V6 contract parity and the reviewed wallet boundary inventory
npm run protocol:check
npm run wallet:check

# Run the full deterministic gate
npm run check

# Format code
npm run format
```

See [TESTING.md](./TESTING.md) for the pinned deploy-all-v6 source commit,
coverage denominators, deterministic network policy, and CI/release invariants.

### Adding New Contracts

1. Modify [`contracts.ts`](./packages/core/src/contracts.ts)
2. Regenerate code: `npm run build`

#### Add a default contract address for JB Project deployments

Sometimes, even though an address isn't static, we'll need a 'default' address to use for JB project deployment transactions (for example, we need to set a JBMultiTerminal address when a project launches).

There's a script - `addJBProjectDeploymentAddresses.js` - that will append a `jbProjectDeploymentAddresses` variable for specified contracts to the codegen files.

Import and use `jbProjectDeploymentAddresses` to source addresses for project deployments.

To add a default contract address for deployment:

1. Modify `addJBProjectDeploymentAddresses.js`

### Publishing

We use [Changesets](https://github.com/changesets/changesets) for automated publishing:

```bash
# Create a changeset
npm run changeset

# Commit the changeset together with the implementation
```

After the change reaches `main`, the release workflow runs the verification
gates and opens or updates a versioning pull request. Merge that pull request to
apply the version bumps and changelogs; the following `main` workflow publishes
the new packages to npm with GitHub Actions provenance.

**Change Types:**

- `patch` - Bug fixes (1.0.0 → 1.0.1)
- `minor` - New features (1.0.0 → 1.1.0)
- `major` - Breaking changes (1.0.0 → 2.0.0)

## V6 actions (@bananapus/nana-sdk-core/v6)

A framework-agnostic Juicebox V6 action layer: writes are pure builders that return a fully typed, viem-compatible request object (no signing, no wallet, no React), and reads take a plain viem `PublicClient`. The same builders work with wagmi's `writeContract`, viem's `walletClient.writeContract`, or any other stack.

```ts
import { createPublicClient, createWalletClient, http } from "viem";
import { sepolia } from "viem/chains";
import {
  resolvePaymentTerminal,
  prepareUserPay,
  buildPayTx,
  PAY_QUOTE_FAILED_MESSAGE,
} from "@bananapus/nana-sdk-core/v6";

const client = createPublicClient({ chain: sepolia, transport: http() });
const wallet = createWalletClient({ chain: sepolia, transport: http() });

const pay = {
  chainId: sepolia.id,
  projectId: 4n,
  token: "0x000000000000000000000000000000000000EEEe",
  amount: 10n ** 18n,
  beneficiary: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
} as const;
const { address: terminal } = await resolvePaymentTerminal(client, pay);
// The metadata (the buyback hook's pool-or-mint choice), the preview, and the
// minimum the terminal enforces, quoted from the pool with 1% slippage.
const prepared = await prepareUserPay(client, { ...pay, terminal });
if (prepared.quoteFailed) console.warn(PAY_QUOTE_FAILED_MESSAGE);
const request = buildPayTx({
  ...pay,
  terminal,
  minReturnedTokens: prepared.minReturnedTokens,
  metadata: prepared.metadata,
});
await wallet.writeContract({ account: "0xYourAccount", ...request });
```

Send payments with `prepareUserPay`'s metadata and minimum. `buildPayTx`
defaults to a zero minimum and empty metadata, which lets the buyback hook
route by its TWAP floor and a router by its slippage floor, and leaves the
payment open to sandwiching.

Use `resolveRouterPath` to display a project's registry-selected router path. It
reads `terminalOf(projectId)`, respecting pinned terminals and cohort defaults,
then reads `ROUTER()` only when the selected terminal matches a deployed gateway
on that chain:

```ts
import { resolveRouterPath } from "@bananapus/nana-sdk-core/v6";

const route = await resolveRouterPath(client, {
  chainId: sepolia.id,
  projectId: 4n,
});

if (route.status === "gateway") {
  // Display route.registry -> route.gateway -> route.router.
} else if (route.status === "direct") {
  // Display route.registry -> route.router, including retired router generations.
} else if (route.status === "unknown") {
  // Display route.terminal as an unrecognized terminal; no router was assumed.
} else {
  // The registry currently resolves no terminal for this project.
}
```

The generated address table includes the executed gateway on all four mainnets,
Sepolia, Base Sepolia and Arbitrum Sepolia; OP Sepolia remains feed-only for this
rollout. Deployment availability does not establish a project's selected route.
Historical router addresses remain recognizable for projects that have not
migrated. An RPC read failure rejects the helper promise so callers can
distinguish an unavailable read from an unresolved route.

Continue using `resolvePaymentTerminal` for the token-specific payment address
and a payment preview to check routability. `resolveRouterPath` describes the
registry route; its underlying `router` address is not a substitute payment
target. The gateway can retain eligible failed source-project-opted calls,
including protocol fees, in the original input token. A successful transaction
that queues a pending call has not settled that payment. Track
`QueuePendingCall`, `ProcessPendingCall`, `RefundPendingCall`, and
`RecordTerminalCallFailure`, together with `pendingCallCount`,
`pendingCallCommitmentOf`, and `pendingCallFailureOf`, to show custody and retry
or refund state. Calls without retention eligibility still revert synchronously.

For buyback hook 1.4.0, the `pay` metadata entry contains three ABI words:
`(uint256 amountToSwapWith, uint256 minimumSwapAmountOut, bool skipSplits)`.
Build the entry under `hookMetadataId(selectedHook, "pay")` with
`createHookMetadata`; resolve the hook used by the project before choosing the
metadata ID or version. Two-word quote entries revert on this hook. Keep
`skipSplits` false to honor reserved splits on swapped tokens. For payments
without an explicit minimum, a swap that misses the TWAP floor unwinds and falls
back to issuance; an explicit user minimum still applies to the resulting output.

Modules:

- `launch` — project launches + creation fee
- `omnichain` — multi-chain launches and ruleset queues via JBOmnichainDeployer
- `rulesets` — queue + read rulesets
- `splits` — split groups and exact-remainder percent math
- `sticky` — Sticky split group IDs: encode, decode, validate, describe
- `revnets` — REVDeployer + REVOwner actions
- `terminals` — payment terminal and effective router path resolution, accounting contexts
- `pay` — pay builders and previews
- `cashOut` — cash-out builders and quotes
- `tokens` — ERC-20 deploys, claims, credits, mint/burn
- `permissions` — JBPermissions ids, grants, and checks
- `suckers` — cross-chain token bridging (prepare/toRemote/claim) + sucker pair reads
- `loans` — REVLoans borrow/repay/reallocate + borrowable reads
- `currency` — currency id helpers
- `fees` — protocol fee constants and math

### Check a v6 deployment

`getProjectDeploymentDiagnostics` reads current contract wiring without a wallet or
indexer. It verifies the RPC network, pins all reads to one block, and returns a
JSON-safe report. Each check separates confirmed mismatches from unavailable
reads, unsupported custom contracts, and informational settings. A custom owner,
controller, hook, pricing precision, or restricted operator is not automatically
an invalid deployment. These checks establish the stated bindings and capabilities;
they are not an audit of custom contract behavior.

```ts
import { createPublicClient, http } from "viem";
import { baseSepolia } from "@bananapus/nana-sdk-core/chains";
import {
  getProjectDeploymentDiagnostics,
  describeProjectDataStatus,
} from "@bananapus/nana-sdk-core/v6";

const client = createPublicClient({ chain: baseSepolia, transport: http() });
const report = await getProjectDeploymentDiagnostics(client, {
  chainId: baseSepolia.id,
  projectId: 45n,
  // Optional: operator, expectedPricing: { currency: 2, decimals: 6 }
});
console.log(JSON.stringify(report, null, 2));
console.log(describeProjectDataStatus("not-checked"));
```

Indexer evidence is independent. A failed request does not prove indexing delay;
an empty successful query does not explain why a record is missing. The SDK never
includes raw provider errors or endpoint credentials in reports. The report records
the chain, project, timestamp, checked block and optional operator, so copied checks
remain attributable. To inspect a project URL or a deployment transaction from this
checkout, build core once, then use the read-only example:

```sh
npm run build:esm --workspace @bananapus/nana-sdk-core
node --import tsx examples/check-deployment.mts https://revnet.money/basesep:45
node --import tsx examples/check-deployment.mts v6:basesep:45
node --import tsx examples/check-deployment.mts 0xYOUR_TRANSACTION_HASH basesep
```

The transaction mode accepts a successful receipt identifying exactly one v6
project, through the canonical project registry or Revnet deployer. Otherwise,
supply the project explicitly. `RPC_URL` can override the public chain endpoint; `OPERATOR_ADDRESS` enables
current shop permission checks.
A mismatched network is rejected before interpreting project IDs. Current versionless Revnet and Juicebox URLs identify v6; explicit older versions
are rejected instead of being queried through v6 contracts.

### Prepare shop settings

Canonical v6 Revnet and omnichain launch overloads create an empty 721 shop even
when no shop configuration is supplied. That omission does **not** mean “no hook.”
Omitting configuration continues to use the original contract defaults: an empty
shop with 18-decimal pricing and, for Revnets, all four shop permissions granted
to the operator. These are valid settings; no extra acknowledgement is required.

To choose different settings, supply `tiered721Config` to the Revnet builder or
`deploy721Config` to the omnichain launch builder. Revnet callers can also use
`default721Config` to prepare an empty shop with conventional pricing precision
and explicit operator powers. Existing callers can continue unchanged.

`buildRevnet721Config` owns permission inversion and full shop configuration.
`resolve721PricingContext` conventionally chooses USD=6, ETH/native=18, or the
matching token accounting context's precision. Unknown or ambiguous currencies
require explicit `decimals`. Any explicit integer precision from 0 through 18 is
preserved, including USD=18. Existing tier integer prices must be encoded using
that precision; precision alone cannot prove a deployed price is wrong.

```ts
const request = buildDeployRevnetTx({
  chainId,
  config,
  accountingContexts,
  suckerConfig,
  creationFee: await getProjectCreationFee(client, chainId),
  default721Config: {
    operatorPermissions: {
      canAdjustTiers: true,
      canUpdateMetadata: true,
      canMint: false,
      canIncreaseDiscountPercent: false,
    },
  },
});
```

For a new project, read and send the **exact current creation fee on that chain**.
For an existing project converted to a Revnet, the builder sends zero value.
Explicit configs retain their provided values. Both builders select only the
intended overloaded function in the request ABI, making empty-array encoding and
simulation consistent. `selectDeploymentAbi` provides the same selection for
callers assembling custom deployment requests. Omnichain ruleset queue semantics
are unchanged.

A complete example prepares an empty USD shop and optionally simulates it:

```sh
node --import tsx examples/prepare-revnet.mts 0xYOUR_SENDER_ADDRESS
node --import tsx examples/prepare-revnet.mts 0xYOUR_SENDER_ADDRESS --simulate
```

This example only reads chain state, prints calldata, and optionally performs
`eth_call`. It never reads a private key or sends a transaction. Persist its shared
salt and absolute stage start before adapting it for deployment on multiple chains.

For app integration before an npm release, `scripts/pack-deployment-preview.mjs`
rebuilds core and creates a content-addressed preview package with source hashes:

```sh
node scripts/pack-deployment-preview.mjs . /tmp/juice-sdk-preview
```

The source package version remains unchanged; the generated archive carries its
preview version and `snapshot-provenance.json`. Keep the same archive and lockfile
in each consuming app until migrating to the released package.

### NFT inventory, including Defifa markets

Use `getProjectNftInventory` from `@bananapus/nana-sdk-core/v6` for general
project NFT displays. It reads one block and returns `null` for projects without
compatible tiers; transport errors throw rather than hide inventory.

```ts
import { getProjectNftInventory } from "@bananapus/nana-sdk-core/v6";

const inventory = await getProjectNftInventory(publicClient, {
  chainId: 8453,
  projectId: 27n,
  tierLimit: 100,
});
if (inventory?.protocol === "defifa") {
  // Native names are available without fetching metadata or rendering SVGs.
  console.log(
    inventory.tiers.map(({ name, currentSupply }) => ({ name, currentSupply })),
  );
  // Use the explicit native preparations below, not generic JB721 shop writers.
} else if (inventory?.protocol === "jb721") {
  // Existing JB721 metadataIdTarget/pricing context is preserved.
  console.log(inventory.tiers);
}
```

`nextStartingId` is the inclusive store cursor for another page, not the last
ID plus one: categories can change tier ordering. Repeat the same category
filter (ascending unique IDs), passing that cursor and the original
`blockNumber: inventory.blockNumber`, until it is `null`.
`includeResolvedUri` is opt-in because inline SVG outputs can exceed RPC response
limits. Inventory capability flags identify compatible transaction formats,
not permissions or current transaction readiness. `getProject721Shop` retains
its existing JB721-only behavior.

### Native Defifa purchases, cash-outs and transfers

`prepareDefifaPay`, `prepareDefifaCashOut` and `prepareDefifaTransfer` authenticate
the native game and read one fresh block on every call. They return `inventory`
plus a viem `transaction` request. Pass `expectedHook` from the collection shown
in review. Reprepare before sending, compare the reviewed request and effective
delegation/quote, and simulate the exact final request with the actual account.
For ERC20 payments, approve the exact amount to the returned terminal before that
final simulation. These helpers never request a signature or broadcast.
`MAX_DEFIFA_ACTION_NFTS` (128) bounds native preparation reads and review size;
this adapter budget is not a protocol supply limit. The shared
`defifaPhaseAllowsPay` and `defifaPhaseAllowsCashOut` predicates let consumers
hide phase-ineligible actions without duplicating rules. They do not replace
fresh preparation, ownership checks or no-contest activation.

```ts
import {
  prepareDefifaPay,
  verifyDefifaNftTransaction,
} from "@bananapus/nana-sdk-core/v6";

const prepared = await prepareDefifaPay(publicClient, {
  chainId: 8453,
  projectId: 27n,
  account,
  expectedHook: inventory.hook,
  tierIdsToMint: [1n, 1n, 3n], // Ascending, one ID for every NFT.
});
// Review prepared.transaction, amount and effectiveDelegates. Your existing
// wallet engine owns approvals, fresh review checks, simulation and submission.
const context = {
  hook: prepared.inventory.hook,
  implementation: prepared.inventory.implementation,
  account,
  transaction: prepared.transaction,
};
await verifyDefifaNftTransaction(publicClient, context, receipt);
```

Payments use the game's settlement token and exact tier cost. Extra donations
are separate `addToBalanceOf` calls. `buildDefifaPayMetadata` encodes native
`(address,uint16[])` using authenticated `CODE_ORIGIN`. Its optional delegate
defaults to zero, preserving the configured game default or beneficiary fallback.
A self-payment can update voting delegation for **all existing holdings in the
selected tiers**. Gifts preserve the recipient's existing per-tier delegates;
`effectiveDelegates` reports those, and `effectiveAttestationDelegate` is null
when they differ. The ordinary shop boolean payload is incompatible: `true`
would become voting address `0x0000000000000000000000000000000000000001`.
`selectedTiers` reports each selected `tierId`, `count` and effective `unitPrice`
from the same snapshot. Compare this evidence after review alongside the exact
transaction and delegates: inverse tier price changes can preserve the total.

Cash-out accepts `tokenIds`, optional `beneficiary` and `minimumReclaim`. It
reuses `build721CashOutMetadata` with native implementation identity and
`cashOutCount: 0n`, checks ownership and native phase, and simulates the exact
call. `reclaimAmount` is the actual terminal result after fees;
`protocolRewards` contains token addresses, actual ERC20 decimals and raw claim amounts. A zero
settlement-token claim can still return protocol rewards. No-contest refunds
require the protocol's no-contest activation first. Transfer accepts `tokenId`
and `recipient`, then checks ownership and simulates standard ERC721
`safeTransferFrom`, including native pause rules and receiver callbacks.

Retain the exact context and wallet-returned identity until
`verifyDefifaNftTransaction` succeeds. It checks canonical transaction and NFT
effects; failures remain pending for read-only verification, never automatic
resubmission. Safe execution supplies `context.safe: { proposalHash }` and reuses
the SDK's exact Safe-call proof. Only `DefifaNftTransactionRevertedError`
identifies an authenticated finalized failure: retain that attempt's hash and
evidence, then allow a separately reviewed new intent. Other errors remain
pending; a reverted Safe outer executor alone cannot release its proposal.
For a saved reviewed-write record, `restoreDefifaNftReceiptContext(client, {
chainId, projectId, record, receipt, expectedHook })` reconstructs this context
against authenticated project/terminal evidence at the receipt block. It
requires the original wallet-returned identity and preserves Safe proposal
hashes; it never runs a new preparation or send. Pass its result to
`verifyDefifaNftTransaction`. Restoration alone does not prove execution, and
unavailable archive reads leave the attempt pending.
Use the existing `createBrowserWriteRecovery` input's optional `namespace`,
such as `defifa:pay:27`, to isolate project/actions. Keep it stable across quotes,
amounts and terminal changes. `readBrowserWriteRecovery({ chainId, account,
namespace })` opens the original record before fresh preparation, without
inventing calldata or sending again. Reuse its saved call; namespacing does not
widen the factory's reviewed target/selector adoption checks. Ordinary callers
without a namespace hold only their exact call (see [Held writes](#held-writes)).
The lower-level `verifyDefifaNftReceipt` checks
effects only and assumes the engine already authenticated execution. Native
metadata decoding recognizes pinned lookup IDs but does not prove provenance.
The generic inventory capability flags deliberately remain false.

`getDefifaHoldings` returns authenticated `hook`, `blockNumber`, `tokens` with
token/tier IDs, `totalOwned`, `totalCandidates`, `complete`, and `nextCursor`.
It checks at most `limit` candidates (default 100, maximum 200) using native
ever-minted ordinals, so refund burns do not hide later NFTs. Continue with the
same `blockNumber` and decimal `nextCursor`; only proven nonexistent-token
reverts are skipped. RPC failures remain errors. Tier discovery is bounded at
4,096 tiers and reports an error beyond that limit; no indexer or event scan is
required.
