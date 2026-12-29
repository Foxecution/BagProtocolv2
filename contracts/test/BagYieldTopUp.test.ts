import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { encodeFunctionData, parseEventLogs, zeroAddress, type Hex } from 'viem';
import { YIELD_TOP_UP_ABI } from '../../lib/yield/abi';
import { yieldAuthorizationForDca, yieldAuthorizationId, yieldTypedData, type YieldAuthorization } from '../../lib/yield/terms';
import { createYieldBeforeRun, type TopUpOutcome } from '../../lib/yield/keeper-hook';

const USD = 1_000_000n;
const DAY = 86_400n;

async function setup() {
  const { viem } = await network.connect();
  const pc = await viem.getPublicClient();
  const tc = await viem.getTestClient();
  const [ownerW, keeperW, strangerW] = await viem.getWalletClients();
  const owner = ownerW.account.address;
  const usd = await viem.deployContract('HookERC20', []);
  const vault = await viem.deployContract('YieldVaultMock', [usd.address]);
  const topUp = await viem.deployContract('BagYieldTopUp', []);
  await usd.write.mint([owner, 1_000n * USD]);
  await usd.write.approve([vault.address, 1_000n * USD], { account: ownerW.account });
  await vault.write.deposit([1_000n * USD, owner], { account: ownerW.account });
  await vault.write.approve([topUp.address, 10n ** 30n], { account: ownerW.account });
  const d = { chainId: await pc.getChainId(), topUp: topUp.address };
  const now = (await pc.getBlock()).timestamp;
  const auth = async (over: Partial<YieldAuthorization> = {}): Promise<YieldAuthorization> => ({
    ...yieldAuthorizationForDca({
      owner,
      vault: vault.address,
      asset: usd.address,
      allowedCaller: keeperW.account.address,
      schedule: { amountPerRun: 100n * USD, totalBudget: 1_000n * USD, expiresAt: now + 100n * DAY },
      assetsPerShare: await vault.read.convertToAssets([10n ** 18n]),
      nonce: 1n,
    }),
    ...over,
  });
  const sign = (a: YieldAuthorization, w = ownerW) => w.signTypedData(yieldTypedData(a, d) as any);
  const run = async (a: YieldAuthorization, target = 100n * USD, w = keeperW, sig?: Hex) =>
    topUp.write.topUp([a, target, sig ?? (await sign(a))], { account: w.account });
  const usdOf = (x: Hex) => usd.read.balanceOf([x]);
  return { viem, pc, tc, ownerW, keeperW, strangerW, owner, usd, vault, topUp, d, now, auth, sign, run, usdOf };
}

describe('BagYieldTopUp', () => {
  it('pays exactly the missing amount to the owner and keeps nothing', async () => {
    const s = await setup();
    await s.usd.write.mint([s.owner, 30n * USD]);
    const a = await s.auth();
    const sharesBefore = await s.vault.read.balanceOf([s.owner]);
    const receipt = await s.pc.waitForTransactionReceipt({ hash: await s.run(a) });
    const [e] = parseEventLogs({ abi: YIELD_TOP_UP_ABI, logs: receipt.logs, eventName: 'ToppedUp' });
    assert.equal(e.args.assets, 70n * USD);
    assert.equal(e.args.shares, sharesBefore - (await s.vault.read.balanceOf([s.owner])));
    assert.equal(e.args.authorizationId, yieldAuthorizationId(a, s.d));
    assert.equal(await s.usdOf(s.owner), 100n * USD);
    assert.equal(await s.usdOf(s.topUp.address), 0n);
    assert.equal(await s.usdOf(s.keeperW.account.address), 0n);
    assert.equal(await s.vault.read.balanceOf([s.topUp.address]), 0n);
    assert.equal((await s.topUp.read.getState([s.owner, yieldAuthorizationId(a, s.d)])).withdrawn, 70n * USD);
  });

  it('interest stays with the owner: fewer shares are burned after the vault earns', async () => {
    const s = await setup();
    await s.usd.write.mint([s.vault.address, 100n * USD]); // +10%
    const before = await s.vault.read.balanceOf([s.owner]);
    await s.run(await s.auth());
    const burned = before - (await s.vault.read.balanceOf([s.owner]));
    assert.ok(burned < 100n * 10n ** 18n);
    assert.ok((await s.vault.read.convertToAssets([await s.vault.read.balanceOf([s.owner])])) > 990n * USD);
  });

  it('refuses a stranger, a forged signature, changed terms and another deployment', async () => {
    const s = await setup();
    const a = await s.auth();
    const sig = await s.sign(a);
    await assert.rejects(s.run(a, 100n * USD, s.strangerW), /CallerNotAllowed/);
    await assert.rejects(s.run(a, 100n * USD, s.keeperW, await s.sign(a, s.strangerW)), /InvalidOwnerSignature/);
    await assert.rejects(s.run({ ...a, maxBalanceAfter: 500n * USD }, 100n * USD, s.keeperW, sig), /InvalidOwnerSignature/);
    const other = await s.viem.deployContract('BagYieldTopUp', []);
    await assert.rejects(other.write.topUp([a, 100n * USD, sig], { account: s.keeperW.account }), /InvalidOwnerSignature/);
  });

  it('the owner may call it, also when no keeper is named', async () => {
    const s = await setup();
    await s.run(await s.auth({ allowedCaller: zeroAddress }), 100n * USD, s.ownerW);
    assert.equal(await s.usdOf(s.owner), 100n * USD);
  });

  it('keeps to the balance limit, the lifetime limit and the dates', async () => {
    const s = await setup();
    const a = await s.auth({ maxTotalAssets: 150n * USD });
    await assert.rejects(s.run(a, 100n * USD + 1n), /TargetAboveLimit/);
    await s.run(a);
    await assert.rejects(s.run(a), /NothingMissing/); // a second call moves nothing
    await s.usd.write.transfer([s.strangerW.account.address, 100n * USD], { account: s.ownerW.account });
    await assert.rejects(s.run(a), /TotalExceeded/);
    await s.run(a, 50n * USD);
    await assert.rejects(s.run(await s.auth({ validAfter: s.now + DAY }), 100n * USD), /NotActive/);
    const b = await s.auth({ nonce: 2n });
    await s.tc.setNextBlockTimestamp({ timestamp: b.expiresAt });
    await s.tc.mine({ blocks: 1 });
    await assert.rejects(s.run(b), /NotActive/);
  });

  it('refuses a vault whose token differs and terms without a price floor', async () => {
    const s = await setup();
    const other = await s.viem.deployContract('HookERC20', []);
    await assert.rejects(s.run(await s.auth({ asset: other.address })), /AssetMismatch/);
    await assert.rejects(s.run(await s.auth({ minAssetsPerShare: 0n })), /InvalidTerms/);
  });

  it('an illiquid vault reverts the whole call and uses up none of the limit', async () => {
    const s = await setup();
    const a = await s.auth();
    await s.vault.write.setLiquidity([99n * USD]);
    await assert.rejects(s.run(a), /NotEnoughLiquidity/);
    assert.equal((await s.topUp.read.getState([s.owner, yieldAuthorizationId(a, s.d)])).withdrawn, 0n);
    await s.vault.write.setLiquidity([100n * USD]);
    await s.run(a);
  });

  it('stops at a loss beyond the signed floor, tolerates a smaller one', async () => {
    const s = await setup();
    const a = await s.auth(); // floor 1% below
    await s.vault.write.lose([5n * USD]); // -0.5%
    await s.run(a, 50n * USD);
    await s.vault.write.lose([20n * USD]);
    await assert.rejects(s.run(a), /SharePriceTooLow/);
  });

  it('a vault that underpays or burns too many shares cannot get through', async () => {
    const s = await setup();
    const a = await s.auth();
    await s.vault.write.setDishonest([1n, 0n]);
    await assert.rejects(s.run(a), /PaymentMismatch/);
    await s.vault.write.setDishonest([0n, 2n * 10n ** 18n]);
    await assert.rejects(s.run(a), /SharePriceTooLow/);
  });

  it('needs the share allowance, and revocation is final (direct and by signature)', async () => {
    const s = await setup();
    await s.vault.write.approve([s.topUp.address, 0n], { account: s.ownerW.account });
    await assert.rejects(s.run(await s.auth()), /ERC20InsufficientAllowance/);
    await s.vault.write.approve([s.topUp.address, 10n ** 30n], { account: s.ownerW.account });
    const a = await s.auth();
    await s.topUp.write.revoke([yieldAuthorizationId(a, s.d)], { account: s.strangerW.account }); // affects only the stranger
    await s.run(a, 10n * USD);
    await s.topUp.write.revoke([yieldAuthorizationId(a, s.d)], { account: s.ownerW.account });
    await assert.rejects(s.run(a), /AuthorizationRevoked/);
    const b = await s.auth({ nonce: 2n });
    const id = yieldAuthorizationId(b, s.d);
    const revocation = {
      domain: { name: 'BagYieldTopUp', version: '1', chainId: s.d.chainId, verifyingContract: s.d.topUp },
      types: { YieldRevocation: [{ name: 'owner', type: 'address' }, { name: 'authorizationId', type: 'bytes32' }] },
      primaryType: 'YieldRevocation',
      message: { owner: s.owner, authorizationId: id },
    } as const;
    await assert.rejects(s.topUp.write.revokeBySig([s.owner, id, await s.strangerW.signTypedData(revocation)]), /InvalidOwnerSignature/);
    await s.topUp.write.revokeBySig([s.owner, id, await s.ownerW.signTypedData(revocation)], { account: s.strangerW.account });
    await assert.rejects(s.run(b), /AuthorizationRevoked/);
  });

  it('a malicious vault cannot re-enter', async () => {
    const s = await setup();
    const a = await s.auth();
    const data = encodeFunctionData({ abi: YIELD_TOP_UP_ABI, functionName: 'topUp', args: [a, 100n * USD, await s.sign(a)] });
    await s.vault.write.setHook([s.topUp.address, data]);
    await assert.rejects(s.run(a), /ReentrancyGuardReentrantCall|0x3ee5aeb5/);
  });

  it('the keeper hook funds a short wallet, and only reports when it cannot', async () => {
    const s = await setup();
    const a = await s.auth();
    const signed = { authorization: a, signature: await s.sign(a) };
    const seen: TopUpOutcome[] = [];
    const hook = (entry: typeof signed | null) =>
      createYieldBeforeRun({ clients: { publicClient: s.pc as any, walletClient: s.keeperW as any }, topUp: s.topUp.address, store: { find: async () => entry }, onOutcome: (_i, o) => seen.push(o) });
    const input = { authorizationId: `0x${'11'.repeat(32)}` as Hex, owner: s.owner, inputToken: s.usd.address, amountPerRun: 100n * USD, balance: 0n };
    await hook(null)(input);
    await s.vault.write.setLiquidity([0n]);
    await hook(signed)(input);
    assert.equal(await s.usdOf(s.owner), 0n);
    await s.vault.write.setLiquidity([10n ** 18n]);
    await hook(signed)(input);
    assert.equal(await s.usdOf(s.owner), 100n * USD);
    await hook(signed)({ ...input, balance: 100n * USD });
    assert.deepEqual(seen.map((o) => o.result), ['NO_AUTHORIZATION', 'FAILED', 'TOPPED_UP', 'NOT_NEEDED']);
  });
});
