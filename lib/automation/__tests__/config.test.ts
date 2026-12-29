import { describe, expect, it } from 'vitest';
import { BAG_CHAINS_LIST } from '@/lib/config/chains';
import { automationChains, automationConfig } from '../config';
import { TEST_STOCKS } from '@/lib/config/test-tokens';
import { AUTOMATION_DEPLOYMENTS, TESTNET_PRICE_FEEDS } from '../deployments';
import { fromBigJson, toBigJson } from '../json';

const CHAIN = BAG_CHAINS_LIST[BAG_CHAINS_LIST.length - 1];
const NAME = CHAIN.toUpperCase();
const A = `0x${'Ab'.repeat(20)}`;
const H = `0x${'cd'.repeat(32)}`;
const env = { AUTOMATION_KEEPER_ADDRESS: A, AUTOMATION_DATABASE_URL: 'postgres://x', [`DCA_EXECUTOR_ADDRESS_${NAME}`]: A, [`DCA_EXECUTOR_CODE_HASH_${NAME}`]: H };

describe('automation is off until it is configured', () => {
  it('is on only with a keeper and a database', () => {
    expect(automationChains({})).toEqual([]);
    for (const missing of ['AUTOMATION_KEEPER_ADDRESS', 'AUTOMATION_DATABASE_URL']) expect(automationConfig(CHAIN, { ...env, [missing]: undefined }), missing).toBeNull();
    expect(automationConfig(CHAIN, env)).toMatchObject({ chain: CHAIN, keeper: A.toLowerCase(), dca: { address: A.toLowerCase(), codeHash: H }, rebalance: AUTOMATION_DEPLOYMENTS[CHAIN].REBALANCE, feeds: {} });
    // Half an override is a mistake, not a reason to use another contract.
    expect(automationConfig(CHAIN, { ...env, [`DCA_EXECUTOR_CODE_HASH_${NAME}`]: undefined })!.dca).toBeNull();
  });
  it('uses the deployed contracts and the test tokens\' own price feeds by default', () => {
    const on = { AUTOMATION_KEEPER_ADDRESS: A, AUTOMATION_DATABASE_URL: 'postgres://x' };
    expect(automationChains(on).map((c) => c.chain).sort()).toEqual([...BAG_CHAINS_LIST].sort());
    for (const c of automationChains(on)) expect(c).toMatchObject({ dca: AUTOMATION_DEPLOYMENTS[c.chain].DCA, rebalance: AUTOMATION_DEPLOYMENTS[c.chain].REBALANCE, feeds: {}, rebalanceFeeds: TESTNET_PRICE_FEEDS[c.chain] });
    const feeds = { ROBINHOOD_CHAINLINK_FEEDS: `{"${A}":"${A}"}` };
    const own = { [A.toLowerCase()]: expect.stringMatching(new RegExp(A, 'i')) };
    expect(automationConfig('robinhood', { ...on, ...feeds })).toMatchObject({ feeds: own, rebalanceFeeds: own });
  });
  it('has a price feed for every test stock BAG lists', () => {
    for (const t of TEST_STOCKS) expect(TESTNET_PRICE_FEEDS[t.chain][t.address.toLowerCase()], `${t.symbol} on ${t.chain}`).toMatch(/^0x[0-9a-f]{40}$/);
  });
  it('ignores malformed addresses and hashes, and unknown networks', () => {
    expect(automationConfig(CHAIN, { ...env, AUTOMATION_KEEPER_ADDRESS: '0x1' })).toBeNull();
    expect(automationConfig(CHAIN, { ...env, [`DCA_EXECUTOR_CODE_HASH_${NAME}`]: '0x12' })!.dca).toBeNull();
    expect(automationConfig('solana', env)).toBeNull();
  });
});

it('amounts survive the trip to the browser and back exactly', () => {
  const v = { a: BigInt(2) ** BigInt(200), b: [BigInt(0), 'text', 1.5, null], c: { d: true } };
  expect(fromBigJson(toBigJson(v))).toEqual(v);
});
