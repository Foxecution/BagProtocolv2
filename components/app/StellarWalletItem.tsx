'use client';

import { LogOut, Wallet } from 'lucide-react';
import { useStellarWallet } from '@/lib/stellar/wallet-context';

/** The Stellar wallet as a line in the wallet menu and the wallet picker: connect it, or see it and disconnect. */
export function StellarWalletItem({ onConnected }: { onConnected?: () => void }) {
  const { signer, isConnecting, error, connect, disconnect } = useStellarWallet();
  return (
    <div>
      <div className="wallet-menu-label">Stellar</div>
      {signer ? (
        <button type="button" className="wallet-menu-item" onClick={disconnect}>
          <LogOut size={14} /> Disconnect
          <span className="mono">
            {signer.address.slice(0, 4)}…{signer.address.slice(-4)}
          </span>
        </button>
      ) : (
        <button type="button" className="wallet-menu-item" disabled={isConnecting} onClick={async () => (await connect()) && onConnected?.()}>
          <Wallet size={14} /> {isConnecting ? 'Waiting for your wallet…' : 'Connect Varial, for Stellar'}
        </button>
      )}
      {error && !signer && <p role="alert" className="wallet-menu-hint pf-down">{error}</p>}
    </div>
  );
}
