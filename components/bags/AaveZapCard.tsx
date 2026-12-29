'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { PiggyBank } from 'lucide-react';
import { useWallet } from '@/lib/wallet-context';
import { aaveMarket } from '@/lib/lending/aave-markets';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { executeWalletSweep, type SweepProgress, type SweepTransactionPlan } from '@/lib/blockchain/wallet-sweep-client';
import { formatDecimalStringUsd, formatRawAmount } from '@/lib/format';

// One-tap Aave for a Bag: deposit every asset that has an open pool in one transaction, withdraw them all in one, and
// see the Bag's profit or loss with the yield included. Hidden where Aave has no market or the server has it off.

interface AssetView {
  address: string;
  symbol: string;
  decimals: number;
  status: 'OPEN' | 'NO_MARKET' | 'FROZEN' | 'PAUSED' | 'CAP_REACHED';
  apyPercent: number | null;
  worthwhile: boolean;
  depositableRaw: string;
  depositedRaw: string;
  earnedRaw: string | null;
  withdrawableRaw: string;
  depositedUsd: string | null;
  earnedUsd: string | null;
}
interface PositionView {
  bagId: string;
  strategyExposure: string | null;
  costBasis: string | null;
  realizedPnl: string | null;
}
type Prepared = SweepTransactionPlan & { legs: { symbol: string }[] };

const STATUS_TEXT: Record<AssetView['status'], string> = {
  OPEN: '',
  NO_MARKET: 'No Aave pool, stays in your wallet',
  FROZEN: 'Aave takes no new deposits',
  PAUSED: 'Paused by Aave',
  CAP_REACHED: 'Aave pool is full',
};
const STEP_TEXT: Record<SweepProgress, string> = {
  approving: 'Approve each token in your wallet…',
  batching: 'Confirm once in your wallet…',
  simulating: 'Checking the transaction…',
  signing: 'Confirm in your wallet…',
  confirming: 'Waiting for the transaction…',
};
const CONFIRM_ATTEMPTS = 10;
const CONFIRM_POLL_MS = 3000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const positive = (raw: string) => BigInt(raw) > BigInt(0);
const signedUsd = (v: number) => `${v >= 0 ? '+' : '-'}${formatDecimalStringUsd(Math.abs(v).toFixed(2))}`;
const apyText = (apy: number | null) => (apy === null ? '—' : apy > 0 && apy < 0.01 ? '<0.01%' : `${apy.toFixed(2)}%`);
/** Yield is often far below a cent at first; say so instead of showing $0.00. */
const yieldUsd = (v: number) => (v > 0 && v < 0.01 ? '<$0.01' : formatDecimalStringUsd(v.toFixed(2)));

async function call<T>(url: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `Request failed (${res.status}).`), { status: res.status });
  return { status: res.status, data: data as T };
}

/** Sent but not yet recorded transactions, kept so that closing the tab does not lose the yield's starting point. */
const pendingKey = (bagId: string, wallet: string) => `bag:aave-pending:${wallet.toLowerCase()}:${bagId}`;
function readPending(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
function writePending(key: string, hashes: string[]) {
  try {
    if (hashes.length) localStorage.setItem(key, JSON.stringify(hashes));
    else localStorage.removeItem(key);
  } catch {
    // Private mode: the deposit is still safe on chain, only its yield may show as unknown.
  }
}

export function AaveZapCard({ bagId, chain, refreshKey, onMoved }: { bagId: string; chain: string | undefined; refreshKey?: unknown; onMoved?: () => void }) {
  const { authUser } = useWallet();
  const wallet = authUser?.walletAddress;
  const supported = !!chain && aaveMarket(chain) !== null;
  const base = `/api/bags/${encodeURIComponent(bagId)}/aave`;
  const [assets, setAssets] = useState<AssetView[] | null>(null);
  const [position, setPosition] = useState<PositionView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const loadId = useRef(0);

  /** Records a transaction, waiting for it to be mined. True once nothing more is owed for it. */
  const record = useCallback(
    async (txHash: string, attempts: number): Promise<boolean> => {
      for (let i = 0; i < attempts; i++) {
        if (i > 0) await sleep(CONFIRM_POLL_MS);
        try {
          if ((await call(`${base}/confirm`, { txHash })).status === 200) return true;
        } catch (err) {
          if ((err as { status?: number }).status === 422) return true; // failed on chain or not ours: nothing to record
        }
      }
      return false;
    },
    [base]
  );

  const load = useCallback(async () => {
    if (!wallet || !supported) return;
    const mine = ++loadId.current;
    const key = pendingKey(bagId, wallet);
    for (const hash of readPending(key)) {
      if (await record(hash, 1)) writePending(key, readPending(key).filter((h) => h !== hash));
    }
    try {
      const [{ data }, positions] = await Promise.all([
        call<{ assets: AssetView[] }>(base),
        call<{ positions: PositionView[] }>('/api/portfolio/positions').catch(() => null),
      ]);
      if (mine !== loadId.current) return;
      setAssets(data.assets);
      setPosition(positions?.data.positions.find((p) => p.bagId === bagId) ?? null);
      setLoadError(null);
    } catch (err) {
      if (mine !== loadId.current) return;
      const status = (err as { status?: number }).status;
      if (status === 503 || status === 404) setAssets([]); // switched off here
      else setLoadError((err as Error).message);
    }
  }, [wallet, supported, bagId, base, record]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (!wallet || !supported) return null;
  if (loadError && assets === null) {
    return (
      <div className="rounded-xl border border-white/10 bg-white/5 p-6 text-sm text-white/60">
        Aave deposits could not be loaded: {loadError}{' '}
        <button className="underline" onClick={() => void load()}>
          Retry
        </button>
      </div>
    );
  }
  if (!assets || assets.length === 0) return null;

  const isPicked = (a: AssetView) => picked[a.address] ?? a.worthwhile;
  const depositing = assets.filter((a) => positive(a.depositableRaw) && isPicked(a));
  const withdrawing = assets.filter((a) => positive(a.withdrawableRaw));
  const inAave = assets.filter((a) => positive(a.depositedRaw));
  const everUsed = assets.filter((a) => positive(a.depositedRaw) || a.earnedRaw === null || positive(a.earnedRaw));
  const best = Math.max(0, ...assets.filter((a) => a.status === 'OPEN').map((a) => a.apyPercent ?? 0));

  const sumUsd = (list: (string | null)[]) => (list.some((v) => v === null) ? null : list.reduce<number>((s, v) => s + Number(v), 0));
  const earned = sumUsd(everUsed.map((a) => a.earnedUsd));
  const cost = position?.costBasis != null ? Number(position.costBasis) : null;
  const priceGain = position?.strategyExposure != null && cost !== null ? Number(position.strategyExposure) - cost : null;
  const total = priceGain !== null && earned !== null ? priceGain + earned : null;
  const ratio = total !== null && cost ? (total / cost) * 100 : null;

  const move = async (action: 'DEPOSIT' | 'WITHDRAW') => {
    setMessage(null);
    setStep('Preparing the transaction…');
    const key = pendingKey(bagId, wallet);
    try {
      const { data: plan } = await call<Prepared>(base, { action, assets: (action === 'DEPOSIT' ? depositing : withdrawing).map((a) => a.address) });
      const hash = await executeWalletSweep(wallet, plan, (s) => setStep(STEP_TEXT[s]), {
        what: action === 'DEPOSIT' ? 'deposit' : 'withdrawal',
        onApproval: (i, n) => setStep(`Approval ${i} of ${n} in your wallet, then one deposit…`),
        onSubmitted: (h) => writePending(key, [...new Set([...readPending(key), h])]),
      });
      setStep('Updating your position…');
      const recorded = await record(hash, CONFIRM_ATTEMPTS);
      if (recorded) writePending(key, readPending(key).filter((h) => h !== hash));
      const names = plan.legs.map((l) => l.symbol).join(', ');
      setMessage({
        ok: true,
        text: `${action === 'DEPOSIT' ? `Deposited to Aave: ${names}.` : `Back in your wallet: ${names}.`}${recorded ? '' : ' Your yield updates the next time you open this page.'}`,
      });
      await load();
      onMoved?.();
    } catch (err) {
      const { message: text, rejected } = describeWalletError(err);
      setMessage({ ok: false, text: rejected ? 'You rejected the request in your wallet. Nothing moved.' : (text ?? (err as Error).message) });
    } finally {
      setStep(null);
    }
  };

  const busy = step !== null;
  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-6" data-testid="aave-zap">
      <h3 className="text-lg font-bold text-white mb-1 flex items-center gap-2">
        <PiggyBank size={18} /> Earn on Aave
      </h3>
      <p className="text-sm text-white/60 mb-4">
        Lend this Bag&apos;s assets on Aave{best > 0 ? `, currently up to ${apyText(best)} a year` : ''}. They stay yours and you can withdraw them in one tap.
      </p>

      {everUsed.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4" data-testid="aave-pnl">
          <Stat label="In Aave" value={(() => { const v = sumUsd(inAave.map((a) => a.depositedUsd)); return v === null ? '—' : formatDecimalStringUsd(v.toFixed(2)); })()} />
          <Stat label="Yield earned" value={earned === null ? '—' : yieldUsd(earned)} tone={earned ? 'up' : undefined} />
          <Stat label="Price gain" value={priceGain === null ? '—' : signedUsd(priceGain)} tone={priceGain === null ? undefined : priceGain >= 0 ? 'up' : 'down'} />
          <Stat
            label="Total P&L"
            value={total === null ? '—' : `${signedUsd(total)}${ratio === null ? '' : ` (${ratio >= 0 ? '+' : ''}${ratio.toFixed(2)}%)`}`}
            tone={total === null ? undefined : total >= 0 ? 'up' : 'down'}
          />
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wide text-white/50">
              <th className="py-2 pr-3">Asset</th>
              <th className="py-2 pr-3">Yearly yield</th>
              <th className="py-2 pr-3">In wallet</th>
              <th className="py-2 pr-3">In Aave</th>
              <th className="py-2">Earned</th>
            </tr>
          </thead>
          <tbody>
            {assets.map((a) => {
              const amount = (raw: string) => formatRawAmount(raw, a.decimals, { maxFractionDigits: 6 });
              return (
                <tr key={a.address} className="border-t border-white/10 text-white/80">
                  <td className="py-2 pr-3">
                    {positive(a.depositableRaw) ? (
                      <label className="flex items-center gap-2 font-medium text-white">
                        <input type="checkbox" checked={isPicked(a)} disabled={busy} onChange={(e) => setPicked((p) => ({ ...p, [a.address]: e.target.checked }))} />
                        {a.symbol}
                      </label>
                    ) : (
                      <span className="font-medium text-white">{a.symbol}</span>
                    )}
                  </td>
                  {a.status === 'OPEN' || positive(a.depositedRaw) ? (
                    <>
                      <td className="py-2 pr-3">{a.status === 'OPEN' ? apyText(a.apyPercent) : STATUS_TEXT[a.status]}</td>
                      <td className="py-2 pr-3">{amount(a.depositableRaw)}</td>
                      <td className="py-2 pr-3">{amount(a.depositedRaw)}</td>
                      <td className="py-2">{a.earnedRaw === null ? 'Unknown' : amount(a.earnedRaw)}</td>
                    </>
                  ) : (
                    <td className="py-2 text-white/50" colSpan={4}>
                      {STATUS_TEXT[a.status]}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        {assets.some((a) => positive(a.depositableRaw)) && (
          <button
            onClick={() => void move('DEPOSIT')}
            disabled={busy || depositing.length === 0}
            className="px-5 py-3 rounded-xl bg-emerald-500 text-black font-semibold transition-all hover:bg-emerald-400 disabled:opacity-50"
          >
            {depositing.length === 0 ? 'Pick an asset to deposit' : `Deposit ${depositing.map((a) => a.symbol).join(', ')}`}
          </button>
        )}
        {withdrawing.length > 0 && (
          <button
            onClick={() => void move('WITHDRAW')}
            disabled={busy}
            className="px-5 py-3 rounded-xl bg-white/10 text-white font-semibold border border-white/20 transition-all hover:bg-white/20 disabled:opacity-50"
          >
            Withdraw all
          </button>
        )}
        {step && (
          <span role="status" className="text-sm text-white/60">
            {step}
          </span>
        )}
      </div>
      {message && (
        <p role={message.ok ? 'status' : 'alert'} className={`mt-3 text-sm ${message.ok ? 'text-emerald-400' : 'text-red-400'}`}>
          {message.text}
        </p>
      )}
      {inAave.some((a) => BigInt(a.withdrawableRaw) < BigInt(a.depositedRaw)) && (
        <p className="mt-3 text-xs text-amber-300">Aave is short of cash in one of these pools right now, so only part can be withdrawn. The rest opens up as borrowers repay.</p>
      )}
      <p className="mt-3 text-xs text-white/40">
        Yields change all the time, and lending on Aave carries its own smart contract and liquidity risk. Assets that pay almost nothing are not selected.
        {inAave.length > 0 && ' Withdraw before you sell or rebalance.'}
      </p>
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
