/** FNV-1a over UTF-16 units / code points, as a 32-bit signed integer — fast and stable, not cryptographic. */
export function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.codePointAt(i)!;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash;
}
