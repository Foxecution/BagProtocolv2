// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { STELLAR, STELLAR_CASH, STELLAR_NATIVE, parseStellarBagId, stellarBagId } from '@/lib/config/stellar';
import { APP_NETWORKS_LIST, isAppNetwork, networkName } from '@/lib/config/networks';
import { toBag } from '../bag-view';

const token = (symbol: string) => STELLAR.tokens.find((t) => t.symbol === symbol)!.address;

describe('Stellar in the main site', () => {
  it('uses the testnet, and the contracts of the standalone app', () => {
    expect(STELLAR.networkPassphrase).toBe('Test SDF Network ; September 2015');
    expect(STELLAR.rpcUrl).toContain('testnet');
    expect(STELLAR_CASH.symbol).toBe('tUSD');
    expect(STELLAR_NATIVE.symbol).toBe('XLM');
  });

  it('is one of four networks', () => {
    expect(APP_NETWORKS_LIST).toEqual(expect.arrayContaining(['robinhood', 'base', 'arbitrum', 'stellar']));
    expect(APP_NETWORKS_LIST).toHaveLength(4);
    expect(networkName('stellar')).toBe('Stellar Testnet');
    expect(isAppNetwork('ethereum')).toBe(false);
  });

  it('gives bags an id that cannot be taken for an EVM bag, and reads it back', () => {
    expect(parseStellarBagId(stellarBagId(12))).toBe(12);
    for (const other of ['12', 'stellar-', 'stellar-x', 'stellar--1', 'stellar-1.5', '0xabc']) expect(parseStellarBagId(other)).toBeNull();
  });

  it('shows a bag in the same shape as the EVM ones, without inventing a value', () => {
    const bag = toBag({ id: 3, creator: `G${'A'.repeat(55)}`, name: 'Half Cash', createdAt: 1, buys: 4, assets: [{ token: token('tUSD'), weightBps: 5000 }, { token: token('tAAPL'), weightBps: 2550 }, { token: token('tGOLD'), weightBps: 2450 }] });
    expect(bag).toMatchObject({ id: 'stellar-3', chains: ['stellar'], buys: 4 });
    expect(bag.tvl).toBeNaN();
    expect(bag.composition).toMatchObject([
      { symbol: 'tUSD', weight: 50, stable: true },
      { symbol: 'tAAPL', weight: 25.5, assetType: 'stock', stable: false },
      { symbol: 'tGOLD', weight: 24.5, assetType: 'crypto', stable: false },
    ]);
  });
});

describe('the network last chosen', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.resetModules();
  });

  it('is shared by every screen and kept in the browser', async () => {
    const { useAppNetwork } = await import('@/lib/network-store');
    const one = renderHook(() => useAppNetwork());
    const two = renderHook(() => useAppNetwork());
    expect(one.result.current[0]).toBe('robinhood');
    act(() => one.result.current[1]('stellar'));
    expect(two.result.current[0]).toBe('stellar');
    expect(window.localStorage.getItem('bag-protocol:network')).toBe('stellar');
  });

  it('ignores a saved network BAG does not run on', async () => {
    window.localStorage.setItem('bag-protocol:network', 'ethereum');
    const { useAppNetwork } = await import('@/lib/network-store');
    expect(renderHook(() => useAppNetwork()).result.current[0]).toBe('robinhood');
  });
});
