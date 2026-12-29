import { BagError } from "./types.js";

/** "12.5" with 7 decimals becomes 125000000n. Refuses anything ambiguous. */
export function parseUnits(value: string, decimals = 7): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  const fraction = match?.[2] ?? "";
  if (!match || fraction.length > decimals) {
    throw new BagError("INVALID_INPUT", `Enter a number with up to ${decimals} decimals.`);
  }
  return BigInt(match[1] + fraction.padEnd(decimals, "0"));
}

export function formatUnits(value: bigint, decimals = 7): string {
  const digits = (value < 0n ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${value < 0n ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
