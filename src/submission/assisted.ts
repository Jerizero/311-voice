import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { ComplaintTemplate, ComplaintType } from '../complaints/types.js';
import { getTemplate } from '../complaints/templates/index.js';
import { hasFieldValue, formatFieldValue } from '../complaints/fields.js';
import { geocodeNYCLocation, hasVerifiedCoordinates, NON_TRADITIONAL_LOCATION_TYPES, type GeocoderResult, type NYCLocation } from '../geo/nyc-geocoder.js';
import { isNonTraditionalAddress } from './portal-helpers.js';
import { PORTAL_URLS } from './selectors.js';
import { logger } from '../utils/logger.js';

const DEFAULT_PORTAL = 'https://portal.311.nyc.gov';
const ALLOWED_PORTAL_HOST = 'portal.311.nyc.gov';
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Field names, across templates, that hold the incident location. */
const LOCATION_FIELD_KEYS = ['address', 'buildingAddress', 'location', 'intersection', 'crossStreets'];

/** Geocoder location types that the portal can't pin from a text search alone. */
const MANUAL_PIN_TYPES = NON_TRADITIONAL_LOCATION_TYPES;

export interface HandoffField {
  label: string;
  value: string;
}

/**
 * Everything the user needs to finish filing in their own browser.
 * NYC has no submission API and forces a manual map-pin for most locations,
 * so we prepare and hand off rather than pretend to auto-submit.
 */
export interface HandoffPacket {
  type: ComplaintType;
  displayName: string;
  portalUrl: string;
  /** What to type into the portal's address search box (null if no location given). */
  locationInput: string | null;
  /** Intersection/bridge/landmark: the portal needs a manual map click. */
  needsManualPin: boolean;
  latitude?: number;
  longitude?: number;
  borough?: string;
  formattedAddress?: string;
  geocodeConfidence: number;
  /** True only when the location has verified coordinates (not a pattern-matched fallback). */
  geocodeVerified?: boolean;
  /** Copy-paste-ready description for the portal's details box. */
  description: string;
  fields: HandoffField[];
}

/** Pull the incident-location string out of a complaint's fields, if present. */
export function extractLocationValue(
  fields: Record<string, string | boolean | null>,
  template?: ComplaintTemplate
): string | null {
  if (template?.locationField) {
    const v = fields[template.locationField];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const key of LOCATION_FIELD_KEYS) {
    const v = fields[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function buildDescription(
  displayName: string,
  template: ReturnType<typeof getTemplate>,
  fields: Record<string, string | boolean | null>,
  ctx: { locationInput: string | null; formattedAddress?: string }
): string {
  const loc = ctx.formattedAddress || ctx.locationInput;
  let desc = loc ? `${displayName} at ${loc}.` : `${displayName}.`;

  // Append any detail fields that aren't the location itself.
  const detailParts: string[] = [];
  for (const f of [...template.requiredFields, ...template.optionalFields]) {
    if (f.name === template.locationField || LOCATION_FIELD_KEYS.includes(f.name)) continue;
    const v = fields[f.name];
    if (hasFieldValue(v)) {
      detailParts.push(`${f.label}: ${formatFieldValue(v)}`);
    }
  }
  if (detailParts.length > 0) desc += ' ' + detailParts.join('. ') + '.';

  if (ctx.locationInput && isNonTraditionalAddress(ctx.locationInput)) {
    if (/bridge/i.test(ctx.locationInput)) {
      desc += ' Note: this is a pedestrian bridge/walkway requiring city maintenance.';
    } else {
      desc += ' Note: this is an intersection/non-standard location.';
    }
  }
  return desc;
}

/**
 * Geocode the location and assemble a handoff packet. No browser and no request
 * to NYC's portal, so it stays cheap and reliable. Geocoding failure degrades
 * gracefully to text-only guidance.
 */
export async function prepareHandoff(
  type: ComplaintType,
  fields: Record<string, string | boolean | null>,
  preResolvedLocation?: NYCLocation | GeocoderResult | null
): Promise<HandoffPacket> {
  const template = getTemplate(type);
  const portalUrl = PORTAL_URLS[type] || DEFAULT_PORTAL;
  const locationInput = extractLocationValue(fields, template);

  let latitude: number | undefined;
  let longitude: number | undefined;
  let borough: string | undefined;
  let formattedAddress: string | undefined;
  let geocodeConfidence = 0;
  let geocodeVerified = false;
  let needsManualPin = false;

  if (locationInput) {
    needsManualPin = isNonTraditionalAddress(locationInput);
    let resolved: NYCLocation | undefined;
    let isFallback = false;
    if (preResolvedLocation !== undefined) {
      if (preResolvedLocation && 'success' in preResolvedLocation) {
        isFallback = Boolean(preResolvedLocation.isFallback);
        if (preResolvedLocation.success) resolved = preResolvedLocation.location;
      } else if (preResolvedLocation) {
        resolved = preResolvedLocation;
      }
    } else {
      try {
        const geo = await geocodeNYCLocation(locationInput);
        isFallback = Boolean(geo.isFallback);
        if (geo.success) resolved = geo.location;
      } catch (error) {
        logger.debug('  → Geocoding failed, continuing without coordinates:', error);
      }
    }

    if (resolved) {
      latitude = resolved.latitude;
      longitude = resolved.longitude;
      borough = resolved.borough;
      formattedAddress = resolved.formattedAddress;
      geocodeConfidence = resolved.confidence;
      geocodeVerified = !isFallback && hasVerifiedCoordinates(resolved);
      if (MANUAL_PIN_TYPES.has(resolved.locationType)) needsManualPin = true;
    }
  }

  const fieldSummary: HandoffField[] = [];
  for (const f of [...template.requiredFields, ...template.optionalFields]) {
    const v = fields[f.name];
    if (hasFieldValue(v)) {
      fieldSummary.push({ label: f.label, value: formatFieldValue(v) });
    }
  }

  const description = buildDescription(template.displayName, template, fields, {
    locationInput,
    formattedAddress,
  });

  return {
    type,
    displayName: template.displayName,
    portalUrl,
    locationInput,
    needsManualPin,
    latitude,
    longitude,
    borough,
    formattedAddress,
    geocodeConfidence,
    geocodeVerified,
    description,
    fields: fieldSummary,
  };
}

/**
 * Validate and normalize an NYC 311 portal URL before passing it to an OS opener.
 * Returns the normalized URL string, or null if the URL is disallowed.
 */
export function validatePortalUrl(url: string): string | null {
  if (typeof url !== 'string' || url.length === 0 || CONTROL_CHAR_RE.test(url)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.hostname !== ALLOWED_PORTAL_HOST) return null;
  if (parsed.port !== '') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;

  const normalized = parsed.toString();
  if (CONTROL_CHAR_RE.test(normalized)) return null;
  return normalized;
}

/** Select the OS browser-opener command and arguments for a validated URL. */
export function getBrowserOpenCommand(
  normalizedUrl: string,
  platform: NodeJS.Platform = process.platform
): { cmd: string; args: string[] } {
  if (platform === 'darwin') {
    return { cmd: 'open', args: [normalizedUrl] };
  }
  if (platform === 'win32') {
    return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', normalizedUrl] };
  }
  return { cmd: 'xdg-open', args: [normalizedUrl] };
}

/**
 * Dangerous loader, Node runtime, and browser-override variables stripped from
 * child processes spawned by `openInBrowser` as defense in depth.
 */
const STRIPPED_CHILD_ENV_KEYS = new Set<string>([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BROWSER',
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
]);

/**
 * Return true if `sourceEnv` contains any key that must be stripped before
 * spawning an OS browser opener.
 */
function hasStrippedChildEnvKeys(sourceEnv: NodeJS.ProcessEnv = process.env): boolean {
  return Object.entries(sourceEnv).some(
    ([key, value]) => value !== undefined && STRIPPED_CHILD_ENV_KEYS.has(key.toUpperCase())
  );
}

/**
 * Build a sanitized copy of `process.env` for spawning OS browser openers,
 * removing dangerous linker, Node runtime, and browser-override keys.
 */
export function sanitizeChildEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && !STRIPPED_CHILD_ENV_KEYS.has(key.toUpperCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export interface OpenInBrowserOptions {
  platform?: NodeJS.Platform;
  spawnFn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions
  ) => Pick<ChildProcess, 'on' | 'once' | 'unref'>;
}

/** Open a validated NYC 311 portal URL in the user's default browser. */
export async function openInBrowser(
  url: string,
  options: OpenInBrowserOptions = {}
): Promise<boolean> {
  const normalizedUrl = validatePortalUrl(url);
  if (!normalizedUrl) {
    logger.debug('  → Refusing to open disallowed portal URL:', url);
    return false;
  }

  const { cmd, args } = getBrowserOpenCommand(normalizedUrl, options.platform);
  const spawnFn = options.spawnFn ?? spawn;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (opened: boolean) => {
      if (settled) return;
      settled = true;
      resolve(opened);
    };

    const spawnOptions: SpawnOptions = { detached: true, stdio: 'ignore' };
    if (hasStrippedChildEnvKeys()) {
      spawnOptions.env = sanitizeChildEnv();
    }

    try {
      const child = spawnFn(cmd, args, spawnOptions);
      // Keep an error listener attached even after spawn so late child errors cannot crash the CLI.
      child.on('error', (error) => {
        logger.debug('  → Could not open browser:', error);
        finish(false);
      });
      child.once('spawn', () => {
        child.unref();
        finish(true);
      });
    } catch (error) {
      logger.debug('  → Could not open browser:', error);
      finish(false);
    }
  });
}

export interface FormatHandoffOptions {
  /** Include the portal URL even when the browser was opened automatically. */
  includeUrl?: boolean;
}

/** Return true if a portal URL points to the NYC 311 search page rather than a direct article. */
function isPortalSearchUrl(url: string): boolean {
  try {
    const { pathname } = new URL(url);
    return pathname === '/search' || pathname.startsWith('/search/');
  } catch {
    return false;
  }
}

function formatHandoffFieldValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value).trim();
}

/** Render a handoff packet as the message shown to the user in the CLI. */
export function formatHandoff(
  packet: HandoffPacket,
  browserOpened: boolean,
  options?: FormatHandoffOptions
): string {
  const lines: string[] = [];
  const isSearchPage = isPortalSearchUrl(packet.portalUrl);

  lines.push('');
  lines.push(`Everything's ready to file your ${packet.displayName} complaint.`);
  lines.push('');
  if (isSearchPage) {
    lines.push(
      browserOpened
        ? `1. I opened the NYC 311 search page in your browser — select the matching ${packet.displayName} report form.`
        : `1. Open the NYC 311 search page and select the matching ${packet.displayName} report form: ${packet.portalUrl}`
    );
  } else {
    lines.push(
      browserOpened
        ? '1. I opened the NYC 311 form in your browser.'
        : `1. Open the NYC 311 form: ${packet.portalUrl}`
    );
  }
  if (browserOpened && options?.includeUrl) {
    lines.push(`   Portal URL: ${packet.portalUrl}`);
  }

  // Location step
  if (packet.locationInput) {
    const where = packet.formattedAddress || packet.locationInput;
    if (packet.needsManualPin) {
      lines.push(
        `2. In the address box, search "${where}", then drop/confirm the map pin ` +
          `(this location needs a manual pin).`
      );
      if (packet.latitude && packet.longitude) {
        lines.push(`   Pin coordinates: ${packet.latitude}, ${packet.longitude}`);
      }
    } else {
      lines.push(`2. In the address box, enter "${where}" and pick the matching result.`);
    }
  } else {
    lines.push('2. Enter the location on the form.');
  }

  const displayedLocations = new Set<string>();
  if (packet.locationInput) {
    displayedLocations.add(packet.locationInput.trim().toLowerCase());
    if (packet.formattedAddress) {
      displayedLocations.add(packet.formattedAddress.trim().toLowerCase());
    }
  }

  const nonEmptyFields = packet.fields
    .map((f) => ({
      label: f.label,
      value: f.value !== undefined && f.value !== null ? formatHandoffFieldValue(f.value) : '',
    }))
    .filter((f) => f.value !== '' && !displayedLocations.has(f.value.toLowerCase()));
  if (nonEmptyFields.length > 0) {
    lines.push('   Details to enter:');
    for (const field of nonEmptyFields) {
      lines.push(`   - ${field.label}: ${field.value}`);
    }
  }

  lines.push('3. Paste this into the description box:');
  lines.push(`   "${packet.description}"`);
  lines.push('4. Review and Submit.');
  lines.push('');
  lines.push('When you get the SR number (looks like 311-XXXXXXXX), paste it here so I can');
  lines.push('track it. Or type "skip" if you\'re not filing right now.');
  return lines.join('\n');
}
