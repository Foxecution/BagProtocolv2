// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const OWNER = '0x1111111111111111111111111111111111111111';
const m = vi.hoisted(() => ({
  planOpen: vi.fn(), planClose: vi.fn(), sendCalls: vi.fn(), savePositions: vi.fn(), loadPositions: vi.fn(), readHoldings: vi.fn(), aaveStatus: vi.fn(), unrecordedLending: vi.fn(),
}));
vi.mock('@/lib/wallet-context', () => ({ useWallet: () => ({ isConnected: true, isConnecting: false, connect: vi.fn(), walletAddress: OWNER }) }));
vi.mock('@/lib/strategy/plan', () => ({ planOpen: m.planOpen, planClose: m.planClose }));
vi.mock('@/lib/strategy/reads', () => ({ aaveStatus: m.aaveStatus, readHoldings: m.readHoldings, unrecordedLending: m.unrecordedLending }));
vi.mock('@/lib/strategy/client', () => ({
  strategyDeps: () => ({ client: { getBalance: async () => BigInt(10) ** BigInt(18), readContract: async () => BigInt(5_000_000) }, composer: OWNER }),
  loadPositions: m.loadPositions, savePositions: m.savePositions, sendCalls: m.sendCalls,
}));

import { BagComposerPriceImpactError } from '@/lib/bag-composer/errors';
import { AAVE_ARM, builtInArms, VAULT_ARM } from '@/lib/strategy/catalog';
import type { Position } from '@/lib/strategy/ledger';
import { EvmStrategyPanel } from '../EvmStrategyPanel';

const ZERO = BigInt(0);
const vault = builtInArms('base').find((a) => a.id === VAULT_ARM)!;
const gwei = (n: number) => BigInt(n) * BigInt(10) ** BigInt(9);
const saved: Position = { id: '7', chain: 'base', name: 'Steady', pay: 'NATIVE', createdAt: 0, putIn: gwei(1_000_000), takenOut: ZERO, txs: [], arms: [{ arm: vault, units: BigInt(5), tokens: {} }] };
const plan = { calls: [{}, {}, {}], flow: { owner: OWNER, split: {}, kept: [] }, arms: [], impactBps: 0, slippageBps: 100 };
const holdings = { complete: true, arms: {} };

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  for (const f of Object.values(m)) f.mockReset();
  m.planOpen.mockResolvedValue(plan);
  m.loadPositions.mockReturnValue([]);
  m.savePositions.mockReturnValue(true);
  m.readHoldings.mockResolvedValue(holdings);
  m.aaveStatus.mockResolvedValue({ open: true, room: null, apyPercent: 1.12 });
  m.unrecordedLending.mockResolvedValue([]);
  m.planClose.mockResolvedValue({ calls: [{}], flow: plan.flow, expected: gwei(900_000), minimum: ZERO, byArm: { [VAULT_ARM]: gwei(900_000) }, emptied: [VAULT_ARM] });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const share = (name: string) => screen.getByLabelText(`${name}, percent`) as HTMLInputElement;

describe('EvmStrategyPanel', () => {
  it('works without the site database and invests in the chosen mix', async () => {
    m.sendCalls.mockResolvedValue('0xabc');
    render(<EvmStrategyPanel chain="base" />);
    await waitFor(() => expect(button('Invest').disabled).toBe(false));
    fireEvent.click(button('Invest'));
    await screen.findByText(/is now in 3 places/);
    expect(m.sendCalls.mock.calls[0].slice(0, 2)).toEqual(['base', OWNER]);
  });

  it('gives a full Aave market\'s share to the vault', async () => {
    m.aaveStatus.mockResolvedValue({ open: true, room: ZERO, apyPercent: 1.12 });
    render(<EvmStrategyPanel chain="base" />);
    await screen.findByText(/full right now/);
    expect(share('Aave WETH').value).toBe('');
    expect(share(vault.name).value).toBe('60');
    await waitFor(() => expect(m.planOpen.mock.lastCall![1].arms.map((a: { arm: { id: string } }) => a.arm.id)).not.toContain(AAVE_ARM));
  });

  it('does not invest while the shares are not 100%', async () => {
    render(<EvmStrategyPanel chain="base" />);
    fireEvent.change(share(vault.name), { target: { value: '10' } });
    expect((await screen.findByRole('button', { name: 'Shares must total 100%' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('asks before a costly swap and forgets the answer when the amount changes', async () => {
    m.planOpen.mockImplementation(async (_d, i) => {
      if (!i.maxImpactBps) throw new BagComposerPriceImpactError(700, 500, 'USDC');
      return plan;
    });
    render(<EvmStrategyPanel chain="base" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept a cost of up to 8.00%' }));
    await waitFor(() => expect(button('Invest').disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('Amount in ETH'), { target: { value: '0.0002' } });
    await screen.findByRole('button', { name: 'Accept a cost of up to 8.00%' });
  });

  it('shows profit and loss, and stops a sale far under the value on screen', async () => {
    m.loadPositions.mockReturnValue([saved]);
    render(<EvmStrategyPanel chain="base" />);
    const card = within(screen.getByTestId('position-7'));
    await card.findByText('-0.0001 ETH (-10.00%)');
    m.planClose.mockResolvedValueOnce({ calls: [{}], flow: plan.flow, expected: gwei(800_000), minimum: ZERO, byArm: {}, emptied: [] });
    fireEvent.click(card.getByRole('button', { name: 'Take everything back' }));
    await screen.findByText(/dropped by more than 5%/);
    expect(m.sendCalls).not.toHaveBeenCalled();
  });

  it('calls the profit unknown when tokens left the wallet or no pool can price them', async () => {
    m.loadPositions.mockReturnValue([saved]);
    m.planClose.mockRejectedValue(new Error('no pool'));
    render(<EvmStrategyPanel chain="base" />);
    const card = within(screen.getByTestId('position-7'));
    await card.findByText(/No pool can take this sale/);
    expect(card.getAllByText('—')).toHaveLength(2);
    expect(card.getByRole('button', { name: /without selling/ })).toBeTruthy();
  });
});
