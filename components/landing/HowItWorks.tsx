// What happens between "I want this" and "I have it".

const STEPS = [
  { k: 'Choose', body: 'Pick a basket, a swap or a plan, and enter an amount in the token you already hold.' },
  { k: 'Check the quote', body: 'BAG searches the pools for the best route and shows the least you will receive.' },
  { k: 'Sign', body: 'Your wallet signs. All swaps go through together in one transaction, or none do.' },
  { k: 'Follow it', body: 'BAG reads the result from the network and shows what you hold and what it earned or lost.' },
];

export default function HowItWorks() {
  return (
    <section className="wrap" id="how-it-works">
      <div className="section-head" data-reveal>
        <h2>You decide. BAG does the legwork.</h2>
      </div>
      <ol className="steps5 lp-steps" data-reveal>
        {STEPS.map((s, i) => (
          <li key={s.k}>
            <span className="s5-n mono">{i + 1}</span>
            <h3>{s.k}</h3>
            <p>{s.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
