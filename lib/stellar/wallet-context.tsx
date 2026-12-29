'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Signer } from '@bagprotocol/stellar';
import { STELLAR, STELLAR_ADDRESS_EVENT, STELLAR_ADDRESS_KEY } from '@/lib/config/stellar';

// The Stellar wallet (Varial, formerly Freighter), next to the EVM wallet of lib/wallet-context.tsx. Both can be
// connected at once: paying for a Stellar basket with USDC on Base uses the two together. There is no sign-in: BAG
// keeps no Stellar account on its server, everything is read from the chain.

const CONNECTED_KEY = 'bag-protocol:stellar-connected';

interface StellarWalletValue {
  signer: Signer | null;
  isConnecting: boolean;
  error: string | null;
  /** Asks the wallet for its address. Null when the user declined or there is no wallet; `error` says why. */
  connect: () => Promise<Signer | null>;
  disconnect: () => void;
}

const StellarWalletContext = createContext<StellarWalletValue>({
  signer: null,
  isConnecting: false,
  error: null,
  connect: async () => null,
  disconnect: () => {},
});

function store(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage is off in this browser: connected until the page is closed.
  }
}

// The wallet's library is loaded on first use, so visitors who never use Stellar do not download it.
const requestSigner = async () => (await import('@/stellar/app/src/wallet')).connectWallet(STELLAR.networkPassphrase);

/** The signer of a wallet that already allowed this site and is unlocked; never opens a prompt. */
async function restoreSigner(): Promise<Signer | null> {
  const { getAddress, isAllowed } = await import('@stellar/varial-sdk');
  if (!(await isAllowed()).isAllowed || !(await getAddress()).address) return null;
  return requestSigner();
}

export function StellarWalletProvider({ children }: { children: ReactNode }) {
  const [signer, setSigner] = useState<Signer | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const adopt = useCallback((next: Signer) => {
    setSigner(next);
    store(CONNECTED_KEY, '1');
    // The portfolio reads this address, so a connected wallet needs no typing there.
    store(STELLAR_ADDRESS_KEY, next.address);
    window.dispatchEvent(new Event(STELLAR_ADDRESS_EVENT));
  }, []);

  useEffect(() => {
    let connectedBefore = false;
    try {
      connectedBefore = window.localStorage.getItem(CONNECTED_KEY) === '1';
    } catch {
      // Storage is off: nothing to restore.
    }
    if (!connectedBefore) return;
    let cancelled = false;
    restoreSigner()
      .then((found) => found && !cancelled && adopt(found))
      .catch(() => {}); // The connect button is still there.
    return () => {
      cancelled = true;
    };
  }, [adopt]);

  const connect = useCallback(async () => {
    setError(null);
    setIsConnecting(true);
    try {
      const next = await requestSigner();
      adopt(next);
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not connect to your Stellar wallet.');
      return null;
    } finally {
      setIsConnecting(false);
    }
  }, [adopt]);

  const disconnect = useCallback(() => {
    setSigner(null);
    setError(null);
    store(CONNECTED_KEY, null);
    store(STELLAR_ADDRESS_KEY, null);
    window.dispatchEvent(new Event(STELLAR_ADDRESS_EVENT));
  }, []);

  const value = useMemo(() => ({ signer, isConnecting, error, connect, disconnect }), [signer, isConnecting, error, connect, disconnect]);
  return <StellarWalletContext.Provider value={value}>{children}</StellarWalletContext.Provider>;
}

export const useStellarWallet = () => useContext(StellarWalletContext);
