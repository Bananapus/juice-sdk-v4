import {
  encodeFunctionData,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
  type Hex,
} from "viem";

/**
 * The ABI function a reviewed call actually invokes, or null. It is the item
 * named `functionName` whose selector is the calldata's first four bytes, and
 * only when `args` encode to exactly that calldata. The dialog renders `args`,
 * so a name alone, or arguments the bytes don't carry, never match.
 */
export function functionFromCall(call: {
  abi?: Abi;
  args?: readonly unknown[];
  data: Hex;
  functionName?: string;
}): AbiFunction | null {
  if (!call.abi || !call.functionName) return null;
  const selector = call.data.slice(0, 10).toLowerCase();
  const item = call.abi.find(
    (entry): entry is AbiFunction =>
      entry.type === "function" &&
      entry.name === call.functionName &&
      toFunctionSelector(entry) === selector,
  );
  if (!item) return null;
  try {
    const encoded = encodeFunctionData({
      abi: [item],
      functionName: item.name,
      args: call.args ?? [],
    });
    return encoded.toLowerCase() === call.data.toLowerCase() ? item : null;
  } catch {
    return null;
  }
}
