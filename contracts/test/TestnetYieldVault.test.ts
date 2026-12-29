import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';

const USD = 1_000_000n;

describe('TestnetYieldVault', () => {
  it('releases funded interest evenly to its depositors, who can take everything out', async () => {
    const { viem } = await network.connect();
    const pc = await viem.getPublicClient();
    const tc = await viem.getTestClient();
    const [a, b] = await viem.getWalletClients();
    const usd = await viem.deployContract('HookERC20', []);
    const vault = await viem.deployContract('TestnetYieldVault', [usd.address]);
    assert.equal(await vault.read.decimals(), 18);
    for (const w of [a, b]) {
      await usd.write.mint([w.account.address, 1_000n * USD]);
      await usd.write.approve([vault.address, 1_000n * USD], { account: w.account });
    }
    await vault.write.deposit([1_000n * USD, a.account.address]);
    await assert.rejects(vault.write.fund([0n, 10n]), /BadFunding/);
    await assert.rejects(vault.write.fund([1n, 0n]), /BadFunding/);
    await vault.write.fund([100n * USD, 1_000n], { account: b.account });
    const t = (await pc.getBlock()).timestamp;
    assert.equal(await vault.read.totalAssets(), 1_000n * USD); // nothing at once
    const at = async (x: bigint) => {
      await tc.setNextBlockTimestamp({ timestamp: x });
      await tc.mine({ blocks: 1 });
    };
    await at(t + 500n);
    assert.equal(await vault.read.totalAssets(), 1_050n * USD);
    // topping up keeps what is unreleased (50) and spreads both over the new time
    await tc.setNextBlockTimestamp({ timestamp: t + 501n });
    await vault.write.fund([10n * USD, 100n], { account: b.account });
    assert.equal(await vault.read.unreleased(), 499n * USD / 10n + 10n * USD);
    await at(t + 601n);
    assert.equal(await vault.read.totalAssets(), 1_110n * USD);
    await vault.write.redeem([await vault.read.balanceOf([a.account.address]), a.account.address, a.account.address]);
    const got = await usd.read.balanceOf([a.account.address]);
    assert.ok(got > 1_109n * USD && got <= 1_110n * USD, `got ${got}`);
  });

  it('cannot be deployed on a main network', async () => {
    for (const chainId of [1, 84532, 46630, 421614]) {
      const { viem } = await network.connect({ override: { chainId } });
      const usd = await viem.deployContract('HookERC20', []);
      await assert.rejects(viem.deployContract('TestnetYieldVault', [usd.address]), /TestnetOnly/);
    }
  });
});
