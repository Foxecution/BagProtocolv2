import Header from "@/components/layout/Header";
import Footer from "@/components/layout/Footer";
import Hero from "@/components/landing/Hero";
import Features from "@/components/landing/Features";
import HowItWorks from "@/components/landing/HowItWorks";
import Networks from "@/components/landing/Networks";
import Control from "@/components/landing/Control";
import FeaturedBagsSection from "@/components/landing/FeaturedBagsSection";
import CreatorFi from "@/components/landing/CreatorFi";
import Architecture from "@/components/landing/Architecture";
import Spec from "@/components/landing/Spec";
import Roadmap from "@/components/landing/Roadmap";
import CTA from "@/components/landing/CTA";
import ScrollReveal from "@/components/animations/ScrollReveal";

// -----------------------------------------------------------------------------
// The home page, one question per section: what is BAG (Hero), what can I do
// (Features), how (HowItWorks), where does it really work (Networks), who controls
// my money (Control), what can I buy (Featured), can I earn as a creator
// (CreatorFi), what is it built on (Architecture, Spec), what is done (Roadmap).
// Claims per network live in lib/landing/feature-status.ts only.
// -----------------------------------------------------------------------------

export default function LandingPage() {
  return (
    <>
      <ScrollReveal />
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Header />
      <main id="main">
        <Hero />
        <Features />
        <HowItWorks />
        <Networks />
        <Control />
        <FeaturedBagsSection />
        <CreatorFi />
        <div id="protocol">
          <Architecture />
          <Spec />
        </div>
        <Roadmap />
        <CTA />
      </main>
      <Footer />
    </>
  );
}
