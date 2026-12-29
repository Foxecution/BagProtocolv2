// Signed terms cross HTTP and jsonb with their bigints exact: { "$big": "123" }.
export const toBigJson = (value: unknown): string => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? { $big: v.toString() } : v));
export const fromBigJson = <T>(value: string | object): T =>
  JSON.parse(typeof value === 'string' ? value : JSON.stringify(value), (_k, v) =>
    v && typeof v === 'object' && Object.keys(v).length === 1 && typeof v.$big === 'string' && /^-?\d{1,80}$/.test(v.$big) ? BigInt(v.$big) : v,
  ) as T;
