'use client';

import { nameOf, type QuoteResult, type RouteOption } from '@/lib/bridge-router';
import { showAsset, showCost, showSeconds } from '@/lib/bridge-router/assets';

const via = (o: RouteOption) => o.legs.map((l) => l.bridge).join(', then ');

/** The ways the router found, best first, and why the others are not offered. */
export function RouteList({ result, selectedId, onSelect, disabled }: { result: QuoteResult; selectedId: string | null; onSelect: (id: string) => void; disabled?: boolean }) {
  return (
    <>
      <div role="radiogroup" aria-label="Routes" className="route-list">
        {result.options.map((o, i) => {
          const last = o.legs[o.legs.length - 1];
          return (
            <button key={o.id} type="button" role="radio" aria-checked={o.id === selectedId} className="route-option" disabled={disabled} onClick={() => onSelect(o.id)}>
              <span className="route-top">
                <b>{showAsset(last.to, o.received.asset, o.received.amountRaw)}</b>
                {i === 0 && <span className="route-best">Best</span>}
              </span>
              <span className="route-sub">
                {via(o)}
                {o.legs.length > 1 ? `, stops on ${nameOf(o.legs[0].to)}` : ''}
              </span>
              <span className="route-sub">
                Costs {showCost(o.costBps)} · {showSeconds(o.seconds)} · {o.signatures} confirmations
              </span>
            </button>
          );
        })}
      </div>
      {result.unavailable.length > 0 && (
        <details className="route-why">
          <summary>Why not other bridges ({result.unavailable.length})</summary>
          <ul>
            {result.unavailable.map((u, i) => (
              <li key={i}>
                <b>{u.bridge}</b>: {u.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
