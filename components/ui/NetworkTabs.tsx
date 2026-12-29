import { networkName, type AppNetwork } from '@/lib/config/networks';

/** One button per network; the same control on every screen that works on one network at a time. */
export function NetworkTabs({ networks, value, onChange }: { networks: readonly AppNetwork[]; value: AppNetwork; onChange: (network: AppNetwork) => void }) {
  return (
    <div className="chip-row" role="group" aria-label="Network">
      {networks.map((id) => (
        <button key={id} type="button" className={id === value ? 'chip active' : 'chip'} aria-pressed={id === value} onClick={() => onChange(id)}>
          {networkName(id)}
        </button>
      ))}
    </div>
  );
}
