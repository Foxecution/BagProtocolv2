import { ArrowLeftRight, BadgeCheck, CircleUser, Plus, TrendingUp, Trophy, Wallet, type LucideIcon } from 'lucide-react';

// -----------------------------------------------------------------------------
// The app's pages. APP_NAV is what everyone needs: the top bar on a computer,
// the bar at the bottom of the screen on a phone. PROFILE_NAV is the rest, in
// the profile menu (WalletMenu.tsx). Only pages that exist are listed.
// -----------------------------------------------------------------------------

export interface AppNavLink {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Other path prefixes that belong to this entry (a Bag page and Octopus sit under Invest). */
  also?: string[];
}

export const APP_NAV: AppNavLink[] = [
  { href: '/dashboard/explore', label: 'Invest', icon: TrendingUp, also: ['/dashboard/bag/', '/dashboard/creator/', '/dashboard/octopus'] },
  { href: '/dashboard/portfolio', label: 'Portfolio', icon: Wallet },
  { href: '/dashboard/swap', label: 'Swap', icon: ArrowLeftRight },
  { href: '/dashboard/create', label: 'Create', icon: Plus },
];

export const PROFILE_NAV: AppNavLink[] = [
  { href: '/dashboard/profile', label: 'Profile', icon: CircleUser },
  { href: '/dashboard/leaderboard', label: 'Leaderboard', icon: Trophy },
  { href: '/dashboard/proof', label: 'Proof', icon: BadgeCheck },
];

export function isActiveLink(link: AppNavLink, pathname: string | null): boolean {
  if (!pathname) return false;
  if (pathname === link.href || pathname.startsWith(`${link.href}/`)) return true;
  return (link.also ?? []).some((prefix) => pathname.startsWith(prefix));
}
