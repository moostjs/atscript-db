/** The read seals of a field: `@db.writeOnly` (HTTP reads) and `@db.encrypted`. */
export const SEALS = ["db.writeOnly", "db.encrypted"] as const;

/** Whether a field's own annotations seal it (see {@link SEALS}). */
export function isSealed(metadata: { has: (key: (typeof SEALS)[number]) => boolean }): boolean {
  return SEALS.some((seal) => metadata.has(seal));
}
