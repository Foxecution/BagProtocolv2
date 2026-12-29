import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from 'viem';
import { createViemKeeperChain, v3RouteFinder } from '../../lib/dca/keeper/chain';
import { DcaKeeper } from '../../lib/dca/keeper/keeper';
import { MemoryKeeperStore } from '../../lib/dca/keeper/store';
import { createYieldBeforeRun, type TopUpOutcome } from '../../lib/yield/keeper-hook';
import { yieldAuthorizationForDca, yieldTypedData } from '../../lib/yield/terms';
import { DAY, setup, USDG } from './helpers/dca-fixture';

// LOCAL end to end: money for later buys sits in a vault as the owner's shares; the real DCA
// keeper and executor buy on schedule. Mock vault and mock Uniswap; Hardhat test keys.
describe('idle yield + DCA (local EVM)', () => {
  it('each run is funded from the vault, interest stays with the owner, and an illiquid vault only misses a window', async () => {
    const c = await setup();
    const owner = c.owner.account.address;
    const vault = await c.viem.deployContract('YieldVaultMock', [c.usdg.address]);
    const topUp = await c.viem.deployContract('BagYieldTopUp', []);
    // the whole wallet goes to the vault: only yield can fund the plan
    await c.usdgAsOwner.write.approve([vault.address, USDG(1000)]);
    await vault.write.deposit([USDG(1000), owner], { account: c.owner.account });
    await vault.write.approve([topUp.address, 10n ** 30n], { account: c.owner.account });
    await c.usdgAsOwner.write.approve([c.executor.address, USDG(50)]);

    const gasOnly = c.other; // not the keeper's account
    const authorization = yieldAuthorizationForDca({
      owner, vault: vault.address, asset: c.usdg.address, allowedCaller: gasOnly.account.address, schedule: c.auth.schedule,
      assetsPerShare: await vault.read.convertToAssets([10n ** 18n]), nonce: 1n,
    });
    const signature = await c.owner.signTypedData(yieldTypedData(authorization, { chainId: c.chainId, topUp: topUp.address }) as any);
    const outcomes: TopUpOutcome[] = [];
    const id = c.idOf(c.auth);
    const beforeRun = createYieldBeforeRun({
      clients: { publicClient: c.publicClient as any, walletClient: gasOnly as any },
      topUp: topUp.address,
      store: { find: async (x) => (x.toLowerCase() === id.toLowerCase() ? { authorization, signature } : null) },
      onOutcome: (_i, o) => outcomes.push(o),
    });

    const quoter = await c.viem.deployContract('DcaMockQuoterV2', [c.router.address, c.v3.address]);
    const chain = createViemKeeperChain({ publicClient: c.publicClient as any, walletClient: c.keeper as any, routes: v3RouteFinder(c.publicClient as any, { quoter: quoter.address, v3Factory: c.v3.address }) });
    const store = new MemoryKeeperStore();
    let wall = 1_000_000;
    const keeper = new DcaKeeper({
      store, chain, mode: 'SEND', holder: 'local', now: () => wall, beforeRun, assetAllowed: () => true,
      executorCodeHash: keccak256((await c.publicClient.getCode({ address: c.executor.address }))!),
    });
    const job = await keeper.addJob({ authorization: c.auth, ownerSignature: await c.sign(c.auth), deployment: { chainId: c.chainId, executor: c.executor.address } });
    const tickAt = async (t: bigint) => {
      await c.testClient.setNextBlockTimestamp({ timestamp: t });
      await c.testClient.mine({ blocks: 1 });
      wall += 60_000;
      await store.setNextCheck(job.id, 0);
      return (await keeper.tick())[0];
    };
    const s = c.auth.schedule.startsAt;

    let j = await tickAt(s + 100n);
    assert.equal(j.state, 'PENDING_TX', `${j.state}: ${j.stateDetail}`);
    j = await tickAt(s + 200n);
    assert.equal(j.confirmed[0].verification, 'VERIFIED');
    assert.equal(await c.bal(c.usdg, owner), 0n, 'exactly one run was withdrawn and spent');

    // window 1: the vault has no free money → the run is missed, nothing else happens
    await vault.write.setLiquidity([0n]);
    j = await tickAt(s + DAY + 300n);
    assert.equal(j.state, 'FUNDING_SHORTAGE');

    // window 2: liquid again, and the vault earned 1% meanwhile
    await vault.write.setLiquidity([10n ** 18n]);
    await c.usdg.write.mint([vault.address, USDG(10)]);
    j = await tickAt(s + 2n * DAY + 300n);
    assert.equal(j.state, 'PENDING_TX', `${j.state}: ${j.stateDetail}`);
    j = await tickAt(s + 2n * DAY + 400n);
    assert.deepEqual(j.confirmed.map((r) => [r.window, r.verification]), [[0n, 'VERIFIED'], [2n, 'VERIFIED']]);
    assert.deepEqual(j.missed.map((m) => [m.window, m.reason]), [[1n, 'FUNDING_SHORTAGE']]);
    assert.deepEqual(outcomes.map((o) => o.result), ['TOPPED_UP', 'FAILED', 'TOPPED_UP']);

    // 1000 in, 20 spent, ~10 earned: all of it the owner's
    const left = await vault.read.convertToAssets([await vault.read.balanceOf([owner])]);
    assert.ok(left > USDG(989) && left <= USDG(990), `left ${left}`);
    assert.equal(await c.bal(c.usdg, topUp.address), 0n);
    assert.equal(await c.bal(c.usdg, gasOnly.account.address), 0n);
  });
});
