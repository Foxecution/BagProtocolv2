'use client';

import { useCallback, useEffect, useState } from 'react';
import { BAG_CHAINS } from '@/lib/config/chains';
import { YIELD_VAULTS, idleYieldEnabled, type YieldVault } from '@/lib/config/yield-vaults';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { formatRawAmount, parseDecimalToRaw, rawToPlainDecimal } from '@/lib/format';
import { depositToVault, loadVaultPosition, withdrawFromVault, type VaultStep } from '@/lib/yield/client';
import type { VaultPosition } from '@/lib/yield/position';

// Optional: money that waits (for example for the next recurring buy) can sit in a lending vault.
// The vault shares stay in the user's own wallet. Renders nothing unless NEXT_PUBLIC_IDLE_YIELD=true.

const STEP_LABEL: Record<VaultStep, string> = {
  approving: 'Approve the exact amount in your wallet…',
  checking: 'Checking the transaction…',
  signing: 'Confirm in your wallet…',
  confirming: 'Confirming on-chain…',
};

export function IdleYieldPanel({ walletAddress }: { walletAddress: string }) {
  if (!idleYieldEnabled()) return null;
  return (
    <div style={{ marginTop: 40 }}>
      <span className="section-label">Yield on idle money</span>
      <p style={{ color: 'var(--ink-soft)', fontSize: 13, margin: '6px 0 14px' }}>
        Lend stablecoins you are not using yet. You hold the vault shares in your own wallet and can withdraw whenever the vault has enough free money. BAG takes no fee.
      </p>
      <div style={{ display: 'grid', gap: 14 }}>
        {YIELD_VAULTS.map((v) => (
          <VaultCard key={`${v.chain}:${v.address}`} vault={v} walletAddress={walletAddress} />
        ))}
      </div>
    </div>
  );
}

function VaultCard({ vault, walletAddress }: { vault: YieldVault; walletAddress: string }) {
  const [position, setPosition] = useState<VaultPosition | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [amount, setAmount] = useState('');
  const [step, setStep] = useState<VaultStep | null>(null);
  const [message, setMessage] = useState<{ text: string; hash?: string; bad?: boolean } | null>(null);
  const { symbol, decimals } = vault.asset;
  const chain = BAG_CHAINS[vault.chain];

  const load = useCallback(async () => {
    try {
      setPosition(await loadVaultPosition(vault, walletAddress));
      setLoadFailed(false);
    } catch {
      setPosition(null);
      setLoadFailed(true);
    }
  }, [vault, walletAddress]);

  useEffect(() => {
    void load();
  }, [load]);

  const parsed = parseDecimalToRaw(amount.trim(), decimals);
  const raw = parsed === null ? null : BigInt(parsed);
  const usable = position !== null && raw !== null && raw > BigInt(0) && step === null;
  const fmt = (x: bigint) => `${formatRawAmount(x.toString(), decimals, { maxFractionDigits: 2 })} ${symbol}`;

  const run = async (kind: 'deposit' | 'withdraw') => {
    if (!position || raw === null) return;
    setMessage(null);
    setStep('checking');
    try {
      const hash = kind === 'deposit' ? await depositToVault(vault, walletAddress, raw, setStep) : await withdrawFromVault(vault, walletAddress, position, raw, setStep);
      setMessage({ text: kind === 'deposit' ? 'Deposited.' : 'Withdrawn to your wallet.', hash });
      setAmount('');
    } catch (err) {
      const { message: text, rejected } = describeWalletError(err);
      setMessage({ text: rejected ? 'You rejected the request in your wallet.' : text, bad: true });
    } finally {
      setStep(null);
      await load();
    }
  };

  const fill = (x: bigint) => setAmount(rawToPlainDecimal(x, decimals));

  return (
    <div className="leaderboard-card" style={{ padding: 20 }} data-testid={`vault-${vault.chain}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <strong>{vault.name}</strong>
          <div style={{ color: 'var(--mute)', fontSize: 12 }}>
            {chain.name} · {vault.protocol}, run by {vault.curator}
          </div>
        </div>
        <a href={vault.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12.5 }}>
          Current rate and details
        </a>
      </div>

      {loadFailed ? (
        <p style={{ color: '#E0847A', fontSize: 13 }}>
          Could not read this vault.{' '}
          <button onClick={() => void load()} style={{ background: 'none', border: 'none', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>
            Retry
          </button>
        </p>
      ) : (
        <p style={{ fontSize: 13, margin: '12px 0' }}>
          In the vault:{' '}
          <button className="mono" disabled={!position} onClick={() => position && fill(position.value)} style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}>
            {position ? fmt(position.value) : '…'}
          </button>{' '}
          · In your wallet:{' '}
          <button className="mono" disabled={!position} onClick={() => position && fill(position.idle)} style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}>
            {position ? fmt(position.idle) : '…'}
          </button>
        </p>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          aria-label={`Amount of ${symbol} on ${chain.name}`}
          inputMode="decimal"
          placeholder={`0.00 ${symbol}`}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          disabled={step !== null}
          style={{ flex: '1 1 140px', padding: '8px 12px', background: 'transparent', border: '1px solid var(--line)', borderRadius: 8, color: 'inherit' }}
        />
        <button className="btn btn-primary" disabled={!usable || raw! > position!.idle} onClick={() => void run('deposit')}>
          Deposit
        </button>
        <button className="btn btn-ghost" disabled={!usable || raw! > position!.value} onClick={() => void run('withdraw')}>
          Withdraw
        </button>
      </div>

      {step && <p style={{ color: 'var(--ink-soft)', fontSize: 13 }}>{STEP_LABEL[step]}</p>}
      {message && (
        <p role="status" style={{ color: message.bad ? '#E0847A' : 'var(--emerald)', fontSize: 13 }}>
          {message.text}{' '}
          {message.hash && (
            <a href={`${chain.explorerUrl}/tx/${message.hash}`} target="_blank" rel="noopener noreferrer">
              View transaction
            </a>
          )}
        </p>
      )}
      <ul style={{ color: 'var(--mute)', fontSize: 12, margin: '12px 0 0', paddingLeft: 18 }}>
        {vault.risks.map((r) => (
          <li key={r}>{r}</li>
        ))}
        <li>The rate changes daily and is not guaranteed. Not a bank deposit: you can lose money.</li>
      </ul>
    </div>
  );
}
