import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { erc20Abi, formatUnits, type Hex } from 'viem';
import { YIELD_VAULTS } from '../../../lib/config/yield-vaults';
import { ERC4626_ABI } from '../../../lib/yield/abi';
import { buildVaultDeposit, buildVaultWithdraw, readVaultPosition } from '../../../lib/yield/position';
import { yieldAuthorizationForDca, yieldTypedData } from '../../../lib/yield/terms';

// -----------------------------------------------------------------------------
// The REAL vaults of lib/config/yield-vaults.ts, on a local fork: deposit, a week of interest,
// a keeper top-up through BagYieldTopUp, full exit. Nothing is broadcast; signers are Hardhat
// test accounts. The test money is moved from the Morpho contract's balance on the fork.
//   BASE_FORK_RPC_URL, ROBINHOOD_MAINNET_RPC_URL   a test is skipped when its RPC is unset
// -----------------------------------------------------------------------------

const FORKS = {
  base: { network: 'baseFork', rpc: process.env.BASE_FORK_RPC_URL, morpho: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb' },
  robinhood: { network: 'robinhoodFork', rpc: process.env.ROBINHOOD_MAINNET_RPC_URL, morpho: '0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010' },
} as const;
const USD = 1_000_000n;

describe('idle yield on the real vaults (fork)', () => {
  for (const v of YIELD_VAULTS) {
    const f = FORKS[v.chain as keyof typeof FORKS];
    it(`${v.name} on ${v.chain}`, { skip: f.rpc ? false : 'RPC not set', timeout: 300_000 }, async () => {
      const { viem } = (await network.connect(f.network as any)) as any;
      const pc = await viem.getPublicClient();
      const tc = await viem.getTestClient();
      await tc.mine({ blocks: 1 });
      const [ownerW, keeperW] = await viem.getWalletClients();
      const owner = ownerW.account.address as Hex;
      const send = async (w: any, tx: any) => {
        const r = await pc.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: tx.to, data: tx.data, value: 0n }) });
        assert.equal(r.status, 'success');
      };
      const write = async (w: any, address: Hex, abi: any, functionName: string, args: unknown[]) => {
        const r = await pc.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args }) });
        assert.equal(r.status, 'success');
      };
      const usdOf = (a: Hex) => pc.readContract({ address: v.asset.address, abi: erc20Abi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>;

      await tc.impersonateAccount({ address: f.morpho });
      await tc.setBalance({ address: f.morpho, value: 10n ** 18n });
      const start = await usdOf(owner);
      await write(await viem.getWalletClient(f.morpho), v.asset.address, erc20Abi, 'transfer', [owner, 1_000n * USD]);
      assert.equal(start, 0n);

      await write(ownerW, v.asset.address, erc20Abi, 'approve', [v.address, 1_000n * USD]);
      await send(ownerW, await buildVaultDeposit(pc, v, owner, 1_000n * USD));
      const p0 = await readVaultPosition(pc, v, owner);
      assert.equal(p0.idle, 0n);
      assert.ok(p0.value >= 1_000n * USD - 10n, `credited ${p0.value}`);

      const topUp = await viem.deployContract('BagYieldTopUp', []);
      await write(ownerW, v.address, ERC4626_ABI, 'approve', [topUp.address, p0.shares]);
      const now = (await pc.getBlock()).timestamp as bigint;
      const auth = yieldAuthorizationForDca({
        owner, vault: v.address, asset: v.asset.address, allowedCaller: keeperW.account.address,
        schedule: { amountPerRun: 100n * USD, totalBudget: 1_000n * USD, expiresAt: now + 90n * 86_400n },
        assetsPerShare: await pc.readContract({ address: v.address, abi: ERC4626_ABI, functionName: 'convertToAssets', args: [10n ** BigInt(v.shareDecimals)] }),
        nonce: 1n,
      });
      const signature = await ownerW.signTypedData(yieldTypedData(auth, { chainId: await pc.getChainId(), topUp: topUp.address }));

      await tc.increaseTime({ seconds: 7 * 86_400 });
      await tc.mine({ blocks: 1 });
      const p1 = await readVaultPosition(pc, v, owner);
      assert.ok(p1.value > p0.value, 'a week earns interest');

      const gas = await topUp.estimateGas.topUp([auth, 100n * USD, signature], { account: keeperW.account });
      const r = await pc.waitForTransactionReceipt({ hash: await topUp.write.topUp([auth, 100n * USD, signature], { account: keeperW.account }) });
      assert.equal(r.status, 'success');
      assert.equal(await usdOf(owner), 100n * USD);
      assert.equal(await usdOf(topUp.address), 0n);

      const p2 = await readVaultPosition(pc, v, owner);
      await send(ownerW, buildVaultWithdraw(v, owner, p2, p2.value));
      const end = await usdOf(owner);
      assert.ok(end > 1_000n * USD, `ended with ${end}`);
      assert.equal((await readVaultPosition(pc, v, owner)).shares, 0n);
      console.log(`      ${v.chain}: 1000 ${v.asset.symbol} for 7 days → ${formatUnits(end, 6)}; top-up gas estimate ${gas}, used ${r.gasUsed}`);
    });
  }
});
