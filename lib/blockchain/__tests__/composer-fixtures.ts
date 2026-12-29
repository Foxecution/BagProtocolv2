import { BagComposerPriceImpactError } from '@/lib/bag-composer/errors';
import type { ComposerOutputs } from '../composer';

type Amount = bigint | number | string | null;

/** One entry of a built trade's `outputs`. */
export function out(expected: Amount, min?: Amount, token = '0x0'): ComposerOutputs[string] {
  return {
    resource: { kind: 'erc20', token },
    amount: {
      ...(expected !== null ? { estimate: { value: BigInt(expected) } } : {}),
      ...(min !== null && min !== undefined ? { minimum: { value: BigInt(min) } } : {}),
    },
  };
}

/** The refusal a buyer may accept. */
export const priceImpactError = (impactBps: number, maxImpactBps = 500, symbol = 'TKN') => new BagComposerPriceImpactError(impactBps, maxImpactBps, symbol);
