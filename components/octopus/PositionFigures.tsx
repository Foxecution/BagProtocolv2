export interface PositionFiguresProps {
  /** Ready to show, with their unit. */
  putIn: string;
  takenOut: string;
  /** Null: could not be priced right now. Shown as "—", never as zero. */
  worthNow: string | null;
  profit: { text: string; negative: boolean } | null;
}

/** What someone has in a strategy, the same on every network. */
export function PositionFigures({ putIn, takenOut, worthNow, profit }: PositionFiguresProps) {
  return (
    <dl className="swap3-kv">
      <div>
        <dt>Put in</dt>
        <dd>{putIn}</dd>
      </div>
      <div>
        <dt>Taken out</dt>
        <dd>{takenOut}</dd>
      </div>
      <div>
        <dt>Worth now</dt>
        <dd>{worthNow ?? '—'}</dd>
      </div>
      <div>
        <dt>Profit / loss</dt>
        <dd className={profit ? (profit.negative ? 'pf-down' : 'pf-up') : undefined}>{profit?.text ?? '—'}</dd>
      </div>
    </dl>
  );
}
