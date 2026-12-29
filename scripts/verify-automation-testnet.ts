/**
 * Automatic buying for real, on a TEST network, through the app's own service and scheduled pass: a Bag created on
 * the live BagFactory, one plan by time and one by price, signed by the owner, sent by the bot, booked in PostgreSQL.
 *
 *   TEST_DATABASE_URL=postgres://… BAG_TESTNET_PRIVATE_KEY=0x… \
 *     npx tsx scripts/verify-automation-testnet.ts base 0xToken,0xToken,0xToken [ETH for the stablecoin] [ETH that moves the pools]
 *
 * The key is a wallet that only ever holds test ETH; it is the owner. The bot is a second account derived from it.
 * Needs about 0.007 test ETH, most of which goes into the test tokens and back. The database is a scratch one,
 * created and dropped by the run. The tokens' own pools must be small: the script moves their price to show that a
 * plan by price waits and then buys.
 */
import './load-env';
import assert from 'node:assert/strict';
import { createWalletClient, erc20Abi, formatEther, formatUnits, getAddress, keccak256, parseAbi, parseEther, zeroAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BAG_CHAINS, isBagChain } from '@/lib/config/chains';
import { deployedAddress } from '@/lib/config/deployments';
import { getChainPublicClient, getChainTransport } from '@/lib/blockchain/rpc/clients';
import { composePurchase, composeSweep, routeSearch, type ComposeDeps } from '@/lib/bag-composer/compose';
import { isOwnComposerChain } from '@/lib/bag-composer/config';
import { computeOnChainBagId, computeOnChainCompositionHash, deriveOnChainBagId } from '@/lib/domain/basket-protocol/onchain';
import { createDraftBag, createTestDatabase, insertUser, validRecipeInput } from '@/lib/server/__tests__/integration/pg-harness';
import { PostgresKeeperStore } from '@/lib/dca/keeper/postgres-store';
import { automationChain, readExecutor } from '@/lib/automation/chain';
import { automationConfig } from '@/lib/automation/config';
import { runAutomationPass } from '@/lib/automation/runner';
import { planView, preparePlan, runPlanNow, stopPlan, submitPlan, type Deps } from '@/lib/automation/service';
import { AutomationStore } from '@/lib/automation/store';

const [chainArg = '', tokenArg = ''] = process.argv.slice(2);
if (!isBagChain(chainArg) || !isOwnComposerChain(chainArg) || tokenArg.split(',').length < 2) throw new Error('usage: verify-automation-testnet.ts <chain> 0xToken,0xToken[,…]');
const chainName = chainArg;
const key = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
if (!key) throw new Error('BAG_TESTNET_PRIVATE_KEY is missing.');
const { chainId, viemChain, explorerUrl } = BAG_CHAINS[chainName] as unknown as { chainId: number; viemChain: NonNullable<Parameters<typeof createWalletClient>[0]['chain']>; explorerUrl?: string };
assert([46630, 84532, 421614].includes(chainId), 'test networks only');

/** ETH turned into the stablecoin, ETH that moves the pools' price (it comes back), gas for the bot. */
const [stableEth = '0.002', pushEth = '0.0045'] = process.argv.slice(4);
const BUDGET = { stable: parseEther(stableEth), push: parseEther(pushEth), keeper: parseEther('0.0003') };
const owner = privateKeyToAccount(key);
const keeperKey = keccak256(`0x${Buffer.from(`bag-test-keeper:${key}`).toString('hex')}`);
const keeper = privateKeyToAccount(keeperKey);
process.env.AUTOMATION_KEEPER_ADDRESS = keeper.address;
process.env.AUTOMATION_KEEPER_PRIVATE_KEY = keeperKey;
process.env.AUTOMATION_SEND = 'true';
process.env.AUTOMATION_DATABASE_URL ||= process.env.TEST_DATABASE_URL;

const pub = getChainPublicClient(chainName);
const wallet = createWalletClient({ account: owner, chain: viemChain, transport: getChainTransport(chainName) });
const link = (hash: string) => `${explorerUrl ?? viemChain.blockExplorers?.default.url ?? ''}/tx/${hash}`;
const settle = () => new Promise((done) => setTimeout(done, 2_500)); // other nodes behind the public RPC catch up
const mined = async (label: string, sent: Promise<Hex>) => {
  const hash = await sent;
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  assert.equal(receipt.status, 'success', `${label} failed: ${hash}`);
  console.log(`OK   ${label}  ${link(hash)}`);
  await settle();
  return receipt;
};
const balance = (token: Hex, who: Hex = owner.address) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });

async function main() {
  const started = await pub.getBalance({ address: owner.address });
  console.log(`${viemChain.name} (${chainId}), owner ${owner.address}, bot ${keeper.address}, ${formatEther(started)} test ETH`);
  const config = automationConfig(chainName)!;
  const chain = automationChain(config);
  const facts = await readExecutor(chain.publicClient, chainName, config.dca!);
  console.log(`OK   BagDcaExecutor ${config.dca!.address} is the reviewed build`);

  const assets = await Promise.all(tokenArg.split(',').map(async (t, i, all) => {
    const address = getAddress(t);
    const [symbol, decimals] = await Promise.all([pub.readContract({ address, abi: erc20Abi, functionName: 'symbol' }), pub.readContract({ address, abi: erc20Abi, functionName: 'decimals' })]);
    const even = Math.floor(10_000 / all.length);
    return { chain: chainName, address: address.toLowerCase(), symbol, decimals, weightBps: i === 0 ? 10_000 - even * (all.length - 1) : even };
  }));
  const deps: ComposeDeps = { client: pub, composer: facts.swapRouter, search: routeSearch(chainName, pub), now: Date.now, referenceImpactBps: async () => null };
  const swap = async (label: string, built: Awaited<ReturnType<typeof composePurchase>>) => {
    for (const a of built.approvals) await mined(`approve for: ${label}`, wallet.writeContract({ address: getAddress(a.token), abi: erc20Abi, functionName: 'approve', args: [getAddress(a.spender), BigInt(a.amountRaw)] }));
    const tx = built.transactionRequest;
    return mined(label, wallet.sendTransaction({ to: getAddress(tx.to), data: tx.data as Hex, value: BigInt(tx.value) }));
  };
  const common = { chain: chainName, signerAddress: owner.address, slippageBps: 300, apiKey: '', maxPriceImpactBps: 5_000 } as const;
  const stable = getAddress(config.stable.address);

  if ((await pub.getBalance({ address: keeper.address })) < BUDGET.keeper / BigInt(2)) await mined('gas for the bot', wallet.sendTransaction({ to: keeper.address, value: BUDGET.keeper }));
  if ((await balance(stable)) < BigInt(3_000_000)) {
    await swap(`${formatEther(BUDGET.stable)} ETH into ${config.stable.symbol}`, await composePurchase({ ...common, inputTokenAddress: zeroAddress, inputAmountRaw: BUDGET.stable.toString(), legs: [{ address: stable, symbol: config.stable.symbol, weightBps: 10_000 }] }, deps));
  }
  console.log(`     the wallet holds ${formatUnits(await balance(stable), config.stable.decimals)} ${config.stable.symbol}`);

  const db = await createTestDatabase({ mode: 'fresh' });
  try {
    // The Bag, in BAG's books and on the live factory.
    const userId = await insertUser(db, owner.address.toLowerCase());
    const { bag } = await createDraftBag(db, userId, validRecipeInput({ chain: chainName, assets, minInvestment: 0 } as never));
    const ref = computeOnChainBagId(bag.id);
    const factory = deployedAddress('factory', chainName, undefined) ?? facts.bagFactory;
    const factoryAbi = parseAbi(['function creationFee() view returns (uint256)', 'function createBag(bytes32,bytes32,string,bool) payable returns (address)']);
    const fee = await pub.readContract({ address: factory, abi: factoryAbi, functionName: 'creationFee' });
    const created = await mined('create the Bag on BagFactory', wallet.writeContract({ address: factory, abi: factoryAbi, functionName: 'createBag', args: [ref, computeOnChainCompositionHash(assets as never), bag.id, true], value: fee }));
    const q = await db.admin.connect();
    await q.query('begin');
    await q.query(
      `insert into bag_deployments (bag_id, chain, status, factory_address, contract_address, tx_hash, block_number, on_chain_bag_id, on_chain_creator) values ($1, $2, 'DEPLOYED', $3, $4, $5, $6, $7, $8)`,
      [bag.id, chainName, factory.toLowerCase(), created.logs[0].address.toLowerCase(), created.transactionHash, Number(created.blockNumber), deriveOnChainBagId(owner.address.toLowerCase(), ref), owner.address.toLowerCase()],
    );
    await q.query("update bags set status = 'ACTIVE' where id = $1", [bag.id]);
    await q.query('commit');
    q.release();
    const store = new AutomationStore(db.admin);
    await store.migrate();
    await new PostgresKeeperStore(db.admin).migrate();

    const d: Deps = { admin: db.client, store, chain };
    const session = { userId, walletAddress: owner.address.toLowerCase() };
    const pass = async () => {
      await db.admin.query('update dca_keeper.jobs set next_check_at = now()');
      await db.admin.query('update bag_automation.plans set next_check_at = now()');
      const r = await runAutomationPass({ admin: db.client, store, chain, deadlineMs: Date.now() + 60_000, bookingDepth: BigInt(5) });
      assert.deepEqual(r.problems, []);
      return r;
    };
    const view = async (id: Hex) => {
      const v = await planView(d, (await store.get(id))!);
      assert(v.kind === 'DCA');
      return v;
    };
    const start = async (label: string, limits: unknown) => {
      const p = await preparePlan(d, session, bag.id, 'DCA', limits);
      for (const a of p.approvals) await mined(`${label}: approve exactly ${formatUnits(a.amountRaw, config.stable.decimals)} ${a.symbol}`, wallet.writeContract({ address: a.token, abi: erc20Abi, functionName: 'approve', args: [a.spender, a.amountRaw] }));
      const signature = await owner.signTypedData(p.typedData as never);
      const plan = await submitPlan(d, session, bag.id, 'DCA', p.authorization, signature);
      console.log(`OK   ${label}: signed ${JSON.stringify({ ...p.summary, assets: undefined })}`);
      return plan;
    };
    const until = async (what: string, id: Hex, ok: (v: Awaited<ReturnType<typeof view>>) => boolean) => {
      for (let i = 0; i < 15; i++) {
        await pass();
        const v = await view(id);
        if (ok(v)) return v;
        await settle();
      }
      throw new Error(`${what}: still ${JSON.stringify(await view(id))}`);
    };
    const holdings = () => Promise.all(assets.map((a) => balance(a.address as Hex)));

    // By time: bought at once, not again in the same period.
    const before = { stable: await balance(stable), held: await holdings() };
    const timed = await start('BY TIME', { amountPerRun: '1', runs: 2, period: 'DAILY', priceLimitPercent: 20 });
    const t1 = await until('the purchase by time', timed.id, (v) => v.history.some((h) => h.booked));
    console.log(`OK   BY TIME: the bot bought and BAG booked it  ${link(t1.history[0].hash)}`);
    assert.equal(before.stable - (await balance(stable)), BigInt(1_000_000));
    assert((await holdings()).every((h, i) => h > before.held[i]), 'an asset did not arrive');
    await pass();
    assert.equal(before.stable - (await balance(stable)), BigInt(1_000_000));
    await assert.rejects(runPlanNow(d, session, bag.id, timed.id), /No purchase is due/);
    console.log(`OK   BY TIME: ${(await view(timed.id)).state}, nothing more is bought today`);
    const { revoke } = await stopPlan(d, session, bag.id, timed.id);
    await mined('BY TIME: stopped, and revoked on chain', wallet.sendTransaction({ to: revoke.to, data: revoke.data }));
    assert.equal((await view(timed.id)).revoked, true);

    // By price: the pools are pushed up, the plan is signed at that price, waits, and buys when they come back down.
    const mid = await holdings();
    await swap('push the test pools up', await composePurchase({ ...common, inputTokenAddress: zeroAddress, inputAmountRaw: BUDGET.push.toString(), legs: assets.map(({ address, symbol, weightBps }) => ({ address, symbol, weightBps })) }, deps));
    const pushed = (await holdings()).map((h, i) => h - mid[i]);
    const priced = await start('BY PRICE', { amountPerRun: '1', runs: 2, period: 'DAILY', priceDropPercent: 5, days: 30 });
    const paid = await balance(stable);
    const waiting = await until('waiting for the price', priced.id, (v) => v.state === 'WAITING_PRICE');
    console.log(`OK   BY PRICE: waits, ${waiting.detail}`);
    await assert.rejects(runPlanNow(d, session, bag.id, priced.id), /more than your target/);
    assert.equal(await balance(stable), paid);
    await swap('let the test pools fall back', await composeSweep({ ...common, inputs: assets.map((a, i) => ({ address: a.address, symbol: a.symbol, amountRaw: pushed[i].toString() })), outputTokenAddress: zeroAddress, nativeOutput: true }, deps));
    const p1 = await until('the purchase by price', priced.id, (v) => v.history.some((h) => h.booked));
    console.log(`OK   BY PRICE: the price came, the bot bought and BAG booked it  ${link(p1.history[0].hash)}`);
    assert.equal(paid - (await balance(stable)), BigInt(1_000_000));
    const end = await stopPlan(d, session, bag.id, priced.id);
    await mined('BY PRICE: stopped, and revoked on chain', wallet.sendTransaction({ to: end.revoke.to, data: end.revoke.data }));

    for (const c of [config.dca!.address, facts.adapter]) for (const t of [stable, ...assets.map((a) => a.address as Hex)]) assert.equal(await balance(t, c), BigInt(0));
    console.log('OK   nothing was left in the contracts');
  } finally {
    await db.drop();
  }
  console.log(`spent ${formatEther(started - (await pub.getBalance({ address: owner.address })))} test ETH in all`);
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message.replace(/https?:\/\/\S*(key|v2)\S*/gi, '<rpc>').split('\n').slice(0, 8).join('\n'));
  process.exit(1);
});
