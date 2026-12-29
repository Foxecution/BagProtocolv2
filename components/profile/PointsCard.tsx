'use client';

import { useEffect, useState } from 'react';
import { useCurrentUserId } from '@/hooks/useCurrentUserId';
import type { UserPoints } from '@/lib/server/points';

/** The user's BAG Points. Renders nothing while the program is off (the API answers 404) or the user is signed out. */
export function PointsCard() {
  const { isAuthenticated } = useCurrentUserId();
  const [points, setPoints] = useState<UserPoints | null>(null);

  useEffect(() => {
    if (!isAuthenticated) {
      setPoints(null);
      return;
    }
    let current = true;
    fetch('/api/points')
      .then((res) => (res.ok ? res.json() : null))
      .then((p: UserPoints | null) => current && setPoints(p))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [isAuthenticated]);

  if (!points) return null;
  return (
    <div className="profile-section" style={{ marginTop: 24 }}>
      <h3>BAG Points</h3>
      <div className="account-stats-grid" style={{ marginBottom: 14 }}>
        {[
          ['Total', points.total],
          ['From holding Bags', points.holding],
          ['From creator earnings', points.creator],
        ].map(([label, value]) => (
          <div className="account-stat" key={label}>
            <span className="sl">{label}</span>
            <span className="sv">{value.toLocaleString('en-US')}</span>
          </div>
        ))}
      </div>
      <p style={{ color: 'var(--ink-soft)', fontSize: 12.5 }}>
        Points grow with the money you keep in Bags and the time you keep it there, and with fees your Bags earn. They have
        no monetary value, cannot be exchanged, and are not a promise of any reward.
      </p>
    </div>
  );
}
