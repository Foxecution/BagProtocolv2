import type { Metadata } from "next";
// Fonts are bundled from npm (@fontsource-variable), not fetched from Google
// Fonts at build time: that fetch broke a production build when Google's
// response changed shape. The CSS variables are defined in globals.css.
import "@fontsource-variable/jost";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./globals.css";
import { THEME_BOOT_SCRIPT } from "@/components/ui/ThemeToggle";
import { DENSITY_BOOT_SCRIPT } from "@/components/ui/DensityControl";

const TITLE = "BAG Protocol: put your onchain money to work, from one app";
const DESCRIPTION =
  "Swap, buy whole baskets, pay from another network, buy automatically and earn interest, from your own wallet. On the test networks of Robinhood Chain, Base, Arbitrum and Stellar.";

// The share image is app/opengraph-image.png. It needs the site's own address: APP_ORIGIN.
export const metadata: Metadata = {
  ...(process.env.APP_ORIGIN ? { metadataBase: new URL(process.env.APP_ORIGIN) } : {}),
  title: TITLE,
  description: DESCRIPTION,
  openGraph: { title: TITLE, description: DESCRIPTION, siteName: "BAG Protocol", type: "website" },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION },
  icons: { icon: "/logo.png", apple: "/logo.png" },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    // suppressHydrationWarning: the boot script may set data-theme / data-density before React hydrates.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT + DENSITY_BOOT_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
