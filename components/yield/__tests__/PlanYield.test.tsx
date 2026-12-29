// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { YIELD_VAULTS } from '@/lib/config/yield-vaults';
import { fromBigJson, toBigJson } from '@/lib/automation/json';

const authorizeYieldForDca = vi.hoisted(() => vi.fn());
vi.mock('@/lib/yield/client', () => ({ authorizeYieldForDca }));
import { PlanYield } from '../PlanYield';

const n = BigInt;
const BASE_VAULT = YIELD_VAULTS.find((v) => v.chain === 'base')!;
const schedule = { amountPerRun: n(5), totalBudget: n(50), expiresAt: n(9) };
const offer = { vaultAddress: BASE_VAULT.address, topUp: '0x01', caller: '0x02', schedule };
let attached = false;
const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
  if (init?.method === 'POST') attached = true;
  if (init?.method === 'DELETE') attached = false;
  return new Response(toBigJson({ offer, attached }));
});
const show = (chainId = 84532) => render(<PlanYield url="/y" wallet="0xabc" chainId={chainId} />);

beforeEach(() => {
  attached = false;
  vi.stubEnv('NEXT_PUBLIC_IDLE_YIELD', 'true');
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  authorizeYieldForDca.mockReset().mockResolvedValue({ authorization: { nonce: n(7) }, signature: '0x99' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('signs this plan’s limits, sends them, and can be turned off', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Fund purchases/ }));
  const off = await screen.findByRole('button', { name: /Stop using/ });
  expect(authorizeYieldForDca).toHaveBeenCalledWith({ vault: BASE_VAULT, owner: '0xabc', topUp: '0x01', keeper: '0x02', schedule });
  const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
  expect(fromBigJson(post[1]!.body as string)).toEqual({ authorization: { nonce: n(7) }, signature: '0x99' });
  fireEvent.click(off);
  await screen.findByRole('button', { name: /Fund purchases/ });
});

it('sends nothing when the wallet refuses', async () => {
  authorizeYieldForDca.mockRejectedValue({ code: 4001, message: 'User rejected the request.' });
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Fund purchases/ }));
  await screen.findByText(/You rejected/);
  expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false);
});

it('shows nothing when off, or for a vault of another network', async () => {
  show(46630);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(screen.queryByTestId('plan-yield')).toBeNull();
  cleanup();
  fetchMock.mockClear();
  vi.stubEnv('NEXT_PUBLIC_IDLE_YIELD', 'false');
  show();
  expect(fetchMock).not.toHaveBeenCalled();
});
