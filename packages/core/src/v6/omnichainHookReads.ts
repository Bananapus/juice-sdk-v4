// Include only the deployer reads used by project-facing clients.
export const tiered721HookOfAbi = [
  {
    type: "function",
    inputs: [
      { name: "projectId", internalType: "uint256", type: "uint256" },
      { name: "rulesetId", internalType: "uint256", type: "uint256" },
    ],
    name: "tiered721HookOf",
    outputs: [
      {
        name: "hook",
        internalType: "contract IJB721TiersHook",
        type: "address",
      },
      { name: "useDataHookForCashOut", internalType: "bool", type: "bool" },
    ],
    stateMutability: "view",
  },
] as const;

export const extraDataHookOfAbi = [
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
