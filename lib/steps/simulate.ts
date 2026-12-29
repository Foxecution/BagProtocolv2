import { decodeErrorResult, encodeFunctionData, parseEventLogs, erc20Abi, zeroAddress, toHex, type Hex, type Log, type PublicClient } from 'viem';
import { BAG_STEPS_ABI } from './abi';
import { StepsError, type StepCall } from './types';

// Runs the calls on the node, one after another, exactly as the wallet would send them, and signs nothing. A later
// call sees what the earlier ones did, so an approval and the steps behind it are checked together.

export interface SimulationFunds {
  /** Money that is not there yet, for a stage on a network the chain has not reached. */
  token: Hex;
  amount: bigint;
  /** An address that holds enough of the token now, such as Uniswap's pool manager. Not needed for ETH. */
  from?: Hex;
}

export interface Simulated {
  /** What the owner's balance of each token gained, by lower-case address. ETH is not listed. */
  gains: Record<string, bigint>;
  gas: bigint;
}

interface RpcCall {
  status: Hex;
  gasUsed: Hex;
  returnData: Hex;
  logs: Log[];
  error?: { message?: string; data?: Hex };
}

const ZERO = BigInt(0);
/** Aave's codes for a market that is full, frozen or paused, in its older builds. */
const AAVE_CLOSED = /^(51|27|28|29)$/;
const FULL = 'Aave takes no more of this token right now.';

/** Why a call would fail, in words for the user. */
export function explainRevert(data: Hex | undefined, message = ''): string {
  if (data && data !== '0x') {
    try {
      const e = decodeErrorResult({ abi: BAG_STEPS_ABI, data });
      if (e.errorName === 'InsufficientOutput' || e.errorName === 'TooFewShares') return 'The price moved past the limit since the quote. Get a new quote.';
      if (e.errorName === 'SupplyCapExceeded') return FULL;
      if (e.errorName === 'Expired') return 'The quote is too old. Get a new one.';
      if (e.errorName === 'Error' && AAVE_CLOSED.test(e.args[0])) return FULL;
      if (e.errorName === 'Error' && e.args[0]) return `The network refuses it: ${e.args[0]}`;
    } catch {
      // An error of a token, a pool or Aave that is not in this list.
    }
  }
  return /insufficient funds|exceeds balance/i.test(message) ? 'There is not enough money in the wallet for this.' : 'The network says this would fail.';
}

/** Throws with the reason when any call would fail. */
export async function simulateCalls(client: PublicClient, owner: Hex, calls: StepCall[], funds?: SimulationFunds): Promise<Simulated> {
  const list: { from: Hex; to: Hex; data: Hex; value: Hex }[] = calls.map((c) => ({ from: owner, to: c.to, data: c.data, value: toHex(c.value) }));
  const stateOverrides: Record<string, { balance: Hex }> = {};
  const given = funds && funds.token !== zeroAddress ? 1 : 0;
  if (funds) {
    if (given) {
      if (!funds.from) throw new StepsError('This stage cannot be tried before the money arrives.');
      list.unshift({ from: funds.from, to: funds.token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [owner, funds.amount] }), value: '0x0' });
    }
    // Fees are not charged in a simulation; the margin covers a node that checks for them.
    stateOverrides[owner] = { balance: toHex((given ? ZERO : funds.amount) + BigInt(10) ** BigInt(18)) };
  }
  const blocks = (await client.request({
    method: 'eth_simulateV1',
    params: [{ blockStateCalls: [{ stateOverrides, calls: list }], validation: false }, 'latest'],
  } as never)) as { calls: RpcCall[] }[];
  const results = blocks[0].calls;
  if (given && results[0].status !== '0x1') throw new StepsError('This stage cannot be tried before the money arrives.');

  const gains: Record<string, bigint> = {};
  let gas = ZERO;
  for (const r of results.slice(given)) {
    if (r.status !== '0x1') throw new StepsError(explainRevert(r.error?.data ?? r.returnData, r.error?.message));
    gas += BigInt(r.gasUsed);
    for (const { address, args } of parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: r.logs })) {
      const token = address.toLowerCase();
      const change = (args.to.toLowerCase() === owner.toLowerCase() ? args.value : ZERO) - (args.from.toLowerCase() === owner.toLowerCase() ? args.value : ZERO);
      if (change !== ZERO) gains[token] = (gains[token] ?? ZERO) + change;
    }
  }
  return { gains, gas };
}
