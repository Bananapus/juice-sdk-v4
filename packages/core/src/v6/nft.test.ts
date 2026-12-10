import {
  Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
  type Hex,
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  maxUint32,
  zeroHash,
  PublicClient,
  zeroAddress,
} from "viem";
import { describe, expect, test } from "vitest";
import { JBOmnichainDeployerContracts } from "../contracts.js";
import {
  jb721TiersHookAbi,
  jbContractAddress,
  jbOmnichainDeployerAbi,
} from "../generated/juicebox.js";
import {
  editShopMetadataDetails,
  SHOP_ITEM_NAME_MAX,
  DISCOUNT_DENOMINATOR,
  JB721_RULESET_METADATA_PAUSE_MINT_PENDING_RESERVES,
  JB721_RULESET_METADATA_PAUSE_TRANSFERS,
  JB_RULESET_METADATA_APP_BITS_MAX,
  TIER_UNLIMITED_SUPPLY,
  build721RulesetMetadata,
  buildTierCategoryPlan,
  buildTierMetadata,
  decode721RulesetMetadata,
  effectiveTierPrice,
  get721MetadataIdTarget,
  getProject721Shop,
  isSafeTierMediaUri,
  nftTierUseVotingUnitsFromReceipt,
  nftTierVotingUnitsMode,
  parseTierMetadataJson,
  pickTierMetadata,
  tierDisplayMetadata,
  tierMediaAssetUrl,
  tierMediaImageUrl,
} from "./nft.js";

const chainId = 11155111;
const hook = "0x1111111111111111111111111111111111111111" as const;
const impl = "0x2222222222222222222222222222222222222222" as const;
const store = "0x3333333333333333333333333333333333333333" as const;
const CID = "QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR";

describe("721 ruleset metadata", () => {
  test("sets and decodes both 721 hook flags", () => {
    const metadata = build721RulesetMetadata({
      pauseTransfers: true,
      pauseMintPendingReserves: true,
    });

    expect(metadata).toBe(
      JB721_RULESET_METADATA_PAUSE_TRANSFERS |
        JB721_RULESET_METADATA_PAUSE_MINT_PENDING_RESERVES,
    );
    expect(decode721RulesetMetadata(metadata)).toEqual({
      pauseTransfers: true,
      pauseMintPendingReserves: true,
    });
  });

  test("preserves unrelated metadata bits when setting or clearing flags", () => {
    const unrelatedBits = (1 << 2) | (1 << 13);
    expect(
      build721RulesetMetadata({
        metadata:
          unrelatedBits | JB721_RULESET_METADATA_PAUSE_MINT_PENDING_RESERVES,
        pauseTransfers: true,
      }),
    ).toBe(
      unrelatedBits |
        JB721_RULESET_METADATA_PAUSE_TRANSFERS |
        JB721_RULESET_METADATA_PAUSE_MINT_PENDING_RESERVES,
    );
    expect(
      build721RulesetMetadata({
        metadata: unrelatedBits | JB721_RULESET_METADATA_PAUSE_TRANSFERS,
        pauseTransfers: false,
      }),
    ).toBe(unrelatedBits);
  });

  test("preserves omitted flags and updates reserve minting independently", () => {
    expect(
      build721RulesetMetadata({
        metadata: JB721_RULESET_METADATA_PAUSE_TRANSFERS,
        pauseMintPendingReserves: true,
      }),
    ).toBe(
      JB721_RULESET_METADATA_PAUSE_TRANSFERS |
        JB721_RULESET_METADATA_PAUSE_MINT_PENDING_RESERVES,
    );
    expect(
      build721RulesetMetadata({
        metadata:
          JB721_RULESET_METADATA_PAUSE_TRANSFERS |
          JB721_RULESET_METADATA_PAUSE_MINT_PENDING_RESERVES,
        pauseMintPendingReserves: false,
      }),
    ).toBe(JB721_RULESET_METADATA_PAUSE_TRANSFERS);
  });

  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x4000])(
    "rejects invalid app metadata %s",
    (metadata) => {
      expect(() => build721RulesetMetadata({ metadata })).toThrow(/integer/);
      expect(() => decode721RulesetMetadata(metadata)).toThrow(/integer/);
    },
  );

  test("accepts the highest 14-bit metadata value", () => {
    expect(
      build721RulesetMetadata({ metadata: JB_RULESET_METADATA_APP_BITS_MAX }),
    ).toBe(JB_RULESET_METADATA_APP_BITS_MAX);
  });
});

describe("tier metadata", () => {
  test("parses encoded and base64 JSON data URIs", () => {
    expect(
      parseTierMetadataJson(
        `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Café" }))}`,
      ),
    ).toEqual({ name: "Café" });
    expect(
      parseTierMetadataJson(
        "data:application/json;base64,eyJwcm9kdWN0TmFtZSI6IkJhbm55In0=",
      ),
    ).toEqual({ productName: "Banny" });
    expect(parseTierMetadataJson("https://example.com/tier.json")).toBeNull();
    expect(parseTierMetadataJson("data:application/json,%7Bbad")).toBeNull();
  });

  test("normalizes legacy metadata aliases", () => {
    expect(
      pickTierMetadata({
        productName: "Legacy name",
        name: "Current name",
        productDescription: "Legacy description",
        imageUri: `ipfs://${CID}/image.png`,
        animation_url: "https://example.com/animation.mp4",
        mimeType: "video/mp4",
        categoryName: "Wearables",
      }),
    ).toEqual({
      name: "Legacy name",
      description: "Legacy description",
      image: `ipfs://${CID}/image.png`,
      animationUrl: "https://example.com/animation.mp4",
      mediaType: "video/mp4",
      categoryName: "Wearables",
    });
  });

  test("builds a canonical payload and validates media", () => {
    expect(
      buildTierMetadata({
        name: "  Poster  ",
        description: " ",
        image: `ipfs://${CID}/poster.png`,
        animationUrl: "https://example.com/poster.mp4",
        mediaType: "video/mp4",
      }),
    ).toEqual({
      name: "Poster",
      description: undefined,
      image: `ipfs://${CID}/poster.png`,
      animation_url: "https://example.com/poster.mp4",
      mediaType: "video/mp4",
      categoryName: undefined,
    });
    expect(isSafeTierMediaUri(`${CID}/poster.png`)).toBe(true);
    expect(() => buildTierMetadata({ name: " " })).toThrow(/name/);
    expect(() =>
      buildTierMetadata({ name: "Poster", image: "javascript:alert(1)" }),
    ).toThrow(/images/);
    expect(() =>
      buildTierMetadata({ name: "Poster", mediaType: "not mime" }),
    ).toThrow(/MIME/);
  });

  test("routes IPFS media and unwraps external images in SVG data URIs", () => {
    expect(
      tierDisplayMetadata(
        {
          image: `ipfs://${CID}/image.png`,
          animation_url: `${CID}/animation.mp4`,
        },
        "/api/ipfs",
      ),
    ).toMatchObject({
      image: `/api/ipfs/${CID}/image.png`,
      animationUrl: `/api/ipfs/${CID}/animation.mp4`,
    });
    const svg = `<svg><image xlink:href="ipfs://${CID}/wrapped.png" /></svg>`;
    expect(
      tierMediaImageUrl(
        `data:image/svg+xml,${encodeURIComponent(svg)}`,
        "/api/ipfs",
      ),
    ).toBe(`/api/ipfs/${CID}/wrapped.png`);
  });

  test("drops unsafe schemes and active SVG payloads on both write and read", () => {
    const safeInlineSvg = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>')}`;
    const rasterData = "data:image/png;base64,iVBORw0KGgo=";
    expect(tierMediaImageUrl(safeInlineSvg)).toBe(safeInlineSvg);
    expect(tierMediaAssetUrl(rasterData)).toBe(rasterData);
    expect(tierMediaAssetUrl("https://example.com/file.pdf")).toBe(
      "https://example.com/file.pdf",
    );

    const unsafe = [
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "data:application/xhtml+xml,<html/>",
      "http://example.com/file.png",
      "//evil.example/file.png",
      "/relative/path.png",
      "wc:1234",
      "ethereum:0x1234",
      `ipfs://${CID}/../escape.png`,
      `data:image/svg+xml,${encodeURIComponent("<svg><script>alert(1)</script></svg>")}`,
      `data:image/svg+xml,${encodeURIComponent("<svg xmlns:x='http://www.w3.org/1999/xhtml'><x:script>alert(1)</x:script></svg>")}`,
      `data:image/svg+xml,${encodeURIComponent("<svg><set attributeName='onbegin' to='alert(1)'/></svg>")}`,
      `data:image/svg+xml,${encodeURIComponent("<svg onload='alert(1)'/>")}`,
      `data:image/svg+xml,${encodeURIComponent("<svg><image href='javascript:alert(1)'/></svg>")}`,
    ];
    for (const uri of unsafe) {
      expect(isSafeTierMediaUri(uri), uri).toBe(false);
      expect(tierMediaAssetUrl(uri), uri).toBeUndefined();
      expect(tierMediaImageUrl(uri), uri).toBeUndefined();
    }
  });

  test("assigns stable first-seen category ids", () => {
    expect(
      buildTierCategoryPlan([
        { id: "one", categoryName: " Posters " },
        { id: "two", categoryName: "" },
        { id: "three", categoryName: "Posters" },
        { id: "four", categoryName: "Music" },
      ]),
    ).toEqual({
      categoryByTierId: { one: 1, two: 0, three: 1, four: 2 },
      storeCategories: { "1": "Posters", "2": "Music" },
    });
    expect(TIER_UNLIMITED_SUPPLY).toBe(999_999_999);
  });
});

describe("effectiveTierPrice", () => {
  test("floors like on-chain mulDiv(price, discountPercent, 200)", () => {
    // 100 - floor(100 * 25 / 200) = 100 - 12 = 88.
    expect(effectiveTierPrice(100n, 25)).toEqual(88n);
  });

  test("no discount returns the full price", () => {
    expect(effectiveTierPrice(1000n, 0)).toEqual(1000n);
  });

  test("full discount (denominator) is free", () => {
    expect(effectiveTierPrice(1000n, Number(DISCOUNT_DENOMINATOR))).toEqual(0n);
  });

  test("clamps discounts above the denominator to free", () => {
    expect(effectiveTierPrice(1000n, 500)).toEqual(0n);
  });
});

describe("get721MetadataIdTarget", () => {
  test("returns METADATA_ID_TARGET (the implementation, not the clone)", async () => {
    const client = {
      readContract: async () => impl,
    } as unknown as PublicClient;

    expect(await get721MetadataIdTarget(client, { chainId, hook })).toEqual(
      impl,
    );
  });

  test("falls back to the hook address when the contract reverts the getter", async () => {
    const revert = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({
        abi: jb721TiersHookAbi,
        functionName: "METADATA_ID_TARGET",
      }),
      {
        abi: jb721TiersHookAbi,
        args: [],
        contractAddress: hook,
        functionName: "METADATA_ID_TARGET",
      },
    );
    const client = {
      readContract: async () => {
        throw revert;
      },
    } as unknown as PublicClient;

    expect(await get721MetadataIdTarget(client, { chainId, hook })).toEqual(
      hook,
    );
  });

  test("falls back to the hook address when the getter returns no data (older hook)", async () => {
    const zeroData = new ContractFunctionExecutionError(
      new ContractFunctionZeroDataError({
        functionName: "METADATA_ID_TARGET",
      }),
      {
        abi: jb721TiersHookAbi,
        args: [],
        contractAddress: hook,
        functionName: "METADATA_ID_TARGET",
      },
    );
    const client = {
      readContract: async () => {
        throw zeroData;
      },
    } as unknown as PublicClient;

    expect(await get721MetadataIdTarget(client, { chainId, hook })).toEqual(
      hook,
    );
  });

  test("rethrows transport errors instead of returning the clone address", async () => {
    // A transient RPC failure proves nothing about the hook. Falling back to
    // the clone address here would build pay metadata the hook silently
    // ignores: the user pays and receives no NFT.
    const transport = new ContractFunctionExecutionError(
      new HttpRequestError({
        url: "https://rpc.example",
        details: "fetch failed",
      }),
      {
        abi: jb721TiersHookAbi,
        args: [],
        contractAddress: hook,
        functionName: "METADATA_ID_TARGET",
      },
    );
    const client = {
      readContract: async () => {
        throw transport;
      },
    } as unknown as PublicClient;

    await expect(
      get721MetadataIdTarget(client, { chainId, hook }),
    ).rejects.toBe(transport);
  });

  test("rethrows non-viem errors", async () => {
    const failure = new Error("socket hang up");
    const client = {
      readContract: async () => {
        throw failure;
      },
    } as unknown as PublicClient;

    await expect(
      get721MetadataIdTarget(client, { chainId, hook }),
    ).rejects.toBe(failure);
  });
});

describe("getProject721Shop", () => {
  test("returns null when a revnet has no 721 hook", async () => {
    const client = {
      // getRevnetTiered721Hook -> zero address.
      readContract: async () => zeroAddress,
    } as unknown as PublicClient;

    expect(
      await getProject721Shop(client, {
        chainId,
        projectId: 1n,
        isRevnet: true,
      }),
    ).toBeNull();
  });

  test("resolves a revnet shop: hook, store, target, pricing, tiers", async () => {
    const client = {
      readContract: async ({
        address,
        functionName,
      }: {
        address: string;
        functionName: string;
      }) => {
        if (functionName === "tiered721HookOf") return hook; // REVOwner
        if (address === hook && functionName === "STORE") return store;
        if (functionName === "METADATA_ID_TARGET") return impl;
        if (functionName === "pricingContext") return [61166n, 18n];
        if (functionName === "tiersOf") {
          return [
            {
              id: 1,
              price: 1000n,
              remainingSupply: 5,
              initialSupply: 10,
              votingUnits: 0n,
              reserveFrequency: 0,
              reserveBeneficiary: zeroAddress,
              encodedIpfsUri: `0x${"11".repeat(32)}`,
              category: 0,
              discountPercent: 0,
              flags: {},
              splitPercent: 0,
              resolvedUri: "",
            },
            // Filtered out: initialSupply 0.
            {
              id: 2,
              price: 0n,
              remainingSupply: 0,
              initialSupply: 0,
              votingUnits: 0n,
              reserveFrequency: 0,
              reserveBeneficiary: zeroAddress,
              encodedIpfsUri: `0x${"00".repeat(32)}`,
              category: 0,
              discountPercent: 0,
              flags: {},
              splitPercent: 0,
              resolvedUri: "",
            },
          ];
        }
        throw new Error(`unexpected read ${functionName}`);
      },
    } as unknown as PublicClient;

    const shop = await getProject721Shop(client, {
      chainId,
      projectId: 1n,
      isRevnet: true,
    });

    expect(shop).not.toBeNull();
    expect(shop!.hook).toEqual(hook);
    expect(shop!.store).toEqual(store);
    expect(shop!.metadataIdTarget).toEqual(impl);
    expect(shop!.pricing).toEqual({ currency: 61166, decimals: 18 });
    expect(shop!.tiers).toHaveLength(1);
    expect(shop!.tiers[0]).toMatchObject({ id: 1, price: 1000n });
  });

  test("asks tiersOf for resolved URIs only when opted in, and returns no ruleset for a revnet", async () => {
    const seen: boolean[] = [];
    const client = {
      readContract: async ({
        address,
        functionName,
        args,
      }: {
        address: string;
        functionName: string;
        args?: readonly unknown[];
      }) => {
        if (functionName === "tiered721HookOf") return hook;
        if (address === hook && functionName === "STORE") return store;
        if (functionName === "METADATA_ID_TARGET") return impl;
        if (functionName === "pricingContext") return [61166n, 18n];
        if (functionName === "tiersOf") {
          seen.push(args![2] as boolean);
          return [];
        }
        throw new Error(`unexpected read ${functionName}`);
      },
    } as unknown as PublicClient;

    const byDefault = await getProject721Shop(client, {
      chainId,
      projectId: 1n,
      isRevnet: true,
    });
    await getProject721Shop(client, {
      chainId,
      projectId: 1n,
      isRevnet: true,
      includeResolvedUri: true,
    });

    expect(seen).toEqual([false, true]);
    expect(byDefault!.ruleset).toBeNull();
  });

  test("returns the ruleset it read for a custom project", async () => {
    const ruleset = {
      id: 7,
      cycleNumber: 1,
      basedOnId: 0,
      start: 0,
      duration: 0,
      weight: 0n,
      weightCutPercent: 0,
      approvalHook: zeroAddress,
      metadata: 0n,
    };
    const metadata = {
      dataHook: hook,
      useDataHookForPay: true,
      useDataHookForCashOut: false,
    };
    let rulesetReads = 0;
    const client = {
      readContract: async ({
        address,
        functionName,
      }: {
        address: string;
        functionName: string;
      }) => {
        if (functionName === "currentRulesetOf") {
          rulesetReads += 1;
          return [ruleset, metadata];
        }
        if (address === hook && functionName === "STORE") return store;
        if (functionName === "METADATA_ID_TARGET") return impl;
        if (functionName === "pricingContext") return [61166n, 18n];
        if (functionName === "tiersOf") return [];
        throw new Error(`unexpected read ${functionName}`);
      },
    } as unknown as PublicClient;

    const shop = await getProject721Shop(client, {
      chainId,
      projectId: 1n,
      isRevnet: false,
    });

    expect(rulesetReads).toBe(1);
    expect(shop!.ruleset).toEqual({ ruleset, metadata });
  });

  const tiersOfOne = () => [
    {
      id: 1,
      price: 1000n,
      remainingSupply: 5,
      initialSupply: 10,
      votingUnits: 0n,
      reserveFrequency: 0,
      reserveBeneficiary: zeroAddress,
      encodedIpfsUri: `0x${"11".repeat(32)}`,
      category: 0,
      discountPercent: 0,
      flags: {},
      splitPercent: 0,
      resolvedUri: "",
    },
  ];

  // The custom-project omnichain deployer address on chain 11155111, read from
  // the SDK's own address book so the branch matches real wiring.
  const omniDeployer = (
    jbContractAddress["6"][
      JBOmnichainDeployerContracts.JBOmnichainDeployer
    ] as Record<string, Address>
  )["11155111"];

  test("custom project: resolves the real hook via the omnichain deployer", async () => {
    const client = {
      readContract: async ({
        address,
        abi,
        functionName,
      }: {
        address: string;
        abi: readonly unknown[];
        functionName: string;
      }) => {
        // currentRulesetOf -> [ruleset, metadata] with the deployer as data hook.
        if (functionName === "currentRulesetOf") {
          return [
            { id: 7 },
            { useDataHookForPay: true, dataHook: omniDeployer },
          ];
        }
        // The deployer maps to the real clone hook.
        if (
          address.toLowerCase() === omniDeployer.toLowerCase() &&
          functionName === "tiered721HookOf"
        ) {
          // The lookup reads with the deployer's own function, nothing more.
          expect(abi).toEqual(
            jbOmnichainDeployerAbi.filter(
              (item) => "name" in item && item.name === "tiered721HookOf",
            ),
          );
          return [hook, false];
        }
        if (address === hook && functionName === "STORE") return store;
        if (functionName === "METADATA_ID_TARGET") return impl;
        if (functionName === "pricingContext") return [1n, 18n];
        if (functionName === "tiersOf") return tiersOfOne();
        throw new Error(`unexpected read ${functionName} @ ${address}`);
      },
    } as unknown as PublicClient;

    const shop = await getProject721Shop(client, {
      chainId: 11155111,
      projectId: 9n,
      isRevnet: false,
    });
    expect(shop!.hook).toEqual(hook);
    expect(shop!.metadataIdTarget).toEqual(impl);
  });

  test("custom project: data hook that is not a 721 hook is no shop", async () => {
    const notAHook = "0x4444444444444444444444444444444444444444" as const;
    // A PROVEN revert — the contract answered that it has no `STORE()`.
    const revert = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({
        abi: jb721TiersHookAbi,
        functionName: "STORE",
      }),
      {
        abi: jb721TiersHookAbi,
        args: [],
        contractAddress: notAHook,
        functionName: "STORE",
      },
    );
    const client = {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "currentRulesetOf") {
          return [{ id: 7 }, { useDataHookForPay: true, dataHook: notAHook }];
        }
        if (functionName === "STORE") throw revert;
        throw new Error(`unexpected read ${functionName}`);
      },
    } as unknown as PublicClient;

    expect(
      await getProject721Shop(client, {
        chainId: 11155111,
        projectId: 9n,
        isRevnet: false,
      }),
    ).toBeNull();
  });

  test("custom project: a transport failure on the STORE probe throws", async () => {
    // Not a revert: the chain never answered. Rendering "no shop" here hides a
    // shop that exists.
    const notAHook = "0x4444444444444444444444444444444444444444" as const;
    const client = {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "currentRulesetOf") {
          return [{ id: 7 }, { useDataHookForPay: true, dataHook: notAHook }];
        }
        if (functionName === "STORE") throw new Error("fetch failed");
        throw new Error(`unexpected read ${functionName}`);
      },
    } as unknown as PublicClient;

    await expect(
      getProject721Shop(client, {
        chainId: 11155111,
        projectId: 9n,
        isRevnet: false,
      }),
    ).rejects.toThrow("fetch failed");
  });

  test("custom project: no pay data hook is no shop", async () => {
    const client = {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "currentRulesetOf") {
          return [
            { id: 7 },
            { useDataHookForPay: false, dataHook: zeroAddress },
          ];
        }
        throw new Error(`unexpected read ${functionName}`);
      },
    } as unknown as PublicClient;

    expect(
      await getProject721Shop(client, {
        chainId: 11155111,
        projectId: 9n,
        isRevnet: false,
      }),
    ).toBeNull();
  });
});

describe("editShopMetadataDetails", () => {
  const original = {
    name: "Hat",
    description: "",
    image: "ipfs://x",
    productName: "Hat",
    extra: 1,
  };
  test("renames and redescribes, keeping every other field and the older keys in step", () => {
    expect(editShopMetadataDetails(original, " Cap ", " Warm ")).toEqual({
      name: "Cap",
      description: "Warm",
      image: "ipfs://x",
      productName: "Cap",
      extra: 1,
    });
  });
  test("refuses an empty, unnamed or oversized edit", () => {
    expect(() => editShopMetadataDetails(original, "Hat", "")).toThrow(
      "Change the name",
    );
    expect(() => editShopMetadataDetails(original, " ", "x")).toThrow(
      "Name the item.",
    );
    expect(() =>
      editShopMetadataDetails(original, "a".repeat(SHOP_ITEM_NAME_MAX + 1), ""),
    ).toThrow("within 200");
  });
});

describe("NFT tier voting configuration", () => {
  test.each([
    [0n, 0n, undefined, "unknown"],
    [maxUint32, maxUint32, undefined, "unknown"],
    [maxUint32 + 1n, maxUint32 + 1n, undefined, "price"],
    [1n, 0n, undefined, "custom"],
    [1n, maxUint32, undefined, "custom"],
    [1n, 1n, true, "custom"],
    [1n, 1n, false, "price"],
    [0n, 0n, true, "custom"],
    [0n, 0n, false, "price"],
    [1n, 2n, false, "unknown"],
    [maxUint32 + 1n, maxUint32 + 1n, true, "unknown"],
    [1n, maxUint32 + 1n, undefined, "unknown"],
    [1n, -1n, undefined, "unknown"],
  ] as const)(
    "price %s, units %s, useVotingUnits %s: %s",
    (price, votingUnits, flag, expected) => {
      expect(nftTierVotingUnitsMode({ price, votingUnits }, flag)).toBe(
        expected,
      );
    },
  );

  test.each([true, false])(
    "reads useVotingUnits=%s only from the matching AddTier",
    (useVotingUnits) => {
      const event = getAbiItem({ abi: jb721TiersHookAbi, name: "AddTier" });
      const config = {
        price: 2n,
        initialSupply: 100,
        votingUnits: 2,
        reserveFrequency: 0,
        reserveBeneficiary: zeroAddress,
        encodedIpfsUri: zeroHash,
        category: 0,
        discountPercent: 0,
        splitPercent: 0,
        splits: [],
        flags: {
          allowOwnerMint: false,
          transfersPausable: false,
          useVotingUnits,
          useReserveBeneficiaryAsDefault: false,
          cantBeRemoved: false,
          cantIncreaseDiscountPercent: false,
          cantBuyWithCredits: false,
        },
      };
      const data = encodeAbiParameters(
        [event.inputs[1], event.inputs[2]],
        [config, hook],
      );
      const topics = encodeEventTopics({
        abi: [event],
        eventName: "AddTier",
        args: { tierId: 1n },
      });
      const log = {
        address: hook,
        data,
        topics: topics.filter(
          (topic): topic is Hex => typeof topic === "string",
        ),
      };
      const unrelated = [
        { ...log, address: impl },
        { ...log, data: "0x" as const },
      ];
      expect(
        nftTierUseVotingUnitsFromReceipt(unrelated, hook, 1),
      ).toBeUndefined();
      expect(nftTierUseVotingUnitsFromReceipt([log], hook, 2n)).toBeUndefined();
      expect(
        nftTierUseVotingUnitsFromReceipt([...unrelated, log], hook, 1),
      ).toBe(useVotingUnits);
    },
  );
});
