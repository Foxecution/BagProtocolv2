'use client';

import { useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Check } from 'lucide-react';

export interface CreateStep {
  title: string;
  body: ReactNode;
  /** What this step still needs, in a few words; null when it is complete. */
  missing: string | null;
}

/**
 * Create, one question at a time. Every step stays mounted, so nothing typed is lost, and the bag so far stays in sight
 * (`aside`). The last step holds its own button. `locked`: publishing has begun and the earlier answers are final.
 */
export function CreateSteps({ steps, aside, locked = false }: { steps: CreateStep[]; aside: ReactNode; locked?: boolean }) {
  const [chosen, setCurrent] = useState(0);
  const current = locked ? steps.length - 1 : chosen;
  const top = useRef<HTMLOListElement>(null);
  const go = (i: number) => {
    setCurrent(i);
    top.current?.scrollIntoView?.({ block: 'nearest' }); // a long step leaves the next one's start off screen
  };
  // A step opens once the ones before it are complete.
  const firstMissing = steps.findIndex((s) => s.missing !== null);
  const reach = firstMissing < 0 ? steps.length - 1 : firstMissing;
  const { missing } = steps[current];
  return (
    <>
      <ol ref={top} className="create-steps" aria-label="Steps">
        {steps.map((s, i) => {
          const done = s.missing === null && i < current;
          return (
            <li key={s.title}>
              <button type="button" aria-current={i === current ? 'step' : undefined} disabled={locked || (i > reach && i > current)} onClick={() => go(i)}>
                <span className="n">{done ? <Check size={14} aria-label="Done" /> : i + 1}</span>
                <span className="t">{s.title}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="create-wizard">
        <div className="create3-card create3-card-hot">
          {steps.map((s, i) => (
            <div key={s.title} role="region" aria-label={s.title} className="create-step" hidden={i !== current}>
              <h2>{s.title}</h2>
              {s.body}
            </div>
          ))}
          {!locked && (
            <div className="create-nav">
              {current > 0 && (
                <button type="button" className="btn btn-ghost" onClick={() => go(current - 1)}>
                  <ArrowLeft size={15} /> Back
                </button>
              )}
              {current < steps.length - 1 && (
                <button type="button" className="btn btn-primary" disabled={missing !== null} onClick={() => go(current + 1)}>
                  {missing ?? 'Next'} {missing === null && <ArrowRight size={15} />}
                </button>
              )}
            </div>
          )}
        </div>
        <aside className="create3-card" aria-label="Your Bag">
          {aside}
        </aside>
      </div>
    </>
  );
}
