import { describe, expect, it } from 'vitest';
import { parseDec } from '@/lib/domain/basket-protocol/accounting/decimal';
import { creatorPoints, holdingPoints, type TimedEvent } from '../points';

const DAY = 86_400_000;
let seq = 0;
const at = (day: number, kind: string, deltaRaw: string, money: Record<string, string> = {}): TimedEvent => ({
  seq: String(++seq),
  kind,
  legs: [{ chain: 'robinhood', address: '0xa1', deltaRaw, ...money }],
  quote: {},
  createdAt: new Date(day * DAY).toISOString(),
});
const buy = (day: number, usd: string, raw = '100') => at(day, 'PURCHASE_FILL', raw, { costQuote: usd });
const sell = (day: number, usd: string, raw = '100') => at(day, 'REDEEM_FILL', `-${raw}`, { proceedsQuote: usd });
const pts = (n: string) => parseDec(n);

describe('holdingPoints', () => {
  it('is dollars times days, and follows a partial sale', () => {
    expect(holdingPoints([buy(0, '10')], 30 * DAY)).toBe(pts('300'));
    expect(holdingPoints([buy(0, '10'), sell(10, '8', '50')], 20 * DAY)).toBe(pts('150'));
  });

  it('wash trading earns no more than holding: a sold position earns nothing, however often it is traded', () => {
    const loop = Array.from({ length: 20 }, () => [buy(0, '1000'), sell(0, '1000')]).flat();
    expect(holdingPoints(loop, 30 * DAY)).toBe(pts('0'));
  });

  it('two wallets with half the money earn exactly what one earns', () => {
    expect(holdingPoints([buy(0, '5')], DAY) * BigInt(2)).toBe(holdingPoints([buy(0, '10')], DAY));
  });

  it('tokens that left the wallet outside BAG stop earning', () => {
    expect(holdingPoints([buy(0, '10'), at(1, 'EXTERNAL_OUTFLOW', '-100')], 30 * DAY)).toBe(pts('10'));
  });

  it('an unknown cost earns nothing rather than a guess', () => {
    expect(holdingPoints([at(0, 'OPENING_BALANCE', '100')], 30 * DAY)).toBe(pts('0'));
  });
});

describe('creatorPoints', () => {
  const e = (investorId: string, amountQuote: string) => ({ bagId: 'b', investorId, amountQuote });

  it('pays per dollar earned, capped per investor by what their holding earned', () => {
    const caps = new Map([['i1:b', pts('1000')], ['i2:b', pts('30')]]);
    expect(creatorPoints([e('i1', '1.5')], 'c', caps)).toBe(pts('150'));
    // Many sales by one investor share one cap; another investor has their own.
    expect(creatorPoints([e('i2', '1'), e('i2', '1'), e('i1', '1')], 'c', caps)).toBe(pts('130'));
  });

  it("earns nothing from the creator's own sale or an investor without holding records", () => {
    expect(creatorPoints([e('c', '5'), e('x', '5')], 'c', new Map([['c:b', pts('1000')]]))).toBe(pts('0'));
  });
});
