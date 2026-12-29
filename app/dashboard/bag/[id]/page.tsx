'use client';

import { mockBags, mockUserBags } from '@/lib/mock-data';
import { isDemoModeEnabled } from '@/lib/config/demo-mode';
import { useUserBags } from '@/lib/user-bags-store';
import { usePortfolio } from '@/lib/portfolio-store';
import { useActivity } from '@/lib/activity-store';
import { useBag } from '@/hooks/useBag';
import { bagReturns, returnsBasis, formatCompact, formatUsdCompact, formatDecimalStringUsd, formatRawAmount } from '@/lib/format';
import { Bag } from '@/types';
import { use, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  Users,
  GitFork,
  Share2,
  Copy,
  Check,
  ChevronDown,
  AlertTriangle,
  Pencil,
} from 'lucide-react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { PerformanceTimeline } from '@/components/bags/PerformanceTimeline';
import { DiversificationScore } from '@/components/bags/DiversificationScore';
import { RiskSummary } from '@/components/bags/RiskSummary';
import { FollowButton, useIsSelf } from '@/components/creator/FollowButton';
import { Reputation } from '@/components/creator/Reputation';
import { CreatorAvatar } from '@/components/creator/CreatorAvatar';
import { VersionTimeline } from '@/components/bags/VersionTimeline';
import { StrategyPassportView } from '@/components/bags/StrategyPassportView';
import { ExecutionHistory } from '@/components/bags/ExecutionHistory';
import { AaveZapCard } from '@/components/bags/AaveZapCard';
import { MyBagPosition } from '@/components/bags/MyBagPosition';
import { DeployBagPanel } from '@/components/bags/DeployBagPanel';
import { StrategyRegistryPanel } from '@/components/bags/StrategyRegistryPanel';
import { AutomationPanel, type AutomationState } from '@/components/bags/AutomationPanel';
import { RebalancePreviewCard } from '@/components/bags/RebalancePreviewCard';
import { EditStrategyPanel } from '@/components/bags/EditStrategyPanel';
import { ForkPanel } from '@/components/bags/ForkPanel';
import { StockQuote } from '@/components/bags/StockQuote';
import { MoreMenu } from '@/components/ui/MoreMenu';
import { useBagPosition } from '@/hooks/useBagPosition';
import { useStockQuotes } from '@/hooks/useStockQuotes';
import { visibleAssets } from '@/lib/visible-assets';
import { parseStellarBagId } from '@/lib/config/stellar';
import { allocationColor, allocationGradient } from '@/lib/allocation-colors';

function unroutableLabel(policy: string | undefined): { title: string; detail: string } {
  if (policy === 'HOLD_INPUT') {
    return {
      title: 'Hold as USDG',
      detail: "When an asset has no swap route, its share of a purchase is kept as USDG until it can be bought (up to 30% of the Bag).",
    };
  }
  if (policy === 'REFUND') {
    return {
      title: 'Refund that share',
      detail: 'When an asset has no swap route, the buyer only pays for the assets that can be bought (up to 30% of the Bag).',
    };
  }
  return { title: 'Pause buying', detail: 'When any asset has no swap route, the Bag cannot be bought until liquidity returns.' };
}

function rebalanceLabel(frequency: string): string {
  switch (frequency) {
    case 'MANUAL':
      return 'Manual';
    case 'DAILY':
      return 'Daily';
    case 'WEEKLY':
      return 'Weekly';
    case 'MONTHLY':
      return 'Monthly';
    case 'THRESHOLD_ONLY':
      return 'On drift';
    default:
      return frequency;
  }
}

// Loaded when Invest / Sell is opened, so the purchase and sale flows (viem) do not delay the page.
const PurchasePreviewModal = dynamic(() => import('@/components/app/PurchasePreviewModal').then((m) => m.PurchasePreviewModal), { ssr: false });
/** Second refetch after a trade: the wallet balance the RPC reports can lag the confirmed block. */
const TRADE_REFRESH_RETRY_MS = 6000;
const RedeemPreviewModal = dynamic(() => import('@/components/app/RedeemPreviewModal').then((m) => m.RedeemPreviewModal), { ssr: false });

const StellarBagPage = dynamic(() => import('@/components/stellar/StellarBagPage').then((m) => m.StellarBagPage), { ssr: false });

interface BagDetailPageProps {
  params: Promise<{ id: string }>;
}

// -----------------------------------------------------------------------------
// GET /api/bags/[id] is now the primary source. Mock/localStorage bags
// (demo fixtures + the old Create fallback path) are still resolved
// synchronously so their pages render instantly with no loading flash, but
// they're only ever used when the backend doesn't know about this id
// (never as an override of a real API response) — see the note on
// buildViewState below.
// -----------------------------------------------------------------------------

function buildViewState(
  id: string,
  localBag: Bag | undefined,
  api: ReturnType<typeof useBag>
): { bag: Bag | null; view: 'loading' | 'not_found' | 'error' } {
  if (api.bag) return { bag: api.bag, view: 'loading' }; // view unused when bag is set
  if (api.isNotFound || api.isError) {
    if (localBag) return { bag: localBag, view: 'loading' };
    return { bag: null, view: api.isNotFound ? 'not_found' : 'error' };
  }
  // still loading — render the local fixture instantly if we have one
  if (localBag) return { bag: localBag, view: 'loading' };
  return { bag: null, view: 'loading' };
}

export default function BagDetailPage({ params }: BagDetailPageProps) {
  const { id } = use(params);
  const stellarId = parseStellarBagId(id);
  return stellarId === null ? <EvmBagPage id={id} /> : <StellarBagPage id={stellarId} />;
}

function EvmBagPage({ id }: { id: string }) {
  const { userBags } = useUserBags();
  const { following, toggleFollow } = usePortfolio();
  const { addActivity } = useActivity();
  const api = useBag(id);
  // Bumped after a purchase or sale: refetches the Bag and the position now, and once more a few seconds later,
  // when the wallet balance read by the RPC has caught up with the new block.
  const [tradeRefresh, setTradeRefresh] = useState(0);
  const refreshAfterTrade = useCallback(() => {
    const bump = () => {
      void api.refresh();
      setTradeRefresh((n) => n + 1);
    };
    bump();
    setTimeout(bump, TRADE_REFRESH_RETRY_MS);
  }, [api]);
  // Demo fixtures only in demo mode: a real deployment never shows an invented Bag at any URL.
  const localBag =
    userBags.find((b) => b.id === id) ??
    (isDemoModeEnabled() ? (mockUserBags.find((b) => b.id === id) ?? mockBags.find((b) => b.id === id)) : undefined);
  const { bag, view } = buildViewState(id, localBag, api);

  const [activeTab, setActiveTab] = useState('performance');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Automatic buying works before the first purchase too: someone who holds nothing opens it from the Invest box.
  const [automation, setAutomation] = useState<AutomationState>({ canBuy: false, active: false });
  const [automationAsked, setAutomationAsked] = useState(false);
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [showInvest, setShowInvest] = useState(false);
  const [buyAmount, setBuyAmount] = useState('');
  // Only the launch buy right after a deploy starts by itself; an amount typed here is a prefill.
  const [launchBuy, setLaunchBuy] = useState(false);
  const [investInitialAmount, setInvestInitialAmount] = useState<string | undefined>(undefined);
  // The launch buy is paid in ETH (chosen in the Fork panel): the purchase opens with ETH selected.
  const [investPreferNative, setInvestPreferNative] = useState(false);
  const [showRedeem, setShowRedeem] = useState(false);
  // Fork opens the same editor as Edit strategy (ForkPanel); `?fork=1` (from a Bag card) opens it on arrival.
  const [showFork, setShowFork] = useState(false);
  useEffect(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('fork') === '1') setShowFork(true);
  }, []);
  // After the creator saves a new version, the page scrolls to their own position and its rebalance card,
  // which refetches against the new version (refreshAfterTrade bumps its refreshKey).
  // The version just saved by the creator (true when its number is unknown): the rebalance card starts on it.
  const [savedVersion, setSavedVersion] = useState<number | boolean>(false);
  // "Edit strategy" is a header button; the editor opens under the header.
  const [editOpen, setEditOpen] = useState(false);
  const editRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editOpen) editRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [editOpen]);
  const positionRef = useRef<HTMLDivElement>(null);
  const onVersionSaved = useCallback(
    (newVersion?: number) => {
      refreshAfterTrade();
      setSavedVersion(newVersion ?? true);
    },
    [refreshAfterTrade]
  );
  useEffect(() => {
    if (savedVersion) positionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [savedVersion]);
  // Refetched when the TVL changes after a purchase or redemption.
  const myPosition = useBagPosition(id, `${bag?.tvl}:${tradeRefresh}`);
  const isFollowing = bag ? following.includes(bag.id) : false;
  const isOwnBag = useIsSelf(bag?.creator.address);
  const isRobinhood = bag?.chains.includes('robinhood') ?? false;
  const stockQuotes = useStockQuotes(bag ? bag.composition.map((c) => c.symbol) : [], isRobinhood);

  if (!bag) {
    if (view === 'not_found') {
      return (
        <main className="min-h-screen bg-black pb-20 flex items-center justify-center">
          <div className="text-center max-w-md px-4">
            <AlertTriangle className="w-10 h-10 text-white/40 mx-auto mb-4" />
            <h1 className="text-2xl font-bold text-white mb-2">Bag not found</h1>
            <p className="text-white/60 mb-6">
              This bag doesn&apos;t exist, was archived, or you don&apos;t have permission to view it.
            </p>
            <Link href="/dashboard/explore" className="text-emerald-400 hover:text-emerald-300 font-medium">
              ← All bags
            </Link>
          </div>
        </main>
      );
    }
    if (view === 'error') {
      return (
        <main className="min-h-screen bg-black pb-20 flex items-center justify-center">
          <div className="text-center max-w-md px-4">
            <AlertTriangle className="w-10 h-10 text-red-400 mx-auto mb-4" />
            <h1 className="text-2xl font-bold text-white mb-2">Couldn&apos;t load this bag</h1>
            <p className="text-white/60 mb-6">{api.error ?? 'Something went wrong. Please try again.'}</p>
            <button
              onClick={api.refresh}
              className="px-5 py-2.5 rounded-lg bg-emerald-500 text-black font-semibold hover:bg-emerald-400 transition-all"
            >
              Retry
            </button>
          </div>
        </main>
      );
    }
    // loading — no local fixture and the API hasn't resolved yet
    return (
      <main className="min-h-screen bg-black pb-20 flex items-center justify-center">
        <p className="text-white/50">Loading bag…</p>
      </main>
    );
  }



  // Advanced: how it did, how it changed, whether it checks out, what was executed, its rules and raw data.
  const tabs: { id: string; label: string }[] = [
    { id: 'performance', label: 'Performance & risk' },
    { id: 'history', label: 'Versions' },
    { id: 'passport', label: 'Passport & verification' },
    { id: 'executions', label: 'Executions' },
    { id: 'rules', label: 'Rules' },
    { id: 'json', label: 'JSON' },
  ];
  const returns = bagReturns(bag);
  // The server checks creator, wallet, MUTABLE and deployment again; this only hides the button from others.
  const canEdit = bag.status === 'ACTIVE' && isOwnBag && bag.mutability === 'MUTABLE';
  const anyHeld = !!bag.holdings?.some((h) => BigInt(h.quantityRaw) > BigInt(0));
  const { allocation, breakdown, hidden: hiddenInBreakdown, heldOf } = visibleAssets(bag.composition, bag.holdings);
  // The list can leave out assets the donut shows, so a row takes its colour from the donut.
  const colorOf = (symbol: string, i: number) => {
    const at = allocation.findIndex((a) => a.symbol === symbol);
    return allocationColor(at < 0 ? i : at);
  };

  const copyToClipboard = () => {
    navigator.clipboard.writeText(JSON.stringify(bag, null, 2));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleShare = () => {
    navigator.clipboard.writeText(window.location.href);
    setLinkCopied(true);
    setTimeout(() => setLinkCopied(false), 2000);
  };

  const handleFollow = () => {
    const nowFollowing = toggleFollow(bag.id);
    addActivity(nowFollowing ? `Started following ${bag.name}` : `Unfollowed ${bag.name}`);
  };

  const showWork = myPosition.holds || automation.active || automationAsked;

  return (
    <>
    <main className="min-h-screen bg-black pb-20">
      <div className="mx-auto max-w-7xl px-4 pt-8">
        <Link href="/dashboard/explore" className="text-sm text-white/60 hover:text-white transition-colors mb-6 inline-flex">
          ← All bags
        </Link>

        {/* Header: who and what first, then the actions. */}
        <div className="flex items-start justify-between gap-4 mb-6">
          <div className="flex items-start gap-4 min-w-0">
            <div className="bag-hero-icon" aria-hidden="true">{bag.name.slice(0, 1).toUpperCase()}</div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-3xl md:text-4xl font-bold text-white">{bag.name}</h1>
                {/* A first version says nothing to a newcomer; an edited Bag shows which one this is. */}
                {(bag.version ?? 1) > 1 && <span className="bag-version-badge" data-testid="bag-version">v{bag.version}</span>}
                {bag.status === 'DRAFT' && <span className="bag-draft-badge">Draft · not deployed</span>}
              </div>
              <p className="mt-2 text-white/60">
                by{' '}
                <Link href={`/dashboard/creator/${encodeURIComponent(bag.creator.address)}`} className="text-white hover:text-emerald-400">
                  {bag.creator.name}
                </Link>
                {bag.description && <span className="text-white/50"> · {bag.description}</span>}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {bag.chains.map((chain) => (
                  <span key={chain} className="bag-tag">{chain}</span>
                ))}
              </div>
              <RiskSummary composition={bag.composition} />
            </div>
          </div>

          <div className="flex items-center gap-2">
            {canEdit && (
              <button onClick={() => setEditOpen(true)} data-testid="bag-edit-strategy" aria-label="Edit strategy" className="btn btn-ghost">
                <Pencil size={15} /> <span className="hidden sm:inline">Edit strategy</span>
              </button>
            )}
            <MoreMenu
              items={[
                ...(isOwnBag ? [] : [{ label: isFollowing ? 'Unfollow' : 'Follow', icon: Users, onSelect: handleFollow }]),
                { label: 'Fork: make your own version', icon: GitFork, onSelect: () => setShowFork(true), testId: 'fork-open' },
                { label: 'Copy link', icon: Share2, onSelect: handleShare },
                // Someone who holds the Bag has Sell next to their position; this one is for a wallet that is not signed in yet.
                ...(myPosition.holds ? [] : [{ label: 'Sell', icon: ArrowDownLeft, onSelect: () => setShowRedeem(true) }]),
              ]}
            />
            {linkCopied && <span role="status" className="text-sm text-white/60">Link copied</span>}
          </div>
        </div>

        {/* GET /api/bags/[id] already 404s a DRAFT/ARCHIVED bag for anyone but its creator (see that
            route's header comment) — reaching this render with status DRAFT means we ARE the owner,
            so no separate wallet-address comparison is needed (bag.creator.address is a display stub
            here, not necessarily the wallet — see bag-mapper.ts's default CreatorProfile). */}
        {bag.status === 'DRAFT' && (
          <div className="mb-6">
            <DeployBagPanel
              bagId={bag.id}
              bagName={bag.name}
              chain={bag.chains[0] ?? "robinhood"}
              onDeployed={(launchBuyAmount, launchPayment) => {
                void api.refresh();
                if (launchBuyAmount) {
                  setInvestInitialAmount(launchBuyAmount);
                  setLaunchBuy(true);
                  setInvestPreferNative(launchPayment === 'native');
                  setShowInvest(true);
                }
              }}
            />
          </div>
        )}

        {showFork && (
          <div className="mb-6">
            <ForkPanel bag={bag} onClose={() => setShowFork(false)} />
          </div>
        )}

        {canEdit && (
          <div ref={editRef} className="mb-6" style={{ scrollMarginTop: 90 }}>
            <EditStrategyPanel bag={bag} onSaved={onVersionSaved} open={editOpen} onOpenChange={setEditOpen} hideTrigger />
          </div>
        )}

        <div className="bag-layout">
          {/* First on a phone, beside the content on a computer: how it did, what it is worth, and one button. */}
          <aside className="bag-buy" data-testid="bag-stats">
            <div className="bag-buy-returns">
              {(
                [
                  ['7 days', returns.d7],
                  ['30 days', returns.d30],
                  ['This year', returns.ytd],
                ] as const
              ).map(([label, pct]) => (
                <div key={label}>
                  <p className="k">{label}</p>
                  {pct === null ? (
                    // Live Bag whose recorded history does not reach back this far yet.
                    <p className="v text-white/40" title="Not enough recorded history yet">—</p>
                  ) : (
                    <p className={`v ${pct >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                      {pct > 0 ? '+' : ''}
                      {pct.toFixed(1)}%
                    </p>
                  )}
                </div>
              ))}
            </div>
            <p className="bag-buy-basis">{returnsBasis(bag)}</p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setInvestInitialAmount(buyAmount.trim() || undefined);
                setShowInvest(true);
              }}
            >
              <label className="amount-box">
                <span className="k">You invest</span>
                <span className="amount-row">
                  <span aria-hidden="true">$</span>
                  <input inputMode="decimal" value={buyAmount} onChange={(e) => setBuyAmount(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="0" aria-label="Amount to invest in dollars" />
                </span>
              </label>
              <button type="submit" className="btn btn-primary bag-buy-cta">Invest</button>
            </form>
            <p className="bag-buy-note">You see the full cost before you confirm. The assets go to your own wallet.</p>
            {automation.canBuy && !showWork && (
              <button type="button" className="pf-link" onClick={() => setAutomationAsked(true)}>
                Or buy a little at a time, automatically
              </button>
            )}
            <p className="bag-buy-facts">
              ${formatUsdCompact(bag.tvl)} invested
              {bag.holders !== undefined && <> · {formatCompact(bag.holders)} {bag.holders === 1 ? 'holder' : 'holders'}</>} · {formatCompact(bag.followers)} {bag.followers === 1 ? 'follower' : 'followers'} · {bag.forks} {bag.forks === 1 ? 'fork' : 'forks'}
            </p>
          </aside>

          <div className="bag-main">
            <div ref={positionRef} className="space-y-6" style={{ scrollMarginTop: 90 }}>
              {savedVersion && (
                <div role="status" data-testid="version-saved-rebalance" className="rounded-xl border p-4 text-sm" style={{ borderColor: 'var(--gold, #D9B98B)', background: 'rgba(217,185,139,0.08)' }}>
                  <p className="text-white/80">
                    New version saved on chain. If you hold this Bag and it now differs from the new weights, your rebalance starts below:
                    your wallet asks you to confirm it. Nothing is sent without your signature.
                  </p>
                </div>
              )}
              <MyBagPosition state={myPosition} onSell={() => setShowRedeem(true)} />
            </div>

            <div className="rounded-xl border border-white/10 bg-white/5 p-6">
              <h2 className="text-lg font-bold text-white mb-4">What&apos;s inside</h2>
              <div className="bag-inside">
                <div className="bag-donut" style={{ background: allocationGradient(allocation) }} aria-hidden="true">
                  <div className="bag-donut-hole">
                    <span className="text-2xl font-bold text-white">{allocation.length}</span>
                    <span className="text-xs text-white/50">assets</span>
                  </div>
                </div>
                  <div className="flex-1 min-w-0 space-y-2" aria-label="Target weights">
                    {breakdown.map((pos, i) => {
                      const held = heldOf(pos.symbol);
                      const hasQuantity = !!held && BigInt(held.quantityRaw) > BigInt(0);
                      return (
                        <div
                          key={pos.symbol}
                          className="flex justify-between items-start gap-4 text-white/70 py-2 border-b border-white/10 last:border-0"
                        >
                          <span className="flex items-center gap-3">
                            <span className="bag-swatch" style={{ background: colorOf(pos.symbol, i) }} aria-hidden="true" />
                            <span className="font-semibold text-white">{pos.symbol}</span>
                            <span>{pos.weight}%</span>
                          </span>
                          {hasQuantity ? (
                            <span className="text-right">
                              {/* What the Bag's whole holding of this asset is worth — rows add up to the TVL. */}
                              <span className="block font-semibold text-white">{held.value !== null ? formatDecimalStringUsd(held.value) : '—'}</span>
                              <span className="block text-xs text-white/50">
                                {formatRawAmount(held.quantityRaw, held.decimals, { maxFractionDigits: 6 })} {pos.symbol}
                                {held.price !== null && <> · {formatDecimalStringUsd(held.price)} per token</>}
                              </span>
                            </span>
                          ) : anyHeld ? (
                            // The Bag holds other assets but none of this one (e.g. all of it was sold): a value
                            // column must not suddenly show a per-token price, so say $0.00 and label the quote.
                            <span className="text-right">
                              <span className="block font-semibold text-white">$0.00</span>
                              <span className="block text-xs text-white/50">
                                Not held
                                {isRobinhood && stockQuotes.quotes[pos.symbol.toUpperCase()] && (
                                  <> · {pos.symbol} per token: <StockQuote quote={stockQuotes.quotes[pos.symbol.toUpperCase()]} /></>
                                )}
                              </span>
                            </span>
                          ) : isRobinhood && stockQuotes.quotes[pos.symbol.toUpperCase()] ? (
                            // Nothing held yet: only the per-token market price is meaningful.
                            <StockQuote quote={stockQuotes.quotes[pos.symbol.toUpperCase()]} />
                          ) : (
                            <span className="text-xs text-white/40">Not held yet</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
              </div>
                  {hiddenInBreakdown > 0 && (
                    <p className="mt-3 text-xs text-white/40" data-testid="breakdown-hidden">
                      {hiddenInBreakdown === 1 ? '1 target asset is' : `${hiddenInBreakdown} target assets are`} not held right now and
                      hidden here; a rebalance buys {hiddenInBreakdown === 1 ? 'it' : 'them'} back.
                    </p>
                  )}
                  <p className="mt-3 text-xs text-white/40">
                    {anyHeld
                      ? 'Value = what this Bag holds of each asset × its current price — the same prices as the total beside it. "Per token" is the price of one token.'
                      : isRobinhood && Object.keys(stockQuotes.quotes).length > 0
                        ? 'Nothing bought into this Bag yet. Prices shown are per token (bid / ask from Robinhood, refreshed every 15 s).'
                        : 'Nothing bought into this Bag yet.'}
                  </p>
            </div>

            {/* What the money can do after the purchase. Someone who holds nothing sees it only when they ask for
                automatic buying or already have a plan running, which must stay reachable to be stopped. */}
            <div role="region" aria-label="Put your money to work" className="bag-work" hidden={!showWork} data-testid="put-to-work">
              <div className="bag-section-head">
                <h2>Put your money to work</h2>
                <p>Optional. Everything here can be stopped or withdrawn by you.</p>
              </div>
              {myPosition.holds && bag.status === 'ACTIVE' && (
                <RebalancePreviewCard
                  bagId={bag.id}
                  refreshKey={tradeRefresh}
                  onRebalanced={refreshAfterTrade}
                  autoRunVersion={typeof savedVersion === 'number' ? savedVersion : undefined}
                />
              )}
              {myPosition.holds && <AaveZapCard bagId={bag.id} chain={bag.chains[0]} refreshKey={tradeRefresh} onMoved={refreshAfterTrade} />}
              {bag.status === 'ACTIVE' && <AutomationPanel bagId={bag.id} refreshKey={tradeRefresh} onState={setAutomation} />}
            </div>

              <div className="grid lg:grid-cols-2 gap-6">
                <div className="min-w-0 rounded-xl border border-white/10 bg-white/5 p-6">
                  <h3 className="text-lg font-bold text-white mb-3">About this bag</h3>
                  <p className="text-white/70 leading-relaxed">{bag.thesis || 'The creator has not written a thesis yet.'}</p>
                </div>

                {/* Creator */}
                <div className="min-w-0 rounded-xl border border-white/10 bg-white/5 p-6">
                  <h3 className="text-lg font-bold text-white mb-4">Creator</h3>
                  <div className="flex items-center gap-4">
                    <Link href={`/dashboard/creator/${encodeURIComponent(bag.creator.address)}`} className="flex items-center gap-4 flex-1 min-w-0 group">
                      <CreatorAvatar avatarUrl={bag.creator.avatarUrl} fallback={bag.creator.avatar} size={44} />
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-white group-hover:text-emerald-400 transition-colors">{bag.creator.name}</p>
                        <p className="text-sm text-white/60 truncate">{bag.creator.address}</p>
                        <div className="mt-1">
                          <Reputation score={bag.creator.creatorScore} />
                        </div>
                      </div>
                    </Link>
                    <FollowButton creatorId={bag.creator.address} creatorName={bag.creator.name} />
                  </div>
                </div>
              </div>

              {bag.updateLog.length > 0 && (
                <div>
                  <h3 className="text-lg font-bold text-white mb-4">Update log</h3>
                  <div className="space-y-3">
                    {bag.updateLog.map((log, idx) => (
                      <div key={idx} className="p-4 rounded-xl border border-white/10 bg-white/5">
                        <div className="flex justify-between items-start mb-1">
                          <p className="font-semibold text-white">{log.change}</p>
                          <p className="text-xs text-white/60">{log.date}</p>
                        </div>
                        <p className="text-sm text-white/60">{log.reason}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
          </div>
        </div>

        <details className="bag-advanced" onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
          <summary>
            <span>
              Advanced
              <small>Performance chart, versions, verification, transactions, rules and raw data</small>
            </span>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          {/* Loaded when opened, so these panels do not delay the page. */}
          {advancedOpen && (
            <>
        <div className="border-b border-white/10 mb-8">
          <div className="flex overflow-x-auto gap-8 -mb-px" role="tablist">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                role="tab"
                aria-selected={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`px-1 py-4 font-medium whitespace-nowrap transition-colors border-b-2 ${
                  activeTab === tab.id ? 'text-emerald-400 border-emerald-400' : 'text-white/60 border-transparent hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab Content */}
        <div className="mb-12">
          {activeTab === 'performance' && (
            <div className="space-y-8">
              <PerformanceTimeline bag={bag} />
              <DiversificationScore composition={bag.composition} />
            </div>
          )}

          {activeTab === 'history' && <VersionTimeline bagId={bag.id} />}

          {activeTab === 'passport' && (
            <div className="space-y-8">
              {/* Remounted per version, so a newly saved version is offered for registration right away. */}
              {bag.status === 'ACTIVE' && <StrategyRegistryPanel key={bag.version ?? 0} bagId={bag.id} />}
              <StrategyPassportView bagId={bag.id} />
            </div>
          )}

          {activeTab === 'executions' && <ExecutionHistory bagId={bag.id} />}

          {activeTab === 'rules' && (
            <div className="grid md:grid-cols-3 gap-6">
              <div className="rounded-xl border border-white/10 bg-white/5 p-6">
                <p className="text-sm font-medium text-white/50 uppercase tracking-wider">
                  Rebalance
                </p>
                <p className="text-2xl font-bold text-white mt-2">{rebalanceLabel(bag.rules.rebalanceFrequency)}</p>
                {bag.rules.rebalanceFrequency !== 'MANUAL' && (
                  <p className="text-xs text-white/50 mt-2">Target schedule. To follow it without signing each time, turn on automatic rebalancing.</p>
                )}
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-6">
                <p className="text-sm font-medium text-white/50 uppercase tracking-wider">
                  Slippage
                </p>
                <p className="text-2xl font-bold text-white mt-2">{bag.rules.slippage}%</p>
                <p className="text-xs text-white/50 mt-2">Max slippage allowed on each purchase.</p>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-6">
                <p className="text-sm font-medium text-white/50 uppercase tracking-wider">
                  Min Investment
                </p>
                <p className="text-2xl font-bold text-white mt-2">
                  {bag.rules.minInvestment > 0 ? `$${bag.rules.minInvestment}` : 'None'}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-6 md:col-span-3">
                <p className="text-sm font-medium text-white/50 uppercase tracking-wider">
                  If an asset can&apos;t be bought
                </p>
                <p className="text-2xl font-bold text-white mt-2">{unroutableLabel(bag.rules.unroutablePolicy).title}</p>
                <p className="text-xs text-white/50 mt-2">{unroutableLabel(bag.rules.unroutablePolicy).detail}</p>
              </div>
            </div>
          )}

          {activeTab === 'json' && (
            <div className="space-y-4">
              <button
                onClick={copyToClipboard}
                className="flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-500/20 text-emerald-300 font-medium border border-emerald-500/30 transition-all hover:bg-emerald-500/30"
              >
                <Copy className="w-4 h-4" />
                {copied ? 'Copied!' : 'Copy to Clipboard'}
              </button>
              <pre className="bg-black border border-white/10 rounded-xl p-6 overflow-auto max-h-96 text-xs text-white/70 font-mono">
                {JSON.stringify(bag, null, 2)}
              </pre>
            </div>
          )}
        </div>
            </>
          )}
        </details>
      </div>
    </main>

    {showInvest && (
      <PurchasePreviewModal
        bagId={bag.id}
        bagName={bag.name}
        initialAmount={investInitialAmount}
        preferNativeInput={investPreferNative}
        autoStart={launchBuy}
        // Holdings (and so TVL) change once the purchase is accounted for.
        onCompleted={refreshAfterTrade}
        onClose={() => {
          setShowInvest(false);
          setInvestInitialAmount(undefined);
          setLaunchBuy(false);
          setInvestPreferNative(false);
        }}
      />
    )}
    {showRedeem && (
      <RedeemPreviewModal
        bagId={bag.id}
        bagName={bag.name}
        // Holdings, the position and the wallet balance all change once the sale is booked.
        onCompleted={refreshAfterTrade}
        onClose={() => setShowRedeem(false)}
      />
    )}
    </>
  );
}
