import Image from "next/image";
import Link from "next/link";
import ArrowIcon from "@/components/ui/ArrowIcon";

export default function CTA() {
  return (
    <section className="wrap" id="start">
      <div className="cta" data-reveal>
        <Image className="cta-mark" src="/hero/glass-mark.png" alt="" width={120} height={120} />
        <div className="cta-inner">
          <h2>Try all of it with test money.</h2>
          <p>Connect a wallet on a test network, get free test tokens and buy your first basket.</p>
          <div className="cta-actions">
            <Link className="btn btn-primary btn-lg" href="/dashboard">
              Launch App
              <ArrowIcon />
            </Link>
            <Link className="btn btn-ghost btn-lg" href="/dashboard/explore">
              Explore baskets
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
