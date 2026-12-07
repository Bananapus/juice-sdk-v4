"use client";

import {
  decodeFunctionData,
  encodeFunctionData,
  formatEther,
  toFunctionSelector,
  toFunctionSignature,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
} from "viem";
import type { PrettyStep } from "./decode.js";
import type { ReviewContextRow, ReviewModel } from "./model.js";

export type { FundingChainOption } from "./reviewQueue.js";
export {
  registerFundingChainSelectionHandler,
  requireFundingChainSelection,
  TransactionReviewCancelledError,
} from "./reviewQueue.js";

/**
 * How review prompts name a chain and link its explorer. Apps pass their own
 * chain display, which also keeps a chain table out of the review bundle.
 */
export type TransactionReviewDisplay = {
  chainName: (chainId: number) => string;
  explorerOrigin: (chainId: number) => string | null;
};

export type TransactionReviewCall = {
  chainId: number;
  to: Address;
  data: Hex;
  value?: bigint;
  /** The gas limit the wallet or forwarder signs, when it is fixed before review. */
  gas?: bigint;
  /** A Safe proposal's signed `safeTxGas`. At 0 the Safe transaction reverts if this call fails. */
  safeTxGas?: bigint;
  from?: Address;
  abi?: Abi;
  functionName?: string;
  args?: readonly unknown[];
  /** Plain-language action shown above the decoded call. */
  label?: string;
  /** Optional known contract name. The full address is always shown too. */
  contractName?: string;
  /** The calls a batching destination (MultiSend) makes in order, decoded by the caller. */
  calls?: readonly TransactionReviewCall[];
  /** For a Safe proposal: the arg indexes a queued proposal it adopts may differ in. */
  adoptIgnoringArgs?: readonly number[];
};

/**
 * A signature the action asks for: the exact typed data or text the wallet
 * signs, and what it lets run.
 */
export type TransactionReviewSignature = {
  kind: "safe-tx" | "forward-request" | "permit2" | "message";
  chainId: number;
  /** The exact EIP-712 typed data, for every kind but a message. */
  typedData?: unknown;
  /** The exact text, for a message. */
  message?: string;
  /** The calls the signature lets someone run, decoded. */
  calls?: readonly TransactionReviewCall[];
  /** What it authorizes, in rows (Permit2's token, amount, spender and expiry). */
  steps?: readonly PrettyStep[];
};

export type TransactionReviewRequest = {
  calls: readonly TransactionReviewCall[];
  /** Signed after confirm, before the first call is sent. */
  signatures?: readonly TransactionReviewSignature[];
  title?: string;
  description?: string;
  confirmLabel?: string;
  /** Distinguishes a wallet transaction from an authorization which a relayer/Safe will submit. */
  kind?: "transaction" | "authorization";
  /** Exact typed data committed by a Safe/relayer signature, when applicable. */
  authorization?: unknown;
  /** The site's summary rows, shown first. Display only: never part of a call. */
  context?: readonly ReviewContextRow[];
};

/** "Base (~0.000123 ETH)": a chain and the relay fee quoted on it. */
export function fundingChainLabel(
  chainName: string,
  amountWei: bigint,
): string {
  const exact = formatEther(amountWei);
  const shown = new Intl.NumberFormat("en-US", {
    maximumSignificantDigits: 3,
  }).format(Number(exact));
  return `${chainName} (${shown === exact ? "" : "~"}${shown} ETH)`;
}

/** An ABI parameter with every name removed, so tuples decode by position and none can shadow another. */
const unnamed = (parameter: AbiParameter): AbiParameter =>
  ({
    type: parameter.type,
    ...("components" in parameter
      ? { components: parameter.components.map(unnamed) }
      : {}),
  }) as AbiParameter;

/** Positional values keyed by their ABI names, or left in order when a name is missing or repeated. */
function byName(
  parameters: readonly AbiParameter[],
  values: readonly unknown[],
) {
  const shaped = parameters.map((parameter, index) =>
    shape(parameter, values[index]),
  );
  const names = parameters.map((parameter) => parameter.name ?? "");
  return names.every(Boolean) && new Set(names).size === names.length
    ? Object.fromEntries(names.map((name, index) => [name, shaped[index]]))
    : shaped;
}

/** A decoded value with its tuples named, through any depth of arrays. */
function shape(parameter: AbiParameter, value: unknown): unknown {
  const array = /^(.*)\[\d*\]$/.exec(parameter.type);
  if (array) {
    const item = { ...parameter, type: array[1] } as AbiParameter;
    return (value as readonly unknown[]).map((entry) => shape(item, entry));
  }
  return parameter.type === "tuple" && "components" in parameter
    ? byName(parameter.components, value as readonly unknown[])
    : value;
}

/**
 * What a call's calldata says, beside the bytes: the contract's name as the
 * app knows it, and the function and its arguments. The function is the one
 * ABI signature the selector names (none is given when two differ), and the
 * arguments are decoded from `data` itself, never taken from the app's own
 * `args`; they are given only when they encode back to exactly `data`.
 */
function decodedCallFields(call: TransactionReviewCall) {
  const contract = call.contractName ? { contract: call.contractName } : {};
  try {
    const selector = call.data.slice(0, 10).toLowerCase();
    const matches = (call.abi ?? []).filter(
      (entry): entry is AbiFunction =>
        entry.type === "function" && toFunctionSelector(entry) === selector,
    );
    if (!matches.length) return contract;
    const signature = toFunctionSignature(matches[0]);
    if (matches.some((entry) => toFunctionSignature(entry) !== signature)) {
      return contract;
    }
    const fn = { ...matches[0], inputs: matches[0].inputs.map(unnamed) };
    const args = decodeFunctionData({ abi: [fn], data: call.data }).args ?? [];
    const encoded = encodeFunctionData({
      abi: [fn],
      functionName: fn.name,
      args,
    });
    if (encoded.toLowerCase() !== call.data.toLowerCase()) return contract;
    return {
      ...contract,
      function: signature,
      args: byName(matches[0].inputs, args),
    };
  } catch {
    return contract;
  }
}

export function transactionReviewJson(
  request: TransactionReviewRequest,
): string {
  const transactions = request.calls.map((call) => ({
    chainId: call.chainId,
    from: call.from,
    to: call.to,
    value: `0x${(call.value ?? 0n).toString(16)}`,
    ...(call.gas === undefined ? {} : { gas: `0x${call.gas.toString(16)}` }),
    ...(call.safeTxGas === undefined
      ? {}
      : { safeTxGas: `0x${call.safeTxGas.toString(16)}` }),
    ...decodedCallFields(call),
    data: call.data,
  }));
  const calls = transactions.length === 1 ? transactions[0] : { transactions };
  const signatures = request.signatures?.map((signature) =>
    signature.typedData === undefined
      ? { message: signature.message }
      : { typedData: signature.typedData },
  );
  const { authorization } = request;
  const payload =
    signatures?.length || authorization
      ? {
          ...(signatures?.length ? { signatures } : {}),
          ...(authorization ? { authorization } : {}),
          ...(transactions.length === 0
            ? {}
            : signatures?.length
              ? { calls }
              : { resultingCall: calls }),
        }
      : calls;
  return JSON.stringify(
    payload,
    (_, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

/** A website/-style prompt which keeps the exact reviewed RPC call intact. */
const ETHERSCAN_SKILL_LINE =
  "If your agent has Etherscan's skills installed (`npx skills add etherscan/skills`), run `etherscan-contract-review` on each target address to pull its verified source, proxy roles, and privileged controls before decoding. Otherwise work from the explorer pages.";

/**
 * The post-transaction counterpart of the review prompt: a mined tx the user
 * wants explained (or diagnosed) from explorer evidence. Points at Etherscan's
 * transaction-debugger skill when the reader's agent has it, and degrades to
 * the explorer page when it doesn't.
 */
export function buildTransactionDebugPrompt(
  calls: { chainId: number; txHash: string }[],
  { chainName: displayChainName, explorerOrigin }: TransactionReviewDisplay,
): string {
  const lines = [
    "A Juicebox V6 transaction (the nana V6 / revnet V6 protocol release, not an older Juicebox version) was mined. Explain what happened in it and whether it did what a Juicebox user would expect.",
    "",
  ];
  calls.forEach((call) => {
    const explorer = explorerOrigin(call.chainId);
    lines.push(
      `- ${displayChainName(call.chainId)} (chain ${call.chainId}): ${explorer ? `${explorer}/tx/${call.txHash}` : call.txHash}`,
    );
  });
  lines.push(
    "",
    "If your agent has Etherscan's skills installed (`npx skills add etherscan/skills`), use `etherscan-transaction-debugger` in security mode on each hash. Otherwise work from the explorer page: receipt status, decoded input, event logs, and internal transactions.",
    "",
    "Verify contract source only against the Juicebox V6 repositories: https://github.com/Bananapus/version-6 (repositories ending in `-v6`; same-named repositories without that suffix are older versions).",
    "",
    "Report the decoded method and arguments, every native and token movement with its recipient, every permission, ownership, or ruleset change, and, if it reverted, the narrowest root cause the evidence supports. Mark each claim observed, derived, or inferred. Never invent a function name, amount, or revert reason. End with one line: what the transaction did in plain English, and anything that looks wrong.",
  );
  return lines.join("\n");
}

/** The audit prompt for a request, or for the model core built from one (its `rawJson` is the same payload). */
export function buildTransactionReviewPrompt(
  request: TransactionReviewRequest | ReviewModel,
  { explorerOrigin }: Pick<TransactionReviewDisplay, "explorerOrigin">,
): string {
  const payload =
    "rawJson" in request ? request.rawJson : transactionReviewJson(request);
  const lines: string[] = [
    "I'm about to authorize a blockchain action in a Juicebox V6 app (the nana V6 / revnet V6 protocol release, not an older Juicebox version). Act as a careful security reviewer. Independently verify the payload against the deployed contracts and V6 source, confirm it matches my intent, and give a go/no-go. Assume the UI could be spoofed; trust the onchain call and verified V6 source over the page.",
    "",
    "Exact app-controlled transaction payload:",
    "```json",
    payload,
    "```",
    "",
  ];

  if (typeof window !== "undefined") {
    lines.push("Audit the app build I am using:");
    lines.push(`- Page: ${window.location.href}`);
    lines.push(
      "- Confirm this page builds exactly the destination, native value, and calldata above, with no hidden or substituted call.",
    );
    lines.push("");
  }

  lines.push("Verify the contracts and protocol version:");
  lines.push(
    "- Juicebox V6 ecosystem source: https://github.com/Bananapus/version-6",
  );
  lines.push(
    "- Use only V6 repositories (normally ending in `-v6`); same-named repositories without that suffix may be older and incompatible.",
  );
  lines.push(`- ${ETHERSCAN_SKILL_LINE}`);
  request.calls.forEach((call, index) => {
    // Apps pass their one explorer registry; a second copy once drifted on OP mainnet.
    const explorer = explorerOrigin(call.chainId);
    const prefix =
      request.calls.length > 1 ? `Transaction ${index + 1}` : "Target";
    lines.push(
      explorer
        ? `- ${prefix} onchain: ${explorer}/address/${call.to}`
        : `- ${prefix}: chain ${call.chainId}, address ${call.to}`,
    );
  });
  lines.push("");
  lines.push("Check specifically:");
  lines.push(
    "1. Decode the calldata selector and every argument. Explain in plain English what state, permissions, ownership, tokens, or funds can change.",
  );
  lines.push(
    "2. Verify the chain ID, `to` address, native `value`, calldata, and any `gas` or `safeTxGas` exactly. Flag any unexpected non-zero value or unknown target.",
  );
  lines.push(
    "3. Identify every beneficiary, recipient, spender, operator, owner, hook, terminal, and permission-bearing address in the decoded arguments.",
  );
  lines.push(
    "4. Warn about unlimited approvals, arbitrary-call capability, delegatecalls, ownership transfers, permission grants, upgradeability, or drain paths.",
  );
  lines.push(
    "5. For multiple chains, confirm the intended change is consistent and that no extra chain or call was added.",
  );
  lines.push(
    "6. For a Relayr or Safe authorization, separate what I sign now from the later onchain execution. A Safe `safeTxGas` of 0 makes the Safe transaction revert if the call fails; a nonzero value lets it execute and record the failure.",
  );
  lines.push("");
  lines.push(
    "Before your verdict, quiz me with 2–4 short plain-English questions about what I expect to happen (what changes, who receives or controls what, how much value moves, and on which chain). Wait for my answers, compare them with the decoded payload, and flag every mismatch.",
  );
  lines.push("");
  lines.push(
    "End with one verdict: SAFE TO SIGN / DO NOT SIGN / NEEDS MORE INFO, followed by the most important reasons. If the target is not a recognizable verified Juicebox V6 deployment, say so explicitly.",
  );
  return lines.join("\n");
}
