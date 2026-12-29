// Two bags named "Site test" that a browser test left in the testnet registry on 2026-12-29. A registry cannot delete
// a bag, so the lists skip them; their own pages still open. Other registries (a redeploy) are not affected.
const REGISTRY = "CA7GANC46P7YACWXKVK32JHUYR6V4HQ6Y2MDMLE7V6YOBAXG6F5P47M6";
const LEFTOVERS = [2, 3];

export const isHiddenBag = (id: number, registry: string): boolean => registry === REGISTRY && LEFTOVERS.includes(id);
