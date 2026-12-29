'use client';

interface HeroProps {
  isConnected: boolean;
}

export function Hero({ isConnected }: HeroProps) {
  if (isConnected) {
    return null; // Dashboard takes over
  }

  return (
    <div className="app-intro">
      <span className="eyebrow">
        <span className="dot" />
        FOUR TEST NETWORKS
      </span>
      <h1>Put your money to work</h1>
      <p className="lead">
        Connect a wallet to swap, buy a whole basket, buy automatically or earn interest. Test money only.
      </p>
    </div>
  );
}
