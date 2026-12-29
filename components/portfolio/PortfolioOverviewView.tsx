'use client';

import { Fragment, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { formatDecimalString, formatDecimalStringUsd } from '@/lib/format';
import { looksLikeStellarAddress } from '@/lib/config/stellar';
import { returnBps, unrealizedPnl } from '@/lib/portfolio/summary';
import type { PartialSum, PortfolioOverview, PortfolioPosition, PortfolioTotals, PortfolioYield } from '@/lib/portfolio/types';

// -----------------------------------------------------------------------------
// Every network's baskets, interest and profit/loss on one screen. Display
// only: all numbers come from GET /api/portfolio/overview. "—" is a number
// nobody could read right now, and "*" marks a total that leaves some out.
// -----------------------------------------------------------------------------

const usd = (v: string | null) => (v === null ? '—' : formatDecimalStringUsd(v));
const isZero = (v: string) => /^-?0*(\.0*)?$/.test(v);
const signed = (v: string | null) => (v === null ? '—' : v.startsWith('-') || isZero(v) ? usd(v) : `+${usd(v)}`);
const percent = (bps: number) => `${bps > 0 ? '+' : ''}${(bps / 100).toFixed(2)}%`;
const tone = (v: string | null) => (v === null || isZero(v) ? '' : v.startsWith('-') ? 'pf-down' : 'pf-up');
/** Unknown interest counts as some: it is shown as "—". */
const hasInterest = (p: PortfolioPosition) => p.interest === null || !isZero(p.interest);
const star = (s: PartialSum) => (s.complete ? '' : '*');

function Stat({ label, children, detail }: { label: string; children: ReactNode; detail?: ReactNode }) {
  return (
    <div className="dash-stat">
      <span className="l">{label}</span>
      <div className="v">{children}</div>
      {detail && <div className="d">{detail}</div>}
    </div>
  );
}

function Totals({ t, showYield }: { t: PortfolioTotals; showYield: boolean }) {
  return (
    <div className="portfolio-summary" style={{ marginTop: 24 }}>
      <Stat label="Total value">
        {usd(t.value.amount)}
        {star(t.value)}
      </Stat>
      <Stat label="Invested">
        {usd(t.costBasis.amount)}
        {star(t.costBasis)}
      </Stat>
      <Stat
        label="Profit / loss"
        detail={`Open ${signed(t.unrealizedPnl.amount)}${star(t.unrealizedPnl)} · Sold ${signed(t.realizedPnl.amount)}${star(t.realizedPnl)}${
          showYield ? ` · Interest ${signed(t.yieldEarned.amount)}${star(t.yieldEarned)}` : ''
        }`}
      >
        <span className={tone(t.totalPnl.amount)}>
          {signed(t.totalPnl.amount)}
          {star(t.totalPnl)}
        </span>
      </Stat>
      <Stat label="Return on open bags">
        <span className={t.returnBps === null || t.returnBps === 0 ? '' : t.returnBps < 0 ? 'pf-down' : 'pf-up'}>
          {t.returnBps === null ? '—' : percent(t.returnBps)}
        </span>
      </Stat>
    </div>
  );
}

function PositionRow({ p, networkName }: { p: PortfolioPosition; networkName: (id: string) => string }) {
  const [open, setOpen] = useState(false);
  const pnl = unrealizedPnl(p);
  const bps = returnBps(p);
  const drift = p.assets.some((a) => a.state === 'DRIFT');
  const unreadable = p.assets.some((a) => a.state === 'UNREADABLE');
  return (
    <Fragment>
      <tr>
        <td className="pf-name">
          {p.href ? <Link href={p.href}>{p.name}</Link> : <span>{p.name}</span>}
          <div className="mono pf-sub">{[p.symbol, p.networks.map(networkName).join(' + ')].filter(Boolean).join(' · ')}</div>
        </td>
        <td className="mono" data-label="Value">
          {p.closed ? <span className="pf-tag">Sold</span> : usd(p.value)}
          {drift && (
            <div className="pf-warn" title="Your wallet holds less than BAG tracks for this bag">
              tokens moved out
            </div>
          )}
          {unreadable && <div className="pf-sub">balance unavailable</div>}
        </td>
        <td className="mono" data-label="Invested">{p.closed ? '' : usd(p.costBasis)}</td>
        <td className={`mono ${tone(pnl)}`} data-label="Open P&L">
          {p.closed ? '' : signed(pnl)}
          {bps !== null && <div className="pf-sub">{percent(bps)}</div>}
          {hasInterest(p) && <div className="pf-sub">Aave interest {signed(p.interest)}</div>}
        </td>
        <td className={`mono ${tone(p.realizedPnl)}`} data-label="Sold P&L">{signed(p.realizedPnl)}</td>
        <td className="pf-toggle">
          {p.assets.length > 0 && (
            <button type="button" className="btn btn-ghost" aria-expanded={open} aria-label={`Assets in ${p.name}`} onClick={() => setOpen((v) => !v)}>
              <ChevronDown size={14} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
            </button>
          )}
        </td>
      </tr>
      {open &&
        p.assets.map((a) => {
          const assetPnl = unrealizedPnl(a);
          return (
            <tr key={`${a.network}:${a.address}`} className="pf-asset">
              <td className="pf-name">
                {a.symbol ?? `${a.address.slice(0, 6)}…${a.address.slice(-4)}`}
                <div className="mono pf-sub">
                  {formatDecimalString(a.quantity, { maxFractionDigits: 6 })}
                  {a.price !== null && ` × ${formatDecimalString(a.price, { maxFractionDigits: Number(a.price) < 1 ? 6 : 2, prefix: '$' })}`}
                </div>
              </td>
              <td className="mono" data-label="Value">{usd(a.value)}</td>
              <td className="mono" data-label="Invested">{usd(a.costBasis)}</td>
              <td className={`mono ${tone(assetPnl)}`} data-label="Open P&L">{signed(assetPnl)}</td>
              <td />
              <td />
            </tr>
          );
        })}
    </Fragment>
  );
}

function PositionsTable({ positions, networkName }: { positions: PortfolioPosition[]; networkName: (id: string) => string }) {
  return (
    <div className="leaderboard-card">
      <table className="positions-table pf-table">
        <thead>
          <tr>
            <th>Bag</th>
            <th>Value</th>
            <th>Invested</th>
            <th>Open P&amp;L</th>
            <th>Sold P&amp;L</th>
            <th aria-label="Assets" />
          </tr>
        </thead>
        <tbody>
          {positions.map((p) => (
            <PositionRow key={p.id} p={p} networkName={networkName} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function YieldTable({ yields, networkName }: { yields: PortfolioYield[]; networkName: (id: string) => string }) {
  return (
    <div style={{ marginTop: 40 }}>
      <span className="section-label">Idle money earning interest</span>
      <div className="leaderboard-card">
        <table className="positions-table pf-table">
          <thead>
            <tr>
              <th>Vault</th>
              <th>Value</th>
              <th>Interest earned</th>
            </tr>
          </thead>
          <tbody>
            {yields.map((y) => (
              <tr key={y.id}>
                <td className="pf-name">
                  {y.name}
                  <div className="mono pf-sub">
                    {y.assetSymbol} · {networkName(y.network)}
                  </div>
                </td>
                <td className="mono" data-label="Value">{usd(y.value)}</td>
                <td className={`mono ${tone(y.earned)}`} data-label="Interest earned">{signed(y.earned)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StellarAddress({ address, onChange }: { address: string | null; onChange: (address: string | null) => void }) {
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);
  if (address) {
    return (
      <p className="pf-note">
        Showing {address.slice(0, 4)}…{address.slice(-4)}.{' '}
        <button type="button" className="pf-link" onClick={() => onChange(null)}>
          Remove
        </button>
      </p>
    );
  }
  return (
    <form
      className="pf-stellar"
      onSubmit={(e) => {
        e.preventDefault();
        const v = draft.trim();
        setInvalid(!looksLikeStellarAddress(v));
        if (looksLikeStellarAddress(v)) onChange(v);
      }}
    >
      <label htmlFor="stellar-address">Add your Stellar address to see bags you bought on testnet. It is only read, never signed with.</label>
      <div>
        <input id="stellar-address" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="G…" autoComplete="off" spellCheck={false} aria-invalid={invalid} />
        <button type="submit" className="btn btn-ghost">Add</button>
      </div>
      {invalid && <p role="alert" className="pf-down">A Stellar address starts with G and has 56 characters.</p>}
    </form>
  );
}

export interface PortfolioOverviewViewProps {
  data: PortfolioOverview;
  loading: boolean;
  onReload: () => void;
  /** Absent when BAG has no Stellar deployment to read. */
  stellar?: { address: string | null; onChange: (address: string | null) => void };
}

export function PortfolioOverviewView({ data, loading, onReload, stellar }: PortfolioOverviewViewProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const networkName = (id: string) => data.networks.find((n) => n.id === id)?.name ?? id;
  const real = data.networks.filter((n) => !n.testnet);
  const test = data.networks.filter((n) => n.testnet);
  // A network can leave the list on reload: fall back to all of them.
  const active = real.find((n) => n.id === selected) ?? null;
  const totals = active?.totals ?? data.totals;
  const shown = <T extends { testnet: boolean }>(items: T[], on: (item: T) => string[]) => items.filter((i) => !i.testnet && (!active || on(i).includes(active.id)));
  const positions = shown(data.positions, (p) => p.networks);
  const yields = shown(data.yields, (y) => [y.network]);
  const testPositions = data.positions.filter((p) => p.testnet);
  const incomplete = !totals.value.complete || !totals.totalPnl.complete || !totals.costBasis.complete;
  const failed = (active ? [active] : real).some((n) => n.status === 'ERROR');

  return (
    <>
      <Totals t={totals} showYield={yields.length > 0 || positions.some(hasInterest)} />
      {incomplete && <p className="pf-note">* Leaves out amounts that could not be read or are not on record.</p>}

      <div className="pf-networks" role="group" aria-label="Network">
        <button type="button" className={active ? 'sweep-chain' : 'sweep-chain active'} aria-pressed={!active} onClick={() => setSelected(null)}>
          <span>All networks</span>
          <span className="mono">
            {usd(data.totals.value.amount)}
            {star(data.totals.value)}
          </span>
        </button>
        {real.map((n) => (
          <button key={n.id} type="button" className={active?.id === n.id ? 'sweep-chain active' : 'sweep-chain'} aria-pressed={active?.id === n.id} onClick={() => setSelected(n.id)}>
            <span>{n.name}</span>
            <span className="mono">
              {n.status === 'ERROR' && isZero(n.totals.value.amount) ? 'unavailable' : `${usd(n.totals.value.amount)}${star(n.totals.value)}`}{' '}
              {n.status === 'OK' && !isZero(n.totals.totalPnl.amount) && <span className={tone(n.totals.totalPnl.amount)}>{signed(n.totals.totalPnl.amount)}</span>}
            </span>
          </button>
        ))}
        <button type="button" className="btn btn-ghost pf-refresh" onClick={onReload} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} /> Refresh
        </button>
      </div>
      {(active ? [active] : real)
        .filter((n) => n.note)
        .map((n) => (
          <p key={n.id} className={n.status === 'ERROR' ? 'pf-note pf-down' : 'pf-note'} role={n.status === 'ERROR' ? 'alert' : undefined}>
            {n.name}: {n.note}
          </p>
        ))}

      <div style={{ marginTop: 32 }}>
        <span className="section-label">Bags</span>
        {positions.length > 0 ? (
          <PositionsTable positions={positions} networkName={networkName} />
        ) : failed ? null : (
          <div className="leaderboard-card positions-empty">
            No bags {active ? `on ${active.name} ` : ''}yet. <Link href="/dashboard/explore" className="pf-link">Find a bag</Link> or{' '}
            <Link href="/dashboard/create" className="pf-link">create your own</Link>.
          </div>
        )}
        {positions.some((p) => p.assets.some((a) => a.state === 'DRIFT')) && (
          <p className="pf-note">
            Tokens moved out: your wallet holds less than BAG tracks. Only what is in the wallet can be sold, and Value counts only that. Open P&amp;L still covers everything you
            bought until the move is recorded.
          </p>
        )}
      </div>

      {yields.length > 0 && <YieldTable yields={yields} networkName={networkName} />}

      {(stellar || test.length > 0) && (
        <div style={{ marginTop: 40 }}>
          <span className="section-label">Stellar testnet</span>
          <p className="pf-note" style={{ margin: '0 0 12px' }}>Test tokens have no value and are not part of the totals above.</p>
          {test.filter((n) => n.note).map((n) => (
            <p key={n.id} className={n.status === 'ERROR' ? 'pf-note pf-down' : 'pf-note'}>{n.note}</p>
          ))}
          {testPositions.length > 0 && <PositionsTable positions={testPositions} networkName={networkName} />}
          {stellar?.address && testPositions.length === 0 && test.every((n) => n.status === 'OK') && !loading && (
            <div className="leaderboard-card positions-empty">No bags found for this address.</div>
          )}
          {stellar && <StellarAddress {...stellar} />}
        </div>
      )}
    </>
  );
}
