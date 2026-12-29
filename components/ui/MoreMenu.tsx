'use client';

import { useCallback, useRef, useState } from 'react';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';
import { useDismiss } from '@/hooks/use-dismiss';

export interface MoreMenuItem {
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
  testId?: string;
}

/** A "⋯" button with the actions that are not the main one. Closes after a choice, on Escape and on a press outside. */
export function MoreMenu({ items, label = 'More actions' }: { items: MoreMenuItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, rootRef);

  return (
    <div className="wallet-menu" ref={rootRef}>
      <button type="button" className="btn btn-ghost more-menu-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={18} />
      </button>
      {open && (
        <div className="wallet-menu-panel more-menu-panel" role="menu">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className="wallet-menu-item"
              data-testid={item.testId}
              onClick={() => {
                close();
                item.onSelect();
              }}
            >
              <item.icon size={14} /> {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
