/**
 * BAG Points: a usage score with no monetary value. OFF unless `BAG_POINTS_ENABLED=true`: the API answers 404 and the
 * profile shows nothing. Rules and their reasons: docs/POINTS.md.
 */
export function isPointsEnabled(): boolean {
  return process.env.BAG_POINTS_ENABLED === 'true';
}

/** Per 1 USD of cost basis held through BAG for one day. */
export const HOLDING_POINTS_PER_USD_DAY = 1;
/** Per 1 USD of performance fee or fork royalty that reached the creator's wallet. */
export const CREATOR_POINTS_PER_USD = 100;
