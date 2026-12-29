export const NAV_LINKS = [
  { href: "#features", label: "Features" },
  { href: "#how-it-works", label: "How it works" },
  { href: "#networks", label: "Networks" },
  { href: "#creators", label: "Creators" },
  { href: "#protocol", label: "Developers" },
  { href: "#roadmap", label: "Status" },
] as const;

// Public project links shown in the footer. Left empty on purpose: set them to
// the real URLs; an empty entry is not rendered (never a guessed handle).
export const SOCIAL_LINKS: { label: string; href: string }[] = [
  { label: "Docs", href: "https://foxecution.github.io/BagProtocolv2/docs/" },
  { label: "GitHub", href: "https://github.com/Foxecution/BagProtocolv2" },
  { label: "X", href: "" },
];

// Internal dashboard entry point (the "Launch App" / "Launch Protocol" CTA).
export const APP_URL = "/dashboard";

export interface NetworkOption {
  id: string;
  label: string;
  color: string;
  glyph: string;
}

// Deployment targets selectable when publishing a Bag.
export const NETWORKS: NetworkOption[] = [
  { id: "base", label: "Base Sepolia", color: "#0052FF", glyph: "🔵" },
  { id: "arbitrum", label: "Arbitrum Sepolia", color: "#28A0F0", glyph: "🔷" },
  { id: "robinhood", label: "Robinhood Testnet", color: "#00C805", glyph: "🪶" },
  { id: "stellar", label: "Stellar Testnet", color: "#F2C94C", glyph: "✦" },
];
