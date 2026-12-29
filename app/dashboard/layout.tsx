import { AppHeader } from '@/components/app/AppHeader';
import { WalletProvider } from '@/lib/wallet-context';
import { StellarWalletProvider } from '@/lib/stellar/wallet-context';
import './dashboard.css';

export default function AppLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <WalletProvider>
      {/* The app's screen density (components/ui/DensityControl.tsx) scales everything inside this box. */}
      <StellarWalletProvider>
        <div className="app-density">
          <AppHeader />
          {children}
        </div>
      </StellarWalletProvider>
    </WalletProvider>
  );
}
