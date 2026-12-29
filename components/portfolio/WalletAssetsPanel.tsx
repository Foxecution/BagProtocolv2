'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { formatDecimalString, formatDecimalStringUsd, formatRawAmount } from '@/lib/format';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { recheckWalletAfterTrade } from '@/lib/wallet-recheck';
import { executeWalletSweep, SweepProgress } from '@/lib/blockchain/wallet-sweep-client';
import type { ChainHoldingsResult, WalletHoldings, WalletTokenBalance } from '@/lib/server/wallet-holdings';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import type { ComposerFallbackNotice } from '@/types/purchase-intent';
import { MAX_ACCEPTABLE_PRICE_IMPACT_BPS } from '@/types/purchase-intent';

// -----------------------------------------------------------------------------
// The wallet's tokens on every EVM network BAG runs on, read from the chain, in
// one list with the most valuable first. Selling any of them — one, or several
// at once like a dust sweeper — happens on the token's own network, for that
// network's stablecoin (USDG on Robinhood Chain, USDC elsewhere) or ETH, in ONE
// transaction. One sale works on one network, so the first token picked decides
// which others can join it. Portfolio's Wallet section.
// -----------------------------------------------------------------------------

interface SweepQuote {
  transaction: { to: string; data: string; value: string; chainId: number };
  approvals: { token: string; spender: string; amountRaw: string }[];
  legs: { address: string; symbol: string; amountRaw: string; decimals: number; expectedOutRaw: string | null; minOutRaw: string | null }[];
  outputToken: { address: string; symbol: string; decimals: number; native?: boolean };
  expectedOutRaw: string | null;
  minOutRaw: string | null;
  priceImpactBps: number | null;
  /** Tokens left out because no route was found for them; they stay in the wallet. */
  skipped?: { address: string; symbol: string; reason: string }[];
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'quoting' }
  | { kind: 'quoted'; quote: SweepQuote; acceptedPriceImpactBps?: number }
  | { kind: 'impact'; notice: ComposerFallbackNotice }
  | { kind: 'executing'; step: SweepProgress; quote: SweepQuote; approval?: { index: number; total: number; symbol: string | null } }
  | { kind: 'done'; txHash: string; received: string | null }
  | { kind: 'error'; message: string };

const MAX_SWEEP_TOKENS = 12;
const PROGRESS_LABEL: Record<SweepProgress, string> = {
  approving: 'Approve each token in your wallet…',
  batching: 'Confirm the approvals and the sale in your wallet (one confirmation)…',
  simulating: 'Checking the transaction…',
  signing: 'Confirm the sale in your wallet…',
  confirming: 'Confirming on-chain…',
};

function explorerTx(chain: BagChain, hash: string) {
  return `${BAG_CHAINS[chain].explorerUrl}/tx/${hash}`;
}

const isHoldings = (r: ChainHoldingsResult): r is WalletHoldings => !('error' in r);
type Row = WalletTokenBalance & { chain: BagChain };
const rowKey = (t: Row) => `${t.chain}:${t.address}`;
const chainTotal = (h: WalletHoldings) => h.tokens.reduce((sum, t) => sum + Number(t.usdValue ?? 0), 0);

export function WalletAssetsPanel({ walletAddress }: { walletAddress: string }) {
  const [all, setAll] = useState<ChainHoldingsResult[] | null>(null);
  // What the sale pays out: the chain's stablecoin, or its native ETH (then the stablecoin can be sold too).
  const [receive, setReceive] = useState<'STABLE' | 'NATIVE'>('STABLE');
  const [lastOut, setLastOut] = useState<{ symbol: string; decimals: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const recheckCancel = useRef<(() => void) | null>(null);
  useEffect(() => () => recheckCancel.current?.(), []);
  const [acceptImpact, setAcceptImpact] = useState(false);
  // The exact token list being quoted, so accepting a price impact re-quotes the same sale.
  const [pending, setPending] = useState<Row[]>([]);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    fetch('/api/wallet/holdings?chain=all', { credentials: 'same-origin' })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status}).`);
        return body.chains as ChainHoldingsResult[];
      })
      .then((chains) => {
        setAll(chains);
        setSelected(new Set());
      })
      .catch((err: Error) => setLoadError(err.message))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load, walletAddress]);

  const readable = (all ?? []).filter(isHoldings);
  const unread = (all ?? []).filter((r) => !isHoldings(r));
  const rows: Row[] = readable
    .flatMap((h) => h.tokens.map((t) => ({ ...t, chain: h.chain })))
    .sort((a, b) => Number(b.usdValue ?? 0) - Number(a.usdValue ?? 0));
  const grandTotal = readable.reduce((sum, h) => sum + chainTotal(h), 0);
  const canSell = (t: Row) => t.sellable || receive === 'NATIVE';
  const selectedTokens = rows.filter((t) => canSell(t) && selected.has(rowKey(t)));
  const selectedUsd = selectedTokens.reduce((sum, t) => sum + Number(t.usdValue ?? 0), 0);
  // The network of the sale being put together, quoted or sent.
  const saleChain: BagChain | null = selectedTokens[0]?.chain ?? null;
  const quotedChain: BagChain = pending[0]?.chain ?? saleChain ?? 'robinhood';
  const busy = phase.kind === 'quoting' || phase.kind === 'executing';

  const requestQuote = useCallback(async (list: Row[], acceptedPriceImpactBps?: number) => {
    setPending(list);
    setAcceptImpact(false);
    setPhase({ kind: 'quoting' });
    try {
      const res = await fetch('/api/wallet/sweep-quote', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chain: list[0].chain,
          receive,
          tokens: list.map((t) => ({ address: t.address, amountRaw: t.balanceRaw })),
          ...(acceptedPriceImpactBps !== undefined ? { acceptedPriceImpactBps } : {}),
        }),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 422 && body?.composerFallback) {
        setPhase({ kind: 'impact', notice: body.composerFallback as ComposerFallbackNotice });
        return;
      }
      if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status}).`);
      setLastOut({ symbol: (body as SweepQuote).outputToken.symbol, decimals: (body as SweepQuote).outputToken.decimals });
      setPhase({ kind: 'quoted', quote: body as SweepQuote, acceptedPriceImpactBps });
    } catch (err) {
      setPhase({ kind: 'error', message: (err as Error).message });
    }
  }, [receive]);

  const confirm = useCallback(
    async (quote: SweepQuote) => {
      setPhase({ kind: 'executing', step: 'simulating', quote });
      try {
        const hash = await executeWalletSweep(walletAddress, quote, (step) => setPhase({ kind: 'executing', step, quote }), {
          // Wallets without batching (Rabby): one confirmation per approval still missing, then the sale.
          onApproval: (index, total, token) =>
            setPhase({
              kind: 'executing',
              step: 'approving',
              quote,
              approval: { index, total, symbol: quote.legs.find((l) => l.address.toLowerCase() === token.toLowerCase())?.symbol ?? null },
            }),
        });
        setPhase({ kind: 'done', txHash: hash, received: quote.expectedOutRaw });
        // Tokens a Bag tracks may have left the wallet: let positions and Bag TVL follow.
        recheckCancel.current?.();
        recheckCancel.current = recheckWalletAfterTrade();
        load();
      } catch (err) {
        const { message, rejected } = describeWalletError(err);
        setPhase({ kind: 'error', message: rejected ? 'You rejected the request in your wallet.' : message });
      }
    },
    [walletAddress, load]
  );

  const toggle = (key: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < MAX_SWEEP_TOKENS) next.add(key);
      return next;
    });

  const outSymbolOn = (chain: BagChain) => (receive === 'NATIVE' ? BAG_CHAINS[chain].nativeCurrency.symbol : BAG_CHAINS[chain].sweepOutputToken.symbol);
  const shownOut = lastOut;
  const fmtOut = (raw: string | null) =>
    raw === null || !shownOut ? '—' : `${formatRawAmount(raw, shownOut.decimals, { maxFractionDigits: shownOut.decimals > 6 ? 6 : 2 })} ${shownOut.symbol}`;

  return (
    <div style={{ marginTop: 40 }}>
      <div className="pf-bags-head">
        <span className="section-label">In your wallet{all ? ` · ${formatDecimalStringUsd(grandTotal.toFixed(2))}` : ''}</span>
        <div className="sweep-receive" role="radiogroup" aria-label="Sell for">
          <span>Sell for</span>
          {(['STABLE', 'NATIVE'] as const).map((r) => (
            <button
              key={r}
              role="radio"
              aria-checked={receive === r}
              className={receive === r ? 'sweep-chain active' : 'sweep-chain'}
              disabled={busy}
              onClick={() => {
                setReceive(r);
                setSelected(new Set());
                setPhase({ kind: 'idle' });
              }}
            >
              {r === 'STABLE' ? 'Dollars' : 'ETH'}
            </button>
          ))}
        </div>
        <button className="btn btn-ghost pf-refresh" onClick={load} disabled={loading || busy}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} /> Refresh
        </button>
      </div>

      {unread.map((r) => (
        <p key={r.chain} style={{ color: '#E0847A', fontSize: 13 }}>
          Could not read your wallet on {BAG_CHAINS[r.chain].name}: {'error' in r ? r.error : ''}
        </p>
      ))}

      {loadError && (
        <p style={{ color: '#E0847A', fontSize: 13 }}>
          Could not read your wallet: {loadError}{' '}
          <button onClick={load} style={{ background: 'none', border: 'none', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>
            Retry
          </button>
        </p>
      )}

      {all === null && !loadError ? (
        <p style={{ color: 'var(--ink-soft)', fontSize: 13.5 }}>Reading your wallet…</p>
      ) : all && rows.length === 0 && readable.length > 0 ? (
        <div className="leaderboard-card positions-empty">No supported tokens in this wallet yet.</div>
      ) : rows.length > 0 ? (
        <div className="leaderboard-card">
          <table className="positions-table pf-table pf-wallet">
            <thead>
              <tr>
                <th>Token</th>
                <th>Balance</th>
                <th>Price</th>
                <th>Value</th>
                <th aria-label="Sell" />
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const key = rowKey(t);
                const otherNetwork = saleChain !== null && t.chain !== saleChain;
                return (
                  <tr key={key}>
                    <td className="pf-name">
                      <label className="pf-token">
                        {canSell(t) && (
                          <input
                            type="checkbox"
                            aria-label={`Select ${t.symbol} on ${BAG_CHAINS[t.chain].name}`}
                            title={otherNetwork ? `One sale works on one network: ${BAG_CHAINS[saleChain].name}` : undefined}
                            checked={selected.has(key)}
                            disabled={busy || otherNetwork || (!selected.has(key) && selected.size >= MAX_SWEEP_TOKENS)}
                            onChange={() => toggle(key)}
                          />
                        )}
                        {t.logoUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element -- registry logo URL
                          <img src={t.logoUrl} alt="" width={20} height={20} style={{ borderRadius: '50%' }} />
                        ) : null}
                        <span>
                          {t.symbol}
                          <span className="pf-sub">
                            {t.name} · {BAG_CHAINS[t.chain].name}
                          </span>
                        </span>
                      </label>
                    </td>
                    <td className="mono" data-label="Balance">{formatDecimalString(t.balance, { maxFractionDigits: 6 })}</td>
                    <td className="mono" data-label="Price">{t.priceUsd === null ? '—' : formatDecimalString(t.priceUsd, { maxFractionDigits: Number(t.priceUsd) < 1 ? 6 : 2, prefix: '$' })}</td>
                    <td className="mono" data-label="Value">{t.usdValue === null ? '—' : formatDecimalStringUsd(t.usdValue)}</td>
                    <td className="pf-toggle">
                      {canSell(t) && (
                        <button className="btn btn-ghost" disabled={busy} onClick={() => requestQuote([t])}>
                          Sell
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {saleChain && (
            <div className="pf-sellbar">
              <span>One transaction on {BAG_CHAINS[saleChain].name}</span>
              <button className="btn btn-primary" disabled={busy} onClick={() => requestQuote(selectedTokens)}>
                Sell selected ({selectedTokens.length}) · {formatDecimalStringUsd(selectedUsd.toFixed(2))} → {outSymbolOn(saleChain)}
              </button>
            </div>
          )}
        </div>
      ) : null}
      {readable.length > 0 && (
        <p className="pf-note">
          For network fees:{' '}
          {readable.map((h) => `${formatDecimalString(h.nativeBalance, { maxFractionDigits: 5 })} ${BAG_CHAINS[h.chain].nativeCurrency.symbol} on ${BAG_CHAINS[h.chain].name}`).join(' · ')}
        </p>
      )}

      {phase.kind !== 'idle' && (
        <div className="leaderboard-card" style={{ marginTop: 14, padding: 16 }} role="status">
          {phase.kind === 'quoting' && (
            <p style={{ margin: 0, fontSize: 13.5 }}>
              <Loader2 size={14} className="animate-spin" style={{ verticalAlign: '-2px' }} /> Finding the best route…
            </p>
          )}

          {(phase.kind === 'quoted' || phase.kind === 'executing') && (
            <>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>Sell {phase.quote.legs.length === 1 ? phase.quote.legs[0].symbol : `${phase.quote.legs.length} tokens`} in one transaction</div>
              <table className="positions-table" style={{ marginBottom: 10 }}>
                <tbody>
                  {phase.quote.legs.map((l) => (
                    <tr key={l.address}>
                      <td>{formatRawAmount(l.amountRaw, l.decimals, { maxFractionDigits: 6 })} {l.symbol}</td>
                      <td className="mono">≈ {fmtOut(l.expectedOutRaw)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div style={{ fontSize: 13, display: 'grid', gap: 4 }}>
                {(phase.quote.skipped?.length ?? 0) > 0 && (
                  <div role="status" style={{ color: 'var(--warning, #b7791f)' }}>
                    Not sold (no route right now, stays in your wallet): {phase.quote.skipped!.map((x) => x.symbol).join(', ')}
                  </div>
                )}
                <div>You receive ≈ <b>{fmtOut(phase.quote.expectedOutRaw)}</b></div>
                <div style={{ color: 'var(--ink-soft)' }}>Minimum (enforced on-chain per swap): {fmtOut(phase.quote.minOutRaw)}</div>
                {phase.quote.priceImpactBps !== null && (
                  <div style={{ color: 'var(--ink-soft)' }}>Price impact: {(phase.quote.priceImpactBps / 100).toFixed(2)}%</div>
                )}
                {phase.quote.approvals.length > 0 && (
                  <div style={{ color: 'var(--ink-soft)' }}>
                    {phase.quote.approvals.length} token approval{phase.quote.approvals.length === 1 ? '' : 's'} first, then one sale transaction. Wallets
                    that support batching (e.g. MetaMask) ask for a single confirmation; others (e.g. Rabby) ask for each approval, then the sale.
                  </div>
                )}
              </div>
              {phase.kind === 'quoted' ? (
                <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
                  <button className="btn btn-primary" onClick={() => confirm(phase.quote)}>
                    Confirm sale
                  </button>
                  <button className="btn btn-ghost" onClick={() => setPhase({ kind: 'idle' })}>
                    Cancel
                  </button>
                </div>
              ) : (
                <p style={{ margin: '12px 0 0', fontSize: 13.5 }}>
                  <Loader2 size={14} className="animate-spin" style={{ verticalAlign: '-2px' }} />{' '}
                  {phase.kind === 'executing' && phase.step === 'approving' && phase.approval
                    ? `Step ${phase.approval.index} of ${phase.approval.total + 1}: approve ${phase.approval.symbol ?? 'a token'} in your wallet (exact amount)…`
                    : PROGRESS_LABEL[phase.step]}
                </p>
              )}
            </>
          )}

          {phase.kind === 'impact' && (
            <>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>High price impact</div>
              <p style={{ margin: '0 0 8px', fontSize: 13 }}>{phase.notice.message}</p>
              {phase.notice.priceImpactBps !== null && phase.notice.priceImpactBps <= MAX_ACCEPTABLE_PRICE_IMPACT_BPS ? (
                <>
                  <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
                    <input type="checkbox" checked={acceptImpact} onChange={(e) => setAcceptImpact(e.target.checked)} />I accept a {(phase.notice.priceImpactBps / 100).toFixed(2)}% price impact
                  </label>
                  <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
                    <button className="btn btn-primary" disabled={!acceptImpact} onClick={() => requestQuote(pending, phase.notice.priceImpactBps ?? undefined)}>
                      Continue anyway
                    </button>
                    <button className="btn btn-ghost" onClick={() => setPhase({ kind: 'idle' })}>
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
                <p style={{ margin: 0, fontSize: 13, color: '#E0847A' }}>
                  Above {MAX_ACCEPTABLE_PRICE_IMPACT_BPS / 100}% — try a smaller selection.
                </p>
              )}
            </>
          )}

          {phase.kind === 'done' && (
            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--emerald)' }}>
              Sold. ≈ {fmtOut(phase.received)} sent to your wallet.{' '}
              <a href={explorerTx(quotedChain, phase.txHash)} target="_blank" rel="noreferrer">
                View transaction →
              </a>
            </p>
          )}

          {phase.kind === 'error' && (
            <p style={{ margin: 0, fontSize: 13.5, color: '#E0847A' }}>
              {phase.message}{' '}
              <button onClick={() => setPhase({ kind: 'idle' })} style={{ background: 'none', border: 'none', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>
                Dismiss
              </button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
