import { encodeFunctionData, parseAbi, type Address } from "viem";
import { describe, expect, it } from "vitest";
import {
  buildTransactionReviewPrompt,
  transactionReviewJson,
  type TransactionReviewRequest,
} from "./transactionReview.js";

const TARGET = "0x1111111111111111111111111111111111111111" as Address;
const RECIPIENT = "0x2222222222222222222222222222222222222222" as Address;

const EXPLORERS: Record<number, string> = {
  1: "https://etherscan.io",
  10: "https://optimistic.etherscan.io",
  8453: "https://basescan.org",
};
const display = {
  chainName: (chainId: number) => `Chain ${chainId}`,
  explorerOrigin: (chainId: number) => EXPLORERS[chainId] ?? null,
};

describe("review serialization", () => {
  const request: TransactionReviewRequest = {
    title: "Review bundle",
    authorization: { nonce: 4n },
    calls: [
      {
        chainId: 1,
        from: RECIPIENT,
        to: TARGET,
        value: 15n,
        data: "0x1234",
      },
      {
        chainId: 10,
        to: RECIPIENT,
        data: "0xabcd",
      },
    ],
  };

  it("serializes bigint authorization and exact RPC fields without loss", () => {
    expect(JSON.parse(transactionReviewJson(request))).toEqual({
      authorization: { nonce: "4" },
      resultingCall: {
        transactions: [
          {
            chainId: 1,
            from: RECIPIENT,
            to: TARGET,
            value: "0xf",
            data: "0x1234",
          },
          {
            chainId: 10,
            to: RECIPIENT,
            value: "0x0",
            data: "0xabcd",
          },
        ],
      },
    });
  });

  it("names the contract, function and raw arguments beside calldata they encode to", () => {
    const abi = parseAbi([
      "function pay(uint256 projectId, address token, (uint256 amount, bytes metadata) terms)",
    ]);
    const args = [
      4n,
      RECIPIENT,
      { amount: 10n ** 30n, metadata: `0x${"ab".repeat(64)}` },
    ] as const;
    const data = encodeFunctionData({ abi, functionName: "pay", args });
    const call = {
      chainId: 1,
      to: TARGET,
      data,
      abi,
      functionName: "pay",
      args,
      contractName: "JBMultiTerminal",
    };
    const shown = JSON.parse(transactionReviewJson({ calls: [call] }));
    expect(shown).toEqual({
      chainId: 1,
      to: TARGET,
      value: "0x0",
      contract: "JBMultiTerminal",
      function: "pay(uint256,address,(uint256,bytes))",
      args: {
        projectId: "4",
        token: RECIPIENT,
        terms: {
          amount: (10n ** 30n).toString(),
          metadata: `0x${"ab".repeat(64)}`,
        },
      },
      data,
    });
    expect(Object.keys(shown).at(-1)).toBe("data");
    // Arguments the bytes do not carry are never shown as theirs.
    const mismatched = JSON.parse(
      transactionReviewJson({
        calls: [{ ...call, args: [5n, RECIPIENT, args[2]] }],
      }),
    );
    expect(mismatched).toEqual({
      chainId: 1,
      to: TARGET,
      value: "0x0",
      contract: "JBMultiTerminal",
      data,
    });
  });

  it("shows both the signatures and the authorization a request carries", () => {
    const both: TransactionReviewRequest = {
      authorization: { nonce: 4n },
      signatures: [{ kind: "message", chainId: 1, message: "hello" }],
      calls: [{ chainId: 1, to: TARGET, data: "0x1234" }],
    };
    expect(JSON.parse(transactionReviewJson(both))).toEqual({
      signatures: [{ message: "hello" }],
      authorization: { nonce: "4" },
      calls: { chainId: 1, to: TARGET, value: "0x0", data: "0x1234" },
    });
    expect(JSON.parse(transactionReviewJson({ ...both, calls: [] }))).toEqual({
      signatures: [{ message: "hello" }],
      authorization: { nonce: "4" },
    });
  });

  it("builds a v6-specific audit prompt containing every onchain target", () => {
    const prompt = buildTransactionReviewPrompt(request, display);

    expect(prompt).toContain("nana V6 / revnet V6");
    expect(prompt).toContain(`https://etherscan.io/address/${TARGET}`);
    expect(prompt).toContain(
      `https://optimistic.etherscan.io/address/${RECIPIENT}`,
    );
    expect(prompt).toContain("SAFE TO SIGN / DO NOT SIGN / NEEDS MORE INFO");
  });
});

import { buildTransactionDebugPrompt as buildDebugPrompt } from "./transactionReview.js";

describe("buildTransactionDebugPrompt", () => {
  it("links each tx on its own explorer and points at the Etherscan debugger skill", () => {
    const prompt = buildDebugPrompt(
      [
        { chainId: 1, txHash: "0xabc" },
        { chainId: 8453, txHash: "0xdef" },
      ],
      display,
    );
    expect(prompt).toContain("https://etherscan.io/tx/0xabc");
    expect(prompt).toContain("https://basescan.org/tx/0xdef");
    expect(prompt).toContain("etherscan-transaction-debugger");
    expect(prompt).toContain("Bananapus/version-6");
  });
});
