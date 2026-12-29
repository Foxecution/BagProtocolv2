'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Plan, Position } from '@bagprotocol/stellar';
import { explainStellarError } from './client';
import { autopilot, isRunning } from './plans';

export interface PlanRow {
  plan: Plan;
  position: Position | null;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** An owner's automatic plans, newest first: those running and those that ended lately. Null while loading. */
export function useStellarPlans(owner: string | null | undefined) {
  const [state, setState] = useState<{ rows: PlanRow[] | null; error: string | null }>({ rows: null, error: null });
  const run = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++run.current;
    if (!owner) return setState({ rows: null, error: null });
    try {
      const plans = await autopilot.plansOf(owner);
      const rows = await Promise.all(
        plans.map(async (plan) => ({
          plan,
          position: plan.kind === 'rebalance' && isRunning(plan, nowSeconds()) ? await autopilot.position(plan.id).catch(() => null) : null,
        }))
      );
      if (mine === run.current) setState({ rows: rows.sort((a, b) => b.plan.id - a.plan.id), error: null });
    } catch (error) {
      if (mine === run.current) setState((s) => ({ rows: s.rows, error: explainStellarError(error) }));
    }
  }, [owner]);

  useEffect(() => {
    setState({ rows: null, error: null }); // another account's plans must not stay on screen
    void refresh();
  }, [refresh]);

  return { ...state, refresh };
}
