// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const client = vi.hoisted(() => ({ loadVaultPosition: vi.fn(), depositToVault: vi.fn(), withdrawFromVault: vi.fn() }));
vi.mock('@/lib/yield/client', () => client);

import { YIELD_VAULTS } from '@/lib/config/yield-vaults';
import { IdleYieldPanel } from '../IdleYieldPanel';

const WALLET = '0x49da000000000000000000000000000000fe46aa';
const M = BigInt(1_000_000);
const position = { idle: BigInt(50) * M, shares: BigInt(10) ** BigInt(20), value: BigInt(101) * M };

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_IDLE_YIELD', 'true');
  client.loadVaultPosition.mockReset().mockResolvedValue(position);
  client.depositToVault.mockReset().mockResolvedValue('0xaaa');
  client.withdrawFromVault.mockReset().mockResolvedValue('0xbbb');
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const base = async () => {
  render(<IdleYieldPanel walletAddress={WALLET} />);
  const card = within(screen.getByTestId('vault-base'));
  await card.findByText('101.00 USDC').catch(() => card.findByText('101 USDC'));
  return card;
};
const type = (card: Awaited<ReturnType<typeof base>>, v: string) => fireEvent.change(card.getByRole('textbox'), { target: { value: v } });
const button = (card: Awaited<ReturnType<typeof base>>, name: string) => card.getByRole('button', { name }) as HTMLButtonElement;

describe('IdleYieldPanel', () => {
  it('shows and reads nothing when the feature is off', () => {
    vi.stubEnv('NEXT_PUBLIC_IDLE_YIELD', 'false');
    const { container } = render(<IdleYieldPanel walletAddress={WALLET} />);
    expect(container.innerHTML).toBe('');
    expect(client.loadVaultPosition).not.toHaveBeenCalled();
  });

  it('deposits the typed amount in base units, then reads the position again', async () => {
    const card = await base();
    type(card, '12.5');
    fireEvent.click(button(card, 'Deposit'));
    await card.findByText(/Deposited/);
    expect(client.depositToVault.mock.calls[0].slice(1, 3)).toEqual([WALLET, BigInt(12_500_000)]);
    await waitFor(() => expect(client.loadVaultPosition.mock.calls.length).toBeGreaterThan(2));
  });

  it('blocks amounts above what is there, and unreadable ones', async () => {
    const card = await base();
    type(card, '60');
    expect([button(card, 'Deposit').disabled, button(card, 'Withdraw').disabled]).toEqual([true, false]);
    type(card, '102');
    expect([button(card, 'Deposit').disabled, button(card, 'Withdraw').disabled]).toEqual([true, true]);
    type(card, 'abc');
    expect([button(card, 'Deposit').disabled, button(card, 'Withdraw').disabled]).toEqual([true, true]);
  });

  it('says so when the vault cannot pay out', async () => {
    client.withdrawFromVault.mockRejectedValue(new Error('This withdrawal would fail on-chain'));
    const card = await base();
    type(card, '5');
    fireEvent.click(button(card, 'Withdraw'));
    await card.findByText(/would fail on-chain/);
  });

  it('shows an error instead of zero when a vault cannot be read', async () => {
    client.loadVaultPosition.mockRejectedValue(new Error('rpc'));
    render(<IdleYieldPanel walletAddress={WALLET} />);
    expect((await screen.findAllByText(/Could not read this vault/)).length).toBe(YIELD_VAULTS.length);
  });
});
