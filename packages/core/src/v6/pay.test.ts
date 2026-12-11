import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  PublicClient,
  RpcRequestError,
  concatHex,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  sliceHex,
  zeroAddress,
} from "viem";
import { describe, expect, test } from "vitest";
import type { Address, Hex } from "viem";
import { NATIVE_TOKEN } from "../constants.js";
import { v6Address, v6Deployments } from "./types.js";
import { UNISWAP_V3_QUOTER_V2_ADDRESSES } from "./uniswapV3.js";
import { hookMetadataId } from "../utils/hook.js";
import { uniswapV4PoolId, type UniswapV4PoolKey } from "./uniswapV4.js";
import { jbMultiTerminalAbi } from "../generated/juicebox.js";
import {
  build721PayMetadata,
  buildBuybackPayMetadata,
  buildPayTx,
  buildUserPayMetadata,
  effectivePayPreview,
  PAY_SWAP_QUOTE_FAILED_MESSAGE,
  PaySwapQuoteFailedError,
  prepareUserPay,
  previewPay,
} from "./pay.js";

/**
 * The V4 quoter's revert for a pool that cannot fill the amount, as viem
 * surfaces it: `UnexpectedRevertBytes(NotEnoughLiquidity(poolId))` on the RPC
 * error (captured from Base Sepolia project 1, 2026-10-21).
 */
const cannotFill = () =>
  Object.assign(new Error("Execution reverted"), {
    cause: new RpcRequestError({
      body: {},
      url: "",
      error: {
        code: 3,
        message: "execution reverted",
        data: "0x6190b2b0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000247a5ed734c27b63594c20a2d82447e4e79a37f8714f99ead096c0e37af6ff4ab22405a5f200000000000000000000000000000000000000000000000000000000",
      },
    }),
  });

const chainId = 11155111;
const terminal = "0x1111111111111111111111111111111111111111" as const;
const projectId = 3n;
const beneficiary = "0x2222222222222222222222222222222222222222" as const;
const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const;
const weth = "0x4200000000000000000000000000000000000006" as const;
const v3Pool = "0x5555555555555555555555555555555555555555" as const;
const destination = "0x6666666666666666666666666666666666666666" as const;

describe("pay", () => {
  test("buildPayTx sets value for native token payments", () => {
    const tx = buildPayTx({
      chainId,
      terminal,
      projectId,
      token: NATIVE_TOKEN,
      amount: 1000n,
      beneficiary,
    });

    expect(tx.chainId).toEqual(chainId);
    expect(tx.address).toEqual(terminal);
    expect(tx.functionName).toEqual("pay");
    expect(tx.value).toEqual(1000n);
    expect(tx.args).toEqual([
      projectId,
      NATIVE_TOKEN,
      1000n,
      beneficiary,
      0n,
      "",
      "0x",
    ]);
    expect(() => encodeFunctionData(tx)).not.toThrow();
  });

  test("buildPayTx sets no value for ERC-20 payments", () => {
    const tx = buildPayTx({
      chainId,
      terminal,
      projectId,
      token: usdc,
      amount: 1000n,
      beneficiary,
      minReturnedTokens: 7n,
      memo: "gm",
      metadata: "0x1234",
    });

    expect(tx.value).toEqual(0n);
    expect(tx.args).toEqual([
      projectId,
      usdc,
      1000n,
      beneficiary,
      7n,
      "gm",
      "0x1234",
    ]);
    expect(() => encodeFunctionData(tx)).not.toThrow();
  });

  test("previewPay calls the terminal's previewPayFor", async () => {
    const calls: any[] = [];
    const client = {
      async readContract(params: { functionName: string }) {
        calls.push(params);
        if (params.functionName === "hookOf") {
          return "0x0000000000000000000000000000000000000000";
        }
        return [{ weight: 0n, metadata: 0n }, 100n, 25n, []];
      },
    } as unknown as PublicClient;

    const preview = await previewPay(client, {
      chainId,
      terminal,
      projectId,
      token: NATIVE_TOKEN,
      amount: 1000n,
      beneficiary,
    });

    expect(preview).toEqual({
      beneficiaryTokenCount: 100n,
      reservedTokenCount: 25n,
    });
    expect(calls[0].address).toEqual(terminal);
    expect(calls[0].abi).toBe(jbMultiTerminalAbi);
    expect(calls[0].functionName).toEqual("previewPayFor");
    expect(calls[0].args).toEqual([
      projectId,
      NATIVE_TOKEN,
      1000n,
      beneficiary,
      "0x",
    ]);
  });

  test("build721PayMetadata packs the hook's metadata id and tier payload", () => {
    // With a hook address whose first 4 bytes are zero, the metadata id is the first
    // 4 bytes of keccak256("pay").
    const metadata = build721PayMetadata({
      hookAddress: "0x00000000000000000000000000000000DeaDBeef",
      tierIdsToMint: [1n, 2n],
    });

    // Word 0 is the protocol's reserved word.
    expect(sliceHex(metadata, 0, 32)).toEqual(`0x${"00".repeat(32)}`);
    // The lookup table: the hook's metadata id, then the payload's word offset (2).
    expect(sliceHex(metadata, 32, 36)).toEqual("0xadc75680");
    expect(sliceHex(metadata, 36, 37)).toEqual("0x02");
    // The payload starts at word 2 and decodes to (allowOverspending, tierIdsToMint).
    const payload = sliceHex(metadata, 64);
    const [allowOverspending, tierIds] = decodeAbiParameters(
      [{ type: "bool" }, { type: "uint16[]" }],
      payload,
    );
    expect(allowOverspending).toEqual(true);
    expect(tierIds).toEqual([1, 2]);
  });

  test("build721PayMetadata respects allowOverspending false", () => {
    const metadata = build721PayMetadata({
      hookAddress: "0x00000000000000000000000000000000DeaDBeef",
      tierIdsToMint: [5n],
      allowOverspending: false,
    });

    const [allowOverspending, tierIds] = decodeAbiParameters(
      [{ type: "bool" }, { type: "uint16[]" }],
      sliceHex(metadata, 64),
    );
    expect(allowOverspending).toEqual(false);
    expect(tierIds).toEqual([5]);
  });

  test("build721PayMetadata id XORs the hook address with keccak256('pay')", () => {
    const metadata = build721PayMetadata({
      hookAddress: "0x1111111111111111111111111111111111111111",
      tierIdsToMint: [1n],
    });

    // 0xadc75680 (first 4 bytes of keccak256("pay")) XOR 0x11111111.
    expect(sliceHex(metadata, 32, 36)).toEqual("0xbcd64791");
  });

  test("build721PayMetadata metadataIdTarget matches the hookAddress alias", () => {
    const target = "0x1111111111111111111111111111111111111111" as const;
    expect(
      build721PayMetadata({ metadataIdTarget: target, tierIdsToMint: [1n] }),
    ).toEqual(
      build721PayMetadata({ hookAddress: target, tierIdsToMint: [1n] }),
    );
  });

  test("build721PayMetadata throws when no target is given", () => {
    expect(() => build721PayMetadata({ tierIdsToMint: [1n] })).toThrow(
      /metadataIdTarget/,
    );
  });
});

describe("buyback pay quote", () => {
  test.each([false, true])(
    "encodes the required third word (skipSplits=%s)",
    (skipSplits) => {
      const metadata = buildBuybackPayMetadata({
        hook: terminal,
        amountToSwapWith: 100n,
        minimumSwapAmountOut: 99n,
        skipSplits,
      });
      expect(
        decodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
          sliceHex(metadata, 64),
        ),
      ).toEqual([100n, 99n, skipSplits]);
      expect(metadata.length).toBe(2 + 5 * 64);
    },
  );
  test("defaults to honoring reserved splits with an oracle-derived floor", () => {
    const metadata = buildBuybackPayMetadata({
      hook: terminal,
      amountToSwapWith: 100n,
      minimumSwapAmountOut: 0n,
    });
    expect(
      decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
        sliceHex(metadata, 64),
      ),
    ).toEqual([100n, 0n, false]);
  });
});

const buybackHook = "0xb222da5a71e8fb89a5a38b7c920eab5dfbc74b91" as const;
const registry = "0x72f55a54cd53410a5ff175508a5a384227081788" as const;

// The 17-word pay specification buyback 1.4 returns from beforePayRecordedWith.
function buybackPaySpec({
  projectTokenIs0 = false,
  amountToMintWith = 0n,
  minimumSwapAmountOut,
  tokenCountWithoutHook = 0n,
  weightRatio = 10n ** 18n,
  amountToSwapWith = 0n,
  poolId = `0x${"00".repeat(32)}`,
  rawSwapQuote,
  oracleUnseeded = false,
  skipSplits,
  reservedPercent,
}: {
  projectTokenIs0?: boolean;
  amountToMintWith?: bigint;
  minimumSwapAmountOut: bigint;
  tokenCountWithoutHook?: bigint;
  weightRatio?: bigint;
  amountToSwapWith?: bigint;
  poolId?: Hex;
  rawSwapQuote: bigint;
  oracleUnseeded?: boolean;
  skipSplits: boolean;
  reservedPercent: bigint;
}) {
  const u = { type: "uint256" } as const;
  return encodeAbiParameters(
    [
      { type: "bool" },
      u,
      u,
      { type: "bool" },
      { type: "address" },
      u,
      u,
      u,
      { type: "int24" },
      { type: "uint128" },
      { type: "bytes32" },
      u,
      u,
      u,
      { type: "bool" },
      { type: "bool" },
      u,
    ],
    [
      projectTokenIs0,
      amountToMintWith,
      minimumSwapAmountOut,
      false,
      terminal,
      tokenCountWithoutHook,
      weightRatio,
      amountToSwapWith,
      0,
      0n,
      poolId,
      0n,
      0n,
      rawSwapQuote,
      oracleUnseeded,
      skipSplits,
      reservedPercent,
    ],
  );
}

// Hook 1.1.1's 15-word spec: the 1.4 layout without skipSplits and reservedPercent.
const legacySpec = (metadata: Hex) => sliceHex(metadata, 0, 15 * 32);

describe("effectivePayPreview", () => {
  const base = {
    buybackHook,
    beneficiaryTokenCount: 0n,
    reservedTokenCount: 0n,
    weight: 10n ** 18n,
  };

  test("a skipped split hands the whole swap quote to the beneficiary", () => {
    expect(
      effectivePayPreview({
        ...base,
        hookSpecifications: [
          {
            hook: buybackHook,
            noop: false,
            metadata: buybackPaySpec({
              minimumSwapAmountOut: 900n,
              rawSwapQuote: 1_000n,
              skipSplits: true,
              reservedPercent: 3_000n,
            }),
          },
        ],
      }),
    ).toEqual({ beneficiaryTokenCount: 1_000n, reservedTokenCount: 0n });
  });

  test("an honored split reserves its share of the swap", () => {
    expect(
      effectivePayPreview({
        ...base,
        hookSpecifications: [
          {
            hook: buybackHook,
            noop: false,
            metadata: buybackPaySpec({
              minimumSwapAmountOut: 900n,
              rawSwapQuote: 1_000n,
              skipSplits: false,
              reservedPercent: 3_000n,
            }),
          },
        ],
      }),
    ).toEqual({ beneficiaryTokenCount: 700n, reservedTokenCount: 300n });
  });

  test("an unseeded oracle trusts only the floor, and the mint leg still splits", () => {
    expect(
      effectivePayPreview({
        ...base,
        hookSpecifications: [
          {
            hook: buybackHook,
            noop: false,
            metadata: buybackPaySpec({
              amountToMintWith: 100n,
              minimumSwapAmountOut: 900n,
              rawSwapQuote: 1_000n,
              oracleUnseeded: true,
              skipSplits: true,
              reservedPercent: 5_000n,
            }),
          },
        ],
      }),
    ).toEqual({ beneficiaryTokenCount: 950n, reservedTokenCount: 50n });
  });

  test("terminal counts, noop specs, other hooks and pre-1.4 specs pass through", () => {
    const metadata = buybackPaySpec({
      minimumSwapAmountOut: 900n,
      rawSwapQuote: 1_000n,
      skipSplits: true,
      reservedPercent: 0n,
    });
    const zero = { beneficiaryTokenCount: 0n, reservedTokenCount: 0n };
    expect(
      effectivePayPreview({
        ...base,
        beneficiaryTokenCount: 5n,
        hookSpecifications: [{ hook: buybackHook, noop: false, metadata }],
      }),
    ).toEqual({ beneficiaryTokenCount: 5n, reservedTokenCount: 0n });
    expect(
      effectivePayPreview({
        ...base,
        hookSpecifications: [{ hook: buybackHook, noop: true, metadata }],
      }),
    ).toEqual(zero);
    expect(
      effectivePayPreview({
        ...base,
        hookSpecifications: [{ hook: terminal, noop: false, metadata }],
      }),
    ).toEqual(zero);
    expect(
      effectivePayPreview({
        ...base,
        hookSpecifications: [
          {
            hook: buybackHook,
            noop: false,
            metadata: sliceHex(metadata, 0, 16 * 32),
          },
        ],
      }),
    ).toEqual(zero);
  });

  test("a 1.1.1 spec reserves the ruleset's split of the swap", () => {
    expect(
      effectivePayPreview({
        ...base,
        reservedPercent: 3_000n,
        hookSpecifications: [
          {
            hook: buybackHook,
            noop: false,
            metadata: legacySpec(
              buybackPaySpec({
                minimumSwapAmountOut: 900n,
                rawSwapQuote: 1_000n,
                skipSplits: true,
                reservedPercent: 0n,
              }),
            ),
          },
        ],
      }),
    ).toEqual({ beneficiaryTokenCount: 700n, reservedTokenCount: 300n });
  });
});

describe("buildUserPayMetadata", () => {
  const quoteWords = [
    { type: "uint256" },
    { type: "uint256" },
    { type: "bool" },
  ] as const;

  test("keys a skip-splits quote to the buyback registry", () => {
    const metadata = buildUserPayMetadata({ chainId: 8453 });
    expect(metadata).toEqual(
      buildBuybackPayMetadata({
        hook: registry,
        amountToSwapWith: 0n,
        minimumSwapAmountOut: 0n,
        skipSplits: true,
      }),
    );
    expect(decodeAbiParameters(quoteWords, sliceHex(metadata, 64))).toEqual([
      0n,
      0n,
      true,
    ]);
  });

  test("adds the 721 tiers when the payment buys NFTs", () => {
    const target = "0x4444444444444444444444444444444444444444" as const;
    const metadata = buildUserPayMetadata({
      chainId: 8453,
      tiers: { metadataIdTarget: target, tierIdsToMint: [1n, 2n] },
    });
    const tierMetadata = build721PayMetadata({
      metadataIdTarget: target,
      tierIdsToMint: [1n, 2n],
    });
    // Two table entries, the quote, then the same tier payload.
    expect(metadata.endsWith(sliceHex(tierMetadata, 64).slice(2))).toBe(true);
    expect(
      buildUserPayMetadata({
        chainId: 8453,
        tiers: { metadataIdTarget: target, tierIdsToMint: [] },
      }),
    ).toEqual(buildUserPayMetadata({ chainId: 8453 }));
  });

  test("leaves the quote out when the hook is null", () => {
    expect(buildUserPayMetadata({ chainId: 8453, hook: null })).toBe("0x");
    const target = "0x4444444444444444444444444444444444444444" as const;
    const metadata = buildUserPayMetadata({
      chainId: 8453,
      hook: null,
      tiers: { metadataIdTarget: target, tierIdsToMint: [1n] },
    });
    expect(metadata.includes(hookMetadataId(registry, "pay").slice(2))).toBe(
      false,
    );
    expect(metadata.includes(hookMetadataId(target, "pay").slice(2))).toBe(
      true,
    );
  });
});

// The minimum in the quote entry buildUserPayMetadata puts first.
const explicitMinimumOf = (metadata: Hex) =>
  metadata.length < 2 + 160 * 2
    ? 0n
    : decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
        sliceHex(metadata, 64, 160),
      )[1];

describe("prepareUserPay", () => {
  const projectToken = "0x7777777777777777777777777777777777777777" as const;
  const nativeKey = {
    currency0: "0x0000000000000000000000000000000000000000",
    currency1: projectToken,
    fee: 10_000,
    tickSpacing: 200,
    hooks: "0x0000000000000000000000000000000000000000",
  } as const;
  // Reserved percent 2,000 packed at bits 4-19 of the ruleset metadata.
  const ruleset = { weight: 10n ** 18n, metadata: 2_000n << 4n };

  function mockClient({
    terminalCounts = [0n, 0n] as const,
    spec,
    noop = false,
    hook = buybackHook as Address | Error,
    poolKey = nativeKey as
      | typeof nativeKey
      | {
          currency0: Address;
          currency1: Address;
          fee: number;
          tickSpacing: number;
          hooks: Address;
        },
    quote = 10_000n as bigint | Error | ((amountIn: bigint) => bigint),
    conversion,
    rulesetMetadata = ruleset.metadata,
    extraDataHook,
    specHook = buybackHook as Address,
    respond,
    poolKeyOf,
    contextTokens = [],
    terminals = [v6Address("JBMultiTerminal", 8453)],
    registryTerminal = v6Address("JBRouterTerminal", 8453),
    gatewayRouter = v6Address("JBRouterTerminal", 8453),
    primaryTerminal = destination as Address,
  }: {
    /** The directory's primary terminal for the converted token. */
    primaryTerminal?: Address;
    /** The project's terminals in the directory. */
    terminals?: Address[];
    /** The terminal the router registry holds for the project. */
    registryTerminal?: Address;
    /** The router behind the gateway. */
    gatewayRouter?: Address;
    /** The hook's pool per terminal token; defaults to `poolKey` for any. */
    poolKeyOf?: (token: Address) => typeof poolKey;
    /** The tokens the project accepts on the multi-terminal. */
    contextTokens?: Address[];
    rulesetMetadata?: bigint;
    /** The hook the spec comes from. */
    specHook?: Address;
    /** Answer each preview from the metadata it was sent, as a hook reading only its own entry does. */
    respond?: (metadata: Hex) => {
      spec?: Hex | Error;
      noop?: boolean;
      terminalCounts?: readonly [bigint, bigint];
    };
    extraDataHook?: { dataHook: Address; useDataHookForPay: boolean };
    terminalCounts?: readonly [bigint, bigint];
    spec?: Hex | Error;
    noop?: boolean;
    hook?: Address | Error;
    poolKey?: {
      currency0: Address;
      currency1: Address;
      fee: number;
      tickSpacing: number;
      hooks: Address;
    };
    quote?: bigint | Error | ((amountIn: bigint) => bigint);
    /** The router's conversion: its floor, the quoted return, and its pool. */
    conversion?: {
      floor: bigint;
      expected: bigint | Error;
      v4Key?: UniswapV4PoolKey;
      /** The spec the destination returns for the expected conversion. */
      spec?: Hex;
      /** The destination's counts for the expected conversion. */
      counts?: readonly [bigint, bigint];
      /** The project whose token is paid in, if it is one. */
      sourceProjectId?: bigint;
    };
  }) {
    const calls: {
      address?: Address;
      functionName?: string;
      args?: unknown;
      data?: Hex;
      to?: Address;
    }[] = [];
    const client = {
      async readContract({
        address,
        functionName,
        args,
      }: {
        address: Address;
        functionName: string;
        args: unknown;
      }) {
        calls.push({ address, functionName, args });
        if (functionName === "previewPayFor") {
          const sent = (args as unknown[])[4] as Hex;
          // A hook given an explicit minimum above minting swaps.
          const explicit = explicitMinimumOf(sent) !== 0n;
          const answer = {
            spec,
            noop: noop && !explicit,
            terminalCounts,
            ...respond?.(sent),
          };
          if (answer.spec instanceof Error) throw answer.spec;
          return [
            { ...ruleset, id: 9, metadata: rulesetMetadata },
            answer.terminalCounts[0],
            answer.terminalCounts[1],
            answer.spec
              ? [
                  {
                    hook: specHook,
                    noop: answer.noop,
                    amount: 0n,
                    metadata: answer.spec,
                  },
                ]
              : [],
          ];
        }
        if (functionName === "hookOf") {
          if (hook instanceof Error) throw hook;
          return hook;
        }
        if (functionName === "extraDataHookOf") {
          if (!extraDataHook) throw new Error("not an omnichain project");
          return { ...extraDataHook, useDataHookForCashOut: false };
        }
        if (functionName === "accountingContextsOf") {
          return contextTokens.map((token) => ({
            token,
            decimals: 18,
            currency: 1,
          }));
        }
        if (functionName === "wrappedNativeToken") return weth;
        if (functionName === "terminalsOf") return terminals;
        if (functionName === "terminalOf") return registryTerminal;
        if (functionName === "ROUTER") return gatewayRouter;
        if (functionName === "projectIdOf") {
          return conversion?.sourceProjectId ?? 0n;
        }
        if (functionName === "primaryTerminalOf") return primaryTerminal;
        if (functionName === "previewTerminalPayOf") {
          return [
            { ...ruleset, id: 9, metadata: rulesetMetadata },
            conversion!.counts?.[0] ?? 0n,
            conversion!.counts?.[1] ?? 0n,
            conversion!.spec
              ? [
                  {
                    hook: specHook,
                    noop: true,
                    amount: 0n,
                    metadata: conversion!.spec,
                  },
                ]
              : [],
          ];
        }
        if (functionName === "previewSwapAmountOutOf") {
          if (!conversion) throw new Error("no route");
          return conversion.floor;
        }
        if (functionName === "discoverBestPool") {
          return {
            isV4: !!conversion?.v4Key,
            v3Pool: conversion?.v4Key ? zeroAddress : v3Pool,
            v4Key: conversion?.v4Key ?? {
              currency0: zeroAddress,
              currency1: zeroAddress,
              fee: 0,
              tickSpacing: 0,
              hooks: zeroAddress,
            },
          };
        }
        if (functionName === "fee") return 500;
        if (functionName === "poolKeyOf" && poolKeyOf) {
          return poolKeyOf((args as [bigint, Address])[1]);
        }
        return poolKey;
      },
      async call({ data, to }: { data: Hex; to: Address }) {
        calls.push({ data, to });
        if (to === UNISWAP_V3_QUOTER_V2_ADDRESSES[8453]) {
          return {
            data: encodeAbiParameters(
              [
                { type: "uint256" },
                { type: "uint160" },
                { type: "uint32" },
                { type: "uint256" },
              ],
              [conversion!.expected as bigint, 0n, 0, 0n],
            ),
          };
        }
        const [params] = decodeFunctionData({ abi: quoterAbi, data }).args;
        const amountOut =
          conversion?.v4Key &&
          uniswapV4PoolId(params.poolKey) === uniswapV4PoolId(conversion.v4Key)
            ? conversion.expected
            : quote;
        if (amountOut instanceof Error) throw amountOut;
        return {
          data: encodeAbiParameters(
            [{ type: "uint256" }, { type: "uint256" }],
            [
              typeof amountOut === "function"
                ? amountOut(params.exactAmount)
                : amountOut,
              0n,
            ],
          ),
        };
      },
    } as unknown as PublicClient;
    return { client, calls };
  }
  const args = {
    chainId: 8453 as const,
    terminal,
    projectId,
    token: NATIVE_TOKEN,
    amount: 1000n,
    beneficiary,
  };
  // REVOwner forwards only the net of 721 tier splits, so the hook quotes 800.
  const swapSpec = (
    overrides: Partial<Parameters<typeof buybackPaySpec>[0]> = {},
  ) =>
    buybackPaySpec({
      minimumSwapAmountOut: 0n,
      tokenCountWithoutHook: 50n,
      amountToSwapWith: 800n,
      poolId: uniswapV4PoolId(nativeKey),
      rawSwapQuote: 0n,
      skipSplits: true,
      reservedPercent: 2_000n,
      ...overrides,
    });
  // The last V4 quote is the buyback pool's; a router's conversion comes first.
  const quotedArgs = (calls: { data?: Hex; to?: Address }[]) => {
    const quotes = calls.filter(
      (c) => c.data && c.to !== UNISWAP_V3_QUOTER_V2_ADDRESSES[8453],
    );
    const data = quotes[quotes.length - 1].data!;
    const [params] = decodeFunctionData({ abi: quoterAbi, data }).args;
    return params;
  };

  test("sends the slippage-floored pool quote as the hook's explicit minimum", async () => {
    const { client, calls } = mockClient({ spec: swapSpec(), noop: true });
    const prepared = await prepareUserPay(client, args);
    expect(prepared.preview).toEqual({
      beneficiaryTokenCount: 10_000n,
      reservedTokenCount: 0n,
    });
    expect(prepared.minReturnedTokens).toBe(9_900n);
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({ chainId: 8453, minimumSwapAmountOut: 9_900n }),
    );
    expect(calls.find((c) => c.functionName === "poolKeyOf")!.args).toEqual([
      projectId,
      "0x0000000000000000000000000000000000000000",
    ]);
    expect(quotedArgs(calls)).toMatchObject({
      zeroForOne: true,
      exactAmount: 800n,
    });
  });

  test.each([false, true])(
    "protects the full 0.01 ETH issuance with shop tier=%s, regardless of payer tolerance",
    async (withTier) => {
      const issued = 100n * 10n ** 18n;
      const tiers = withTier
        ? { metadataIdTarget: destination, tierIdsToMint: [1n] }
        : undefined;
      const { client, calls } = mockClient({
        terminalCounts: [issued, 0n],
        ...(withTier ? { spec: "0x", specHook: destination } : {}),
      });
      const prepared = await prepareUserPay(client, {
        ...args,
        amount: 10n ** 16n,
        tiers,
        slippageBps: 2500n,
      });
      expect(prepared).toMatchObject({
        preview: { beneficiaryTokenCount: issued },
        minReturnedTokens: issued,
        minimumBasis: "issuance",
      });
      expect(calls.some((call) => call.data)).toBe(false);
    },
  );

  test("sends no buyback quote to a multi-terminal payment no buyback hook reads", async () => {
    const multiTerminal = v6Address("JBMultiTerminal", 8453);
    const registryId = hookMetadataId(registry, "pay").slice(2);
    const { client, calls } = mockClient({ terminalCounts: [500n, 0n] });
    const prepared = await prepareUserPay(client, {
      ...args,
      terminal: multiTerminal,
    });
    expect(prepared).toMatchObject({
      metadata: "0x",
      minReturnedTokens: 500n,
      minimumBasis: "issuance",
    });
    // The preview still asked with the quote, so a hook that reads it would have answered.
    const preview = calls.find((c) => c.functionName === "previewPayFor")!;
    expect(((preview.args as unknown[])[4] as Hex).includes(registryId)).toBe(
      true,
    );

    // NFTs keep their entry; only the quote goes.
    const tiers = { metadataIdTarget: destination, tierIdsToMint: [1n] };
    const withTier = mockClient({
      terminalCounts: [500n, 0n],
      spec: "0x",
      specHook: destination,
    });
    const bought = await prepareUserPay(withTier.client, {
      ...args,
      terminal: multiTerminal,
      tiers,
    });
    expect(bought.metadata).toBe(
      buildUserPayMetadata({ chainId: 8453, tiers, hook: null }),
    );

    // A buyback spec on the multi-terminal keeps the quote.
    const swapping = await prepareUserPay(
      mockClient({ spec: swapSpec(), noop: true }).client,
      {
        ...args,
        terminal: multiTerminal,
      },
    );
    expect(swapping.metadata.includes(registryId)).toBe(true);

    // A router may preview without the destination's specs, so its payment keeps the quote.
    const routed = await prepareUserPay(
      mockClient({ terminalCounts: [500n, 0n] }).client,
      args,
    );
    expect(routed.metadata).toBe(buildUserPayMetadata({ chainId: 8453 }));
  });

  test("protects zero issuance without applying a market tolerance", async () => {
    const { client } = mockClient({ terminalCounts: [0n, 25n] });
    expect(await prepareUserPay(client, args)).toMatchObject({
      minReturnedTokens: 0n,
      minimumBasis: "issuance",
    });
    await expect(
      prepareUserPay(client, { ...args, slippageBps: -1n }),
    ).rejects.toThrow(/slippage/i);
  });

  test("retains a stricter existing hook floor when the payer allows more tolerance", async () => {
    const { client } = mockClient({
      spec: swapSpec({ minimumSwapAmountOut: 9950n }),
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      slippageBps: 500n,
    });
    expect(explicitMinimumOf(prepared.metadata)).toBe(9950n);
    expect(prepared).toMatchObject({
      minReturnedTokens: 9950n,
      minimumBasis: "buyback",
    });
  });

  test("refuses an active swap when the pool quote can no longer meet its stricter floor", async () => {
    const { client } = mockClient({
      spec: swapSpec({ minimumSwapAmountOut: 10001n }),
    });
    await expect(prepareUserPay(client, args)).rejects.toBeInstanceOf(
      PaySwapQuoteFailedError,
    );
  });

  test("keeps the mint path when the hook rejects the quoted minimum", async () => {
    // The quoter crossed to liquidity beyond the current tick; the hook sees none.
    const { client } = mockClient({
      spec: swapSpec(),
      noop: true,
      terminalCounts: [40n, 10n],
      respond: (metadata) =>
        explicitMinimumOf(metadata) === 0n
          ? {}
          : {
              spec: new ContractFunctionExecutionError(
                new ContractFunctionRevertedError({
                  abi: [],
                  functionName: "previewPayFor",
                  data: `0xe2d708a9${encodeAbiParameters(
                    [{ type: "uint256" }, { type: "uint256" }],
                    [9_000n, 9_900n],
                  ).slice(2)}`,
                }),
                { abi: [], functionName: "previewPayFor" },
              ),
            },
    });
    expect(await prepareUserPay(client, args)).toEqual({
      metadata: buildUserPayMetadata({ chainId: 8453 }),
      preview: { beneficiaryTokenCount: 40n, reservedTokenCount: 10n },
      minReturnedTokens: 40n,
      minimumBasis: "issuance",
    });
  });

  test("says so when the quoted preview fails for another reason", async () => {
    const { client } = mockClient({
      spec: swapSpec(),
      noop: true,
      terminalCounts: [40n, 10n],
      respond: (metadata) =>
        explicitMinimumOf(metadata) === 0n
          ? {}
          : { spec: new Error("request timed out") },
    });
    const prepared = await prepareUserPay(client, args);
    expect(prepared.minReturnedTokens).toBe(40n);
    expect(prepared.quoteFailed).toBe(true);
  });

  test("keeps the mint path when the quoted preview does not swap", async () => {
    const { client } = mockClient({
      spec: swapSpec(),
      terminalCounts: [40n, 10n],
      respond: () => ({ noop: true }),
    });
    expect((await prepareUserPay(client, args)).metadata).toEqual(
      buildUserPayMetadata({ chainId: 8453 }),
    );
  });

  test("adds what the terminal issues itself beside the swap, such as for NFT splits", async () => {
    const { client } = mockClient({
      spec: swapSpec({ skipSplits: false, tokenCountWithoutHook: 1_000n }),
      respond: (metadata) =>
        explicitMinimumOf(metadata) === 0n
          ? {}
          : { terminalCounts: [160n, 40n] as const },
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      terminal: v6Address("JBMultiTerminal", 8453),
      skipSplits: false,
    });
    expect(prepared.preview).toEqual({
      beneficiaryTokenCount: 8_160n,
      reservedTokenCount: 2_040n,
    });
    expect(prepared.minReturnedTokens).toBe(7_920n + 160n);
  });

  test("counts the multi-terminal's issuance even when it equals the hook's estimate", async () => {
    const quotedSpec = swapSpec({
      rawSwapQuote: 12_000n,
      minimumSwapAmountOut: 9_900n,
    });
    const { client } = mockClient({
      spec: swapSpec(),
      noop: true,
      respond: (metadata) =>
        explicitMinimumOf(metadata) === 0n
          ? {}
          : { spec: quotedSpec, terminalCounts: [12_000n, 0n] as const },
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      terminal: v6Address("JBMultiTerminal", 8453),
    });
    expect(prepared.preview.beneficiaryTokenCount).toBe(22_000n);
    expect(prepared.minReturnedTokens).toBe(21_900n);
  });

  test("does not count a router's folded estimate as terminal issuance", async () => {
    // The router reports the hook's 12,000 estimate in place of zero counts.
    const { client } = mockClient({
      spec: swapSpec(),
      noop: true,
      respond: (metadata) =>
        explicitMinimumOf(metadata) === 0n
          ? {}
          : {
              spec: swapSpec({
                rawSwapQuote: 12_000n,
                minimumSwapAmountOut: 9_900n,
              }),
              terminalCounts: [12_000n, 0n] as const,
            },
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      terminal: v6Address("JBRouterTerminalRegistry", 8453),
    });
    expect(prepared.preview).toEqual({
      beneficiaryTokenCount: 10_000n,
      reservedTokenCount: 0n,
    });
    expect(prepared.minReturnedTokens).toBe(9_900n);
  });

  test("looks up an ERC-20 pool by the token and swaps toward currency0", async () => {
    const usdcKey = { ...nativeKey, currency0: projectToken, currency1: usdc };
    const { client, calls } = mockClient({
      spec: swapSpec({
        projectTokenIs0: true,
        poolId: uniswapV4PoolId(usdcKey),
      }),
      poolKey: usdcKey,
    });
    const prepared = await prepareUserPay(client, { ...args, token: usdc });
    expect(prepared.minReturnedTokens).toBe(9_900n);
    expect(calls.find((c) => c.functionName === "poolKeyOf")!.args).toEqual([
      projectId,
      usdc,
    ]);
    expect(quotedArgs(calls)).toMatchObject({ zeroForOne: false });
  });

  test("keeps the mint path, at the terminal's issuance, when the pool loses", async () => {
    const { client } = mockClient({
      terminalCounts: [100n, 25n],
      spec: swapSpec(),
      noop: true,
      quote: 50n,
    });
    expect(await prepareUserPay(client, args)).toEqual({
      metadata: buildUserPayMetadata({ chainId: 8453 }),
      preview: { beneficiaryTokenCount: 100n, reservedTokenCount: 25n },
      minReturnedTokens: 100n,
      minimumBasis: "issuance",
    });
  });

  describe("behind a router that converts the paid token", () => {
    // The router swaps ETH to USDC; the hook's pool is USDC/project token.
    const usdcKey = { ...nativeKey, currency0: projectToken, currency1: usdc };
    const usdcSpec = (
      overrides: Partial<Parameters<typeof buybackPaySpec>[0]> = {},
    ) =>
      swapSpec({
        projectTokenIs0: true,
        poolId: uniswapV4PoolId(usdcKey),
        ...overrides,
      });
    const keyByToken = (token: Address) =>
      token.toLowerCase() === usdc.toLowerCase()
        ? usdcKey
        : { ...nativeKey, fee: 3_000 };
    // The router's preview gave the hook its 640 floor; the swap is quoted to return 800.
    const routed = {
      // The router's own preview already folded the raw TWAP quote into 1,000.
      terminalCounts: [1_000n, 0n] as const,
      spec: usdcSpec({ amountToSwapWith: 640n }),
      poolKeyOf: keyByToken,
      contextTokens: [NATIVE_TOKEN as Address, usdc],
      conversion: {
        floor: 640n,
        expected: 800n,
        spec: usdcSpec({ amountToSwapWith: 800n }),
      },
    };
    const routerArgs = {
      ...args,
      terminal: v6Address("JBRouterTerminalRegistry", 8453),
    };
    const reads = (
      calls: { functionName?: string; args?: unknown }[],
      names: string[],
    ) =>
      calls
        .filter((c) => names.includes(c.functionName!))
        .map((c) => [c.functionName, c.args]);
    const fellBack = (prepared: {
      metadata: Hex;
      minReturnedTokens: bigint;
    }) => {
      expect(prepared.metadata).toEqual(
        buildUserPayMetadata({ chainId: 8453 }),
      );
      expect(prepared.minReturnedTokens).toBe(50n);
    };

    test("quotes the pool in the converted token on what the hook receives from the quoted conversion", async () => {
      const { client, calls } = mockClient(routed);
      const prepared = await prepareUserPay(client, routerArgs);
      expect(
        calls
          .filter((c) => c.functionName === "poolKeyOf")
          .map((c) => (c.args as unknown[])[1]),
      ).toEqual([zeroAddress, usdc]);
      expect(
        reads(calls, [
          "projectIdOf",
          "previewSwapAmountOutOf",
          "discoverBestPool",
          "primaryTerminalOf",
          "previewTerminalPayOf",
        ]),
      ).toEqual([
        ["projectIdOf", [NATIVE_TOKEN]],
        ["previewSwapAmountOutOf", [NATIVE_TOKEN, usdc, 1000n, "0x"]],
        ["discoverBestPool", [weth, usdc]],
        ["primaryTerminalOf", [projectId, usdc]],
        [
          "previewTerminalPayOf",
          [
            destination,
            projectId,
            usdc,
            800n,
            beneficiary,
            buildUserPayMetadata({ chainId: 8453 }),
          ],
        ],
      ]);
      const v3Quote = calls.find(
        (c) => c.to === UNISWAP_V3_QUOTER_V2_ADDRESSES[8453],
      )!;
      expect(
        decodeFunctionData({ abi: v3QuoterAbi, data: v3Quote.data! }).args[0],
      ).toEqual({
        tokenIn: weth,
        tokenOut: usdc,
        amountIn: 1000n,
        fee: 500,
        sqrtPriceLimitX96: 0n,
      });
      expect(quotedArgs(calls)).toMatchObject({
        poolKey: usdcKey,
        zeroForOne: false,
        exactAmount: 800n,
      });
      expect(prepared.metadata).toEqual(
        buildUserPayMetadata({ chainId: 8453, minimumSwapAmountOut: 9_900n }),
      );
      expect(prepared.minReturnedTokens).toBe(9_900n);
      expect(prepared.preview).toEqual({
        beneficiaryTokenCount: 10_000n,
        reservedTokenCount: 0n,
      });
    });

    test("sets the minimum above what the hook would mint for the quoted conversion, after a fixed NFT split", async () => {
      // A 400 split leaves the hook 400 of the 800 floor, and 600 of the 1,000
      // conversion; minting gives 1 per unit, the pool 1.2.
      const { client, calls } = mockClient({
        ...routed,
        spec: usdcSpec({
          amountToSwapWith: 400n,
          tokenCountWithoutHook: 400n,
        }),
        conversion: {
          floor: 800n,
          expected: 1_000n,
          spec: usdcSpec({
            amountToSwapWith: 600n,
            tokenCountWithoutHook: 600n,
          }),
        },
        quote: (amountIn) => (amountIn * 12n) / 10n,
      });
      const prepared = await prepareUserPay(client, routerArgs);
      expect(quotedArgs(calls)).toMatchObject({ exactAmount: 600n });
      // Above the 600 the hook would mint, so it swaps for 720.
      expect(explicitMinimumOf(prepared.metadata)).toBe(712n);
      expect(prepared.minReturnedTokens).toBe(712n);
    });

    test("a conversion that beats its quote still clears the minimum if the hook mints instead", async () => {
      // The pool beats minting by 2%: 10,200 for the 10,000 the hook should receive.
      const { client } = mockClient({
        ...routed,
        spec: usdcSpec({
          amountToSwapWith: 9_800n,
          tokenCountWithoutHook: 9_800n,
        }),
        conversion: {
          floor: 9_800n,
          expected: 10_000n,
          spec: usdcSpec({
            amountToSwapWith: 10_000n,
            tokenCountWithoutHook: 10_000n,
          }),
        },
        quote: (amountIn) => (amountIn * 102n) / 100n,
      });
      const prepared = await prepareUserPay(client, routerArgs);
      const minimum = explicitMinimumOf(prepared.metadata);
      expect(minimum).toBe(10_098n);
      // At a 1% better conversion the hook mints 10,100 (its noop rule),
      // which still meets both minimums.
      const mintedAtBetterConversion = 10_100n;
      expect(mintedAtBetterConversion >= minimum).toBe(true);
      expect(mintedAtBetterConversion >= prepared.minReturnedTokens).toBe(true);
    });

    test("keeps the mint path when the pool loses to minting what the hook receives", async () => {
      const { client } = mockClient({
        ...routed,
        conversion: {
          ...routed.conversion,
          spec: usdcSpec({
            amountToSwapWith: 800n,
            tokenCountWithoutHook: 10_000n,
          }),
        },
      });
      fellBack(await prepareUserPay(client, routerArgs));
    });

    test("quotes a V4 conversion pool, native side as the zero currency", async () => {
      const conversionKey = {
        currency0: zeroAddress,
        currency1: usdc,
        fee: 500,
        tickSpacing: 10,
        hooks: zeroAddress,
      } as const;
      const { client, calls } = mockClient({
        ...routed,
        conversion: { ...routed.conversion, v4Key: conversionKey },
      });
      const prepared = await prepareUserPay(client, routerArgs);
      const v4Quotes = calls
        .filter((c) => c.data)
        .map((c) => decodeFunctionData({ abi: quoterAbi, data: c.data! }));
      expect(v4Quotes[0].args[0]).toMatchObject({
        poolKey: conversionKey,
        zeroForOne: true,
        exactAmount: 1000n,
      });
      expect(quotedArgs(calls)).toMatchObject({ exactAmount: 800n });
      expect(prepared.minReturnedTokens).toBe(9_900n);
    });

    test("a V4 conversion pool that cannot fill keeps the fallback without a warning", async () => {
      const { client } = mockClient({
        ...routed,
        conversion: {
          ...routed.conversion,
          expected: cannotFill(),
          v4Key: {
            currency0: zeroAddress,
            currency1: usdc,
            fee: 500,
            tickSpacing: 10,
            hooks: zeroAddress,
          },
        },
      });
      const prepared = await prepareUserPay(client, routerArgs);
      fellBack(prepared);
      expect(prepared.quoteFailed).toBeUndefined();
    });

    describe("without a buyback hook", () => {
      // The router previews minting its 640 floor; the swap is quoted to return 800.
      const minting = {
        terminalCounts: [640n, 160n] as const,
        contextTokens: [usdc as Address],
        primaryTerminal: v6Address("JBMultiTerminal", 8453),
        conversion: {
          floor: 640n,
          expected: 800n,
          counts: [800n, 200n] as const,
        },
      };

      test.each([
        ["JBRouterTerminal", {}],
        ["JBRouterTerminalRegistry", {}],
        ["JBRouterTerminalGateway", {}],
        [
          "JBRouterTerminalRegistry",
          { registryTerminal: v6Address("JBRouterTerminalGateway", 8453) },
        ],
      ] as const)(
        "paid through %s, requires what minting the quoted conversion issues",
        async (entry, path) => {
          const { client, calls } = mockClient({ ...minting, ...path });
          const prepared = await prepareUserPay(client, {
            ...args,
            terminal: v6Address(entry, 8453),
          });
          expect(prepared).toEqual({
            metadata: buildUserPayMetadata({ chainId: 8453 }),
            preview: { beneficiaryTokenCount: 800n, reservedTokenCount: 200n },
            minReturnedTokens: 800n,
            minimumBasis: "issuance",
          });
          expect(reads(calls, ["previewTerminalPayOf"])).toEqual([
            [
              "previewTerminalPayOf",
              [
                v6Address("JBMultiTerminal", 8453),
                projectId,
                usdc,
                800n,
                beneficiary,
                buildUserPayMetadata({ chainId: 8453 }),
              ],
            ],
          ]);
        },
      );

      test("quotes the previous router a project's previous gateway reaches", async () => {
        const [previousGateway, previousRouter] = ["previous", "previous"].map(
          (generation, i) =>
            v6Deployments(
              i ? "JBRouterTerminal" : "JBRouterTerminalGateway",
              8453,
              [generation as "previous"],
            )[0],
        );
        const { client, calls } = mockClient({
          ...minting,
          registryTerminal: previousGateway,
          gatewayRouter: previousRouter,
        });
        const prepared = await prepareUserPay(client, routerArgs);
        expect(prepared.minReturnedTokens).toBe(800n);
        expect(
          calls
            .filter((c) => c.functionName === "previewTerminalPayOf")
            .map((c) => c.address),
        ).toEqual([previousRouter]);
      });

      test.each([
        [
          "the project has another terminal, whose token the router may pick",
          { terminals: [v6Address("JBMultiTerminal", 8453), v3Pool] },
        ],
        [
          "the project's one terminal is another, whose tokens the router picks from",
          { terminals: [v3Pool] },
        ],
        ["the registry holds another router", { registryTerminal: v3Pool }],
        [
          "the registry's gateway forwards to another router",
          {
            registryTerminal: v6Address("JBRouterTerminalGateway", 8453),
            gatewayRouter: v3Pool,
          },
        ],
      ])("keeps the router's floor when %s", async (_, path) => {
        const { client, calls } = mockClient({ ...minting, ...path });
        const prepared = await prepareUserPay(client, routerArgs);
        expect(prepared.minReturnedTokens).toBe(640n);
        expect(prepared.quoteFailed).toBeUndefined();
        expect(calls.some((c) => c.data)).toBe(false);
      });

      test("keeps the floor without a warning when the router only wraps the native token", async () => {
        const { client, calls } = mockClient({
          ...minting,
          contextTokens: [weth],
        });
        const prepared = await prepareUserPay(client, routerArgs);
        expect(prepared.minReturnedTokens).toBe(640n);
        expect(prepared.quoteFailed).toBeUndefined();
        expect(calls.some((c) => c.data)).toBe(false);
      });

      test("keeps the floor on a chain without a router", async () => {
        const { client } = mockClient(minting);
        const prepared = await prepareUserPay(client, {
          ...args,
          chainId: 11155420,
        });
        expect(prepared.minReturnedTokens).toBe(640n);
        expect(prepared.quoteFailed).toBeUndefined();
      });

      test("leaves another terminal's payment alone", async () => {
        const { client, calls } = mockClient(minting);
        const prepared = await prepareUserPay(client, args);
        expect(prepared.minReturnedTokens).toBe(640n);
        expect(
          calls.some((c) => c.functionName === "previewSwapAmountOutOf"),
        ).toBe(false);
      });

      test.each([
        ["the project accepts more than one token", [usdc, weth]],
        ["the project accepts the paid token", [NATIVE_TOKEN]],
      ])("keeps the router's floor when %s", async (_, contextTokens) => {
        const { client } = mockClient({
          ...minting,
          contextTokens: contextTokens as Address[],
        });
        const prepared = await prepareUserPay(client, routerArgs);
        expect(prepared.minReturnedTokens).toBe(640n);
        expect(prepared.quoteFailed).toBeUndefined();
      });

      test("keeps the router's floor for a project token, which the router cashes out first", async () => {
        const { client } = mockClient({
          ...minting,
          conversion: { ...minting.conversion, sourceProjectId: 5n },
        });
        expect(
          (await prepareUserPay(client, routerArgs)).minReturnedTokens,
        ).toBe(640n);
      });

      test("says so when the conversion cannot be quoted", async () => {
        const { client } = mockClient({ ...minting, conversion: undefined });
        const prepared = await prepareUserPay(client, routerArgs);
        expect(prepared.minReturnedTokens).toBe(640n);
        expect(prepared.quoteFailed).toBe(true);
      });
    });

    test("falls back for a project token, which the router cashes out first", async () => {
      const { client, calls } = mockClient({
        ...routed,
        conversion: { ...routed.conversion, sourceProjectId: 5n },
      });
      fellBack(await prepareUserPay(client, routerArgs));
      expect(calls.some((c) => c.data)).toBe(false);
    });

    test("refuses when the router can't preview its conversion", async () => {
      const { client } = mockClient({ ...routed, conversion: undefined });
      await expect(prepareUserPay(client, routerArgs)).rejects.toBeInstanceOf(
        PaySwapQuoteFailedError,
      );
    });

    test("keeps a routed pay the hook would mint unchanged when a read resolves to nothing", async () => {
      const { client } = mockClient({
        ...routed,
        spec: usdcSpec({ amountToSwapWith: 640n }),
        noop: true,
      });
      const readContract = client.readContract;
      const withNothing = {
        ...client,
        readContract: async (request: { functionName: string }) =>
          request.functionName === "projectIdOf"
            ? undefined
            : readContract(request as never),
      } as never;
      const prepared = await prepareUserPay(withNothing, routerArgs);
      expect(prepared.metadata).toEqual(
        buildUserPayMetadata({ chainId: 8453 }),
      );
      expect(prepared.quoteFailed).toBeUndefined();
    });

    test.each(["projectIdOf", "previewSwapAmountOutOf"])(
      "refuses when the router's %s read resolves to nothing",
      async (functionName) => {
        const { client } = mockClient(routed);
        const readContract = client.readContract;
        await expect(
          prepareUserPay(
            {
              ...client,
              readContract: async (request: { functionName: string }) =>
                request.functionName === functionName
                  ? undefined
                  : readContract(request as never),
            } as never,
            routerArgs,
          ),
        ).rejects.toBeInstanceOf(PaySwapQuoteFailedError);
      },
    );

    test.each([
      [
        "the hook was previewed on more than the router's floor",
        { ...routed.conversion, floor: 500n },
      ],
      [
        "the quote is below the router's own floor",
        { ...routed.conversion, expected: 600n },
      ],
      [
        "the quoted conversion reaches another pool",
        { ...routed.conversion, spec: swapSpec() },
      ],
    ])("falls back to the mint entitlement when %s", async (_, conversion) => {
      const { client } = mockClient({ ...routed, conversion });
      fellBack(await prepareUserPay(client, routerArgs));
    });

    test.each([
      "JBRouterTerminal",
      "JBRouterTerminalRegistry",
      "JBRouterTerminalGateway",
    ] as const)(
      "paid through %s, sends the same quote and leaves out its folded estimate",
      async (entry) => {
        const { client } = mockClient(routed);
        const prepared = await prepareUserPay(client, {
          ...args,
          terminal: v6Address(entry, 8453),
        });
        expect(prepared.metadata).toEqual(
          buildUserPayMetadata({
            chainId: 8453,
            minimumSwapAmountOut: 9_900n,
          }),
        );
        expect(prepared.minReturnedTokens).toBe(9_900n);
        expect(prepared.preview.beneficiaryTokenCount).toBe(10_000n);
      },
    );

    test("an ERC-20 the router converts to the native token quotes the native pool", async () => {
      const { client, calls } = mockClient({
        ...routed,
        spec: swapSpec({ amountToSwapWith: 640n }),
        conversion: {
          ...routed.conversion,
          spec: swapSpec({ amountToSwapWith: 800n }),
        },
        poolKeyOf: (token) => (token === zeroAddress ? nativeKey : usdcKey),
      });
      const prepared = await prepareUserPay(client, {
        ...routerArgs,
        token: usdc,
      });
      expect(
        calls
          .filter((c) => c.functionName === "poolKeyOf")
          .map((c) => (c.args as unknown[])[1]),
      ).toEqual([usdc, zeroAddress]);
      expect(
        reads(calls, ["previewSwapAmountOutOf", "discoverBestPool"]),
      ).toEqual([
        ["previewSwapAmountOutOf", [usdc, NATIVE_TOKEN, 1000n, "0x"]],
        ["discoverBestPool", [usdc, weth]],
      ]);
      expect(quotedArgs(calls)).toMatchObject({
        poolKey: nativeKey,
        zeroForOne: true,
        exactAmount: 800n,
      });
      expect(prepared.minReturnedTokens).toBe(9_900n);
    });

    test("keeps the NFT tiers beside the quote", async () => {
      const tiers = {
        metadataIdTarget:
          "0x9999999999999999999999999999999999999999" as Address,
        tierIdsToMint: [1n, 2n],
      };
      const { client } = mockClient(routed);
      const prepared = await prepareUserPay(client, { ...routerArgs, tiers });
      expect(prepared.metadata).toEqual(
        buildUserPayMetadata({
          chainId: 8453,
          tiers,
          minimumSwapAmountOut: 9_900n,
        }),
      );
      expect(prepared.minReturnedTokens).toBe(9_900n);
    });

    test.each([
      ["skipSplits false on 1.4", false, (m: Hex) => m],
      ["hook 1.1.1", true, legacySpec],
    ] as const)(
      "%s: the quote is reminted through the split",
      async (_, skipSplits, version) => {
        const spec = (amountToSwapWith: bigint) =>
          version(
            usdcSpec({
              amountToSwapWith,
              tokenCountWithoutHook: 1_000n,
              skipSplits,
            }),
          );
        const { client } = mockClient({
          ...routed,
          spec: spec(640n),
          conversion: { ...routed.conversion, spec: spec(800n) },
        });
        const prepared = await prepareUserPay(client, {
          ...routerArgs,
          skipSplits,
        });
        expect(prepared.metadata).toEqual(
          buildUserPayMetadata({
            chainId: 8453,
            minimumSwapAmountOut: 9_900n,
            skipSplits,
          }),
        );
        expect(prepared.preview).toEqual({
          beneficiaryTokenCount: 8_000n,
          reservedTokenCount: 2_000n,
        });
        expect(prepared.minReturnedTokens).toBe(7_920n);
      },
    );

    test("quotes no conversion through a gateway whose router it does not know", async () => {
      const { client } = mockClient({
        ...routed,
        registryTerminal: v6Address("JBRouterTerminalGateway", 8453),
        gatewayRouter: v3Pool,
      });
      fellBack(await prepareUserPay(client, routerArgs));
    });

    test("falls back to the mint entitlement when no accepted token has the spec's pool", async () => {
      const { client, calls } = mockClient({
        ...routed,
        spec: swapSpec({ poolId: `0x${"ab".repeat(32)}` }),
      });
      const prepared = await prepareUserPay(client, routerArgs);
      expect(prepared.preview.beneficiaryTokenCount).toBe(1_000n);
      fellBack(prepared);
      expect(calls.some((c) => c.data)).toBe(false);
    });

    test("falls back when the quoted preview routes to another pool", async () => {
      const { client } = mockClient({
        ...routed,
        respond: (metadata) =>
          explicitMinimumOf(metadata) === 0n
            ? {}
            : { spec: swapSpec({ poolId: uniswapV4PoolId(nativeKey) }) },
      });
      fellBack(await prepareUserPay(client, routerArgs));
    });
  });

  test("a pool that cannot fill the swap keeps the mint minimum without a retry or a warning", async () => {
    const { client, calls } = mockClient({
      spec: swapSpec({ rawSwapQuote: 900n, minimumSwapAmountOut: 600n }),
      quote: cannotFill(),
    });
    expect(await prepareUserPay(client, args)).toEqual({
      metadata: buildUserPayMetadata({ chainId: 8453 }),
      preview: { beneficiaryTokenCount: 900n, reservedTokenCount: 0n },
      minReturnedTokens: 50n,
      minimumBasis: "buyback-fallback",
    });
    expect(calls.filter((c) => c.data)).toHaveLength(1);
  });

  test("refuses when a quote fails with data that is not a revert", async () => {
    // A decoder error carries the response as data, which may hold any bytes.
    const { client } = mockClient({
      spec: swapSpec({ rawSwapQuote: 900n, minimumSwapAmountOut: 600n }),
      quote: Object.assign(new Error("Data size too small"), {
        data: (cannotFill().cause as { data: Hex }).data,
      }),
    });
    await expect(prepareUserPay(client, args)).rejects.toBeInstanceOf(
      PaySwapQuoteFailedError,
    );
  });

  test("retries a quote whose read fails once", async () => {
    let reads = 0;
    const { client } = mockClient({
      spec: swapSpec(),
      noop: true,
      quote: () => {
        if (reads++ === 0) throw new Error("request timed out");
        return 10_000n;
      },
    });
    const prepared = await prepareUserPay(client, args);
    expect(prepared.minReturnedTokens).toBe(9_900n);
    expect(prepared.quoteFailed).toBeUndefined();
  });

  describe("on a swap route", () => {
    // A swap without a mint entitlement has no safe fallback minimum.
    const tinySpec = swapSpec({ tokenCountWithoutHook: 2n });
    const refused = async (prepared: Promise<unknown>) => {
      const error = await prepared.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(PaySwapQuoteFailedError);
      expect(error).toMatchObject({
        code: "PAY_SWAP_QUOTE_FAILED",
        message: PAY_SWAP_QUOTE_FAILED_MESSAGE,
      });
      return error as PaySwapQuoteFailedError;
    };

    test("refuses a failed quote instead of a zero minimum", async () => {
      const failure = new Error("quoter reverted");
      const { client } = mockClient({ spec: tinySpec, quote: failure });
      expect((await refused(prepareUserPay(client, args))).cause).toBe(failure);
    });

    test("refuses a failed quote even when the mint minimum is not zero", async () => {
      const { client } = mockClient({
        spec: swapSpec({ rawSwapQuote: 900n, minimumSwapAmountOut: 600n }),
        quote: new Error("quoter reverted"),
      });
      await refused(prepareUserPay(client, args));
    });

    test("refuses a quote that comes back empty", async () => {
      const { client } = mockClient({ spec: tinySpec });
      await refused(
        prepareUserPay(
          { ...client, call: async () => ({ data: undefined }) } as never,
          args,
        ),
      );
    });

    test("refuses a quote it can't decode", async () => {
      const { client } = mockClient({ spec: tinySpec });
      await refused(
        prepareUserPay(
          { ...client, call: async () => ({ data: "0x1234" }) } as never,
          args,
        ),
      );
    });

    test("refuses a quoted preview whose swap it can't read", async () => {
      const { client } = mockClient({
        spec: swapSpec(),
        respond: (metadata) =>
          explicitMinimumOf(metadata) === 0n ? {} : { spec: "0x1234" },
      });
      await refused(prepareUserPay(client, args));
    });

    test("refuses a mint-path minimum that computes to zero", async () => {
      // No accepted token has the spec's pool, so nothing is quoted.
      const { client, calls } = mockClient({
        spec: swapSpec({
          tokenCountWithoutHook: 0n,
          poolId: `0x${"ab".repeat(32)}`,
        }),
      });
      await refused(prepareUserPay(client, args));
      expect(calls.some((c) => c.data)).toBe(false);
    });

    test("refuses a read that resolves to nothing", async () => {
      const { client } = mockClient({ spec: swapSpec() });
      const readContract = client.readContract;
      await refused(
        prepareUserPay(
          {
            ...client,
            readContract: async (request: { functionName: string }) =>
              request.functionName === "poolKeyOf"
                ? undefined
                : readContract(request as never),
          } as never,
          args,
        ),
      );
    });

    test("refuses a client that throws before its read starts", async () => {
      const { client } = mockClient({ spec: swapSpec() });
      await refused(
        prepareUserPay(
          {
            ...client,
            call: () => {
              throw new Error("transport closed");
            },
          } as never,
          args,
        ),
      );
    });

    test("keeps the mint minimum when the swap is too large to quote", async () => {
      const { client, calls } = mockClient({
        spec: swapSpec({ amountToSwapWith: 1n << 128n }),
      });
      const prepared = await prepareUserPay(client, args);
      expect(prepared.minReturnedTokens).toBe(50n);
      expect(prepared.quoteFailed).toBe(true);
      expect(calls.some((c) => c.data)).toBe(false);
    });

    test("keeps a pay the hook would mint unchanged when a quoted spec can't be read", async () => {
      const { client } = mockClient({
        spec: swapSpec(),
        noop: true,
        terminalCounts: [40n, 10n],
        respond: (metadata) =>
          explicitMinimumOf(metadata) === 0n
            ? {}
            : { spec: "0x1234", noop: false },
      });
      const prepared = await prepareUserPay(client, args);
      expect(prepared.minReturnedTokens).toBe(40n);
      expect(prepared.quoteFailed).toBeUndefined();
    });

    test("retries a quoted preview whose swap it couldn't read once", async () => {
      let previews = 0;
      const { client } = mockClient({
        spec: swapSpec(),
        respond: (metadata) =>
          explicitMinimumOf(metadata) !== 0n && previews++ === 0
            ? { spec: "0x1234" }
            : {},
      });
      expect((await prepareUserPay(client, args)).minReturnedTokens).toBe(
        9_900n,
      );
    });

    test("a read that recovers on the retry doesn't refuse a swap too large to quote", async () => {
      let pools = 0;
      const { client } = mockClient({
        spec: swapSpec({ amountToSwapWith: 1n << 128n }),
      });
      const readContract = client.readContract;
      const prepared = await prepareUserPay(
        {
          ...client,
          readContract: async (request: { functionName: string }) => {
            if (request.functionName === "poolKeyOf" && pools++ === 0) {
              throw new Error("request timed out");
            }
            return readContract(request as never);
          },
        } as never,
        args,
      );
      expect(prepared.minReturnedTokens).toBe(50n);
      expect(prepared.quoteFailed).toBe(true);
    });

    test("a read the first attempt left in flight doesn't refuse the retry", async () => {
      const tokenA = "0x00000000000000000000000000000000000000a1" as Address;
      const tokenB = "0x00000000000000000000000000000000000000b1" as Address;
      const otherKey = { ...nativeKey, fee: 3_000 };
      const later = (ms: number) =>
        new Promise((resolve) => setTimeout(resolve, ms));
      let paidReads = 0;
      const { client } = mockClient({
        spec: swapSpec({ amountToSwapWith: 1n << 128n }),
        contextTokens: [NATIVE_TOKEN as Address, tokenA, tokenB],
      });
      const readContract = client.readContract;
      const prepared = await prepareUserPay(
        {
          ...client,
          readContract: async (request: {
            functionName: string;
            args: [bigint, Address];
          }) => {
            if (request.functionName !== "poolKeyOf") {
              return readContract(request as never);
            }
            const [, keyedTo] = request.args;
            if (keyedTo === tokenA) throw new Error("request timed out");
            if (keyedTo === tokenB) {
              await later(20);
              throw new Error("request timed out");
            }
            if (paidReads++ === 0) return otherKey;
            await later(40);
            return nativeKey;
          },
        } as never,
        args,
      );
      expect(prepared.minReturnedTokens).toBe(50n);
      expect(prepared.quoteFailed).toBe(true);
    });

    test("keeps a pay the hook would mint unchanged when its quote fails", async () => {
      const { client } = mockClient({
        spec: tinySpec,
        noop: true,
        terminalCounts: [40n, 10n],
        quote: new Error("quoter reverted"),
      });
      const prepared = await prepareUserPay(client, args);
      expect(prepared.minReturnedTokens).toBe(40n);
      expect(prepared.quoteFailed).toBe(true);
    });
  });

  test("quotes hook 1.1.1 too: it ignores skipSplits, so the quote is reminted through the split", async () => {
    const { client, calls } = mockClient({
      spec: legacySpec(swapSpec({ tokenCountWithoutHook: 1_000n })),
    });
    const prepared = await prepareUserPay(client, args);
    // 1.1.1 reads only (amountToSwapWith, minimum) and requires swap + leftover mint >= 9,900.
    expect(
      decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        sliceHex(prepared.metadata, 64, 128),
      ),
    ).toEqual([0n, 9_900n]);
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({ chainId: 8453, minimumSwapAmountOut: 9_900n }),
    );
    // The ruleset's 20% split of the 10,000 quote, and of the 9,900 minimum.
    expect(prepared.preview).toEqual({
      beneficiaryTokenCount: 8_000n,
      reservedTokenCount: 2_000n,
    });
    expect(prepared.minReturnedTokens).toBe(7_920n);
    expect(quotedArgs(calls)).toMatchObject({ exactAmount: 800n });
  });

  test.each([
    // 2.0.0 appends `floorCoversSettlement` to 1.4's 17 words.
    [
      "current",
      (m: Hex) =>
        concatHex([m, encodeAbiParameters([{ type: "bool" }], [true])]),
    ],
    ["previous", (m: Hex) => m],
    ["v2", legacySpec],
  ] as const)(
    "quotes the %s buyback generation the registry holds",
    async (generation, layout) => {
      const [hook] = v6Deployments("JBBuybackHook", 8453, [generation]);
      const { client, calls } = mockClient({
        hook,
        specHook: hook,
        spec: layout(swapSpec()),
        noop: true,
      });
      const prepared = await prepareUserPay(client, args);
      expect(quotedArgs(calls)).toMatchObject({ exactAmount: 800n });
      expect(explicitMinimumOf(prepared.metadata)).toBe(9_900n);
    },
  );

  test("hook 1.1.1 without a quote requires the beneficiary's split of a mint", async () => {
    const { client } = mockClient({
      spec: legacySpec(
        swapSpec({ tokenCountWithoutHook: 1_000n, rawSwapQuote: 1_500n }),
      ),
      quote: cannotFill(),
    });
    const prepared = await prepareUserPay(client, args);
    // 1,500 swapped, reminted through the ruleset's 20% split.
    expect(prepared.preview).toEqual({
      beneficiaryTokenCount: 1_200n,
      reservedTokenCount: 300n,
    });
    expect(prepared.minReturnedTokens).toBe(800n);
    expect(prepared.metadata).toEqual(buildUserPayMetadata({ chainId: 8453 }));
  });

  test("a project with no buyback hook keeps the terminal's own counts", async () => {
    const { client } = mockClient({
      terminalCounts: [200n, 50n],
      hook: "0x0000000000000000000000000000000000000000",
    });
    expect((await prepareUserPay(client, args)).minReturnedTokens).toBe(200n);
  });

  test("a payment without hook specs never needs the registry", async () => {
    const { client, calls } = mockClient({
      terminalCounts: [200n, 50n],
      hook: new Error("rpc down"),
    });
    expect((await prepareUserPay(client, args)).minReturnedTokens).toBe(200n);
    expect(calls.some((c) => c.functionName === "hookOf")).toBe(false);
  });

  test("an unreadable registry fails instead of dropping the minimum", async () => {
    const { client } = mockClient({
      spec: swapSpec(),
      hook: new Error("rpc down"),
    });
    await expect(prepareUserPay(client, args)).rejects.toThrow("rpc down");
  });

  test("a swapping hook with an unknown spec fails instead of dropping the minimum", async () => {
    const { client } = mockClient({ spec: sliceHex(swapSpec(), 0, 16 * 32) });
    await expect(prepareUserPay(client, args)).rejects.toThrow(
      /unknown specification/,
    );
  });

  test("skipSplits false sends the quote as the minimum on the whole issuance, and requires the beneficiary's split of it", async () => {
    const { client, calls } = mockClient({
      spec: swapSpec({
        skipSplits: false,
        tokenCountWithoutHook: 1_000n,
        reservedPercent: 1_667n,
      }),
      noop: true,
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      skipSplits: false,
    });
    // The hook compares swap + leftover mint, before the split, to 9,900.
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({
        chainId: 8453,
        minimumSwapAmountOut: 9_900n,
        skipSplits: false,
      }),
    );
    expect(
      decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
        sliceHex(prepared.metadata, 64),
      ),
    ).toEqual([0n, 9_900n, false]);
    // The controller mints 83.33% of it to the beneficiary, rounded down.
    expect(prepared.preview).toEqual({
      beneficiaryTokenCount: 8_333n,
      reservedTokenCount: 1_667n,
    });
    expect(prepared.minReturnedTokens).toBe(8_249n);
    expect(quotedArgs(calls)).toMatchObject({
      zeroForOne: true,
      exactAmount: 800n,
    });
  });

  test("a direct mint leg joins the split with the swap, or is split alone when the swap skips it", async () => {
    // 200 wei minted directly at weight 1e18 / weightRatio 1e18: 200 tokens.
    const honored = mockClient({
      spec: swapSpec({
        skipSplits: false,
        tokenCountWithoutHook: 1_000n,
        reservedPercent: 1_667n,
        amountToMintWith: 200n,
      }),
    });
    const split = await prepareUserPay(honored.client, {
      ...args,
      skipSplits: false,
    });
    expect(split.preview).toEqual({
      beneficiaryTokenCount: 8_499n,
      reservedTokenCount: 1_701n,
    });
    expect(split.minReturnedTokens).toBe(8_416n);

    const skipped = mockClient({
      spec: swapSpec({ amountToMintWith: 200n }),
    });
    const skip = await prepareUserPay(skipped.client, args);
    expect(skip.preview).toEqual({
      beneficiaryTokenCount: 10_160n,
      reservedTokenCount: 40n,
    });
    expect(skip.minReturnedTokens).toBe(10_060n);
  });

  test("skipSplits false without a quote falls back to the split mint entitlement", async () => {
    const { client } = mockClient({
      spec: swapSpec({ skipSplits: false, tokenCountWithoutHook: 1_000n }),
      quote: cannotFill(),
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      skipSplits: false,
    });
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({ chainId: 8453, skipSplits: false }),
    );
    // Protect the beneficiary's full 80% of a 1,000-token mint.
    expect(prepared.minReturnedTokens).toBe(800n);
  });

  // useDataHookForPay (bit 80) with the data hook packed at bits 82-241.
  const dataHookMetadata = (hook: Address) =>
    ruleset.metadata | (1n << 80n) | (BigInt(hook) << 82n);
  const sentMetadata = (calls: { functionName?: string; args?: unknown }[]) =>
    calls
      .filter((c) => c.functionName === "previewPayFor")
      .map((c) => (c.args as unknown[])[4]);

  // Buyback 1.4 called directly reads only the entry keyed to its own address.
  // Without one it mints through the split; with one it honors the entry's skipSplits.
  const directHook =
    (hookSpec: (skipSplits: boolean) => Hex) => (metadata: Hex) => {
      const id = hookMetadataId(buybackHook, "pay").slice(2).toLowerCase();
      if (!metadata.toLowerCase().includes(id))
        return {
          spec: hookSpec(false),
          noop: false,
          terminalCounts: [400n, 100n] as const,
        };
      const [, , skip] = decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
        sliceHex(metadata, 64, 64 + 96),
      );
      return {
        spec: hookSpec(skip),
        noop: skip && explicitMinimumOf(metadata) === 0n,
        terminalCounts: [0n, 0n] as const,
      };
    };

  test.each([
    ["current", false],
    ["previous", false],
    ["v2", false],
    // v1's pay spec is not read: a ruleset calling it directly gets no direct quote.
    ["v1", true],
  ] as const)(
    "a ruleset calling the %s buyback generation directly asks the registry: %s",
    async (generation, asksRegistry) => {
      const [hook] = v6Deployments("JBBuybackHook", 8453, [generation]);
      const { client, calls } = mockClient({
        spec: swapSpec(),
        specHook: hook,
        rulesetMetadata: dataHookMetadata(hook),
      });
      await prepareUserPay(client, args);
      expect(calls.some((c) => c.functionName === "hookOf")).toBe(asksRegistry);
    },
  );

  test("keys the quote to buyback 1.4 when the ruleset calls it directly", async () => {
    const { client, calls } = mockClient({
      respond: directHook((skipSplits) => swapSpec({ skipSplits })),
      rulesetMetadata: dataHookMetadata(buybackHook),
      hook: new Error("the registry is not on this route"),
    });
    const prepared = await prepareUserPay(client, args);
    // The registry-keyed first preview minted 400 through the split; the hook-keyed one swaps.
    expect(prepared.preview).toEqual({
      beneficiaryTokenCount: 10_000n,
      reservedTokenCount: 0n,
    });
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({
        chainId: 8453,
        minimumSwapAmountOut: 9_900n,
        hook: buybackHook,
      }),
    );
    expect(prepared.minReturnedTokens).toBe(9_900n);
    // Registry-keyed, hook-keyed, then the quoted minimum checked.
    expect(sentMetadata(calls)).toEqual([
      buildUserPayMetadata({ chainId: 8453 }),
      buildUserPayMetadata({ chainId: 8453, hook: buybackHook }),
      prepared.metadata,
    ]);
    expect(calls.some((c) => c.functionName === "hookOf")).toBe(false);
  });

  test("skipSplits false on a direct buyback 1.4 keys the split-honoring entry to the hook", async () => {
    const { client, calls } = mockClient({
      respond: directHook((skipSplits) =>
        swapSpec({ skipSplits, tokenCountWithoutHook: 1_000n }),
      ),
      rulesetMetadata: dataHookMetadata(buybackHook),
      hook: new Error("the registry is not on this route"),
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      skipSplits: false,
    });
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({
        chainId: 8453,
        minimumSwapAmountOut: 9_900n,
        skipSplits: false,
        hook: buybackHook,
      }),
    );
    expect(prepared.minReturnedTokens).toBe(7_920n);
    expect(sentMetadata(calls)).toEqual([
      buildUserPayMetadata({ chainId: 8453, skipSplits: false }),
      buildUserPayMetadata({
        chainId: 8453,
        skipSplits: false,
        hook: buybackHook,
      }),
      prepared.metadata,
    ]);
    expect(quotedArgs(calls)).toMatchObject({ exactAmount: 800n });
  });

  test("a direct buyback 1.4 behind the router terminal is previewed through the router", async () => {
    const router = v6Address("JBRouterTerminalRegistry", 8453);
    const { client, calls } = mockClient({
      respond: directHook((skipSplits) => swapSpec({ skipSplits })),
      rulesetMetadata: dataHookMetadata(buybackHook),
      hook: new Error("the registry is not on this route"),
    });
    const prepared = await prepareUserPay(client, {
      ...args,
      terminal: router,
    });
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({
        chainId: 8453,
        minimumSwapAmountOut: 9_900n,
        hook: buybackHook,
      }),
    );
    const previews = calls.filter((c) => c.functionName === "previewPayFor");
    expect(previews.map((c) => c.address)).toEqual([router, router, router]);
  });

  test("a custom data hook is not a direct buyback: one registry-keyed preview, no buyback spec", async () => {
    const custom = "0xc0ffee0000000000000000000000000000000001" as const;
    const { client, calls } = mockClient({
      terminalCounts: [200n, 50n],
      spec: swapSpec(),
      specHook: custom,
      rulesetMetadata: dataHookMetadata(custom),
    });
    const prepared = await prepareUserPay(client, args);
    expect(prepared.metadata).toEqual(buildUserPayMetadata({ chainId: 8453 }));
    expect(prepared.minReturnedTokens).toBe(200n);
    expect(sentMetadata(calls)).toHaveLength(1);
    expect(calls.some((c) => c.functionName === "hookOf")).toBe(true);
  });

  test("buyback 1.4 set as the data hook with pay disabled is not a direct route", async () => {
    const { client, calls } = mockClient({
      spec: swapSpec(),
      noop: true,
      // useDataHookForPay (bit 80) off.
      rulesetMetadata: ruleset.metadata | (BigInt(buybackHook) << 82n),
    });
    const prepared = await prepareUserPay(client, args);
    expect(prepared.metadata).toEqual(
      buildUserPayMetadata({ chainId: 8453, minimumSwapAmountOut: 9_900n }),
    );
    expect(sentMetadata(calls)).toEqual([
      buildUserPayMetadata({ chainId: 8453 }),
      prepared.metadata,
    ]);
    expect(calls.some((c) => c.functionName === "hookOf")).toBe(true);
  });

  test("keys the quote to buyback 1.4 behind the omnichain deployer, and to the registry otherwise", async () => {
    const omnichainRuleset = dataHookMetadata(
      v6Address("JBOmnichainDeployer", 8453),
    );
    const direct = mockClient({
      respond: directHook((skipSplits) => swapSpec({ skipSplits })),
      rulesetMetadata: omnichainRuleset,
      extraDataHook: { dataHook: buybackHook, useDataHookForPay: true },
    });
    expect((await prepareUserPay(direct.client, args)).metadata).toEqual(
      buildUserPayMetadata({
        chainId: 8453,
        minimumSwapAmountOut: 9_900n,
        hook: buybackHook,
      }),
    );
    expect(
      direct.calls.find((c) => c.functionName === "extraDataHookOf")!.args,
    ).toEqual([projectId, 9n]);
    const viaRegistry = mockClient({
      spec: swapSpec(),
      noop: true,
      rulesetMetadata: omnichainRuleset,
      extraDataHook: { dataHook: registry, useDataHookForPay: true },
    });
    expect((await prepareUserPay(viaRegistry.client, args)).metadata).toEqual(
      buildUserPayMetadata({ chainId: 8453, minimumSwapAmountOut: 9_900n }),
    );
    expect(sentMetadata(viaRegistry.calls)).toHaveLength(2);
  });
});

const v3QuoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [],
  },
] as const;

const quoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          {
            name: "poolKey",
            type: "tuple",
            components: [
              { name: "currency0", type: "address" },
              { name: "currency1", type: "address" },
              { name: "fee", type: "uint24" },
              { name: "tickSpacing", type: "int24" },
              { name: "hooks", type: "address" },
            ],
          },
          { name: "zeroForOne", type: "bool" },
          { name: "exactAmount", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    outputs: [],
  },
] as const;
