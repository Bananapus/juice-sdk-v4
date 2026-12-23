import { describe, expect, it } from "vitest";
import {
  requireRelayrFunds,
  shortfallLine,
  unaffordableRelayrPayments,
} from "./funding.js";
import { ReviewLineError } from "./lineError.js";

const ACCOUNT = "0x00000000000000000000000000000000000a11ce" as const;
const ETH = 10n ** 18n;
const NAMES: Record<number, string> = {
  1: "Ethereum",
  10: "Optimism",
  8453: "Base",
  42161: "Arbitrum",
};

/** Clients whose balance per chain is `balances[chainId]`; a missing one cannot be read. */
function clients(balances: Record<number, bigint>) {
  return (chainId: number) => ({
    chain: { name: NAMES[chainId] },
    getBalance: async () => {
      if (!(chainId in balances)) throw new Error("RPC request failed");
      return balances[chainId];
    },
  });
}

const CHAINS = [1, 10, 8453, 42161];
const line = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: unknown) => {
      expect(error).toBeInstanceOf(ReviewLineError);
      return (error as Error).message;
    },
  );

describe("requireRelayrFunds", () => {
  it("refuses a round whose value no payment chain's balance exceeds", async () => {
    expect(
      await line(
        requireRelayrFunds(
          CHAINS,
          (42n * ETH) / 1000n,
          ACCOUNT,
          clients({ 1: 0n, 10: 0n, 8453: ETH / 50n, 42161: ETH / 100n }),
        ),
      ),
    ).toBe(
      "Not enough ETH. This needs more than 0.042 ETH on Ethereum, Base, Arbitrum, or Optimism, and this wallet's largest balance is 0.02 ETH on Base.",
    );
  });

  it("needs more than the value: the fee comes on top", async () => {
    const run = (balance: bigint) =>
      line(
        requireRelayrFunds(
          CHAINS,
          ETH,
          ACCOUNT,
          clients({ 1: balance, 10: 0n, 8453: 0n, 42161: 0n }),
        ),
      );
    expect(await run(ETH)).toMatch(/^Not enough ETH\./);
    expect(await run(ETH + 1n)).toBeNull();
  });

  it("asks for ETH on a payment chain when the calls carry no value", async () => {
    const empty = clients({ 1: 0n, 10: 0n, 8453: 0n, 42161: 0n });
    expect(await line(requireRelayrFunds(CHAINS, 0n, ACCOUNT, empty))).toBe(
      "No ETH to pay with. Add ETH on Ethereum, Base, Arbitrum, or Optimism, then try again.",
    );
    expect(
      await line(
        requireRelayrFunds(
          CHAINS,
          0n,
          ACCOUNT,
          clients({ 1: 0n, 10: 0n, 8453: 1n, 42161: 0n }),
        ),
      ),
    ).toBeNull();
  });

  it("refuses nothing when a balance cannot be read", async () => {
    expect(
      await line(
        requireRelayrFunds(
          CHAINS,
          ETH,
          ACCOUNT,
          clients({ 1: 0n, 10: 0n, 8453: 0n }),
        ),
      ),
    ).toBeNull();
    expect(
      await line(
        requireRelayrFunds(CHAINS, ETH, ACCOUNT, () => {
          throw new Error("no client");
        }),
      ),
    ).toBeNull();
  });
});

describe("unaffordableRelayrPayments", () => {
  const payments = [
    { chain: 1, amount: 5n * ETH },
    { chain: 8453, amount: 3n * ETH },
    { chain: 10, amount: 4n * ETH },
  ];

  it("lists the chains the wallet is known not to afford", async () => {
    expect([
      ...(await unaffordableRelayrPayments(
        payments,
        ACCOUNT,
        // Optimism cannot be read: it stays a choice.
        clients({ 1: ETH, 8453: 3n * ETH }),
      )),
    ]).toEqual([1]);
  });

  it("refuses when no chain can pay, with the lowest cost and the largest balance", async () => {
    expect(
      await line(
        unaffordableRelayrPayments(
          payments,
          ACCOUNT,
          clients({ 1: 2n * ETH, 8453: ETH, 10: 0n }),
        ),
      ),
    ).toBe(
      "Not enough ETH to pay. The lowest cost is 3 ETH on Base, and this wallet's largest balance is 2 ETH on Ethereum. Add ETH, then try again.",
    );
  });
});

describe("shortfallLine", () => {
  const client = (balance: bigint | null) => ({
    chain: { name: "Base" },
    getBalance: async () => {
      if (balance === null) throw new Error("RPC request failed");
      return balance;
    },
  });

  it("reads nothing from another chain's client", async () => {
    expect(
      await shortfallLine(
        { ...client(0n), chain: { id: 10, name: "OP Mainnet" } },
        8453,
        ACCOUNT,
        ETH,
        "This sends",
      ),
    ).toBeNull();
  });

  it("writes both amounts exactly when rounding would make them read alike", async () => {
    const short = await shortfallLine(
      client(10n ** 16n),
      8453,
      ACCOUNT,
      10_001n * 10n ** 12n,
      "The payment is",
    );
    expect(short?.message).toBe(
      "Not enough ETH on Base. The payment is 0.010001 ETH and this wallet holds 0.01 ETH.",
    );
  });

  it("names the amount and the balance when the wallet holds less", async () => {
    const short = await shortfallLine(
      client(ETH / 50n),
      8453,
      ACCOUNT,
      ETH / 2n,
      "This sends",
    );
    expect(short).toBeInstanceOf(ReviewLineError);
    expect(short?.message).toBe(
      "Not enough ETH on Base. This sends 0.5 ETH and this wallet holds 0.02 ETH.",
    );
  });

  it("says nothing when the wallet holds enough, sends nothing, or cannot be read", async () => {
    expect(
      await shortfallLine(client(ETH), 8453, ACCOUNT, ETH, "This sends"),
    ).toBeNull();
    expect(
      await shortfallLine(client(0n), 8453, ACCOUNT, 0n, "This sends"),
    ).toBeNull();
    expect(
      await shortfallLine(client(null), 8453, ACCOUNT, ETH, "This sends"),
    ).toBeNull();
  });
});
