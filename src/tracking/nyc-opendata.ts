/**
 * NYC 311 status tracking via NYC Open Data (Socrata dataset erm2-nwe9).
 *
 * NYC has no submission API and the portal's SR reference number (311-XXXXXXXX)
 * is a DIFFERENT identifier than this dataset's `unique_key`, so we can't look a
 * filing up by its SR number. Instead we match on what we do know: complaint
 * date window + location proximity. The dataset updates roughly daily, so a
 * just-filed request won't appear immediately.
 */

import { fetchJson, isRecord } from '../utils/http.js';

const DATASET_URL = 'https://data.cityofnewyork.us/resource/erm2-nwe9.json';

const VALID_BOROUGHS = new Set([
  'MANHATTAN',
  'BROOKLYN',
  'QUEENS',
  'BRONX',
  'STATEN ISLAND',
]);

const BOROUGH_ALIASES: Record<string, string> = {
  'THE BRONX': 'BRONX',
};

const UNIQUE_KEY_RE = /^\d+$/;
export const UNIQUE_KEY_BATCH_SIZE = 50;
export const DEFAULT_TRACKING_CONCURRENCY = 4;

export function normalizeUniqueKey(uniqueKey: string): string | null {
  const normalized = uniqueKey.trim();
  return UNIQUE_KEY_RE.test(normalized) ? normalized : null;
}

/** Run async tasks through a bounded worker pool, preserving input order. */
export async function runWithConcurrency<T>(tasks: Array<() => Promise<T>>, concurrency: number): Promise<T[]> {
  if (tasks.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency), tasks.length));
  const results = new Array<T>(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  }));
  return results;
}

/** Escape a string literal for inclusion inside single-quoted SoQL strings. */
export function escapeSoqlString(value: string): string {
  return value.replace(/'/g, "''");
}

export interface TrackedSR {
  uniqueKey: string;
  createdDate: string;
  complaintType: string;
  descriptor?: string;
  agency?: string;
  status: string;
  resolutionDescription?: string;
  incidentAddress?: string;
  latitude?: number;
  longitude?: number;
  /** Distance from the queried location, when both have coordinates. */
  distanceMeters?: number;
}

interface SocrataRow {
  unique_key: string;
  created_date: string;
  complaint_type: string;
  descriptor?: string;
  agency?: string;
  status: string;
  resolution_description?: string;
  incident_address?: string;
  latitude?: string;
  longitude?: string;
}

export interface FindCandidatesOptions {
  latitude?: number;
  longitude?: number;
  /** Uppercase borough name as NYC stores it, e.g. 'MANHATTAN'. */
  borough?: string;
  /** Cross streets for an intersection, matched against the dataset's street fields. */
  crossStreets?: { street1: string; street2: string };
  /** Only consider requests created at or after this instant. */
  filedAfter: Date;
  /** Size of the created_date window, in days (default 3). */
  windowDays?: number;
  /** Optional NYC Open Data complaint_type values to filter by. */
  complaintTypes?: string[];
  /** Bounding-box half-width in meters for coordinate queries (default 500). */
  radiusMeters?: number;
  limit?: number;
}

const STREET_SUFFIXES = new Set([
  'STREET', 'ST', 'AVENUE', 'AVE', 'ROAD', 'RD', 'BOULEVARD', 'BLVD', 'DRIVE', 'DR',
  'PLACE', 'PL', 'LANE', 'LN', 'COURT', 'CT', 'PLAZA', 'SQUARE', 'PARKWAY', 'PKWY',
  'TERRACE', 'WAY', 'CIRCLE', 'HIGHWAY', 'EXPRESSWAY', 'BRIDGE',
]);
const STREET_DIRECTIONALS = new Set(['N', 'S', 'E', 'W', 'NORTH', 'SOUTH', 'EAST', 'WEST']);

/** The most identifying token of a street name (a number, else the longest word). */
function distinctiveStreetToken(street: string): string | null {
  const words = street
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !STREET_SUFFIXES.has(w) && !STREET_DIRECTIONALS.has(w));
  if (words.length === 0) return null;
  const numeric = words.find((w) => /\d/.test(w));
  if (numeric) return numeric.replace(/(TH|ST|ND|RD)$/, ''); // 145TH -> 145
  return words.sort((a, b) => b.length - a.length)[0];
}

/** A $where clause requiring both cross-street tokens to appear in any street field. */
function crossStreetWhere(cs: { street1: string; street2: string }): string | null {
  const t1 = distinctiveStreetToken(cs.street1);
  const t2 = distinctiveStreetToken(cs.street2);
  if (!t1 || !t2) return null;
  const cols = ['intersection_street_1', 'intersection_street_2', 'cross_street_1', 'cross_street_2', 'street_name'];
  // Tokens are alphanumeric only (stripped above), and escaped as defense-in-depth.
  const clauseFor = (tok: string) =>
    '(' + cols.map((c) => `upper(${c}) like '%${escapeSoqlString(tok)}%'`).join(' or ') + ')';
  return `${clauseFor(t1)} and ${clauseFor(t2)}`;
}

function toFloatingTimestamp(d: Date): string {
  // Socrata floating timestamps have no timezone suffix.
  return d.toISOString().replace(/\.\d{3}Z$/, '');
}

const DEFAULT_RADIUS_METERS = 500;
const METERS_PER_DEGREE_LAT = 111320;

function boundingBoxWhere(latitude: number, longitude: number, radiusMeters: number): string | null {
  if (
    !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
    latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
    !Number.isFinite(radiusMeters) || radiusMeters <= 0
  ) {
    return null;
  }
  const latDelta = radiusMeters / METERS_PER_DEGREE_LAT;
  const cosLat = Math.max(Math.cos((latitude * Math.PI) / 180), 0.01);
  const lngDelta = radiusMeters / (METERS_PER_DEGREE_LAT * cosLat);
  const minLat = Math.max(-90, latitude - latDelta).toFixed(6);
  const maxLat = Math.min(90, latitude + latDelta).toFixed(6);
  const minLng = Math.max(-180, longitude - lngDelta).toFixed(6);
  const maxLng = Math.min(180, longitude + lngDelta).toFixed(6);
  return `latitude between ${minLat} and ${maxLat} and longitude between ${minLng} and ${maxLng}`;
}

function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const optStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
const optCoord = (v: unknown) =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;

function parseCoordinate(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

export function parseSocrataRows(data: unknown): SocrataRow[] {
  if (!Array.isArray(data)) {
    throw new Error('NYC Open Data returned an unexpected non-array response');
  }
  const rows: SocrataRow[] = [];
  for (const r of data) {
    if (!isRecord(r) || !isNonEmpty(r.unique_key) || !isNonEmpty(r.created_date) ||
        !isNonEmpty(r.complaint_type) || !isNonEmpty(r.status)) continue;
    rows.push({
      unique_key: r.unique_key,
      created_date: r.created_date,
      complaint_type: r.complaint_type,
      status: r.status,
      descriptor: optStr(r.descriptor),
      agency: optStr(r.agency),
      resolution_description: optStr(r.resolution_description),
      incident_address: optStr(r.incident_address),
      latitude: optCoord(r.latitude),
      longitude: optCoord(r.longitude),
    });
  }
  return rows;
}

function rowToTrackedSR(row: SocrataRow): TrackedSR {
  return {
    uniqueKey: row.unique_key,
    createdDate: row.created_date,
    complaintType: row.complaint_type,
    descriptor: row.descriptor,
    agency: row.agency,
    status: row.status,
    resolutionDescription: row.resolution_description,
    incidentAddress: row.incident_address,
    latitude: parseCoordinate(row.latitude, -90, 90),
    longitude: parseCoordinate(row.longitude, -180, 180),
  };
}

const SELECT_FIELDS =
  'unique_key,created_date,complaint_type,descriptor,agency,status,' +
  'resolution_description,incident_address,latitude,longitude';

async function fetchRows(params: Record<string, string>): Promise<SocrataRow[]> {
  const url = new URL(DATASET_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return fetchJson(url.toString(), {
    label: 'NYC Open Data',
    validate: parseSocrataRows,
  });
}

/**
 * Find service requests that plausibly match a filing, ranked by location
 * proximity (when coordinates are available) and recency. Callers should treat
 * the top result as a best guess, not a confirmed identity.
 */
export async function findCandidates(opts: FindCandidatesOptions): Promise<TrackedSR[]> {
  const windowDays = opts.windowDays ?? 3;
  const limit = opts.limit ?? 5;
  const start = opts.filedAfter;
  const end = new Date(start.getTime() + windowDays * 24 * 60 * 60 * 1000);

  const whereParts = [
    `created_date between '${toFloatingTimestamp(start)}' and '${toFloatingTimestamp(end)}'`,
  ];
  if (opts.borough !== undefined) {
    const trimmed = opts.borough.trim();
    if (trimmed.length > 0) {
      const normalized = trimmed.toUpperCase().replace(/\s+/g, ' ');
      const canonical = BOROUGH_ALIASES[normalized] ?? normalized;
      if (!VALID_BOROUGHS.has(canonical)) {
        return [];
      }
      whereParts.push(`borough='${escapeSoqlString(canonical)}'`);
    }
  }
  if (opts.latitude !== undefined && opts.longitude !== undefined) {
    const bbox = boundingBoxWhere(opts.latitude, opts.longitude, opts.radiusMeters ?? DEFAULT_RADIUS_METERS);
    if (bbox) whereParts.push(bbox);
  }
  if (opts.complaintTypes && opts.complaintTypes.length > 0) {
    const types = [...new Set(opts.complaintTypes.map((t) => t.trim()).filter(Boolean))];
    if (types.length > 0) {
      whereParts.push(`complaint_type in (${types.map((t) => `'${escapeSoqlString(t)}'`).join(', ')})`);
    }
  }
  if (opts.crossStreets) {
    const clause = crossStreetWhere(opts.crossStreets);
    if (clause) whereParts.push(clause);
  }

  const rows = await fetchRows({
    $select: SELECT_FIELDS,
    $where: whereParts.join(' and '),
    $order: 'created_date ASC',
    $limit: '1000',
  });

  let candidates = rows.map(rowToTrackedSR);

  if (opts.latitude !== undefined && opts.longitude !== undefined) {
    const lat = opts.latitude;
    const lng = opts.longitude;
    for (const c of candidates) {
      if (c.latitude !== undefined && c.longitude !== undefined) {
        c.distanceMeters = haversineMeters(lat, lng, c.latitude, c.longitude);
      }
    }
    candidates = candidates
      .filter((c) => c.distanceMeters !== undefined)
      .sort((a, b) => (a.distanceMeters! - b.distanceMeters!));
  }

  return candidates.slice(0, limit);
}

/** Refresh a specific service request by its dataset unique_key. */
export async function getStatusByUniqueKey(uniqueKey: string): Promise<TrackedSR | null> {
  const normalizedKey = normalizeUniqueKey(uniqueKey);
  if (!normalizedKey) {
    return null;
  }
  const rows = await fetchRows({
    $select: SELECT_FIELDS,
    $where: `unique_key='${escapeSoqlString(normalizedKey)}'`,
    $limit: '1',
  });
  return rows.length > 0 ? rowToTrackedSR(rows[0]) : null;
}

/** Refresh multiple service requests in chunked `unique_key in (...)` batches. */
export async function getStatusesByUniqueKeys(
  uniqueKeys: string[],
  concurrency = DEFAULT_TRACKING_CONCURRENCY
): Promise<Map<string, TrackedSR>> {
  const validKeys = [...new Set(uniqueKeys.map(normalizeUniqueKey).filter((k): k is string => k !== null))];
  const results = new Map<string, TrackedSR>();
  if (validKeys.length === 0) return results;

  const chunks: string[][] = [];
  for (let i = 0; i < validKeys.length; i += UNIQUE_KEY_BATCH_SIZE) {
    chunks.push(validKeys.slice(i, i + UNIQUE_KEY_BATCH_SIZE));
  }

  const chunkRows = await runWithConcurrency(
    chunks.map((chunk) => () => fetchRows({
      $select: SELECT_FIELDS,
      $where: `unique_key in (${chunk.map((k) => `'${escapeSoqlString(k)}'`).join(', ')})`,
      $limit: String(chunk.length),
    })),
    concurrency
  );

  for (const rows of chunkRows) {
    for (const row of rows) {
      const sr = rowToTrackedSR(row);
      results.set(sr.uniqueKey, sr);
    }
  }
  return results;
}
