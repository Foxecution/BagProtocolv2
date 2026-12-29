/**
 * Moves test ETH from Base Sepolia to Arbitrum Sepolia or Robinhood Chain testnet, so one faucet is enough for all.
 *
 *   BAG_TESTNET_PRIVATE_KEY=0x… npx tsx scripts/bridge-testnet-gas.ts <arbitrum|robinhood> 0.005 [0xRecipient]   # price
 *   … --send                                                                                                    # sends
 *
 * BAG's own bridge (packages/stellar-bridge) moves USDC only. This one sends an empty transfer through a public test
 * token on LayerZero and asks LayerZero's delivery service to drop ETH at the recipient. It costs about 21% on top.
 * One transfer has an upper limit (0.01 passes to Arbitrum, 0.02 is refused). Test networks only.
 */
import './load-env';
import { concat, createPublicClient, createWalletClient, formatEther, getAddress, http, pad, parseAbi, parseEther, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

/** LayerZero's number for the network, and a public token on Base Sepolia that is linked to it. */
const ROUTES = {
  arbitrum: { eid: 40231, oft: '0xb172dab6560cB9c9d9b52fEe7bA1d5C20Fd62242' },
  robinhood: { eid: 40451, oft: '0x29c51832F387Abee20a9886D6366871e7378FAD0' },
} as const;
const ABI = parseAbi([
  'struct SendParam { uint32 dstEid; bytes32 to; uint256 amountLD; uint256 minAmountLD; bytes extraOptions; bytes composeMsg; bytes oftCmd; }',
  'struct MessagingFee { uint256 nativeFee; uint256 lzTokenFee; }',
  'struct MessagingReceipt { bytes32 guid; uint64 nonce; MessagingFee fee; }',
  'struct OFTReceipt { uint256 amountSentLD; uint256 amountReceivedLD; }',
  'function quoteSend(SendParam p, bool payInLzToken) view returns (MessagingFee fee)',
  'function send(SendParam p, MessagingFee fee, address refund) payable returns (MessagingReceipt receipt, OFTReceipt oft)',
]);

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--send');
  const key = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
  if (!key || !(args[0] === 'arbitrum' || args[0] === 'robinhood') || !/^\d*\.?\d+$/.test(args[1] ?? '')) throw new Error('usage: BAG_TESTNET_PRIVATE_KEY=0x… bridge-testnet-gas.ts <arbitrum|robinhood> <ETH> [0xRecipient] [--send]');
  const { eid, oft } = ROUTES[args[0]];
  const account = privateKeyToAccount(key);
  const to = getAddress(args[2] ?? account.address);
  const pub = createPublicClient({ chain: baseSepolia, transport: http() });
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: http() });

  // LayerZero "type 3" options: 200,000 gas for the empty transfer, then a native drop of the amount to the recipient.
  const receiveGas = concat(['0x01', '0x0011', '0x01', toHex(BigInt(200_000), { size: 16 })]);
  const drop = concat(['0x01', '0x0031', '0x02', toHex(parseEther(args[1]), { size: 16 }), pad(to, { size: 32 })]);
  const param = { dstEid: eid, to: pad(to, { size: 32 }), amountLD: BigInt(0), minAmountLD: BigInt(0), extraOptions: concat(['0x0003', receiveGas, drop]), composeMsg: '0x', oftCmd: '0x' } as const;
  const fee = await pub.readContract({ address: oft, abi: ABI, functionName: 'quoteSend', args: [param, false] });
  console.log(`${args[1]} ETH to ${to} on ${args[0]} costs ${formatEther(fee.nativeFee)} ETH on Base Sepolia, the amount included.`);
  if (!process.argv.includes('--send')) return;
  const { request } = await pub.simulateContract({ account, address: oft, abi: ABI, functionName: 'send', args: [param, fee, account.address], value: fee.nativeFee });
  const hash = await wallet.writeContract(request);
  console.log(`${(await pub.waitForTransactionReceipt({ hash })).status} ${hash}`);
}

main().catch((e) => {
  console.error((e as { shortMessage?: string }).shortMessage ?? (e as Error).message);
  process.exit(1);
});
