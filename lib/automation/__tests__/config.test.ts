import { describe, expect, it } from 'vitest';
import { BAG_CHAINS_LIST } from '@/lib/config/chains';
import { automationChains, automationConfig } from '../config';
import { fromBigJson, toBigJson } from '../json';

const CHAIN = BAG_CHAINS_LIST[BAG_CHAINS_LIST.length - 1];
const NAME = CHAIN.toUpperCase();
const A = `0x${'Ab'.repeat(20)}`;
const H = `0x${'cd'.repeat(32)}`;
const env = { AUTOMATION_KEEPER_ADDRESS: A, AUTOMATION_DATABASE_URL: 'postgres://x', [`DCA_EXECUTOR_ADDRESS_${NAME}`]: A, [`DCA_EXECUTOR_CODE_HASH_${NAME}`]: H };

describe('automation is off until it is configured', () => {
  it('is on only with a keeper, a database and an executor with its code hash', () => {
    expect(automationChains({})).toEqual([]);
    for (const missing of Object.keys(env)) expect(automationConfig(CHAIN, { ...env, [missing]: undefined }), missing).toBeNull();
    expect(automationConfig(CHAIN, env)).toMatchObject({ chain: CHAIN, keeper: A.toLowerCase(), dca: { address: A.toLowerCase(), codeHash: H }, rebalance: null, feeds: {} });
    expect(automationChains(env).map((c) => c.chain)).toEqual([CHAIN]);
  });
  it('ignores malformed addresses and hashes, and unknown networks', () => {
    expect(automationConfig(CHAIN, { ...env, AUTOMATION_KEEPER_ADDRESS: '0x1' })).toBeNull();
    expect(automationConfig(CHAIN, { ...env, [`DCA_EXECUTOR_CODE_HASH_${NAME}`]: '0x12' })).toBeNull();
    expect(automationConfig('solana', env)).toBeNull();
  });
});

it('amounts survive the trip to the browser and back exactly', () => {
  const v = { a: BigInt(2) ** BigInt(200), b: [BigInt(0), 'text', 1.5, null], c: { d: true } };
  expect(fromBigJson(toBigJson(v))).toEqual(v);
});
