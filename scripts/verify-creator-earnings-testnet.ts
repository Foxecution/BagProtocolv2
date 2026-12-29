/**
 * Runs the creator-earnings flows on Base Sepolia: performance fee, fork royalty, loss, loss carry, vault credit and
 * withdrawal, plus the calls that must be refused. Uses the contracts, EIP-712 signing and event decoder the app uses.
 * TESTNET ONLY: refuses any other chain. The payment token is a throwaway 6-decimal token, not USDG.
 *
 *   npx hardhat compile
 *   npx tsx scripts/verify-creator-earnings-testnet.ts               # simulate on the live testnet state, sends nothing
 *   npx tsx scripts/verify-creator-earnings-testnet.ts --broadcast   # really send it
 *
 * --broadcast needs CREATOR_EARNINGS_TESTNET_PRIVATE_KEY: a throwaway key holding a little Base Sepolia ETH. The other
 * parties (attestor, investor, creators) are derived from it. Never prints a key.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, formatEther, getContractAddress, http, keccak256, parseEther,
  toFunctionSelector, toHex, zeroAddress, concatHex, decodeFunctionResult, type Abi, type Hex, type Log,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { SETTLEMENT_TYPES, packFeeRateAndDeadline, settlementDomain, toCompactSignature, type SettlementMessage } from '../lib/blockchain/redeem-settlement-eip712';
import { settlementResultFromLogs } from '../lib/blockchain/redeem-settlement-event';

type Address = `0x${string}`;
interface Step {
  name: string;
  from: 'deployer' | 'root';
  to?: Address;
  data: Hex;
  value?: bigint;
  /** The custom error this call must be refused with. */
  reverts?: string;
}
interface Outcome { ok: boolean; output: Hex; logs: Log[]; gasUsed: bigint; txHash?: Hex }

const artifact = (path: string): { abi: Abi; bytecode: Hex } => JSON.parse(readFileSync(resolve(process.cwd(), `artifacts/contracts/${path}.json`), 'utf8'));
const TOKEN = artifact('mocks/HookERC20.sol/HookERC20');
const SETTLEMENT = artifact('RedeemSettlement.sol/RedeemSettlement');
const EXECUTOR = artifact('mocks/SettlementExecutorMock.sol/SettlementExecutorMock');
const VAULT = artifact('CreatorRewardsVault.sol/CreatorRewardsVault');

const usd = (n: number) => BigInt(Math.round(n * 1_000_000));
const id = (s: string) => keccak256(toHex(s));
const pub = createPublicClient({ chain: baseSepolia, pollingInterval: 500, transport: http(process.env.BASE_SEPOLIA_RPC_URL ?? 'https://sepolia.base.org') });
const broadcast = process.argv.includes('--broadcast');

async function main() {
  const key = (process.env.CREATOR_EARNINGS_TESTNET_PRIVATE_KEY as Hex | undefined) ?? (broadcast ? undefined : generatePrivateKey());
  if (!key) throw new Error('--broadcast needs CREATOR_EARNINGS_TESTNET_PRIVATE_KEY.');
  if ((await pub.getChainId()) !== baseSepolia.id) throw new Error('This script only runs on Base Sepolia (84532).');

  const party = (label: string) => privateKeyToAccount(keccak256(concatHex([key, toHex(label)])));
  const deployer = privateKeyToAccount(key);
  const [attestor, investor, root, forker] = ['attestor', 'investor', 'root', 'forker'].map(party);
  const nonce = await pub.getTransactionCount({ address: deployer.address });
  const [token, settlement, executor, vault] = [0, 1, 2, 3].map((i) => getContractAddress({ from: deployer.address, nonce: BigInt(nonce + i) }));
  const block = await pub.getBlock();
  // One withdrawal (~77k gas) at the current fee cap, with room for the L1 data fee.
  const withdrawGas = (await pub.estimateFeesPerGas()).maxFeePerGas * BigInt(400_000);
  const run = `${deployer.address}:${nonce}`;

  const sale = async (name: string, over: Partial<SettlementMessage>, signer = attestor) => {
    const m: SettlementMessage = {
      redemptionId: id(`${run}:${name}`), user: investor.address, creator: root.address, rootCreator: zeroAddress, executor, contextHash: id(name),
      consumedBasis: usd(10), lossCarry: BigInt(0), feeRateBps: BigInt(2000), minUserProceeds: usd(1), deadline: block.timestamp + BigInt(3600), ...over,
    };
    const signature = await signer.signTypedData({ domain: settlementDomain(baseSepolia.id, settlement), types: SETTLEMENT_TYPES, primaryType: 'Settlement', message: m });
    const { r, vs } = toCompactSignature(signature);
    const flat = encodeFunctionData({
      abi: SETTLEMENT.abi, functionName: 'settleFlat',
      args: [m.redemptionId, m.user, m.creator, m.rootCreator, m.contextHash, m.consumedBasis, m.lossCarry, m.minUserProceeds, packFeeRateAndDeadline(m.feeRateBps, m.deadline), r, vs],
    });
    const call = (received: bigint) => encodeFunctionData({ abi: EXECUTOR.abi, functionName: 'pushAndSettleFlat', args: [token, settlement, received, flat] });
    return { m, call };
  };
  const own = await sale('own', {});
  const fork = await sale('fork', { creator: forker.address, rootCreator: root.address });
  const loss = await sale('loss', {});
  const carry = await sale('carry', { lossCarry: usd(2) });
  const forged = await sale('forged', {}, investor);
  const greedy = await sale('greedy', { feeRateBps: BigInt(3001) });

  const deploy = (a: { bytecode: Hex }, args?: Hex) => (args ? concatHex([a.bytecode, args]) : a.bytecode);
  const three = (a: Address, b: Address, c: Address) => encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a, b, c]);
  const erc20 = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: TOKEN.abi, functionName, args });
  const vaultCall = (functionName: string, args: unknown[] = []) => encodeFunctionData({ abi: VAULT.abi, functionName, args });
  const credit = vaultCall('settleReward', [root.address, usd(0.5), id(`${run}:credit`)]);

  const steps: Step[] = [
    { name: 'deploy test token', from: 'deployer', data: deploy(TOKEN) },
    { name: 'deploy RedeemSettlement', from: 'deployer', data: deploy(SETTLEMENT, three(token, attestor.address, deployer.address)) },
    { name: 'deploy executor', from: 'deployer', data: deploy(EXECUTOR) },
    { name: 'deploy CreatorRewardsVault', from: 'deployer', data: deploy(VAULT, three(token, deployer.address, deployer.address)) },
    { name: 'mint to executor', from: 'deployer', to: token, data: erc20('mint', [executor, usd(1000)]) },
    { name: 'mint to settler', from: 'deployer', to: token, data: erc20('mint', [deployer.address, usd(10)]) },
    { name: 'sale: profit', from: 'deployer', to: executor, data: own.call(usd(15)) },
    { name: 'sale: fork, profit', from: 'deployer', to: executor, data: fork.call(usd(15.000005)) },
    { name: 'sale: loss', from: 'deployer', to: executor, data: loss.call(usd(9)) },
    { name: 'sale: profit after a carried loss', from: 'deployer', to: executor, data: carry.call(usd(15)) },
    { name: 'refused: same sale twice', from: 'deployer', to: executor, data: own.call(usd(15)), reverts: 'AlreadySettled(bytes32)' },
    { name: 'refused: signature from someone else', from: 'deployer', to: executor, data: forged.call(usd(15)), reverts: 'InvalidSignature(address)' },
    { name: 'refused: fee rate above 30%', from: 'deployer', to: executor, data: greedy.call(usd(15)), reverts: 'FeeRateTooHigh(uint256)' },
    { name: 'vault: approve', from: 'deployer', to: token, data: erc20('approve', [vault, usd(0.5)]) },
    { name: 'vault: credit the creator', from: 'deployer', to: vault, data: credit },
    { name: 'refused: same credit twice', from: 'deployer', to: vault, data: credit, reverts: 'RefAlreadyUsed(bytes32)' },
    { name: 'gas for the creator', from: 'deployer', to: root.address, data: '0x', value: withdrawGas },
    { name: 'refused: credit by a non-settler', from: 'root', to: vault, data: credit, reverts: 'NotSettler()' },
    { name: 'vault: creator withdraws', from: 'root', to: vault, data: vaultCall('withdrawAll') },
    { name: 'refused: withdraw again', from: 'root', to: vault, data: vaultCall('withdrawAll'), reverts: 'ZeroAmount()' },
  ];
  const holders: [string, Address, bigint][] = [
    ['root creator', root.address, usd(1 + 0.6 + 0.2 + 0.5)],
    ['fork creator', forker.address, BigInt(800_001)],
    ['investor', investor.address, usd(14) + BigInt(14_000_004) + usd(9) + usd(14.4)],
    ['RedeemSettlement', settlement, BigInt(0)],
    ['CreatorRewardsVault', vault, BigInt(0)],
  ];

  const accounts = { deployer, root };
  const results = broadcast ? await send(steps, accounts) : await simulate(steps, accounts, holders.map(([, a]) => ({ to: token, data: erc20('balanceOf', [a]) })));
  const balances = broadcast
    ? await Promise.all(holders.map(([, a]) => pub.readContract({ address: token, abi: TOKEN.abi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>))
    : results.slice(steps.length).map((r) => decodeFunctionResult({ abi: TOKEN.abi, functionName: 'balanceOf', data: r.output }) as bigint);

  let failed = 0;
  const check = (name: string, ok: boolean, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` · ${detail}` : ''}`);
  };
  console.log(`${broadcast ? 'BROADCAST' : 'SIMULATION, nothing was sent'} · Base Sepolia · block ${block.number}`);
  steps.forEach((s, i) => {
    const r = results[i];
    check(s.name, s.reverts ? !r.ok && r.output.startsWith(toFunctionSelector(s.reverts)) : r.ok, r.txHash ?? '');
  });
  const outcome = (name: string, m: SettlementMessage, fee: bigint, royalty: bigint) => {
    const r = settlementResultFromLogs(results[steps.findIndex((s) => s.name === name)].logs, settlement, m.redemptionId);
    check(`${name}: event read by the app`, r?.fee === String(fee) && r.royalty === String(royalty), r ? `fee ${r.fee}, royalty ${r.royalty}` : 'no event');
  };
  outcome('sale: profit', own.m, usd(1), BigInt(0));
  outcome('sale: fork, profit', fork.m, BigInt(1_000_001), usd(0.2));
  outcome('sale: loss', loss.m, BigInt(0), BigInt(0));
  outcome('sale: profit after a carried loss', carry.m, usd(0.6), BigInt(0));
  holders.forEach(([name, , want], i) => check(`balance: ${name}`, balances[i] === want, `${balances[i]} (expected ${want})`));
  if (broadcast) console.log(`token ${token}\nRedeemSettlement ${settlement}\nCreatorRewardsVault ${vault}`);

  const gas = results.slice(0, steps.length).reduce((sum, r, i) => (steps[i].reverts ? sum : sum + r.gasUsed), BigInt(0));
  console.log(`gas ${gas}, about ${formatEther(gas * (await pub.getGasPrice()))} test ETH before the L1 data fee`);
  console.log(failed ? `VERDICT FAIL (${failed})` : 'VERDICT PASS');
  process.exitCode = failed ? 1 : 0;
}

type Accounts = Record<Step['from'], ReturnType<typeof privateKeyToAccount>>;

/** eth_simulateV1: every call runs in order on the testnet's current state; only the deployer's ETH balance is made up. */
async function simulate(steps: Step[], accounts: Accounts, reads: { to: Address; data: Hex }[]): Promise<Outcome[]> {
  const calls = [
    ...steps.map((s) => ({ from: accounts[s.from].address, to: s.to, data: s.data, value: toHex(s.value ?? BigInt(0)) })),
    ...reads.map((r) => ({ from: accounts.deployer.address, ...r })),
  ];
  const [simulated] = (await pub.request({
    method: 'eth_simulateV1' as never,
    params: [{ blockStateCalls: [{ stateOverrides: { [accounts.deployer.address]: { balance: toHex(parseEther('1')) } }, calls }], validation: false }, 'latest'] as never,
  })) as { calls: { status: Hex; returnData: Hex; gasUsed: Hex; logs?: Log[]; error?: { data?: Hex } }[] }[];
  return simulated.calls.map((c) => ({ ok: c.status === '0x1', output: c.status === '0x1' ? c.returnData : (c.error?.data ?? c.returnData), logs: c.logs ?? [], gasUsed: BigInt(c.gasUsed) }));
}

/** Sends each step and waits for it; a step that must be refused is only called, so it costs nothing. */
async function send(steps: Step[], accounts: Accounts): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (const s of steps) {
    const account = accounts[s.from];
    if (s.reverts) {
      const response = (await pub
        .request({ method: 'eth_call', params: [{ from: account.address, to: s.to, data: s.data }, 'latest'] })
        .then((output) => ({ ok: true, output }))
        .catch((e) => ({ ok: false, output: revertData(e) }))) as { ok: boolean; output: Hex };
      out.push({ ...response, logs: [], gasUsed: BigInt(0) });
      continue;
    }
    const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(pub.transport.url) });
    const hash = await wallet.sendTransaction({ to: s.to, data: s.data, value: s.value });
    const receipt = await pub.waitForTransactionReceipt({ hash, confirmations: 2 });
    out.push({ ok: receipt.status === 'success', output: '0x', logs: receipt.logs, gasUsed: receipt.gasUsed, txHash: hash });
    if (receipt.status !== 'success') throw new Error(`${s.name} reverted: ${hash}`);
  }
  return out;
}

function revertData(e: unknown): Hex {
  for (let x = e as { data?: unknown; cause?: unknown } | undefined; x; x = x.cause as typeof x) {
    if (typeof x.data === 'string' && x.data.startsWith('0x')) return x.data as Hex;
  }
  return '0x';
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
