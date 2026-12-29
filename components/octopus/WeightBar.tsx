import { allocationColor } from '@/lib/allocation-colors';

/** How a strategy divides the money: one bar and its legend. */
export function WeightBar({ parts }: { parts: { label: string; weightBps: number }[] }) {
  return (
    <>
      <div className="oct-bar" aria-hidden="true">
        {parts.map((p, i) => (
          <span key={i} style={{ flex: p.weightBps, background: allocationColor(i) }} />
        ))}
      </div>
      <div className="bcv-chips">
        {parts.map((p, i) => (
          <span key={i} className="bcv-chip mono">
            <span className="bcv-dot" style={{ background: allocationColor(i) }} />
            {p.label} {p.weightBps / 100}%
          </span>
        ))}
      </div>
    </>
  );
}
