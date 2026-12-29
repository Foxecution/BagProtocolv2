import { vi } from 'vitest';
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

/** Runs the test as if BagComposer were deployed on these chains. Undo with vi.unstubAllEnvs(). */
export function withComposerOn(...chains: ('robinhood' | 'base' | 'arbitrum')[]): void {
  for (const chain of chains) vi.stubEnv(`BAG_COMPOSER_ADDRESS_${chain.toUpperCase()}_TESTNET`, '0x00000000000000000000000000000000000c0de0');
}
