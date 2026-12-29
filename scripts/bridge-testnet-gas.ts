/**
 * Moves test ETH from Base Sepolia to Arbitrum Sepolia, so one faucet is enough for both.
 *
 *   BAG_TESTNET_PRIVATE_KEY=0x… npx tsx scripts/bridge-testnet-gas.ts 0.01 [0xRecipient]           # prints the price
 *   … --send                                                                                       # sends it
 *
 * BAG's own bridge (packages/stellar-bridge) moves USDC only. This one sends an empty transfer through the public
 * "Testnet USDT0" token on LayerZero and asks its delivery service to drop ETH at the recipient. One
 * transfer takes 0.01 ETH safely (0.02 is refused) at about 21% on top, and lands within minutes. Test networks only.
 */
import './load-env';
import { concat, createPublicClient, createWalletClient, formatEther, getAddress, http, pad, parseAbi, parseEther, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

const OFT = '0xb172dab6560cB9c9d9b52fEe7bA1d5C20Fd62242';
const ARBITRUM_SEPOLIA_EID = 40231;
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
  if (!key || !/^\d*\.?\d+$/.test(args[0] ?? '')) throw new Error('usage: BAG_TESTNET_PRIVATE_KEY=0x… bridge-testnet-gas.ts <ETH> [0xRecipient] [--send]');
  const account = privateKeyToAccount(key);
  const to = getAddress(args[1] ?? account.address);
  const pub = createPublicClient({ chain: baseSepolia, transport: http() });
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: http() });

  // LayerZero "type 3" options: 100,000 gas for the empty transfer, then a native drop of the amount to the recipient.
  const receiveGas = concat(['0x01', '0x0011', '0x01', toHex(BigInt(100_000), { size: 16 })]);
  const drop = concat(['0x01', '0x0031', '0x02', toHex(parseEther(args[0]), { size: 16 }), pad(to, { size: 32 })]);
  const param = { dstEid: ARBITRUM_SEPOLIA_EID, to: pad(to, { size: 32 }), amountLD: BigInt(0), minAmountLD: BigInt(0), extraOptions: concat(['0x0003', receiveGas, drop]), composeMsg: '0x', oftCmd: '0x' } as const;
  const fee = await pub.readContract({ address: OFT, abi: ABI, functionName: 'quoteSend', args: [param, false] });
  console.log(`${args[0]} ETH to ${to} on Arbitrum Sepolia costs ${formatEther(fee.nativeFee)} ETH on Base Sepolia, the amount included.`);
  if (!process.argv.includes('--send')) return;
  const { request } = await pub.simulateContract({ account, address: OFT, abi: ABI, functionName: 'send', args: [param, fee, account.address], value: fee.nativeFee });
  const hash = await wallet.writeContract(request);
  console.log(`${(await pub.waitForTransactionReceipt({ hash })).status} ${hash}`);
}

main().catch((e) => {
  console.error((e as { shortMessage?: string }).shortMessage ?? (e as Error).message);
  process.exit(1);
});
