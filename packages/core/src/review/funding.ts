import { formatEther, type Address } from "viem";
import { ReviewLineError } from "./lineError.js";

/**
 * Whether a wallet holds the ETH an action needs, read from its balance. A
 * node's own "insufficient funds" answer is no evidence: a gateway may report
 * every failed call in the same words. A balance that cannot be read is
 * unknown, never zero, so it refuses nothing.
 */

/** "0.0105 ETH", or "~0.0439 ETH" when rounded to three significant digits. */
export function ethAmount(wei: bigint): string {
  const exact = formatEther(wei);
  const shown = new Intl.NumberFormat("en-US", {
    maximumSignificantDigits: 3,
  }).format(Number(exact));
  return `${shown === exact ? "" : "~"}${shown} ETH`;
}

/** Two amounts to tell apart: rounded as elsewhere, or exact when rounding makes them read alike. */
function apart(a: bigint, b: bigint): [string, string] {
  const rounded: [string, string] = [ethAmount(a), ethAmount(b)];
  return a === b || rounded[0].replace("~", "") !== rounded[1].replace("~", "")
    ? rounded
    : [`${formatEther(a)} ETH`, `${formatEther(b)} ETH`];
}

type BalanceClient = {
  getBalance(args: { address: Address }): Promise<bigint>;
  chain?: { id?: number; name?: string };
};

/** The order chains are named in. */
const CHAIN_ORDER = [1, 8453, 42161, 10, 11155111, 84532, 421614, 11155420];

/**
 * The chain's name as its client gives it. This module stays free of core's
 * chain table: the Relayr rules load it on pages that load nothing else.
 */
function chainNameOf(
  client: { chain?: { name?: string } } | undefined,
  chainId: number,
): string {
  return client?.chain?.name ?? `chain ${chainId}`;
}

/** `account`'s ETH on `chainId`, or null when it cannot be read. */
async function balanceOn(
  chainId: number,
  account: Address,
  clientFor: (chainId: number) => BalanceClient,
): Promise<{ balance: bigint; name: string } | null> {
  try {
    const client = clientFor(chainId);
    // Another chain's client says nothing about this one.
    if (client.chain?.id !== undefined && client.chain.id !== chainId)
      return null;
    const balance = await client.getBalance({ address: account });
    return typeof balance === "bigint"
      ? { balance, name: chainNameOf(client, chainId) }
      : null;
  } catch {
    return null;
  }
}

/**
 * The line for `account` holding less than `amount` on the chain, or null when
 * it holds enough or its balance cannot be read. `what` opens the amount:
 * "This sends", "The payment is".
 */
export async function shortfallLine(
  client: BalanceClient,
  chainId: number,
  account: Address,
  amount: bigint,
  what: string,
): Promise<ReviewLineError | null> {
  if (amount <= 0n) return null;
  const held = await balanceOn(chainId, account, () => client);
  if (!held || held.balance >= amount) return null;
  const [needs, holds] = apart(amount, held.balance);
  return new ReviewLineError(
    `Not enough ETH on ${held.name}. ${what} ${needs} and this wallet holds ${holds}.`,
  );
}

function named(chainIds: readonly number[], names: Map<number, string>) {
  const ordered = [...chainIds].sort(
    (a, b) =>
      (CHAIN_ORDER.indexOf(a) + 1 || 99) - (CHAIN_ORDER.indexOf(b) + 1 || 99),
  );
  return new Intl.ListFormat("en-US", { type: "disjunction" }).format(
    ordered.map(
      (chainId) => names.get(chainId) ?? chainNameOf(undefined, chainId),
    ),
  );
}

/**
 * Refuses, before anything is signed, a Relayr round `account` cannot pay for
 * on any of `paymentChains`. The payment is the calls' `value` plus a fee no
 * one knows before the quote, so a wallet needs more than `value` on one
 * chain, and some ETH even when the calls carry none. Refuses only when every
 * chain's balance was read.
 */
export async function requireRelayrFunds(
  paymentChains: readonly number[],
  value: bigint,
  account: Address,
  clientFor: (chainId: number) => BalanceClient,
): Promise<void> {
  const read = await Promise.all(
    paymentChains.map((chainId) => balanceOn(chainId, account, clientFor)),
  );
  if (!read.length || read.some((held) => held === null)) return;
  const names = new Map(
    paymentChains.map((chainId, index) => [chainId, read[index]!.name]),
  );
  const most = read.reduce((a, b) => (b!.balance > a!.balance ? b : a))!;
  if (most.balance > value) return;
  const chains = named(paymentChains, names);
  const [needs, holds] = apart(value, most.balance);
  throw new ReviewLineError(
    most.balance === 0n
      ? `No ETH to pay with. Add ETH on ${chains}, then try again.`
      : value === 0n
        ? `Not enough ETH to pay the network fee. Add ETH on ${chains}, then try again.`
        : `Not enough ETH. This needs more than ${needs} on ${chains}, and this wallet's largest balance is ${holds} on ${most.name}.`,
  );
}

/**
 * The chains of a Relayr quote's payments `account` is known not to hold the
 * amount on: the choices to show as unavailable. Throws when that is every one
 * of them, with the lowest cost and the largest balance.
 */
export async function unaffordableRelayrPayments(
  payments: readonly { chain: number; amount: bigint }[],
  account: Address,
  clientFor: (chainId: number) => BalanceClient,
): Promise<Set<number>> {
  const read = await Promise.all(
    payments.map(({ chain }) => balanceOn(chain, account, clientFor)),
  );
  const short = new Set(
    payments.flatMap(({ chain, amount }, index) =>
      read[index] && read[index].balance < amount ? [chain] : [],
    ),
  );
  if (!payments.length || short.size < payments.length) return short;
  const lowest = payments.reduce((a, b) => (b.amount < a.amount ? b : a));
  const most = read.reduce((a, b) => (b!.balance > a!.balance ? b : a))!;
  const [costs, holds] = apart(lowest.amount, most.balance);
  throw new ReviewLineError(
    `Not enough ETH to pay. The lowest cost is ${costs} on ${read[payments.indexOf(lowest)]!.name}, and this wallet's largest balance is ${holds} on ${most.name}. Add ETH, then try again.`,
  );
}
