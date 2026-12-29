'use client';

import { ArrowDownLeft } from 'lucide-react';
import { formatDecimalStringUsd } from '@/lib/format';
import type { BagPositionState } from '@/hooks/useBagPosition';

// -----------------------------------------------------------------------------
// The signed-in user's REAL position in one Bag (hooks/useBagPosition.ts), the
// same numbers the Portfolio page shows, with the way out (Sell). A4: valued
// from holdings (exposure vs what the wallet really holds, drift flagged), cost
// basis and realized P&L from the ledger; never shares × NAV. Nothing is shown
// to someone who never bought the Bag.
// -----------------------------------------------------------------------------

const usdOrDash = (v: string | null) => (v === null ? '—' : formatDecimalStringUsd(v));

export function MyBagPosition({ state, onSell }: { state: BagPositionState; onSell: () => void }) {
  const { position, error } = state;
  if (!position && !error) return null;

  const pnl = position && position.strategyExposure !== null && position.costBasis !== null ? Number(position.strategyExposure) - Number(position.costBasis) : null;

  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-6" data-testid="my-position">
      <div className="flex items-center justify-between gap-4 mb-4">
        <h3 className="text-lg font-bold text-white">Your position</h3>
        {state.holds && (
          <button type="button" className="btn btn-ghost" onClick={onSell}>
            <ArrowDownLeft size={15} /> Sell
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-400">Could not load your position: {error}</p>}
      {position && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <Stat label="Worth now" value={usdOrDash(position.strategyExposure)} />
            <Stat label="Invested" value={usdOrDash(position.costBasis)} />
            <Stat
              label="Profit / loss"
              value={pnl === null ? '—' : `${pnl >= 0 ? '+' : '-'}${formatDecimalStringUsd(Math.abs(pnl).toFixed(2))}`}
              tone={pnl === null ? undefined : pnl >= 0 ? 'up' : 'down'}
            />
            <Stat label="From past sales" value={usdOrDash(position.realizedPnl)} />
          </div>
          {position.observedWallet !== position.strategyExposure && (
            <p className="mt-3 text-xs text-white/50">In your wallet and Aave right now: {usdOrDash(position.observedWallet)}</p>
          )}
          {position.hasDrift && (
            <p className="mt-3 text-xs text-amber-300">
              Your wallet holds less than BAG tracks for this strategy. Only what is in the wallet can be sold.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'up' | 'down' }) {
  return (
    <div>
      <div className="text-xs uppercase tracking-wide text-white/50">{label}</div>
      <div className={`mt-1 font-semibold ${tone === 'up' ? 'text-emerald-400' : tone === 'down' ? 'text-red-400' : 'text-white'}`}>{value}</div>
    </div>
  );
}
