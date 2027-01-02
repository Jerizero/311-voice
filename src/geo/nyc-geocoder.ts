/**
 * NYC Geocoder Skill Interface
 *
 * This module provides geocoding services specifically for NYC locations,
 * translating natural language descriptions into coordinates and formatted
 * addresses that NYC 311's system can accept.
 *
 * Geocoding strategy:
 * 1. Local NYC landmarks lookup table
 * 2. NYC GeoSearch API (https://geosearch.planninglabs.nyc/) for addresses, intersections, and autocomplete
 * 3. Pattern-based matching fallback when offline or when GeoSearch returns no match
 */

import { fetchJson, isRecord } from '../utils/http.js';
import { logger } from '../utils/logger.js';

export interface NYCLocation {
  /** Original natural language input */
  originalInput: string;

  /** Formatted address that NYC 311 might accept */
  formattedAddress?: string;

  /** Latitude coordinate */
  latitude?: number;

  /** Longitude coordinate */
  longitude?: number;

  /** NYC borough */
  borough?: 'Manhattan' | 'Brooklyn' | 'Queens' | 'Bronx' | 'Staten Island';

  /** Whether this is a standard street address */
  isStandardAddress: boolean;

  /** Type of location */
  locationType: 'street_address' | 'intersection' | 'bridge' | 'park' | 'landmark' | 'unknown';

  /** Confidence score 0-1 */
  confidence: number;

  /** Cross streets if applicable */
  crossStreets?: {
    street1: string;
    street2: string;
  };

  /** Nearby standard address that could be used as a fallback */
  nearbyAddress?: string;

  /** Additional context about the location */
  context?: string;
}

export interface GeocoderResult {
  success: boolean;
  location?: NYCLocation;
  alternatives?: NYCLocation[];
  error?: string;
  /** True when the result came from local pattern matching rather than verified coordinates. */
  isFallback?: boolean;
}

/** Check whether a location carries finite verified latitude/longitude coordinates. */
export function hasVerifiedCoordinates(loc?: NYCLocation | null): boolean {
  return typeof loc?.latitude === 'number' && Number.isFinite(loc.latitude)
    && typeof loc?.longitude === 'number' && Number.isFinite(loc.longitude);
}

/** Location types that represent non-traditional addresses requiring manual map pinning. */
export const NON_TRADITIONAL_LOCATION_TYPES: ReadonlySet<NYCLocation['locationType']> = new Set([
  'intersection',
  'bridge',
  'park',
  'landmark',
]);

const INTERSECTION_RE = /\band\b|\s&\s|\bat\b.*\bat\b|\bintersection\b|\bcorner of\b/i;
const HOUSE_NUMBER_PREFIX_RE = /^\d+(?:-\d+)?\s+(\S.*)$/;
const HAS_LETTER_RE = /[a-z]/i;
const TRAILING_LOCALES: ReadonlySet<string> = new Set([
  'manhattan',
  'brooklyn',
  'queens',
  'bronx',
  'the bronx',
  'staten island',
  'new york city',
  'new york',
  'nyc',
  'ny',
]);
const LEADING_PREP_RE = /^(?:(?:at|in|on|near|by)\s+)?(?:the\s+)?/i;

const CROSS_STREET_PATTERNS: ReadonlyArray<{
  connector: RegExp;
  leadingPrefix: RegExp;
}> = [
  { connector: /\s+(?:and|&)\s+/i, leadingPrefix: /^corner of(?:\s+|$)/i },
  { connector: /\s+(?:at|@)\s+/i, leadingPrefix: /^at(?:\s+|$)/i },
];

/**
 * Normalizes a location string for linear-time pattern classification by trimming
 * and collapsing repeated whitespace runs to a single space without truncating.
 */
function normalizeLocationForParsing(input: string): string {
  return input.trim().replace(/\s+/g, ' ');
}

function isHouseNumberedStreet(normalized: string): boolean {
  const match = HOUSE_NUMBER_PREFIX_RE.exec(normalized);
  return match !== null && HAS_LETTER_RE.test(match[1]);
}

/**
 * Detects the type of location from natural language input.
 * Priority: intersections first, then numbered street addresses (including Queens
 * hyphenated numbers, multi-word names, directional prefixes, and place-word streets),
 * then non-traditional places (bridges, parks, landmarks).
 */
export function detectLocationType(input: string): NYCLocation['locationType'] {
  const normalized = normalizeLocationForParsing(input);

  if (INTERSECTION_RE.test(normalized)) return 'intersection';
  if (isHouseNumberedStreet(normalized)) return 'street_address';
  if (/bridge/i.test(normalized)) return 'bridge';
  if (/park\b/i.test(normalized)) return 'park';
  if (/plaza|square|circle|monument|statue|terminal|station/i.test(normalized)) return 'landmark';

  return 'unknown';
}

/**
 * Extracts cross streets from intersection descriptions using linear delimiter scans.
 */
export function extractCrossStreets(input: string): { street1: string; street2: string } | null {
  const normalized = normalizeLocationForParsing(input);
  if (!normalized) return null;

  // Pattern: "X and Y", "X & Y", "corner of X and Y", "X at Y", "X @ Y", "at X at Y"
  for (const { connector, leadingPrefix } of CROSS_STREET_PATTERNS) {
    const match = connector.exec(normalized);
    if (!match) continue;

    const rawStreet1 = normalized.slice(0, match.index);
    const rawStreet2 = normalized.slice(match.index + match[0].length);

    const street1 = rawStreet1.replace(leadingPrefix, '').trim();
    const commaIdx = rawStreet2.indexOf(',');
    const street2 = (commaIdx === -1 ? rawStreet2 : rawStreet2.slice(0, commaIdx)).trim();

    if (street1 && street2) {
      return { street1, street2 };
    }
  }

  return null;
}

/**
 * Known NYC landmarks and their approximate coordinates
 * Organized by category for easier maintenance
 */
const NYC_LANDMARKS: Record<string, { lat: number; lng: number; address: string; borough: NYCLocation['borough'] }> = {
  // === BRIDGES (Pedestrian & Vehicle) ===
  'aqueduct pedestrian bridge': {
    lat: 40.8225,
    lng: -73.9580,
    address: '135th Street and Riverside Drive',
    borough: 'Manhattan',
  },
  'high bridge': {
    lat: 40.8420,
    lng: -73.9295,
    address: 'High Bridge, Washington Heights',
    borough: 'Manhattan',
  },
  'brooklyn bridge': {
    lat: 40.7061,
    lng: -73.9969,
    address: 'Brooklyn Bridge',
    borough: 'Manhattan',
  },
  'manhattan bridge': {
    lat: 40.7075,
    lng: -73.9903,
    address: 'Manhattan Bridge',
    borough: 'Manhattan',
  },
  'williamsburg bridge': {
    lat: 40.7134,
    lng: -73.9724,
    address: 'Williamsburg Bridge',
    borough: 'Manhattan',
  },
  'queensboro bridge': {
    lat: 40.7570,
    lng: -73.9545,
    address: '59th Street Bridge',
    borough: 'Manhattan',
  },
  '59th street bridge': {
    lat: 40.7570,
    lng: -73.9545,
    address: '59th Street Bridge',
    borough: 'Manhattan',
  },
  'george washington bridge': {
    lat: 40.8517,
    lng: -73.9527,
    address: '178th Street and Fort Washington Avenue',
    borough: 'Manhattan',
  },
  'triborough bridge': {
    lat: 40.7805,
    lng: -73.9219,
    address: 'Triborough Bridge',
    borough: 'Manhattan',
  },
  'rfk bridge': {
    lat: 40.7805,
    lng: -73.9219,
    address: 'RFK Bridge (Triborough)',
    borough: 'Manhattan',
  },

  // === PARKS & GREEN SPACES ===
  'central park': {
    lat: 40.7829,
    lng: -73.9654,
    address: 'Central Park',
    borough: 'Manhattan',
  },
  'riverside park': {
    lat: 40.8010,
    lng: -73.9712,
    address: 'Riverside Park',
    borough: 'Manhattan',
  },
  'prospect park': {
    lat: 40.6602,
    lng: -73.9690,
    address: 'Prospect Park',
    borough: 'Brooklyn',
  },
  'flushing meadows': {
    lat: 40.7400,
    lng: -73.8408,
    address: 'Flushing Meadows Corona Park',
    borough: 'Queens',
  },
  'battery park': {
    lat: 40.7033,
    lng: -74.0170,
    address: 'Battery Park',
    borough: 'Manhattan',
  },
  'washington square park': {
    lat: 40.7308,
    lng: -73.9973,
    address: 'Washington Square Park',
    borough: 'Manhattan',
  },
  'tompkins square park': {
    lat: 40.7265,
    lng: -73.9817,
    address: 'Tompkins Square Park',
    borough: 'Manhattan',
  },
  'union square': {
    lat: 40.7359,
    lng: -73.9911,
    address: 'Union Square',
    borough: 'Manhattan',
  },
  'madison square park': {
    lat: 40.7420,
    lng: -73.9876,
    address: 'Madison Square Park',
    borough: 'Manhattan',
  },
  'bryant park': {
    lat: 40.7536,
    lng: -73.9832,
    address: 'Bryant Park',
    borough: 'Manhattan',
  },
  'high line': {
    lat: 40.7480,
    lng: -74.0048,
    address: 'Gansevoort Street and Washington Street',
    borough: 'Manhattan',
  },
  'hudson river park': {
    lat: 40.7340,
    lng: -74.0110,
    address: 'Hudson River Park',
    borough: 'Manhattan',
  },
  'east river park': {
    lat: 40.7145,
    lng: -73.9750,
    address: 'East River Park',
    borough: 'Manhattan',
  },
  'carl schurz park': {
    lat: 40.7760,
    lng: -73.9430,
    address: 'Carl Schurz Park',
    borough: 'Manhattan',
  },
  'fort tryon park': {
    lat: 40.8625,
    lng: -73.9318,
    address: 'Fort Tryon Park',
    borough: 'Manhattan',
  },
  'inwood hill park': {
    lat: 40.8720,
    lng: -73.9250,
    address: 'Inwood Hill Park',
    borough: 'Manhattan',
  },
  'van cortlandt park': {
    lat: 40.8970,
    lng: -73.8865,
    address: 'Van Cortlandt Park',
    borough: 'Bronx',
  },
  'pelham bay park': {
    lat: 40.8677,
    lng: -73.8053,
    address: 'Pelham Bay Park',
    borough: 'Bronx',
  },
  'coney island': {
    lat: 40.5749,
    lng: -73.9857,
    address: 'Coney Island',
    borough: 'Brooklyn',
  },
  'astoria park': {
    lat: 40.7785,
    lng: -73.9230,
    address: 'Astoria Park',
    borough: 'Queens',
  },

  // === PLAZAS & SQUARES ===
  'times square': {
    lat: 40.7580,
    lng: -73.9855,
    address: '42nd Street and Broadway',
    borough: 'Manhattan',
  },
  'herald square': {
    lat: 40.7484,
    lng: -73.9878,
    address: '34th Street and Broadway',
    borough: 'Manhattan',
  },
  'columbus circle': {
    lat: 40.7681,
    lng: -73.9819,
    address: 'Columbus Circle',
    borough: 'Manhattan',
  },
  'lincoln center': {
    lat: 40.7725,
    lng: -73.9835,
    address: 'Lincoln Center Plaza',
    borough: 'Manhattan',
  },
  'grand army plaza': {
    lat: 40.6740,
    lng: -73.9708,
    address: 'Grand Army Plaza',
    borough: 'Brooklyn',
  },
  'fulton plaza': {
    lat: 40.7092,
    lng: -74.0080,
    address: 'Fulton Street',
    borough: 'Manhattan',
  },
  'foley square': {
    lat: 40.7142,
    lng: -74.0018,
    address: 'Foley Square',
    borough: 'Manhattan',
  },

  // === TRANSIT HUBS ===
  'penn station': {
    lat: 40.7506,
    lng: -73.9935,
    address: '33rd Street and 7th Avenue',
    borough: 'Manhattan',
  },
  'grand central': {
    lat: 40.7527,
    lng: -73.9772,
    address: '42nd Street and Park Avenue',
    borough: 'Manhattan',
  },
  'port authority': {
    lat: 40.7569,
    lng: -73.9903,
    address: '42nd Street and 8th Avenue',
    borough: 'Manhattan',
  },
  'atlantic terminal': {
    lat: 40.6844,
    lng: -73.9788,
    address: 'Atlantic Avenue and Flatbush Avenue',
    borough: 'Brooklyn',
  },
  'fulton center': {
    lat: 40.7102,
    lng: -74.0072,
    address: 'Fulton Street',
    borough: 'Manhattan',
  },

  // === FAMOUS BUILDINGS & LANDMARKS ===
  'empire state building': {
    lat: 40.7484,
    lng: -73.9857,
    address: '350 5th Avenue',
    borough: 'Manhattan',
  },
  'rockefeller center': {
    lat: 40.7587,
    lng: -73.9787,
    address: '45 Rockefeller Plaza',
    borough: 'Manhattan',
  },
  'world trade center': {
    lat: 40.7127,
    lng: -74.0134,
    address: 'World Trade Center',
    borough: 'Manhattan',
  },
  'one world trade': {
    lat: 40.7127,
    lng: -74.0134,
    address: 'One World Trade Center',
    borough: 'Manhattan',
  },
  'freedom tower': {
    lat: 40.7127,
    lng: -74.0134,
    address: 'One World Trade Center',
    borough: 'Manhattan',
  },
  'statue of liberty': {
    lat: 40.6892,
    lng: -74.0445,
    address: 'Liberty Island',
    borough: 'Manhattan',
  },
  'city hall': {
    lat: 40.7128,
    lng: -74.0060,
    address: 'City Hall Park',
    borough: 'Manhattan',
  },
  'flatiron building': {
    lat: 40.7411,
    lng: -73.9897,
    address: '175 5th Avenue',
    borough: 'Manhattan',
  },
  'chrysler building': {
    lat: 40.7516,
    lng: -73.9755,
    address: '405 Lexington Avenue',
    borough: 'Manhattan',
  },
  'united nations': {
    lat: 40.7489,
    lng: -73.9680,
    address: '405 East 42nd Street',
    borough: 'Manhattan',
  },

  // === MUSEUMS & CULTURAL ===
  'met museum': {
    lat: 40.7794,
    lng: -73.9632,
    address: '1000 5th Avenue',
    borough: 'Manhattan',
  },
  'metropolitan museum': {
    lat: 40.7794,
    lng: -73.9632,
    address: '1000 5th Avenue',
    borough: 'Manhattan',
  },
  'natural history museum': {
    lat: 40.7813,
    lng: -73.9740,
    address: 'Central Park West and 79th Street',
    borough: 'Manhattan',
  },
  'moma': {
    lat: 40.7614,
    lng: -73.9776,
    address: '11 West 53rd Street',
    borough: 'Manhattan',
  },
  'guggenheim': {
    lat: 40.7830,
    lng: -73.9590,
    address: '1071 5th Avenue',
    borough: 'Manhattan',
  },
  'whitney museum': {
    lat: 40.7396,
    lng: -74.0089,
    address: '99 Gansevoort Street',
    borough: 'Manhattan',
  },
  'brooklyn museum': {
    lat: 40.6712,
    lng: -73.9636,
    address: '200 Eastern Parkway',
    borough: 'Brooklyn',
  },

  // === STADIUMS & ARENAS ===
  'yankee stadium': {
    lat: 40.8296,
    lng: -73.9262,
    address: '1 East 161st Street',
    borough: 'Bronx',
  },
  'citi field': {
    lat: 40.7571,
    lng: -73.8458,
    address: '41 Seaver Way',
    borough: 'Queens',
  },
  'madison square garden': {
    lat: 40.7505,
    lng: -73.9934,
    address: '4 Pennsylvania Plaza',
    borough: 'Manhattan',
  },
  'barclays center': {
    lat: 40.6826,
    lng: -73.9754,
    address: '620 Atlantic Avenue',
    borough: 'Brooklyn',
  },

  // === NEIGHBORHOODS (centers) ===
  'chinatown': {
    lat: 40.7158,
    lng: -73.9970,
    address: 'Canal Street and Mott Street',
    borough: 'Manhattan',
  },
  'little italy': {
    lat: 40.7198,
    lng: -73.9970,
    address: 'Mulberry Street',
    borough: 'Manhattan',
  },
  'soho': {
    lat: 40.7233,
    lng: -74.0030,
    address: 'Prince Street and Broadway',
    borough: 'Manhattan',
  },
  'tribeca': {
    lat: 40.7163,
    lng: -74.0086,
    address: 'Greenwich Street and Franklin Street',
    borough: 'Manhattan',
  },
  'greenwich village': {
    lat: 40.7336,
    lng: -74.0027,
    address: 'Bleecker Street and MacDougal Street',
    borough: 'Manhattan',
  },
  'east village': {
    lat: 40.7265,
    lng: -73.9815,
    address: 'St Marks Place',
    borough: 'Manhattan',
  },
  'harlem': {
    lat: 40.8116,
    lng: -73.9465,
    address: '125th Street and Malcolm X Boulevard',
    borough: 'Manhattan',
  },
  'williamsburg': {
    lat: 40.7081,
    lng: -73.9571,
    address: 'Bedford Avenue',
    borough: 'Brooklyn',
  },
  'dumbo': {
    lat: 40.7033,
    lng: -73.9883,
    address: 'Water Street and Washington Street',
    borough: 'Brooklyn',
  },
  'astoria': {
    lat: 40.7720,
    lng: -73.9301,
    address: 'Steinway Street and Broadway',
    borough: 'Queens',
  },
  'long island city': {
    lat: 40.7447,
    lng: -73.9485,
    address: 'Jackson Avenue and 44th Drive',
    borough: 'Queens',
  },
};

/**
 * Match a standalone known landmark, park, bridge, transit hub, or neighborhood.
 * Uses whole-phrase matching after stripping optional leading prepositions/articles
 * and trailing borough/city/state qualifiers so neighborhood qualifiers or substrings
 * never hijack exact locations.
 */
function matchKnownLandmark(
  input: string
): [string, (typeof NYC_LANDMARKS)[string]] | null {
  let candidate = normalizeLocationForParsing(input).toLowerCase();

  let end = candidate.length;
  while (end > 0 && (candidate[end - 1] === '.' || candidate[end - 1] === ' ')) {
    end--;
  }
  candidate = candidate.slice(0, end).replace(LEADING_PREP_RE, '');

  while (true) {
    const commaIdx = candidate.lastIndexOf(',');
    if (commaIdx === -1) break;
    const suffix = candidate.slice(commaIdx + 1).trim();
    if (!TRAILING_LOCALES.has(suffix)) break;
    candidate = candidate.slice(0, commaIdx).trimEnd();
  }

  if (candidate && Object.prototype.hasOwnProperty.call(NYC_LANDMARKS, candidate)) {
    return [candidate, NYC_LANDMARKS[candidate]];
  }
  return null;
}

/**
 * Attempts to geocode an NYC location from natural language input
 *
 * Strategy:
 * 1. Check known landmarks first for non-street-address, non-intersection inputs (instant, no API call)
 * 2. Try NYC GeoSearch API (free, NYC-specific)
 * 3. Fall back to pattern matching for basic formatting
 */
export async function geocodeNYCLocation(input: string): Promise<GeocoderResult> {
  const locationType = detectLocationType(input);
  const crossStreets = extractCrossStreets(input);

  // 1. Check known landmarks only when input is not a standard street address or intersection
  if (locationType !== 'street_address' && locationType !== 'intersection') {
    const matched = matchKnownLandmark(input);
    if (matched) {
      const [landmark, data] = matched;
      const landmarkType = detectLocationType(landmark);
      logger.debug(`[Geocoder] Matched known landmark: ${landmark}`);
      return {
        success: true,
        location: {
          originalInput: input,
          formattedAddress: data.address,
          latitude: data.lat,
          longitude: data.lng,
          borough: data.borough,
          isStandardAddress: false,
          locationType: landmarkType === 'unknown' ? 'landmark' : landmarkType,
          confidence: 0.95,
          context: `Known landmark: ${landmark}`,
        },
      };
    }
  }

  // Offline seam for tests: skip network, fall through to pattern matching.
  if (process.env.GEO_OFFLINE === '1') {
    const geoSearchResult: GeocoderResult = { success: false, error: 'offline' };
    return fallbackGeocode(input, crossStreets, locationType, geoSearchResult);
  }

  // 2. Try NYC GeoSearch API
  logger.debug('[Geocoder] Querying NYC GeoSearch API...');
  const geoSearchResult = await queryNYCGeoSearch(input);

  if (geoSearchResult.success && geoSearchResult.location) {
    // Enrich with our detected info
    const location = geoSearchResult.location;
    location.crossStreets = crossStreets || undefined;

    // If our detection is more specific, use it
    if (locationType !== 'unknown' && location.locationType === 'unknown') {
      location.locationType = locationType;
    }

    return geoSearchResult;
  }

  // 3. If API failed but we detected an intersection, try a more specific query
  if (crossStreets && !geoSearchResult.success) {
    logger.debug('[Geocoder] Trying intersection-specific query...');
    const intersectionResult = await queryNYCIntersection(
      crossStreets.street1,
      crossStreets.street2
    );

    if (intersectionResult.success) {
      if (intersectionResult.location) {
        intersectionResult.location.crossStreets = crossStreets;
      }
      return intersectionResult;
    }
  }

  // 4. Fall back to pattern-based formatting (no coordinates)
  return fallbackGeocode(input, crossStreets, locationType, geoSearchResult);
}

/** Pattern-based geocoding with no network calls (used offline and as final fallback). */
function fallbackGeocode(
  input: string,
  crossStreets: { street1: string; street2: string } | null,
  locationType: NYCLocation['locationType'],
  geoSearchResult: GeocoderResult
): GeocoderResult {
  logger.debug('[Geocoder] Falling back to pattern matching...');

  if (crossStreets) {
    return {
      success: true,
      isFallback: true,
      ...(geoSearchResult.error ? { error: geoSearchResult.error } : {}),
      location: {
        originalInput: input,
        formattedAddress: `${crossStreets.street1} and ${crossStreets.street2}, New York, NY`,
        isStandardAddress: false,
        locationType: 'intersection',
        confidence: 0.5,
        crossStreets,
        context: 'Pattern-matched intersection (no API coordinates)',
      },
    };
  }

  if (locationType === 'street_address') {
    return {
      success: true,
      isFallback: true,
      ...(geoSearchResult.error ? { error: geoSearchResult.error } : {}),
      location: {
        originalInput: input,
        formattedAddress: input.includes('New York') ? input : `${input}, New York, NY`,
        isStandardAddress: true,
        locationType: 'street_address',
        confidence: 0.6,
        context: 'Pattern-matched address (no API verification)',
      },
    };
  }

  // Unknown location type
  return {
    success: false,
    isFallback: true,
    location: {
      originalInput: input,
      isStandardAddress: false,
      locationType: 'unknown',
      confidence: 0.2,
      context: 'Could not geocode - manual entry may be required',
    },
    error: geoSearchResult.error || 'Could not geocode this location',
  };
}

/**
 * NYC GeoSearch API Response types
 * Based on Pelias geocoder format
 */
interface GeoSearchFeature {
  type: 'Feature';
  geometry: {
    type: 'Point';
    coordinates: [number, number]; // [lng, lat]
  };
  properties: {
    id: string;
    gid: string;
    layer?: string;
    source?: string;
    source_id: string;
    name: string;
    housenumber?: string;
    street?: string;
    postalcode?: string;
    confidence?: number;
    match_type?: string;
    accuracy?: string;
    country?: string;
    country_gid?: string;
    country_a?: string;
    region?: string;
    region_gid?: string;
    region_a?: string;
    county?: string;
    county_gid?: string;
    locality?: string;
    locality_gid?: string;
    borough?: string;
    borough_gid?: string;
    neighbourhood?: string;
    neighbourhood_gid?: string;
    label: string;
  };
}

function isGeoSearchFeature(entry: unknown): entry is GeoSearchFeature {
  if (!isRecord(entry) || !isRecord(entry.geometry) || !isRecord(entry.properties)) return false;
  const coords = entry.geometry.coordinates;
  const label = entry.properties.label;
  return (
    Array.isArray(coords) &&
    coords.length === 2 &&
    typeof coords[0] === 'number' && Number.isFinite(coords[0]) &&
    typeof coords[1] === 'number' && Number.isFinite(coords[1]) &&
    typeof label === 'string' && label.trim().length > 0
  );
}

export function parseGeoSearchFeatures(data: unknown): GeoSearchFeature[] {
  if (!isRecord(data) || !Array.isArray(data.features)) {
    throw new Error('NYC GeoSearch returned an invalid response: features must be an array');
  }
  return data.features.filter(isGeoSearchFeature);
}

/**
 * NYC GeoSearch API client (Planning Labs)
 * https://geosearch.planninglabs.nyc/
 *
 * This is a free NYC-specific geocoding service that understands
 * NYC addresses, intersections, and landmarks.
 * No API key required!
 */
export async function queryNYCGeoSearch(query: string): Promise<GeocoderResult> {
  logger.debug(`[NYC GeoSearch] Querying: "${query}"`);

  try {
    const url = `https://geosearch.planninglabs.nyc/v2/search?text=${encodeURIComponent(query)}`;
    const features = await fetchJson(url, {
      label: 'NYC GeoSearch',
      validate: parseGeoSearchFeatures,
    });

    if (features.length === 0) {
      logger.debug('[NYC GeoSearch] No results found');
      return {
        success: false,
        error: 'No results found for this location',
      };
    }

    // Convert results to our format
    const results: NYCLocation[] = features.map((feature) => {
      const props = feature.properties;
      const [lng, lat] = feature.geometry.coordinates;

      // Determine location type from layer
      let locationType: NYCLocation['locationType'] = 'unknown';
      if (props.layer === 'address') locationType = 'street_address';
      else if (props.layer === 'intersection') locationType = 'intersection';
      // NYC GeoSearch returns most normal building addresses under the 'venue'
      // layer, so it is an addressable point, not a landmark. True landmarks are
      // caught upstream by isNonTraditionalAddress + the NYC_LANDMARKS table.
      else if (props.layer === 'venue') locationType = 'street_address';
      else if (props.layer === 'street') locationType = 'street_address';

      // Map borough name to our type
      let borough: NYCLocation['borough'] | undefined;
      if (typeof props.borough === 'string') {
        const boroughMap: Record<string, NYCLocation['borough']> = {
          'Manhattan': 'Manhattan',
          'Brooklyn': 'Brooklyn',
          'Queens': 'Queens',
          'Bronx': 'Bronx',
          'The Bronx': 'Bronx',
          'Staten Island': 'Staten Island',
        };
        borough = boroughMap[props.borough];
      }

      return {
        originalInput: query,
        formattedAddress: props.label,
        latitude: lat,
        longitude: lng,
        borough,
        isStandardAddress: locationType === 'street_address',
        locationType,
        confidence: typeof props.confidence === 'number' && Number.isFinite(props.confidence) ? props.confidence : 0.5,
        context: `Source: ${props.source ?? 'unknown'}, Layer: ${props.layer ?? 'unknown'}`,
      };
    });

    logger.debug(`[NYC GeoSearch] Found ${results.length} result(s)`);
    logger.debug(`[NYC GeoSearch] Top result: "${results[0].formattedAddress}" (${results[0].latitude}, ${results[0].longitude})`);

    return {
      success: true,
      location: results[0],
      alternatives: results.slice(1),
    };
  } catch (error) {
    logger.debug('[NYC GeoSearch] Error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'NYC GeoSearch API error: Unknown error',
    };
  }
}

/**
 * Search for an intersection using NYC GeoSearch
 */
export async function queryNYCIntersection(street1: string, street2: string, borough?: string): Promise<GeocoderResult> {
  // NYC GeoSearch supports intersection queries with "and" or "&"
  let query = `${street1} and ${street2}`;
  if (borough) {
    query += `, ${borough}`;
  }
  query += ', New York';

  return queryNYCGeoSearch(query);
}

/**
 * Autocomplete search for partial addresses
 */
export async function queryNYCAutocomplete(partialQuery: string): Promise<GeocoderResult> {
  logger.debug(`[NYC GeoSearch] Autocomplete: "${partialQuery}"`);

  try {
    const url = `https://geosearch.planninglabs.nyc/v2/autocomplete?text=${encodeURIComponent(partialQuery)}`;
    const features = await fetchJson(url, {
      label: 'NYC GeoSearch autocomplete',
      validate: parseGeoSearchFeatures,
    });

    if (features.length === 0) {
      return {
        success: false,
        error: 'No autocomplete results',
      };
    }

    const results: NYCLocation[] = features.map((feature) => {
      const [lng, lat] = feature.geometry.coordinates;
      return {
        originalInput: partialQuery,
        formattedAddress: feature.properties.label,
        latitude: lat,
        longitude: lng,
        isStandardAddress: feature.properties.layer === 'address',
        locationType: feature.properties.layer === 'address' ? 'street_address' : 'unknown',
        confidence: typeof feature.properties.confidence === 'number' && Number.isFinite(feature.properties.confidence) ? feature.properties.confidence : 0.5,
      };
    });

    return {
      success: true,
      location: results[0],
      alternatives: results.slice(1),
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Autocomplete error: Unknown',
    };
  }
}
