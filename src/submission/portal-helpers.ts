import { detectLocationType, NON_TRADITIONAL_LOCATION_TYPES } from '../geo/nyc-geocoder.js';

/** Detect if address is non-traditional (intersection, bridge, park, landmark) */
export function isNonTraditionalAddress(address: string): boolean {
  return NON_TRADITIONAL_LOCATION_TYPES.has(detectLocationType(address));
}
