/**
 * Buys, sells and rebalances through BagComposer on a local copy of a live chain: the real pools and the real tokens,
 * but nothing is sent to the network and no key is needed. docs/BAG_COMPOSER.md.
 *
 *   npx hardhat compile
 *   npx tsx scripts/verify-composer-on-fork.ts <robinhood|base> <token> <token> [<token> ...]
 */
import './load-env';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, zeroAddress, type Hex, type PublicClient } from 'viem';
import { composePurchase, composeRebalance, composeSweep, routeSearch, type ComposeDeps } from '../lib/bag-composer/compose';
import { COMPOSER_VENUES, isOwnComposerChain } from '../lib/bag-composer/config';
import { constructorArgs } from '../lib/bag-composer/quoter';
import { scriptRpcUrl } from './rpc-url';

async function main() {
  const [chain = '', ...tokens] = process.argv.slice(2);
  if (!isOwnComposerChain(chain) || tokens.length < 2) throw new Error('usage: verify-composer-on-fork.ts <robinhood|base> <token> <token> [...]');
  const venues = COMPOSER_VENUES[chain];
  const url = scriptRpcUrl(chain);
  // Quotes come from the live node, as in the app; a copy loads every pool it touches slot by slot.
  const live = createPublicClient({ transport: http(url) }) as PublicClient;
  const { viem } = await network.create({ network: 'robinhoodFork', override: { forking: { url } } } as never);
  const pub = (await viem.getPublicClient()) as unknown as PublicClient;
  const [user] = await viem.getWalletClients();
  const me = user.account.address;
  const composer = await viem.deployContract('BagComposer', constructorArgs(venues) as never);
  const deps: ComposeDeps = { client: pub, composer: getAddress(composer.address), search: routeSearch(chain, live), now: () => Date.now() + 3_600_000, referenceImpactBps: async () => null };
  const read = (token: string, functionName: 'balanceOf' | 'decimals' | 'symbol') => pub.readContract({ address: token as Hex, abi: erc20Abi, functionName, args: functionName === 'balanceOf' ? [me] : [] } as never) as Promise<unknown>;
  const balance = async (token: string) => (await read(token, 'balanceOf')) as bigint;
  const run = async (name: string, built: Awaited<ReturnType<typeof composePurchase>>) => {
    for (const a of built.approvals) await user.writeContract({ address: a.token as Hex, abi: erc20Abi, functionName: 'approve', args: [a.spender as Hex, BigInt(a.amountRaw)] } as never);
    const tx = built.transactionRequest;
    const receipt = await pub.waitForTransactionReceipt({ hash: await user.sendTransaction({ to: tx.to as Hex, data: tx.data as Hex, value: BigInt(tx.value) } as never) });
    assert.equal(receipt.status, 'success');
    console.log(`OK   ${name}: ${receipt.gasUsed} gas, worst swap ${((built.priceImpact?.impactBps ?? 0) / 100).toFixed(2)}%`);
  };
  const common = { chain, signerAddress: me, slippageBps: 100, apiKey: '' } as const;
  const legs = tokens.map((address, i) => ({ address, symbol: address, weightBps: Math.floor(10000 / tokens.length) + (i === 0 ? 10000 % tokens.length : 0) }));
  const quoted = (built: Awaited<ReturnType<typeof composePurchase>>, port: string) => (built.outputs[port] as unknown as { amount: { estimate: { value: bigint } } }).amount.estimate.value;

  await run('buy the stablecoin with 0.2 ETH', await composePurchase({ ...common, inputTokenAddress: zeroAddress, inputAmountRaw: '200000000000000000', legs: [{ address: venues.stable, symbol: 'stable', weightBps: 10000 }] }, deps));
  const start = await balance(venues.stable);
  const spend = start / BigInt(2);
  const buy = await composePurchase({ ...common, inputTokenAddress: venues.stable, inputAmountRaw: spend.toString(), legs }, deps);
  const before = await Promise.all(tokens.map(balance));
  await run(`buy ${tokens.length} tokens with the stablecoin`, buy);
  for (const [i, t] of tokens.entries()) {
    const got = (await balance(t)) - before[i];
    const want = quoted(buy, `swap_${i}.amountOut`);
    console.log(`     ${await read(t, 'symbol')}: got ${formatUnits(got, Number(await read(t, 'decimals')))}, ${got >= want ? 'as quoted' : `${Number(((want - got) * BigInt(10000)) / want) / 100}% under the quote`}`);
  }
  const inputs = async () => Promise.all(tokens.map(async (address) => ({ address, symbol: address, amountRaw: (await balance(address)).toString() })));
  const held = await inputs();
  if (tokens.length >= 4) {
    const half = held.slice(0, 2).map((x) => ({ ...x, amountRaw: (BigInt(x.amountRaw) / BigInt(2)).toString() }));
    await run('rebalance half of two tokens into two others', await composeRebalance({ ...common, sells: half, buys: [{ ...legs[2], weightBps: 5000 }, { ...legs[3], weightBps: 5000 }], hubTokenAddress: venues.stable }, 'HUB', deps));
  }
  await run('sell everything into the stablecoin', await composeSweep({ ...common, inputs: await inputs(), outputTokenAddress: venues.stable }, deps));
  const decimals = Number(await read(venues.stable, 'decimals'));
  const back = (await balance(venues.stable)) - (start - spend);
  console.log(`     spent ${formatUnits(spend, decimals)}, got back ${formatUnits(back, decimals)} (${((100 * Number(spend - back)) / Number(spend)).toFixed(2)}% for the whole way there and back)`);
  for (const t of [...tokens, venues.stable, venues.weth]) assert.equal(await pub.readContract({ address: t as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [composer.address] }), BigInt(0));
  console.log('OK   nothing was left in the contract');
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message.split('\n').slice(0, 6).map((l) => l.slice(0, 200)).join('\n'));
  process.exit(1);
});
