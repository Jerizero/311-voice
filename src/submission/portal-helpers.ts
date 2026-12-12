/** Detect if address is non-traditional (intersection, bridge, landmark) */
export function isNonTraditionalAddress(address: string): boolean {
  const intersection = [/\band\b/i, /\bat\b.*\bat\b/i, /corner of/i, /intersection/i];
  const place = [/bridge/i, /park\b/i, /plaza/i, /square/i, /circle/i];
  // A leading house number ("100 Park Ave", "37-12 90th St") means place words are just street names.
  const houseNumbered = /^\s*\d+(-\d+)?\s/.test(address);
  return intersection.some(p => p.test(address)) || (!houseNumbered && place.some(p => p.test(address)));
}
