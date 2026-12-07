import {
  encodeFunctionData,
  parseAbi,
  type Abi,
  type Address,
  type Hex,
} from "viem";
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
    expect(Object.keys(shown).pop()).toBe("data");
    // The arguments are read from the bytes: what the app says they are changes nothing.
    const lying = { ...args[2], amount: 1n, toJSON: () => ({ amount: "1" }) };
    expect(
      JSON.parse(
        transactionReviewJson({
          calls: [{ ...call, args: [5n, RECIPIENT, lying] }],
        }),
      ),
    ).toEqual(shown);
    // Bytes the ABI cannot read back exactly get no function or arguments.
    expect(
      JSON.parse(
        transactionReviewJson({
          calls: [{ ...call, data: `${data}00` as Hex }],
        }),
      ),
    ).toEqual({
      chainId: 1,
      to: TARGET,
      value: "0x0",
      contract: "JBMultiTerminal",
      data: `${data}00`,
    });
    // A missing or repeated name lists the arguments in order, losing none.
    const twins = parseAbi(["function f(uint256 amount, uint256 amount)"]);
    const twinData = encodeFunctionData({
      abi: twins,
      functionName: "f",
      args: [1n, 999n],
    });
    expect(
      JSON.parse(
        transactionReviewJson({
          calls: [{ chainId: 1, to: TARGET, data: twinData, abi: twins }],
        }),
      ).args,
    ).toEqual(["1", "999"]);
    const shownFor = (abi: Abi, data: Hex) =>
      JSON.parse(
        transactionReviewJson({
          calls: [{ chainId: 1, to: TARGET, data, abi }],
        }),
      );
    const loose = parseAbi([
      "event Paid(uint256 amount)",
      "function ping()",
      "function g(uint256, address to)",
    ]);
    expect(
      shownFor(loose, encodeFunctionData({ abi: loose, functionName: "ping" })),
    ).toMatchObject({
      function: "ping()",
      args: {},
    });
    expect(
      shownFor(
        loose,
        encodeFunctionData({
          abi: loose,
          functionName: "g",
          args: [7n, RECIPIENT],
        }),
      ).args,
    ).toEqual(["7", RECIPIENT]);
    // Tuple fields that share a name are listed in order too, through arrays, and none is lost.
    const nested = parseAbi([
      "function h((uint256 amount, bytes32 amount)[] terms)",
    ]);
    const word = `0x${"00".repeat(31)}09` as Hex;
    expect(
      shownFor(
        nested,
        encodeFunctionData({
          abi: nested,
          functionName: "h",
          args: [[[999n, word] as never]],
        }),
      ).args,
    ).toEqual({ terms: [["999", word]] });
    // Only a tuple is read as fields, whatever else an ABI entry carries.
    const odd = [
      {
        type: "function",
        name: "k",
        stateMutability: "nonpayable",
        outputs: [],
        inputs: [{ name: "amount", type: "uint256", components: [] }],
      },
    ] as unknown as Abi;
    expect(
      shownFor(
        odd,
        encodeFunctionData({ abi: odd, functionName: "k", args: [999n] }),
      ).args,
    ).toEqual({ amount: "999" });
    // Two signatures behind one selector: the bytes cannot say which, so neither is named.
    const collide = parseAbi([
      "function burn(uint256)",
      "function collate_propagate_storage(bytes16)",
    ]);
    const burn = encodeFunctionData({
      abi: collide,
      functionName: "burn",
      args: [1n],
    });
    expect(shownFor(collide, burn)).toEqual({
      chainId: 1,
      to: TARGET,
      value: "0x0",
      data: burn,
    });
    expect(
      shownFor([...collide.slice(0, 1), ...collide.slice(0, 1)], burn).function,
    ).toBe("burn(uint256)");
    // A selector the ABI lacks, or arguments cut short, leave the exact fields alone.
    const bare = { chainId: 1, to: TARGET, value: "0x0" };
    expect(shownFor(loose, "0xdeadbeef")).toEqual({
      ...bare,
      data: "0xdeadbeef",
    });
    const cut = encodeFunctionData({
      abi: loose,
      functionName: "g",
      args: [7n, RECIPIENT],
    }).slice(0, 40) as Hex;
    expect(shownFor(loose, cut)).toEqual({ ...bare, data: cut });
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
