import {
  Address,
  Hex,
  PublicClient,
  encodeAbiParameters,
  getAddress,
  zeroAddress,
} from "viem";
import {
  DEFAULT_ALLOW_OVERSPENDING,
  MAX_RESERVED_PERCENT,
  NATIVE_TOKEN,
} from "../constants.js";
import {
  jbBuybackHookRegistryAbi,
  jbMultiTerminalAbi,
} from "../generated/juicebox.js";
import { JBChainId } from "../types.js";
import { createHookMetadata, hookMetadataId } from "../utils/hook.js";
import { requireSlippageBps, slippageFloor } from "./cashOut.js";
import { getAccountingContexts } from "./terminals.js";
import { isV6Deployment, v6Address } from "./types.js";
import { quoteUniswapV3ExactInputSingle } from "./uniswapV3.js";
import {
  quoteUniswapV4ExactInputSingle,
  uniswapV4PoolId,
  uniswapV4SwapDirection,
} from "./uniswapV4.js";

/**
 * A prepared `pay` transaction request, accepted as-is by viem's
 * `walletClient.writeContract` and wagmi's `writeContract`.
 */
export interface V6PayTxRequest {
  chainId: JBChainId;
  address: Address;
  abi: typeof jbMultiTerminalAbi;
  functionName: "pay";
  args: readonly [bigint, Address, bigint, Address, bigint, string, Hex];
  value: bigint;
}

/**
 * Build a `pay(projectId, token, amount, beneficiary, minReturnedTokens, memo,
 * metadata)` transaction request for a v6 terminal.
 *
 * When `token` is the native token, `value` is set to `amount` (the terminal reads the
 * paid amount from `msg.value`); for ERC-20 payments `value` is 0 and the terminal must
 * be approved to pull `amount` beforehand.
 *
 * @param args.chainId The chain to pay on.
 * @param args.terminal The terminal to pay (resolve with `resolvePaymentTerminal`).
 * @param args.projectId The project's id.
 * @param args.token The token being paid.
 * @param args.amount The amount being paid, as a fixed point number with the token's
 * decimals.
 * @param args.beneficiary The address that receives the minted project tokens.
 * @param args.minReturnedTokens The minimum project token count the beneficiary must
 * receive, else the transaction reverts. Defaults to 0.
 * @param args.memo A memo included in the Pay event. Defaults to "".
 * @param args.metadata Hook metadata (e.g. from {@link build721PayMetadata}). Defaults
 * to "0x".
 * @returns The transaction request.
 */
export function buildPayTx({
  chainId,
  terminal,
  projectId,
  token,
  amount,
  beneficiary,
  minReturnedTokens = 0n,
  memo = "",
  metadata = "0x",
}: {
  chainId: JBChainId;
  terminal: Address;
  projectId: bigint;
  token: Address;
  amount: bigint;
  beneficiary: Address;
  minReturnedTokens?: bigint;
  memo?: string;
  metadata?: Hex;
}): V6PayTxRequest {
  const isNative = token.toLowerCase() === NATIVE_TOKEN.toLowerCase();

  return {
    chainId,
    address: terminal,
    abi: jbMultiTerminalAbi,
    functionName: "pay",
    args: [
      projectId,
      token,
      amount,
      beneficiary,
      minReturnedTokens,
      memo,
      metadata,
    ],
    value: isNative ? amount : 0n,
  };
}

/**
 * The result of previewing a payment.
 */
export interface PayPreview {
  /**
   * The project token count the beneficiary would receive.
   */
  beneficiaryTokenCount: bigint;
  /**
   * The project token count that would be reserved for the project's reserved splits.
   */
  reservedTokenCount: bigint;
}

/**
 * Preview the project tokens a payment puts in the beneficiary's hands, via the
 * terminal's `previewPayFor(projectId, token, amount, beneficiary, metadata)`.
 *
 * When the buyback hook wins the route, the terminal mints nothing itself and
 * reports zero; the hook's pay specification carries the swap quote. This folds
 * it in with the router terminal's scoring rule (see
 * {@link effectivePayPreview}), for the hook the buyback registry resolves for
 * the project, 1.4 or 1.1.1, or for buyback 1.4 when the ruleset calls it
 * directly. It only recognizes that hook's spec: it sends `metadata` as given,
 * and a direct hook reads only an entry keyed to its own address, so
 * registry-keyed metadata is ignored there. {@link prepareUserPay} rekeys it.
 * The swap figure ignores pool fees and price impact, so use
 * {@link prepareUserPay} for a payment's minimum.
 *
 * @param client A viem public client on the given chain.
 * @param args.chainId The chain to preview on.
 * @param args.terminal The terminal that would be paid.
 * @param args.projectId The project's id.
 * @param args.token The token being paid.
 * @param args.amount The amount being paid, as a fixed point number with the token's
 * decimals.
 * @param args.beneficiary The address that would receive the project tokens.
 * @param args.metadata Hook metadata. Defaults to "0x".
 * @returns The previewed token counts.
 */
export async function previewPay(
  client: PublicClient,
  args: PayArgs & { metadata?: Hex },
): Promise<PayPreview> {
  return (await readPay(client, args)).preview;
}

interface PayArgs {
  chainId: JBChainId;
  terminal: Address;
  projectId: bigint;
  token: Address;
  amount: bigint;
  beneficiary: Address;
}

/** The fields of a buyback pay specification the SDK reads. */
interface BuybackPaySpec {
  hook: Address;
  noop: boolean;
  projectTokenIs0: boolean;
  amountToMintWith: bigint;
  minimumSwapAmountOut: bigint;
  tokenCountWithoutHook: bigint;
  weightRatio: bigint;
  amountToSwapWith: bigint;
  poolId: Hex;
  rawSwapQuote: bigint;
  oracleUnseeded: boolean;
  skipSplits: boolean;
  reservedPercent: bigint;
}

type PayHookSpecification = {
  hook: Address;
  noop: boolean;
  metadata: Hex;
};

/**
 * Decode a buyback pay specification: 17 words on 1.4, 15 on 1.1.1, which
 * share the first 15. 1.1.1 has no `skipSplits` and reports no reserved
 * percent, so the ruleset's is used.
 */
function decodeBuybackPaySpec(
  spec: PayHookSpecification,
  rulesetReservedPercent: bigint,
): BuybackPaySpec | null {
  const words = (spec.metadata.length - 2) / 64;
  if (words !== 15 && words < 17) return null;
  const word = (i: number) =>
    `0x${spec.metadata.slice(2 + i * 64, 2 + (i + 1) * 64)}` as Hex;
  const uint = (i: number) => BigInt(word(i));
  return {
    hook: spec.hook,
    noop: spec.noop,
    projectTokenIs0: uint(0) !== 0n,
    amountToMintWith: uint(1),
    minimumSwapAmountOut: uint(2),
    tokenCountWithoutHook: uint(5),
    weightRatio: uint(6),
    amountToSwapWith: uint(7),
    poolId: word(10),
    rawSwapQuote: uint(13),
    oracleUnseeded: uint(14) !== 0n,
    skipSplits: words >= 17 && uint(15) !== 0n,
    reservedPercent: words >= 17 ? uint(16) : rulesetReservedPercent,
  };
}

/** The controller's beneficiary share of a split mint, rounded the same way. */
function splitOf(tokenCount: bigint, reservedPercent: bigint): PayPreview {
  const max = BigInt(MAX_RESERVED_PERCENT);
  const beneficiaryTokenCount = (tokenCount * (max - reservedPercent)) / max;
  return {
    beneficiaryTokenCount,
    reservedTokenCount: tokenCount - beneficiaryTokenCount,
  };
}

/** Tokens the hook's direct-mint leg issues, as the hook computes them. */
function directMintOf(spec: BuybackPaySpec, weight: bigint): bigint {
  return spec.amountToMintWith !== 0n && spec.weightRatio !== 0n
    ? (spec.amountToMintWith * weight) / spec.weightRatio
    : 0n;
}

/**
 * Fold the buyback hook's pay specification into a terminal preview, with the
 * rule `JBPayRouteResolver._effectivePreviewPayTokenCounts` scores routes by.
 * The swap leg uses the hook's raw quote: the TWAP price times the amount, with
 * no pool fee or price impact. It is a ranking figure, not a minimum.
 */
export function effectivePayPreview({
  buybackHook,
  beneficiaryTokenCount,
  reservedTokenCount,
  weight,
  reservedPercent = 0n,
  hookSpecifications,
}: {
  buybackHook: Address | null;
  beneficiaryTokenCount: bigint;
  reservedTokenCount: bigint;
  weight: bigint;
  /** The ruleset's reserved percent, for 1.1.1 specs. */
  reservedPercent?: bigint;
  hookSpecifications: readonly PayHookSpecification[];
}): PayPreview {
  let best: PayPreview = { beneficiaryTokenCount, reservedTokenCount };
  if (
    !buybackHook ||
    beneficiaryTokenCount !== 0n ||
    reservedTokenCount !== 0n
  ) {
    return best;
  }
  for (const spec of hookSpecifications) {
    if (spec.noop || spec.hook.toLowerCase() !== buybackHook.toLowerCase()) {
      continue;
    }
    const decoded = decodeBuybackPaySpec(spec, reservedPercent);
    if (!decoded) continue;

    const directMintTokenCount = directMintOf(decoded, weight);
    const swapTokenCount =
      !decoded.oracleUnseeded &&
      decoded.rawSwapQuote > decoded.minimumSwapAmountOut
        ? decoded.rawSwapQuote
        : decoded.minimumSwapAmountOut;
    const candidate = splitOf(
      decoded.skipSplits
        ? directMintTokenCount
        : swapTokenCount + directMintTokenCount,
      decoded.reservedPercent,
    );
    if (decoded.skipSplits) candidate.beneficiaryTokenCount += swapTokenCount;

    if (
      candidate.beneficiaryTokenCount > best.beneficiaryTokenCount ||
      (candidate.beneficiaryTokenCount === best.beneficiaryTokenCount &&
        candidate.reservedTokenCount > best.reservedTokenCount)
    ) {
      best = candidate;
    }
  }
  return best;
}

/**
 * What the payer receives if the hook mints instead of swapping. The hook
 * swaps only while the pool beats this rate, and unwinds to it when a swap
 * underfills, so every honest settlement clears it.
 */
function mintEntitlementOf(spec: BuybackPaySpec, weight: bigint): bigint {
  const swapLeg = spec.skipSplits
    ? spec.tokenCountWithoutHook
    : splitOf(spec.tokenCountWithoutHook, spec.reservedPercent)
        .beneficiaryTokenCount;
  return (
    swapLeg +
    splitOf(directMintOf(spec, weight), spec.reservedPercent)
      .beneficiaryTokenCount
  );
}

/** One terminal preview, with the project's buyback spec decoded. */
async function readPay(
  client: PublicClient,
  {
    chainId,
    terminal,
    projectId,
    token,
    amount,
    beneficiary,
    metadata = "0x",
  }: PayArgs & { metadata?: Hex },
): Promise<{
  preview: PayPreview;
  terminalBeneficiaryTokenCount: bigint;
  weight: bigint;
  buyback: BuybackPaySpec | null;
  /** The project's hook swaps with a spec this SDK cannot read. */
  unreadableSwap: boolean;
  /** The buyback hook the ruleset calls directly, not through the registry. */
  directBuybackHook: Address | null;
}> {
  const [
    ruleset,
    beneficiaryTokenCount,
    reservedTokenCount,
    hookSpecifications,
  ] = await client.readContract({
    address: terminal,
    abi: jbMultiTerminalAbi,
    functionName: "previewPayFor",
    args: [projectId, token, amount, beneficiary, metadata],
  });
  // Only a payment with hook specs needs to know which one is the buyback hook.
  const directBuybackHook =
    hookSpecifications.length > 0
      ? await directBuybackHookOf(client, chainId, projectId, ruleset)
      : null;
  const buybackHook =
    directBuybackHook ??
    (hookSpecifications.length > 0
      ? await resolvedBuybackHookOf(client, chainId, projectId)
      : null);
  const reservedPercent = (ruleset.metadata >> 4n) & 0xffffn;
  const spec = buybackHook
    ? hookSpecifications.find(
        (s) => s.hook.toLowerCase() === buybackHook.toLowerCase(),
      )
    : undefined;
  return {
    preview: effectivePayPreview({
      buybackHook,
      beneficiaryTokenCount,
      reservedTokenCount,
      weight: ruleset.weight,
      reservedPercent,
      hookSpecifications,
    }),
    terminalBeneficiaryTokenCount: beneficiaryTokenCount,
    weight: ruleset.weight,
    buyback: spec ? decodeBuybackPaySpec(spec, reservedPercent) : null,
    unreadableSwap:
      !!spec && !spec.noop && !decodeBuybackPaySpec(spec, reservedPercent),
    directBuybackHook,
  };
}

/** Buyback generations whose pay specs this SDK reads; v1 is decode-only. */
const QUOTABLE_BUYBACKS = ["current", "previous", "v2"] as const;

/**
 * A known buyback hook when the ruleset's pay data hook is that hook itself, or
 * the omnichain deployer forwarding to it, rather than the registry. The hook
 * then reads only metadata keyed to its own address.
 */
// Only this read of the omnichain deployer: its full ABI would weigh on every pay card.
const extraDataHookOfAbi = [
  {
    type: "function",
    name: "extraDataHookOf",
    stateMutability: "view",
    inputs: [
      { name: "projectId", type: "uint256" },
      { name: "rulesetId", type: "uint256" },
    ],
    outputs: [
      {
        name: "hook",
        type: "tuple",
        components: [
          { name: "dataHook", type: "address" },
          { name: "useDataHookForPay", type: "bool" },
          { name: "useDataHookForCashOut", type: "bool" },
        ],
      },
    ],
  },
] as const;

async function directBuybackHookOf(
  client: PublicClient,
  chainId: JBChainId,
  projectId: bigint,
  ruleset: { id: number | bigint; metadata: bigint },
): Promise<Address | null> {
  if (((ruleset.metadata >> 80n) & 1n) === 0n) return null;
  let omnichain: Address;
  try {
    omnichain = v6Address("JBOmnichainDeployer", chainId);
  } catch {
    return null;
  }
  const isBuyback = (a: Address) =>
    isV6Deployment(a, "JBBuybackHook", chainId, QUOTABLE_BUYBACKS);
  const dataHook = getAddress(
    `0x${(ruleset.metadata >> 82n).toString(16).padStart(40, "0").slice(-40)}`,
  );
  if (isBuyback(dataHook)) return dataHook;
  if (dataHook.toLowerCase() !== omnichain.toLowerCase()) return null;
  const extra = await client.readContract({
    address: omnichain,
    abi: extraDataHookOfAbi,
    functionName: "extraDataHookOf",
    args: [projectId, BigInt(ruleset.id)],
  });
  return extra.useDataHookForPay && isBuyback(extra.dataHook)
    ? extra.dataHook
    : null;
}

/** The buyback hook the registry resolves for a project, or null. */
async function resolvedBuybackHookOf(
  client: PublicClient,
  chainId: JBChainId,
  projectId: bigint,
): Promise<Address | null> {
  let registry: Address;
  try {
    registry = v6Address("JBBuybackHookRegistry", chainId);
  } catch {
    return null;
  }
  // A failed read throws: guessing "no hook" would drop the payment's minimum.
  const hook = await client.readContract({
    address: registry,
    abi: jbBuybackHookRegistryAbi,
    functionName: "hookOf",
    args: [projectId],
  });
  return hook === zeroAddress ? null : hook;
}

const maxBigInt = (a: bigint, b: bigint) => (a > b ? a : b);

/** A pay card's whole payment: what to send, what to show, what to require. */
export interface PreparedUserPay {
  metadata: Hex;
  preview: PayPreview;
  minReturnedTokens: bigint;
  /** Always returned by prepareUserPay. Issuance protects the full prepared mint. A buyback
   * discounts only the confirmed swap. A buyback fallback protects mint entitlement when
   * the original preview includes a swap but no protected market quote was accepted. */
  minimumBasis?: "issuance" | "buyback" | "buyback-fallback";
  /**
   * True when a quote could not be read, even on a retry, on a payment the
   * buyback hook would not swap (it mints, or a router converts the payment),
   * so the minimum is only the fallback. Show the payer
   * {@link PAY_QUOTE_FAILED_MESSAGE} and a way to quote again.
   */
  quoteFailed?: boolean;
}

/** What to tell the payer when {@link PreparedUserPay.quoteFailed} is set. */
export const PAY_QUOTE_FAILED_MESSAGE =
  "Couldn't load the market price, so this payment's minimum may be lower than usual.";

/** The line to show, with a Retry, for {@link PaySwapQuoteFailedError}. */
export const PAY_SWAP_QUOTE_FAILED_MESSAGE =
  "The swap quote could not be loaded.";

/**
 * `prepareUserPay` refused a payment the buyback hook would swap: its quote or
 * a read after it failed, even on a retry, came back empty or could not be
 * decoded, or the minimum without a quote is zero. Nothing can be sent until a
 * new prepare succeeds; `cause` holds the read's error, if one failed.
 */
export class PaySwapQuoteFailedError extends Error {
  readonly code = "PAY_SWAP_QUOTE_FAILED";
  declare readonly cause: unknown;

  constructor(cause?: unknown) {
    super(PAY_SWAP_QUOTE_FAILED_MESSAGE);
    this.name = "PaySwapQuoteFailedError";
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: cause,
        configurable: true,
      });
    }
  }
}

const poolKeyOfAbi = [
  {
    type: "function",
    name: "poolKeyOf",
    stateMutability: "view",
    inputs: [
      { name: "projectId", type: "uint256" },
      { name: "terminalToken", type: "address" },
    ],
    outputs: [
      {
        name: "key",
        type: "tuple",
        components: [
          { name: "currency0", type: "address" },
          { name: "currency1", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "tickSpacing", type: "int24" },
          { name: "hooks", type: "address" },
        ],
      },
    ],
  },
] as const;

/**
 * The revert data on viem's error cause chain: `raw` for contract reads,
 * `data` on the RPC's execution-reverted error (code 3) for plain calls. Other
 * errors' `data`, such as a decoder's, is not a revert. The full revert decoder
 * would weigh on every pay card.
 */
function revertDataOf(error: unknown): string | undefined {
  for (
    let e = error as
      | { cause?: unknown; raw?: unknown; data?: unknown; code?: unknown }
      | undefined;
    e;
    e = e.cause as typeof e
  ) {
    if (typeof e.raw === "string") return e.raw;
    if (e.code === 3 && typeof e.data === "string") return e.data;
  }
  return undefined;
}

/** Whether a preview reverted with `JBBuybackHook_SpecifiedSlippageExceeded`. */
function rejectsMinimum(error: unknown): boolean {
  return !!revertDataOf(error)?.startsWith("0xe2d708a9");
}

/**
 * Whether a V4 quote reverted because the pool cannot fill the whole amount:
 * `NotEnoughLiquidity(poolId)`, which the quoter wraps in
 * `UnexpectedRevertBytes(bytes)`. That answer is the pool's state, not a
 * dropped read, so retrying or warning the payer would not change it.
 */
function poolCannotFill(error: unknown): boolean {
  // Selector, then the bytes' offset (0x20) and length (0x24: a selector and
  // a pool ID), then NotEnoughLiquidity's selector.
  return !!revertDataOf(error)?.startsWith(
    `0x6190b2b0${"20".padStart(64, "0")}${"24".padStart(64, "0")}7a5ed734`,
  );
}

/** Default tolerance on the swap portion of a confirmed buyback quote (1%). */
export const PAY_DEFAULT_SLIPPAGE_BPS = 100n;

/**
 * The buyback pool a payment's spec reports, and the terminal token it is
 * keyed to, or null. A router converts the paid token first, so its pool is
 * keyed to another token the project accepts. The pool id is the key's hash,
 * so a match proves the key.
 */
async function buybackPoolOf(
  client: PublicClient,
  {
    chainId,
    hook,
    projectId,
    token,
    poolId,
  }: {
    chainId: JBChainId;
    hook: Address;
    projectId: bigint;
    token: Address;
    poolId: Hex;
  },
) {
  const poolOf = async (terminalToken: Address) => ({
    terminalToken,
    key: await client.readContract({
      address: hook,
      abi: poolKeyOfAbi,
      functionName: "poolKeyOf",
      args: [
        projectId,
        terminalToken.toLowerCase() === NATIVE_TOKEN.toLowerCase()
          ? zeroAddress
          : terminalToken,
      ],
    }),
  });
  const paid = await poolOf(token);
  if (uniswapV4PoolId(paid.key) === poolId) return paid;
  const contexts = await getAccountingContexts(client, { chainId, projectId });
  const pools = await Promise.all(
    contexts
      .filter((c) => c.token.toLowerCase() !== token.toLowerCase())
      .map((c) => poolOf(c.token)),
  );
  return pools.find((p) => uniswapV4PoolId(p.key) === poolId) ?? null;
}

type PreviewPayFor = Extract<
  (typeof jbMultiTerminalAbi)[number],
  { name: "previewPayFor" }
>;
const previewPayForOutputs = jbMultiTerminalAbi.find(
  (item): item is PreviewPayFor =>
    item.type === "function" && item.name === "previewPayFor",
)!.outputs;

// Only these reads of the router and core: their full ABIs would weigh on every pay card.
const routerConversionAbi = [
  {
    type: "function",
    name: "projectIdOf",
    stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "primaryTerminalOf",
    stateMutability: "view",
    inputs: [
      { name: "projectId", type: "uint256" },
      { name: "token", type: "address" },
    ],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "previewTerminalPayOf",
    stateMutability: "view",
    inputs: [
      { name: "destTerminal", type: "address" },
      { name: "projectId", type: "uint256" },
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "beneficiary", type: "address" },
      { name: "metadata", type: "bytes" },
    ],
    outputs: previewPayForOutputs,
  },
  {
    type: "function",
    name: "terminalsOf",
    stateMutability: "view",
    inputs: [{ name: "projectId", type: "uint256" }],
    outputs: [{ name: "", type: "address[]" }],
  },
  {
    type: "function",
    name: "terminalOf",
    stateMutability: "view",
    inputs: [{ name: "projectId", type: "uint256" }],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "ROUTER",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "wrappedNativeToken",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "previewSwapAmountOutOf",
    stateMutability: "view",
    inputs: [
      { name: "tokenIn", type: "address" },
      { name: "tokenOut", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "metadata", type: "bytes" },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
  {
    type: "function",
    name: "discoverBestPool",
    stateMutability: "view",
    inputs: [
      { name: "normalizedTokenIn", type: "address" },
      { name: "normalizedTokenOut", type: "address" },
    ],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "isV4", type: "bool" },
          { name: "v3Pool", type: "address" },
          {
            name: "v4Key",
            type: "tuple",
            components: [
              { name: "currency0", type: "address" },
              { name: "currency1", type: "address" },
              { name: "fee", type: "uint24" },
              { name: "tickSpacing", type: "int24" },
              { name: "hooks", type: "address" },
            ],
          },
        ],
      },
    ],
  },
] as const;

const v3PoolFeeAbi = [
  {
    type: "function",
    name: "fee",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint24" }],
  },
] as const;

/**
 * The router a payment to `terminal` reaches, of any known generation:
 * directly, through a gateway, or through the registry's terminal for the
 * project (which may be a gateway). Null when it reaches no known router. The
 * conversion reads quote that router.
 */
async function reachedRouter(
  client: PublicClient,
  chainId: JBChainId,
  projectId: bigint,
  terminal: Address,
): Promise<Address | null> {
  let reached = terminal;
  if (isV6Deployment(reached, "JBRouterTerminalRegistry", chainId)) {
    reached = await client.readContract({
      address: terminal,
      abi: routerConversionAbi,
      functionName: "terminalOf",
      args: [projectId],
    });
  }
  if (isV6Deployment(reached, "JBRouterTerminalGateway", chainId)) {
    reached = await client.readContract({
      address: reached,
      abi: routerConversionAbi,
      functionName: "ROUTER",
    });
  }
  return isV6Deployment(reached, "JBRouterTerminal", chainId) ? reached : null;
}

/**
 * What the router terminal's swap of the whole payment into `tokenOut` is
 * quoted to return (fee and price impact included), and the floor it reverts
 * below, from the pool the router picks. Null when the route is not that one
 * swap, such as when the router cashes a project token out first.
 */
async function routerConversionOf(
  client: PublicClient,
  {
    chainId,
    router,
    tokenIn,
    tokenOut,
    amount,
  }: {
    chainId: JBChainId;
    router: Address;
    tokenIn: Address;
    tokenOut: Address;
    amount: bigint;
  },
): Promise<{ expected: bigint; floor: bigint } | null> {
  const [sourceProjectId, wrapped] = await Promise.all([
    client.readContract({
      address: v6Address("JBTokens", chainId),
      abi: routerConversionAbi,
      functionName: "projectIdOf",
      args: [tokenIn],
    }),
    client.readContract({
      address: router,
      abi: routerConversionAbi,
      functionName: "wrappedNativeToken",
    }),
  ]);
  // The router cashes a project token out before any swap.
  if (sourceProjectId !== 0n) return null;
  const isNative = (t: Address) =>
    t.toLowerCase() === NATIVE_TOKEN.toLowerCase() ||
    t.toLowerCase() === zeroAddress;
  const wrap = (t: Address) => (isNative(t) ? wrapped : t);
  // The router wraps or unwraps the native token 1:1, without a pool.
  if (wrap(tokenIn).toLowerCase() === wrap(tokenOut).toLowerCase()) return null;
  const [floor, pool] = await Promise.all([
    client.readContract({
      address: router,
      abi: routerConversionAbi,
      functionName: "previewSwapAmountOutOf",
      args: [tokenIn, tokenOut, amount, "0x"],
    }),
    client.readContract({
      address: router,
      abi: routerConversionAbi,
      functionName: "discoverBestPool",
      args: [wrap(tokenIn), wrap(tokenOut)],
    }),
  ]);
  let expected: bigint;
  if (pool.isV4) {
    // V4 pools hold the native token itself, which the router uses for wrapped input.
    const unwrap = (t: Address) =>
      wrap(t).toLowerCase() === wrapped.toLowerCase() ? zeroAddress : t;
    const zeroForOne = uniswapV4SwapDirection({
      poolKey: pool.v4Key,
      tokenIn: unwrap(tokenIn),
      tokenOut: unwrap(tokenOut),
    });
    if (zeroForOne === null) return null;
    try {
      expected = await quoteUniswapV4ExactInputSingle(client, {
        chainId,
        poolKey: pool.v4Key,
        zeroForOne,
        amountIn: amount,
      });
    } catch (error) {
      if (poolCannotFill(error)) return null;
      throw error;
    }
  } else {
    expected = await quoteUniswapV3ExactInputSingle(client, {
      chainId,
      tokenIn: wrap(tokenIn),
      tokenOut: wrap(tokenOut),
      fee: await client.readContract({
        address: pool.v3Pool,
        abi: v3PoolFeeAbi,
        functionName: "fee",
      }),
      amountIn: amount,
    });
  }
  return expected >= floor ? { expected, floor } : null;
}

/**
 * The destination terminal's preview of a router payment whose conversion
 * returns what it is quoted to, and the router's floor. Null when the route is
 * not one swap of the whole payment.
 */
async function quotedRoutePreviewOf(
  client: PublicClient,
  {
    chainId,
    router,
    projectId,
    tokenIn,
    tokenOut,
    amount,
    beneficiary,
    metadata,
  }: {
    chainId: JBChainId;
    /** The router the payment reaches, which quotes the conversion. */
    router: Address;
    projectId: bigint;
    tokenIn: Address;
    tokenOut: Address;
    amount: bigint;
    beneficiary: Address;
    metadata: Hex;
  },
) {
  const conversion = await routerConversionOf(client, {
    chainId,
    router,
    tokenIn,
    tokenOut,
    amount,
  });
  if (!conversion) return null;
  const destination = await client.readContract({
    address: v6Address("JBDirectory", chainId),
    abi: routerConversionAbi,
    functionName: "primaryTerminalOf",
    args: [projectId, tokenOut],
  });
  const [, beneficiaryTokenCount, reservedTokenCount, specs] =
    await client.readContract({
      address: router,
      abi: routerConversionAbi,
      functionName: "previewTerminalPayOf",
      args: [
        destination,
        projectId,
        tokenOut,
        conversion.expected,
        beneficiary,
        metadata,
      ],
    });
  return {
    preview: { beneficiaryTokenCount, reservedTokenCount },
    specs,
    floor: conversion.floor,
  };
}

/**
 * The buyback spec the destination returns when the router's conversion
 * returns what it is quoted to, and the router's floor. The hook's input is
 * the conversion less anything taken before it, such as an NFT split, and the
 * hook mints instead of swapping once minting that input reaches a fixed
 * minimum, so the minimum is set from this spec. Null when the route is not
 * one swap of the whole payment.
 */
async function routedBuybackSpecOf(
  client: PublicClient,
  {
    hook,
    reservedPercent,
    swaps,
    ...route
  }: Parameters<typeof quotedRoutePreviewOf>[1] & {
    hook: Address;
    reservedPercent: bigint;
    /** The hook would swap: a swap this cannot read throws. */
    swaps: boolean;
  },
): Promise<{ spec: BuybackPaySpec; floor: bigint } | null> {
  const routed = await quotedRoutePreviewOf(client, route);
  if (!routed) return null;
  const raw = routed.specs.find(
    (s) => s.hook.toLowerCase() === hook.toLowerCase(),
  );
  const spec = raw && decodeBuybackPaySpec(raw, reservedPercent);
  // A swap the destination reports but this cannot read has no safe minimum.
  if (swaps && raw && !raw.noop && !spec) {
    throw new PaySwapQuoteFailedError();
  }
  return spec ? { spec, floor: routed.floor } : null;
}

/**
 * Prepare a person's payment with {@link buildUserPayMetadata}: preview it,
 * and set the minimum the terminal enforces on the beneficiary's balance.
 *
 * When the project's buyback hook would swap, this quotes its pool (fee and
 * price impact included) and sends the slippage-floored quote as an explicit
 * minimum, so the payer gets the pool's rate whenever it
 * beats minting. The hook compares that minimum to the swap output plus the
 * leftover mint: the whole leftover mint when the swapped tokens go through
 * the reserved split (`skipSplits` false, and always on hook 1.1.1, which
 * ignores `skipSplits`), its beneficiary share when they skip it. The
 * terminal minimum is the beneficiary's part of that guarantee, plus what the
 * terminal issues itself (such as for NFT splits). The quoted payment is
 * previewed again first, and stays on the mint path if the hook would not
 * swap with that minimum. Without a quote the hook routes by its TWAP floor,
 * which reaches zero on large buys against a thin pool and sends them to
 * minting even when the pool pays far more.
 *
 * Behind a router terminal, its registry or its gateway, when the router
 * converts the paid token first with one swap, the pool is the one in the
 * token it converts to, quoted on what that swap is quoted to return. If the
 * conversion returns noticeably less, the hook's minimum reverts the payment.
 * If it returns more, the hook mints once minting reaches the minimum, which
 * happens only when the pool beats minting by less than `slippageBps` plus
 * that gain. The payer still receives at least the minimum, and no fixed
 * minimum avoids this when the pool's edge is inside the conversion's
 * uncertainty. Other routes, such as cashing a project token out first, keep
 * the fallback. When the project has no buyback hook and accepts one token,
 * the minimum is what minting the quoted conversion issues, instead of the
 * router's floor.
 *
 * Otherwise (no pool, or a pool that cannot fill the swap) the minimum is the
 * payer's mint entitlement when the hook would swap, since the hook never
 * settles below it, and the terminal's own issuance when it would not. When
 * the hook would swap, a quote or read that fails twice, comes back empty or
 * cannot be decoded, or a mint entitlement that floors to zero, throws
 * {@link PaySwapQuoteFailedError} instead: a swap never goes out on a minimum
 * a failed read set, or on none. On a payment the hook would not swap, reads
 * that fail twice return `quoteFailed`, so the app can say the pool's rate is
 * not protected. If the payment then
 * reverts, {@link decodePayFailure} says why. To let the payer accept less,
 * prepare again with a larger `slippageBps`: the hook's minimum is in the
 * metadata, so lowering `minReturnedTokens` alone does not relax it.
 *
 * When the ruleset calls buyback hook 1.4 directly (or through the omnichain
 * deployer) instead of through the registry, the metadata is keyed to the hook,
 * which reads nothing else.
 *
 * @param args.slippageBps Tolerance on a confirmed buyback swap quote. Issuance is protected
 * in full, including when a router converts the payment first. Defaults to {@link PAY_DEFAULT_SLIPPAGE_BPS}.
 * @param args.skipSplits Whether the beneficiary keeps the swapped tokens
 * without the reserved split. Defaults to true, as a person's pay card does;
 * pass false for payments that should honor the project's splits, such as
 * fees or revenue routed into a project.
 */
export async function prepareUserPay(
  client: PublicClient,
  {
    tiers,
    slippageBps = PAY_DEFAULT_SLIPPAGE_BPS,
    skipSplits = true,
    ...args
  }: PayArgs & {
    tiers?: UserPayTiers;
    slippageBps?: bigint;
    skipSplits?: boolean;
  },
): Promise<PreparedUserPay> {
  requireSlippageBps(slippageBps);
  const { chainId, projectId, token } = args;
  let metadata = buildUserPayMetadata({ chainId, tiers, skipSplits });
  let read = await readPay(client, { ...args, metadata });
  // The direct hook ignores the registry's entry: preview again with its own.
  const hook = read.directBuybackHook;
  if (hook) {
    metadata = buildUserPayMetadata({ chainId, tiers, skipSplits, hook });
    read = await readPay(client, { ...args, metadata });
  }
  const {
    preview,
    terminalBeneficiaryTokenCount,
    weight,
    buyback,
    unreadableSwap,
  } = read;
  if (unreadableSwap) {
    throw new Error(
      "The project's buyback hook swaps with an unknown specification, so no safe minimum can be set.",
    );
  }
  const isRouter =
    args.terminal.toLowerCase() !==
    v6Address("JBMultiTerminal", chainId).toLowerCase();
  const swaps = !!buyback && !buyback.noop && buyback.amountToSwapWith !== 0n;
  // A direct terminal can issue additional tokens alongside the buyback hook. A router's
  // preview already folds the hook's tokens into its count, so do not add those twice.
  const mintMinimum = swaps
    ? mintEntitlementOf(buyback, weight) +
      (isRouter ? 0n : terminalBeneficiaryTokenCount)
    : preview.beneficiaryTokenCount;
  const fallback: PreparedUserPay = {
    metadata,
    preview,
    minReturnedTokens: mintMinimum,
    minimumBasis: swaps ? "buyback-fallback" : "issuance",
  };
  const mintPath = (): PreparedUserPay => {
    if (swaps && fallback.minReturnedTokens === 0n) {
      throw new PaySwapQuoteFailedError();
    }
    return fallback;
  };
  // Reads on a swap route go through a watched client, one per attempt, that
  // records a read that fails, comes back empty or resolves to nothing, so a
  // lost read is told apart from a route that does not apply (no quoter, an
  // amount out of range).
  const watch = () => {
    const attempt = { readFailed: false };
    const lost = (error: unknown): never => {
      attempt.readFailed = true;
      throw error;
    };
    const reads = (
      !swaps
        ? client
        : {
            ...client,
            async readContract(parameters: unknown) {
              let result: unknown;
              try {
                result = await client.readContract(parameters as never);
              } catch (error) {
                lost(error);
              }
              return result ?? lost(new Error("The read returned nothing."));
            },
            async call(parameters: unknown) {
              let result: Awaited<ReturnType<PublicClient["call"]>> | undefined;
              try {
                result = await client.call(parameters as never);
              } catch (error) {
                lost(error);
              }
              if (!result?.data) attempt.readFailed = true;
              return result;
            },
          }
    ) as PublicClient;
    return { attempt, reads };
  };
  // A failed read is retried once: a dropped request must not silently weaken
  // the minimum.
  const withRetry = async (
    prepare: (reads: PublicClient) => Promise<PreparedUserPay>,
  ): Promise<PreparedUserPay> => {
    try {
      return await prepare(watch().reads);
    } catch {
      const { attempt, reads } = watch();
      try {
        return await prepare(reads);
      } catch (error) {
        if (error instanceof PaySwapQuoteFailedError) throw error;
        // Only this module's own plain errors mean the route does not apply;
        // viem's errors and malformed answers (a TypeError) are failed reads.
        if (
          swaps &&
          (attempt.readFailed ||
            Object.getPrototypeOf(error) !== Error.prototype)
        ) {
          throw new PaySwapQuoteFailedError(error);
        }
        return { ...mintPath(), quoteFailed: true };
      }
    }
  };
  if (!buyback && isRouter) {
    // The router previews minting on its conversion's floor, which sits up to
    // its sigmoid slippage below the pool's quote. Require what minting the
    // quoted conversion issues when the router has only that route: the
    // project's one terminal is the multi-terminal, accepting one token, and
    // the payment reaches the router these reads quote.
    // ponytail: one accepted token only; multi-token projects need the
    // router's route pick exposed.
    return withRetry(async () => {
      const [terminals, contexts, router] = await Promise.all([
        client.readContract({
          address: v6Address("JBDirectory", chainId),
          abi: routerConversionAbi,
          functionName: "terminalsOf",
          args: [projectId],
        }),
        getAccountingContexts(client, { chainId, projectId }),
        reachedRouter(client, chainId, projectId, args.terminal),
      ]);
      const tokenOut = contexts.length === 1 ? contexts[0].token : null;
      if (
        !router ||
        !tokenOut ||
        terminals.length !== 1 ||
        terminals[0].toLowerCase() !==
          v6Address("JBMultiTerminal", chainId).toLowerCase()
      ) {
        return fallback;
      }
      const routed = await quotedRoutePreviewOf(client, {
        chainId,
        router,
        projectId,
        tokenIn: token,
        tokenOut,
        amount: args.amount,
        beneficiary: args.beneficiary,
        metadata,
      });
      if (!routed) return fallback;
      return {
        metadata,
        preview: routed.preview,
        minReturnedTokens: routed.preview.beneficiaryTokenCount,
        minimumBasis: "issuance",
      };
    });
  }
  if (!buyback || buyback.amountToSwapWith === 0n) return fallback;

  return withRetry(async (watched) => {
    const pool = await buybackPoolOf(watched, {
      chainId,
      hook: buyback.hook,
      projectId,
      token,
      poolId: buyback.poolId,
    });
    if (!pool) return mintPath();
    let swap = buyback;
    if (pool.terminalToken !== token) {
      // A router converts the payment first, and its preview gave the hook the
      // router's slippage floor. A minimum quoted on that would let a normal
      // conversion mint while the pool pays more, so quote what the hook
      // receives when the conversion returns its quote. A conversion well
      // below its quote then fails with a reason.
      // A terminal that reaches no router we know gets no quote: another router's would not bind it.
      const router = await reachedRouter(
        watched,
        chainId,
        projectId,
        args.terminal,
      );
      if (!router) return mintPath();
      const routed = await routedBuybackSpecOf(watched, {
        chainId,
        router,
        projectId,
        tokenIn: token,
        tokenOut: pool.terminalToken,
        amount: args.amount,
        beneficiary: args.beneficiary,
        metadata,
        hook: buyback.hook,
        reservedPercent: buyback.reservedPercent,
        swaps,
      });
      // The floor preview must be this route's: no more than the floor reached the hook.
      if (
        !routed ||
        routed.floor < buyback.amountToSwapWith ||
        routed.spec.poolId !== buyback.poolId
      ) {
        return mintPath();
      }
      swap = routed.spec;
    }
    let quote: bigint;
    try {
      quote = await quoteUniswapV4ExactInputSingle(watched, {
        chainId,
        poolKey: pool.key,
        zeroForOne: !swap.projectTokenIs0,
        amountIn: swap.amountToSwapWith,
      });
    } catch (error) {
      // The hook mints when its pool cannot fill, so the mint minimum holds.
      if (poolCannotFill(error)) return mintPath();
      throw error;
    }
    const minimumSwapAmountOut = maxBigInt(
      slippageFloor(quote, slippageBps),
      swap.minimumSwapAmountOut,
    );
    if (minimumSwapAmountOut > quote) {
      // On an active swap, never replace a stricter hook floor with a weaker mint minimum.
      if (swaps) throw new PaySwapQuoteFailedError();
      return mintPath();
    }
    // The pool loses to minting: leave the payment on the mint path.
    if (minimumSwapAmountOut <= swap.tokenCountWithoutHook) return mintPath();
    const quotedMetadata = buildUserPayMetadata({
      chainId,
      tiers,
      minimumSwapAmountOut,
      skipSplits,
      ...(hook ? { hook } : {}),
    });
    // The hook rejects a minimum it cannot route, such as on a pool with no
    // liquidity in range, and then the payment stays on the mint path.
    let quotedPreview;
    try {
      quotedPreview = await watched.readContract({
        address: args.terminal,
        abi: jbMultiTerminalAbi,
        functionName: "previewPayFor",
        args: [projectId, token, args.amount, args.beneficiary, quotedMetadata],
      });
    } catch (error) {
      if (rejectsMinimum(error)) return mintPath();
      throw error;
    }
    const [, quotedBeneficiaryCount, quotedReservedCount, quotedSpecs] =
      quotedPreview;
    // It must still swap, and in the quoted pool: a router may pick another route.
    const quotedSpec = quotedSpecs.find(
      (s) => s.hook.toLowerCase() === buyback.hook.toLowerCase(),
    );
    const decodedQuote =
      quotedSpec && decodeBuybackPaySpec(quotedSpec, buyback.reservedPercent);
    if (swaps && quotedSpec && !quotedSpec.noop && !decodedQuote) {
      throw new PaySwapQuoteFailedError();
    }
    if (
      !quotedSpec ||
      quotedSpec.noop ||
      !decodedQuote ||
      decodedQuote.amountToSwapWith === 0n ||
      decodedQuote.poolId !== buyback.poolId
    ) {
      return mintPath();
    }
    // A router folds the hook's estimate into its counts, so only the
    // multi-terminal's own counts are known to be its issuance.
    const issuedByTerminal: PayPreview = isRouter
      ? { beneficiaryTokenCount: 0n, reservedTokenCount: 0n }
      : {
          beneficiaryTokenCount: quotedBeneficiaryCount,
          reservedTokenCount: quotedReservedCount,
        };
    const directMint = directMintOf(swap, weight);
    // The swapped tokens skip the split, or are reminted through it with the
    // direct mint. The terminal's own issuance, such as for NFT splits, adds.
    const settle = (swapTokenCount: bigint): PayPreview => {
      const split = swap.skipSplits
        ? splitOf(directMint, swap.reservedPercent)
        : splitOf(swapTokenCount + directMint, swap.reservedPercent);
      return {
        beneficiaryTokenCount:
          (swap.skipSplits ? swapTokenCount : 0n) +
          split.beneficiaryTokenCount +
          issuedByTerminal.beneficiaryTokenCount,
        reservedTokenCount:
          split.reservedTokenCount + issuedByTerminal.reservedTokenCount,
      };
    };
    return {
      metadata: quotedMetadata,
      preview: settle(quote),
      minReturnedTokens: settle(minimumSwapAmountOut).beneficiaryTokenCount,
      minimumBasis: "buyback",
    };
  });
}

/**
 * Build pay metadata instructing a project's JB721 tiers hook to mint specific tiers.
 *
 * The tier payload is `abi.encode(bool allowOverspending, uint16[] tierIdsToMint)`,
 * keyed by the hook's metadata id (`bytes4(bytes20(metadataIdTarget) ^
 * bytes20(keccak256("pay")))`) and packed into the JBMetadataResolver
 * word-offset-table format.
 *
 * @param args.metadataIdTarget The hook's `METADATA_ID_TARGET` — the shared
 * *implementation* address, NOT the project's clone hook address (see
 * {@link get721MetadataIdTarget}). Passing the clone address makes the hook ignore
 * the tiers and the payment mints ZERO NFTs (it succeeds, minting only tokens).
 * @param args.hookAddress Deprecated alias for `metadataIdTarget`. Only correct
 * when it already holds `METADATA_ID_TARGET`; prefer `metadataIdTarget`.
 * @param args.tierIdsToMint The tier ids to mint, one entry per NFT.
 * @param args.allowOverspending Whether payment beyond the tiers' total price is
 * allowed (excess mints no NFT). Defaults to true. Note the hook still gates this
 * on its store's `preventOverspending` flag.
 * @returns The metadata to pass as `pay`'s `metadata` argument.
 */
export function build721PayMetadata({
  metadataIdTarget,
  hookAddress,
  tierIdsToMint,
  allowOverspending = DEFAULT_ALLOW_OVERSPENDING,
}: {
  metadataIdTarget?: Address;
  /** @deprecated Use `metadataIdTarget`. */
  hookAddress?: Address;
  tierIdsToMint: bigint[];
  allowOverspending?: boolean;
}): Hex {
  const target = metadataIdTarget ?? hookAddress;
  if (!target) {
    throw new Error("build721PayMetadata requires metadataIdTarget");
  }

  const tierPayload = encodeAbiParameters(
    [{ type: "bool" }, { type: "uint16[]" }],
    [allowOverspending, tierIdsToMint.map(Number)],
  );

  return createHookMetadata(
    [hookMetadataId(target, "pay")],
    [tierPayload],
  ) as Hex;
}

/**
 * Encode the three-word pay quote required by buyback hook 1.4.0.
 * An explicit minimum is a settlement guarantee; zero uses the oracle floor,
 * whose underfill unwinds the swap and falls back to minting. Resolve the
 * project's actual hook before selecting this metadata target.
 */
export function buildBuybackPayMetadata({
  hook,
  amountToSwapWith,
  minimumSwapAmountOut,
  skipSplits = false,
}: {
  hook: Address;
  amountToSwapWith: bigint;
  minimumSwapAmountOut: bigint;
  skipSplits?: boolean;
}): Hex {
  return createHookMetadata(
    [hookMetadataId(hook, "pay")],
    [
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
        [amountToSwapWith, minimumSwapAmountOut, skipSplits],
      ),
    ],
  );
}

/** The 721 tiers a payment buys. */
export interface UserPayTiers {
  metadataIdTarget: Address;
  tierIdsToMint: bigint[];
  allowOverspending?: boolean;
}

/**
 * The pay metadata a person's pay card sends: the buyback registry's quote
 * `(0, minimumSwapAmountOut, skipSplits)`, plus the 721 tiers when the
 * payment buys NFTs. Prefer {@link prepareUserPay}, which picks the minimum
 * and the hook. `hook` keys the quote to a buyback hook the ruleset calls
 * directly instead of to the registry.
 *
 * The registry rekeys its quote to the project's resolved hook. On buyback 1.4
 * the hook buys from the pool only when that gives the payer more than their
 * share of a mint. With `skipSplits` true (the default) it hands the swapped
 * tokens over without the reserved split; with false they go through the
 * split. Minting always goes through the split. A zero swap amount swaps the
 * whole payment. A zero minimum routes by the hook's TWAP floor; a nonzero one
 * replaces it and reverts below it. The terminal's `minReturnedTokens` checks
 * the beneficiary's balance change, which counts the swapped tokens.
 */
export function buildUserPayMetadata({
  chainId,
  tiers,
  minimumSwapAmountOut = 0n,
  skipSplits = true,
  hook = v6Address("JBBuybackHookRegistry", chainId),
}: {
  chainId: JBChainId;
  tiers?: UserPayTiers;
  minimumSwapAmountOut?: bigint;
  skipSplits?: boolean;
  hook?: Address;
}): Hex {
  const ids = [hookMetadataId(hook, "pay")];
  const data: Hex[] = [
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
      [0n, minimumSwapAmountOut, skipSplits],
    ),
  ];
  if (tiers && tiers.tierIdsToMint.length > 0) {
    ids.push(hookMetadataId(tiers.metadataIdTarget, "pay"));
    data.push(
      encodeAbiParameters(
        [{ type: "bool" }, { type: "uint16[]" }],
        [
          tiers.allowOverspending ?? DEFAULT_ALLOW_OVERSPENDING,
          tiers.tierIdsToMint.map(Number),
        ],
      ),
    );
  }
  return createHookMetadata(ids, data);
}
