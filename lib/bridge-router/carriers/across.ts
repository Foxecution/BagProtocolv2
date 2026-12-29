import { concat, encodeFunctionData, erc20Abi, getAddress, parseAbi, size, slice, toHex, hexToNumber, zeroAddress, type Hex } from 'viem';
import { evm, isEvm, nameOf } from '../networks';
import { BridgeRouterError, type Asset, type Call, type Carrier, type NetworkId } from '../types';

// Across: a relayer pays the recipient out of its own pocket and is repaid later. If none does before the deadline,
// Across returns the deposit to the sender.

const API = 'https://testnet.across.to/api';
/** Ways a relayer really filled when tried. Base to Arbitrum was quoted as well, but nobody filled it. 2026-12-29. */
const FILLED: readonly string[] = ['arbitrum>base'];
const DEADLINE_SECONDS = 3_600;
const POOL_ABI = parseAbi([
  'function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes message) payable',
]);
/** Marks a payload added after the call's own data, where the contract ignores it. */
const MARK: Hex = '0x4241475f';

const tokenOn = (network: NetworkId, asset: Asset) => (isEvm(network) ? evm(network)[asset === 'eth' ? 'weth' : 'stable'] : zeroAddress);

export function addPayload(data: Hex, payload: Hex): Hex {
  return size(payload) === 0 ? data : concat([data, payload, toHex(size(payload), { size: 4 }), MARK]);
}
export function findPayload(data: Hex): Hex {
  if (size(data) < 8 || slice(data, -4) !== MARK) return '0x';
  const length = hexToNumber(slice(data, -8, -4));
  return length > 0 && length <= size(data) - 8 ? slice(data, -8 - length, -8) : '0x';
}

export const across: Carrier = {
  id: 'across',
  bridge: 'Across',
  party: 'Across and its relayers',

  refuses(from, to) {
    const missing = [from, to].find((n) => n === 'stellar' || n === 'robinhood');
    if (missing) return `Across's test service does not serve ${nameOf(missing)}.`;
    return FILLED.includes(`${from}>${to}`) ? null : 'It quotes this way, but no relayer filled a real test transfer.';
  },

  async quote({ from, to, asset, amount, sender, recipient, payload }) {
    if (!isEvm(from) || !isEvm(to)) throw new BridgeRouterError('Across moves money between EVM networks only.');
    const [source, target] = [evm(from), evm(to)];
    const [inputToken, outputToken] = [tokenOn(from, asset), tokenOn(to, asset)];
    const query = new URLSearchParams({ originChainId: `${source.chainId}`, destinationChainId: `${target.chainId}`, inputToken, outputToken, amount: `${amount}` });
    const res = await fetch(`${API}/suggested-fees?${query}`);
    const fees = (await res.json()) as { message?: string; totalRelayFee?: { total: string }; timestamp?: string; spokePoolAddress?: string; isAmountTooLow?: boolean; estimatedFillTimeSec?: number; limits?: { maxDeposit?: string } };
    if (!res.ok || !fees.totalRelayFee || !fees.spokePoolAddress || !fees.timestamp) throw new BridgeRouterError(`Across: ${fees.message ?? 'no quote'}`);
    if (fees.isAmountTooLow) throw new BridgeRouterError('The amount is too small.');
    if (fees.limits?.maxDeposit && amount > BigInt(fees.limits.maxDeposit)) throw new BridgeRouterError('The amount is above what its relayers can pay.');
    const received = amount - (BigInt(fees.totalRelayFee.total) * BigInt(102)) / BigInt(100);
    if (received <= BigInt(0)) throw new BridgeRouterError('The amount is too small.');

    const pool = getAddress(fees.spokePoolAddress);
    const deposit = encodeFunctionData({
      abi: POOL_ABI, functionName: 'depositV3',
      args: [sender as Hex, recipient as Hex, inputToken, outputToken, amount, received, BigInt(target.chainId), zeroAddress, Number(fees.timestamp), Math.floor(Date.now() / 1000) + DEADLINE_SECONDS, 0, '0x'],
    });
    const send: Call = { kind: 'evm', network: from, label: asset === 'eth' ? 'Send the ETH' : 'Send the USDC', to: pool, data: addPayload(deposit, payload), value: asset === 'eth' ? `${amount}` : '0' };
    const calls: Call[] = asset === 'eth' ? [send] : [
      { kind: 'evm', network: from, label: 'Approve the USDC', to: inputToken, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [pool, amount] }), value: '0' },
      send,
    ];
    return { received, minimum: received, seconds: fees.estimatedFillTimeSec ?? 60, needsClaim: false, calls, warnings: ['If no relayer takes it within an hour, the money goes back to the sender.'] };
  },

  async status({ from, to, sourceTxHash }) {
    if (!isEvm(from) || !isEvm(to)) throw new BridgeRouterError('Across moves money between EVM networks only.');
    const res = await fetch(`${API}/deposit/status?${new URLSearchParams({ originChainId: `${evm(from).chainId}`, depositTxnRef: sourceTxHash })}`);
    if (res.status === 404) return { state: 'pending' };
    if (!res.ok) throw new BridgeRouterError(`Across answered ${res.status}. Try again in a minute.`);
    const d = (await res.json()) as { status?: string; fillTxnRef?: string | null; depositRefundTxnRef?: string | null };
    if (d.status === 'refunded') return { state: 'refunded', refundTxHash: d.depositRefundTxnRef ?? null };
    if (d.status !== 'filled') return { state: 'pending' };
    const { input } = await evm(from).client.getTransaction({ hash: sourceTxHash as Hex });
    const word = (i: number) => BigInt(slice(input, 4 + 32 * i, 36 + 32 * i));
    const outputToken = getAddress(slice(input, 4 + 32 * 3 + 12, 36 + 32 * 3));
    return { state: 'arrived', asset: outputToken === evm(to).weth ? 'eth' : 'stable', amountRaw: word(5).toString(), destinationTxHash: d.fillTxnRef ?? null, payload: findPayload(input) };
  },
};
