/**
 * Shared NYC borough constants and normalization helpers.
 */

export const NYC_BOROUGHS = [
  'Manhattan',
  'Brooklyn',
  'Queens',
  'Bronx',
  'Staten Island',
] as const;

export type NYCBorough = (typeof NYC_BOROUGHS)[number];

const BOROUGH_ALIASES: ReadonlyArray<readonly [string, NYCBorough]> = [
  ['The Bronx', 'Bronx'],
];

const TITLE_CASE_BOROUGH_MAP: ReadonlyMap<string, NYCBorough> = new Map<string, NYCBorough>([
  ...NYC_BOROUGHS.map((borough): [string, NYCBorough] => [borough, borough]),
  ...BOROUGH_ALIASES,
]);

const UPPERCASE_BOROUGH_MAP: ReadonlyMap<string, Uppercase<NYCBorough>> = new Map<
  string,
  Uppercase<NYCBorough>
>([
  ...NYC_BOROUGHS.map((borough): [string, Uppercase<NYCBorough>] => [
    borough.toUpperCase(),
    borough.toUpperCase() as Uppercase<NYCBorough>,
  ]),
  ...BOROUGH_ALIASES.map(([alias, canonical]): [string, Uppercase<NYCBorough>] => [
    alias.toUpperCase(),
    canonical.toUpperCase() as Uppercase<NYCBorough>,
  ]),
]);

/**
 * Exact Title Case lookup for NYC borough names (e.g. GeoSearch responses).
 * Does not trim or perform case-insensitive matching.
 */
export function lookupNYCBorough(value: string | undefined): NYCBorough | undefined {
  if (typeof value !== 'string') return undefined;
  return TITLE_CASE_BOROUGH_MAP.get(value);
}

/**
 * Trims, collapses whitespace, and normalizes an NYC borough name to the
 * uppercase canonical value expected by NYC Open Data.
 */
export function normalizeBoroughUpperCase(value: string): Uppercase<NYCBorough> | undefined {
  const normalized = value.trim().toUpperCase().replace(/\s+/g, ' ');
  return UPPERCASE_BOROUGH_MAP.get(normalized);
}
