import { describe, expect, it, vi } from 'vitest';
import { planBring, type Source } from '../bring';
import type { QuoteRequest, QuoteResult } from '../types';

const ME = `0x${'5'.repeat(40)}`;
const G = `G${'A'.repeat(55)}`;
/** A bridge that takes `bps` of what is sent. */
const router = (bps: Record<string, number>) =>
  vi.fn(async (r: QuoteRequest): Promise<QuoteResult> => {
    const sent = BigInt(r.from.amountRaw) / (r.from.network === 'stellar' ? BigInt(10) : BigInt(1));
    const got = `${(sent * BigInt(10_000 - bps[r.from.network])) / BigInt(10_000)}`;
    const received = { asset: r.to.asset, amountRaw: got, minimumRaw: got };
    return { options: [{ id: r.from.network, legs: [{ from: r.from.network }], received, costBps: bps[r.from.network] } as never], unavailable: [] };
  });
const to = { network: 'base' as const, asset: 'stable' as const, missing: BigInt(100_000_000), recipient: ME };
const source = (network: Source['network'], usable: number, asset: Source['asset'] = 'stable'): Source => ({ network, asset, address: network === 'stellar' ? G : ME, usable: BigInt(usable) });

describe('planBring', () => {
  it('picks the cheapest network and sends enough to cover what is missing after the fee', async () => {
    const plan = await planBring(to, [source('arbitrum', 500_000_000), source('stellar', 5_000_000_000)], router({ arbitrum: 100, stellar: 10 }));
    expect(plan?.request.from).toMatchObject({ network: 'stellar' });
    expect(plan?.request.sender).toBe(G);
    expect(BigInt(plan!.route.received.minimumRaw)).toBeGreaterThanOrEqual(to.missing);
    expect(BigInt(plan!.request.from.amountRaw)).toBeLessThan(BigInt(1_010_000_000));
  });

  it('offers nothing when no other network has enough, the fee included', async () => {
    const quote = router({ arbitrum: 100, base: 0 });
    expect(await planBring(to, [source('arbitrum', 50_000_000)], quote)).toBeNull();
    expect(quote).not.toHaveBeenCalled();
    expect(await planBring(to, [source('arbitrum', 100_000_000)], quote)).toBeNull();
    expect(await planBring(to, [source('base', 900_000_000), source('arbitrum', 900_000_000, 'eth')], quote)).toBeNull();
  });
});
