import { GoogleGenerativeAI } from '@google/generative-ai';
import type {
  ComplaintData,
  ComplaintTemplate,
  ComplaintType,
  ConversationState,
} from '../complaints/types.js';
import { getTemplate, getAllTemplates, isValidComplaintType } from '../complaints/templates/index.js';
import {
  buildClassificationPrompt,
  buildDeterministicFollowUp,
  buildExtractionPrompt,
  buildConfirmationSummary,
  type ConfirmationLocationInfo,
} from './prompts.js';
import {
  createComplaint,
  getComplaint,
  updateComplaint,
  listComplaints,
  deleteComplaint,
} from '../storage/complaints.js';
import { prepareHandoff, openInBrowser, formatHandoff, extractLocationValue } from '../submission/assisted.js';
import { isNonTraditionalAddress } from '../submission/portal-helpers.js';
import { findCandidates, getStatusByUniqueKey, type TrackedSR } from '../tracking/nyc-opendata.js';
import { extractCrossStreets, geocodeNYCLocation, hasVerifiedCoordinates, NON_TRADITIONAL_LOCATION_TYPES, type GeocoderResult, type NYCLocation } from '../geo/nyc-geocoder.js';
import { logger } from '../utils/logger.js';
import { tagErrorService } from '../utils/errors.js';

const MAX_LOCATION_CANDIDATES = 5;

/** Deduplicate verified coordinate candidates (top match + up to 4 alternatives). */
function collectVerifiedCandidates(result: GeocoderResult): NYCLocation[] {
  if (!result.success || result.isFallback || !result.location) return [];
  const seen = new Set<string>();
  const unique: NYCLocation[] = [];
  for (const loc of [result.location, ...(result.alternatives ?? [])]) {
    if (!hasVerifiedCoordinates(loc)) continue;
    const key = `${(loc.formattedAddress ?? loc.originalInput).trim().toLowerCase()}|${(loc.borough ?? '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(loc);
    if (unique.length >= MAX_LOCATION_CANDIDATES) break;
  }
  return unique;
}

/** Parse an NYC 311 SR reference (311-XXXXXXXX) or a bare digit run. */
function parseServiceRequestNumber(text: string): string | null {
  const match = text.match(/\b(311-\d{5,}|\d{7,})\b/i);
  return match ? match[1] : null;
}

/** Extract a short YYYY-MM-DD date from a Socrata floating timestamp. */
function formatShortDate(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : trimmed;
}

const HISTORY_QUERY_STOP_WORDS = new Set(
  (
    'show me my list find get see view check what what\'s where where\'s which who when how many ' +
    'are is was were been the a an in on at for of about from to with up out ' +
    'i i\'ve ive i\'d i\'m you it it\'s them ones have haven\'t has had did do does can could would will ' +
    'please thanks thank tell give pull look all everything anything something any some ' +
    'recent past previous earlier before last latest current old older already so far yet still ' +
    'here there this that that\'s these those complaint complaints report reports reported history ' +
    'status issue issues file filed logged made started sent'
  ).split(' ')
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesTerm(searchable: string, term: string): boolean {
  const escaped = escapeRegExp(term);
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(searchable);
}

function extractHistoryQueryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/^[.,?!:;"'()]+|[.,?!:;"'()]+$/g, ''))
    .filter((token) => token.length > 0 && !HISTORY_QUERY_STOP_WORDS.has(token));
}

/** Parse a positive complaint ID from bare ("3") or hash-prefixed ("#3") CLI input. */
export function parseComplaintId(token: string): number | null {
  const match = token.trim().match(/^#?(\d+)$/);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export type DraftCommand =
  | { type: 'resume'; id?: number }
  | { type: 'edit'; id?: number }
  | { type: 'log'; id: number; srInput: string }
  | { type: 'delete'; id: number }
  | { type: 'usage'; message: string; id?: number };

const NATURAL_LANGUAGE_FOLLOWERS = new Set(['that', 'this', 'it', 'later', 'now', 'soon']);
const RESUME_USAGE = 'Usage: resume [id] (e.g. "resume" or "resume 3"). Type "history" to see draft IDs.';
const EDIT_USAGE = 'Usage: edit [id] (e.g. "edit" or "edit 3"). Type "history" to see draft IDs.';
const LOG_USAGE = 'Usage: log <id> <sr> (e.g. "log 3 311-27497400")';
const DELETE_USAGE = 'Usage: delete <id> (e.g. "delete 3"). Type "history" to see draft IDs.';

/**
 * Parse a direct draft CLI command when its verb, arity, ID, and (for `log`) SR argument are valid,
 * letting natural-language replies (e.g. "log blocking sidewalk", "log 3 feet", "delete that") fall through.
 * When `options.idle` is true, bare or malformed draft commands return targeted usage help (or route
 * digit-bearing malformed SR tokens to `logDraftSubmission`) instead of falling through to the LLM.
 */
export function parseDraftCommand(
  input: string,
  options?: { idle?: boolean }
): DraftCommand | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+/);
  const verb = parts[0].toLowerCase();
  const id = parts.length >= 2 ? parseComplaintId(parts[1]) : null;
  const idle = options?.idle === true;

  if (verb === 'resume' || verb === 'edit') {
    if (parts.length === 1) return { type: verb };
    if (parts.length === 2 && id !== null) return { type: verb, id };
    if (idle && parts.length === 2 && !NATURAL_LANGUAGE_FOLLOWERS.has(parts[1].toLowerCase())) {
      return { type: 'usage', message: verb === 'resume' ? RESUME_USAGE : EDIT_USAGE };
    }
    return null;
  }
  if (verb === 'delete') {
    if (parts.length === 2 && id !== null) return { type: 'delete', id };
    if (
      idle &&
      (parts.length === 1 ||
        (parts.length === 2 && !NATURAL_LANGUAGE_FOLLOWERS.has(parts[1].toLowerCase())))
    ) {
      return { type: 'usage', message: DELETE_USAGE };
    }
    return null;
  }
  if (verb === 'log') {
    if (id !== null) {
      if (parts.length >= 3 && parseServiceRequestNumber(parts[2]) !== null) {
        return { type: 'log', id, srInput: parts[2] };
      }
      const hasSplitSr =
        parts.length === 4 && /^311-?$/i.test(parts[2]) && /^\d{5,}$/.test(parts[3]);
      if (hasSplitSr) {
        return { type: 'usage', id, message: LOG_USAGE };
      }
      if (idle && parts.length === 2) {
        return { type: 'usage', id, message: LOG_USAGE };
      }
      if (idle && parts.length === 3 && /\d/.test(parts[2])) {
        return { type: 'log', id, srInput: parts[2] };
      }
      return null;
    }
    if (idle) {
      if (parts.length === 1) {
        return { type: 'usage', message: LOG_USAGE };
      }
      if (
        (parts.length === 2 && /^#?-?\d/.test(parts[1])) ||
        (parts.length === 3 && parseServiceRequestNumber(parts[2]) !== null)
      ) {
        return { type: 'usage', message: LOG_USAGE };
      }
    }
  }
  return null;
}

const MODEL_NAME = 'gemini-3.1-pro-preview';
export const DEFAULT_GEMINI_TIMEOUT_MS = 30_000;

const LOCAL_CANCEL_PHRASES = new Set([
  'cancel',
  'nevermind',
  'never mind',
  'stop',
  'abort',
  'forget it',
  'start over',
]);

export type GenerateFn = (prompt: string, signal?: AbortSignal) => Promise<string>;

export interface ConversationManagerOptions {
  timeoutMs?: number;
  prepareHandoffFn?: typeof prepareHandoff;
  openInBrowserFn?: typeof openInBrowser;
}

/** Check whether a candidate's complaintType matches the template's Open Data types (case-insensitive). */
function matchesComplaintType(candidateType: string, allowedTypes?: string[]): boolean {
  if (!allowedTypes || allowedTypes.length === 0) return true;
  const normalized = candidateType.trim().toLowerCase();
  return allowedTypes.some((t) => t.trim().toLowerCase() === normalized);
}

/** Check whether an extracted or stored field value is non-blank (accepting booleans including false). */
function isValidFieldValue(value: unknown): value is string | boolean {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'string') return value.trim().length > 0;
  return false;
}

/** Keep only non-blank string and boolean entries from a parsed LLM field payload. */
function sanitizeExtractedFields(raw: unknown): Record<string, string | boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const sanitized: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === 'followUpQuestion') continue;
    if (isValidFieldValue(value)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/** Parse a JSON response from the LLM, stripping markdown fences and validating. */
export function parseJsonResponse<T>(text: string): T | null {
  try {
    const cleaned = text.replace(/```json\n?|\n?```/g, '').trim();
    return JSON.parse(cleaned) as T;
  } catch {
    logger.debug('  → Failed to parse LLM response as JSON. Raw text:', text.substring(0, 200));
    return null;
  }
}

export class ConversationManager {
  private generateFn: GenerateFn;
  private state: ConversationState;
  private useBrowser: boolean;
  private timeoutMs: number;
  private prepareHandoffFn: typeof prepareHandoff;
  private openInBrowserFn: typeof openInBrowser;

  constructor(
    apiKey?: string,
    useBrowser = true,
    generateFn?: GenerateFn,
    options?: ConversationManagerOptions
  ) {
    if (generateFn) {
      this.generateFn = generateFn;
    } else {
      const key = apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
      if (!key) {
        throw new Error('GEMINI_API_KEY or GOOGLE_API_KEY environment variable required');
      }
      const genAI = new GoogleGenerativeAI(key);
      this.generateFn = async (prompt: string, signal?: AbortSignal) => {
        const model = genAI.getGenerativeModel({ model: MODEL_NAME });
        const result = await model.generateContent(prompt, signal ? { signal } : undefined);
        return result.response.text();
      };
    }
    this.useBrowser = useBrowser;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
    this.prepareHandoffFn = options?.prepareHandoffFn ?? prepareHandoff;
    this.openInBrowserFn = options?.openInBrowserFn ?? openInBrowser;
    this.state = {
      currentComplaint: null,
      gatheredFields: {},
      messages: [],
      awaitingConfirmation: false,
      awaitingSubmissionNumber: false,
      pendingComplaintId: null,
      pendingGeocodeLocation: null,
      pendingGeocode: null,
      selectedLocation: null,
      locationCandidates: [],
    };
  }

  private snapshotState(): ConversationState {
    return {
      currentComplaint: this.state.currentComplaint ? { ...this.state.currentComplaint } : null,
      gatheredFields: { ...this.state.gatheredFields },
      messages: this.state.messages.map((m) => ({ ...m })),
      awaitingConfirmation: this.state.awaitingConfirmation,
      awaitingSubmissionNumber: this.state.awaitingSubmissionNumber,
      pendingComplaintId: this.state.pendingComplaintId,
      pendingGeocodeLocation: this.state.pendingGeocodeLocation ?? null,
      pendingGeocode: this.state.pendingGeocode ? { ...this.state.pendingGeocode } : null,
      selectedLocation: this.state.selectedLocation ? { ...this.state.selectedLocation } : null,
      locationCandidates: (this.state.locationCandidates ?? []).map((c) => ({ ...c })),
    };
  }

  private async generate(prompt: string): Promise<string> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const makeTimeout = (cause?: unknown) =>
      Object.assign(new Error(`Gemini request timed out after ${this.timeoutMs}ms`, cause ? { cause } : undefined), {
        name: 'TimeoutError',
      });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = makeTimeout();
        controller.abort(err);
        reject(err);
      }, this.timeoutMs);
    });

    const generatePromise = Promise.resolve().then(() => this.generateFn(prompt, controller.signal));
    generatePromise.catch(() => {});

    try {
      return await Promise.race([generatePromise, timeoutPromise]);
    } catch (error) {
      if (controller.signal.aborted && (!(error instanceof Error) || error.name !== 'TimeoutError')) {
        throw tagErrorService(makeTimeout(error), 'gemini');
      }
      throw tagErrorService(error, 'gemini');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async processMessage(userMessage: string): Promise<string> {
    const previousState = this.snapshotState();
    this.state.messages.push({ role: 'user', content: userMessage });

    try {
      if (this.state.awaitingSubmissionNumber) {
        return await this.handleSubmissionNumberResponse(userMessage);
      }

      if (this.state.awaitingConfirmation) {
        return await this.handleConfirmationResponse(userMessage);
      }

      if (!this.state.currentComplaint?.type) {
        return await this.classifyAndStart(userMessage);
      }

      return await this.continueGathering(userMessage);
    } catch (error) {
      const persistedId = this.state.pendingComplaintId;
      this.state = previousState;
      if (persistedId !== null && previousState.pendingComplaintId === null) {
        this.state.pendingComplaintId = persistedId;
      }
      throw error;
    }
  }

  private async classifyAndStart(userMessage: string): Promise<string> {
    const prompt = buildClassificationPrompt(userMessage, this.state.messages);
    const responseText = await this.generate(prompt);

    const parsed = parseJsonResponse<{
      complaintType?: unknown;
      confidence?: number;
      extractedFields?: unknown;
      needsClarification?: boolean;
      clarificationQuestion?: string;
      followUpQuestion?: unknown;
      intent?: 'history' | 'track' | 'cancel';
      query?: string;
    }>(responseText);

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return "I couldn't understand that. Could you describe what you'd like to report?";
    }

    if (parsed.intent === 'track') {
      return this.trackComplaints();
    }

    if (parsed.intent === 'history') {
      return this.handleHistoryQuery(parsed.query || '');
    }

    if (parsed.intent === 'cancel') {
      this.reset();
      return 'Okay, cancelled. What would you like to do?';
    }

    if (parsed.needsClarification && parsed.clarificationQuestion) {
      const clarification = parsed.clarificationQuestion;
      this.state.messages.push({ role: 'assistant', content: clarification });
      return clarification;
    }

    if (
      isValidComplaintType(parsed.complaintType) &&
      typeof parsed.confidence === 'number' &&
      parsed.confidence > 0.5
    ) {
      this.state.currentComplaint = { type: parsed.complaintType };
      this.state.gatheredFields = sanitizeExtractedFields(parsed.extractedFields);
      this.clearGeocodeState();

      if (this.hasAllRequiredFields()) {
        return this.showConfirmation();
      }

      const template = getTemplate(parsed.complaintType);
      const followUp = this.resolveFollowUpQuestion(template, parsed.followUpQuestion);
      this.state.messages.push({ role: 'assistant', content: followUp });
      return followUp;
    }

    const types = getAllTemplates().map(t => `• ${t.displayName}`).join('\n');
    const helpMessage = `I can help you file these types of complaints:\n${types}\n\nWhat would you like to report?`;
    this.state.messages.push({ role: 'assistant', content: helpMessage });
    return helpMessage;
  }

  private async continueGathering(userMessage: string): Promise<string> {
    const template = getTemplate(this.state.currentComplaint!.type as ComplaintType);

    const lower = userMessage.toLowerCase().trim();
    if (LOCAL_CANCEL_PHRASES.has(lower)) {
      this.reset();
      return 'Okay, cancelled. What would you like to do?';
    }

    const isEditTurn = this.hasAllRequiredFields();
    if (isEditTurn && (lower === 'yes' || lower === 'submit' || lower === 'confirm')) {
      return this.submitComplaint();
    }

    const templateFields = [...template.requiredFields, ...template.optionalFields];
    const fieldByName = new Map(templateFields.map((f) => [f.name, f]));

    const extractPrompt = buildExtractionPrompt(
      template,
      userMessage,
      this.state.gatheredFields,
      this.state.messages
    );
    const responseText = await this.generate(extractPrompt);

    const prevLocation = extractLocationValue(this.state.gatheredFields, template);
    const extracted = parseJsonResponse<Record<string, unknown>>(responseText);
    if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
      if (extracted.intent === 'cancel') {
        this.reset();
        return 'Okay, cancelled. What would you like to do?';
      }

      if (extracted.intent === 'switch') {
        return this.handleSwitchIntent(
          userMessage,
          extracted.complaintType,
          extracted.extractedFields,
          extracted.followUpQuestion,
        );
      }
    }

    let changed = false;
    if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
      for (const [key, value] of Object.entries(extracted)) {
        if (key === 'followUpQuestion') continue;
        const field = fieldByName.get(key);
        if (!field) continue;
        if (value === undefined) continue;
        if (value === null) {
          if (
            !field.required &&
            this.state.gatheredFields[key] !== undefined &&
            this.state.gatheredFields[key] !== null
          ) {
            delete this.state.gatheredFields[key];
            changed = true;
          }
          continue;
        }
        if (typeof value === 'boolean' && field.type !== 'boolean') continue;
        if (!isValidFieldValue(value)) continue;

        if (this.state.gatheredFields[key] !== value) {
          this.state.gatheredFields[key] = value;
          changed = true;
        }
      }
    }

    const nextLocation = extractLocationValue(this.state.gatheredFields, template);
    if (nextLocation !== prevLocation) this.clearGeocodeState();

    if (isEditTurn && !changed) {
      const fieldLabels = templateFields.map((f) => f.label).join(', ');
      const summary = buildConfirmationSummary(template, this.state.gatheredFields, this.getConfirmationLocationInfo(template));
      const noChangeMessage =
        `No details were changed. You can update: ${fieldLabels}.\n${summary}`;
      this.state.awaitingConfirmation = true;
      this.state.messages.push({ role: 'assistant', content: noChangeMessage });
      return noChangeMessage;
    }

    if (this.hasAllRequiredFields()) {
      return this.showConfirmation();
    }

    const rawFollowUp =
      extracted && typeof extracted === 'object' && !Array.isArray(extracted)
        ? extracted.followUpQuestion
        : undefined;
    const followUp = this.resolveFollowUpQuestion(template, rawFollowUp);
    this.state.messages.push({ role: 'assistant', content: followUp });
    return followUp;
  }

  private async handleSwitchIntent(
    userMessage: string,
    rawType: unknown,
    rawFields: unknown,
    rawFollowUp?: unknown,
  ): Promise<string> {
    const validType =
      typeof rawType === 'string' && getAllTemplates().some((t) => t.type === rawType)
        ? (rawType as ComplaintType)
        : null;

    this.reset();
    this.state.messages.push({ role: 'user', content: userMessage });

    if (!validType) {
      return this.classifyAndStart(userMessage);
    }

    const newTemplate = getTemplate(validType);
    const newFieldByName = new Map(
      [...newTemplate.requiredFields, ...newTemplate.optionalFields].map((f) => [f.name, f]),
    );
    const sanitized = sanitizeExtractedFields(rawFields);
    const validatedFields: Record<string, string | boolean> = {};
    for (const [key, value] of Object.entries(sanitized)) {
      const field = newFieldByName.get(key);
      if (!field) continue;
      if (typeof value === 'boolean' && field.type !== 'boolean') continue;
      validatedFields[key] = value;
    }

    this.state.currentComplaint = { type: validType };
    this.state.gatheredFields = validatedFields;

    if (this.hasAllRequiredFields()) {
      return this.showConfirmation();
    }

    const followUp = this.resolveFollowUpQuestion(newTemplate, rawFollowUp);
    this.state.messages.push({ role: 'assistant', content: followUp });
    return followUp;
  }

  private hasAllRequiredFields(): boolean {
    const type = this.state.currentComplaint?.type;
    if (!isValidComplaintType(type)) return false;

    const template = getTemplate(type);
    return template.requiredFields.every((f) =>
      isValidFieldValue(this.state.gatheredFields[f.name])
    );
  }

  private resolveFollowUpQuestion(template: ComplaintTemplate, rawFollowUp: unknown): string {
    if (typeof rawFollowUp === 'string') {
      const trimmed = rawFollowUp.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
    return buildDeterministicFollowUp(template, this.state.gatheredFields);
  }

  private clearGeocodeState(): void {
    this.state.pendingGeocodeLocation = null;
    this.state.pendingGeocode = null;
    this.state.selectedLocation = null;
    this.state.locationCandidates = [];
  }

  private getConfirmationLocationInfo(template: ComplaintTemplate): ConfirmationLocationInfo | null {
    const locationInput = extractLocationValue(this.state.gatheredFields, template);
    if (!locationInput || !this.state.pendingGeocode || this.state.pendingGeocodeLocation !== locationInput) return null;
    const selectedLocation = this.state.selectedLocation ?? null;
    const needsManualPin = isNonTraditionalAddress(locationInput)
      || Boolean(selectedLocation && NON_TRADITIONAL_LOCATION_TYPES.has(selectedLocation.locationType));
    return {
      locationInput, geocodeResult: this.state.pendingGeocode,
      selectedLocation, candidates: this.state.locationCandidates ?? [], needsManualPin,
    };
  }

  private renderConfirmation(): string {
    const template = getTemplate(this.state.currentComplaint!.type as ComplaintType);
    const summary = buildConfirmationSummary(template, this.state.gatheredFields, this.getConfirmationLocationInfo(template));
    this.state.awaitingConfirmation = true;
    this.state.messages.push({ role: 'assistant', content: summary });
    return summary;
  }

  private async showConfirmation(): Promise<string> {
    const template = getTemplate(this.state.currentComplaint!.type as ComplaintType);
    const locationInput = extractLocationValue(this.state.gatheredFields, template);
    if (!locationInput) {
      this.clearGeocodeState();
    } else if (this.state.pendingGeocodeLocation !== locationInput || !this.state.pendingGeocode) {
      let geo: GeocoderResult;
      try {
        geo = await geocodeNYCLocation(locationInput);
      } catch (error) {
        logger.debug('  → Pre-confirmation geocoding failed:', error);
        geo = { success: false, error: error instanceof Error ? error.message : 'Geocoding failed' };
      }
      const candidates = collectVerifiedCandidates(geo);
      this.state.pendingGeocodeLocation = locationInput;
      this.state.pendingGeocode = geo;
      this.state.locationCandidates = candidates;
      this.state.selectedLocation = candidates[0] ?? (geo.success && geo.location ? geo.location : null);
    }
    return this.renderConfirmation();
  }

  private async handleConfirmationResponse(userMessage: string): Promise<string> {
    const trimmed = userMessage.trim();
    const lower = trimmed.toLowerCase();

    const candidates = this.state.locationCandidates ?? [];
    if (candidates.length > 1 && /^\d+$/.test(trimmed)) {
      const index = Number(trimmed) - 1;
      if (index >= 0 && index < candidates.length) {
        this.state.selectedLocation = candidates[index];
        return this.renderConfirmation();
      }
      const rangeMsg = `Please enter a number between 1 and ${candidates.length}, or type "yes", "edit", or "cancel".`;
      this.state.messages.push({ role: 'assistant', content: rangeMsg });
      return rangeMsg;
    }

    if (lower === 'submit' || lower === 'yes' || lower === 'confirm') {
      return this.submitComplaint();
    }

    if (lower === 'edit' || lower === 'change') {
      this.state.awaitingConfirmation = false;
      const editPrompt = 'What would you like to change?';
      this.state.messages.push({ role: 'assistant', content: editPrompt });
      return editPrompt;
    }

    if (lower === 'cancel' || lower === 'no') {
      this.reset();
      return 'Okay, cancelled. What would you like to do?';
    }

    this.state.awaitingConfirmation = false;
    return this.continueGathering(userMessage);
  }

  /**
   * NYC has no submission API and forces a manual map-pin, so we prepare the
   * filing, open the portal in the user's own browser, and hand off the final
   * pin + submit. The complaint stays a local draft until the user comes back
   * with an SR number, at which point it becomes 'submitted'.
   */
  private async submitComplaint(): Promise<string> {
    const type = this.state.currentComplaint!.type as ComplaintType;
    const template = getTemplate(type);
    const locationInput = extractLocationValue(this.state.gatheredFields, template);

    let preResolved: NYCLocation | GeocoderResult | null | undefined;
    if (locationInput && this.state.pendingGeocodeLocation === locationInput && this.state.pendingGeocode) {
      if (this.state.selectedLocation) {
        preResolved = this.state.pendingGeocode.isFallback
          ? { ...this.state.pendingGeocode, location: this.state.selectedLocation }
          : this.state.selectedLocation;
      } else {
        preResolved = null;
      }
    }

    // Prepare handoff before persisting so geocoding/prep failures do not create drafts.
    const packet = await this.prepareHandoffFn(type, this.state.gatheredFields, preResolved);
    const geoMetadata = {
      ...(packet.latitude !== undefined ? { latitude: packet.latitude } : {}),
      ...(packet.longitude !== undefined ? { longitude: packet.longitude } : {}),
      ...(packet.borough ? { borough: packet.borough } : {}),
    };

    const existingId = this.state.pendingComplaintId ?? this.state.currentComplaint?.id;
    const existing = existingId !== undefined ? getComplaint(existingId) : null;
    const complaint =
      existing && existing.status === 'draft'
        ? updateComplaint(existing.id!, {
            fields: this.state.gatheredFields,
            ...geoMetadata,
          })!
        : createComplaint(type, this.state.gatheredFields, geoMetadata);

    this.state.pendingComplaintId = complaint.id!;

    let browserOpened = false;
    if (this.useBrowser) {
      browserOpened = await this.openInBrowserFn(packet.portalUrl);
    }

    const message = formatHandoff(packet, browserOpened, { includeUrl: true });

    // Await the SR number instead of pretending the complaint was filed.
    this.state.awaitingConfirmation = false;
    this.state.awaitingSubmissionNumber = true;
    this.state.messages.push({ role: 'assistant', content: message });
    return message;
  }

  private async handleSubmissionNumberResponse(userMessage: string): Promise<string> {
    const id = this.state.pendingComplaintId;
    const lower = userMessage.toLowerCase().trim();

    if (lower === 'edit') {
      return id !== null ? this.editDraft(id) : this.showConfirmation();
    }

    if (lower === 'skip' || lower === 'later' || lower === 'cancel' || lower === 'no') {
      const message =
        `No problem. It's saved as a draft (#${id}). ` +
        `Run "resume ${id}" to reopen it, "edit ${id}" to update it, "log ${id} <SR>" once filed, or "delete ${id}" to remove it.\n\n` +
        `What else can I help you with?`;
      this.reset();
      this.state.messages.push({ role: 'assistant', content: message });
      return message;
    }

    const srNumber = parseServiceRequestNumber(userMessage);
    if (!srNumber) {
      return (
        `I didn't catch an SR number in that. It looks like "311-XXXXXXXX" on the ` +
        `confirmation page. Paste it here, or type "skip" to save this as a draft.`
      );
    }

    if (id !== null) {
      updateComplaint(id, {
        status: 'submitted',
        confirmationNumber: srNumber,
        submittedAt: new Date(),
      });
    }

    const message =
      `Filed and logged (#${id}, SR ${srNumber}).\n` +
      `Type "track" in a day or two to check its status with NYC.\n\n` +
      `What else can I help you with?`;
    this.reset();
    this.state.messages.push({ role: 'assistant', content: message });
    return message;
  }

  private handleHistoryQuery(query?: string): string {
    const trimmed = query?.trim() ?? '';
    return this.showHistory(trimmed || undefined);
  }

  /** Format the recent-complaints list with honest, per-status labels and locations. */
  showHistory(query?: string): string {
    const trimmedQuery = query?.trim() ?? '';
    const queryTerms = trimmedQuery ? extractHistoryQueryTerms(trimmedQuery) : [];
    const isFiltered = queryTerms.length > 0;

    const allComplaints = isFiltered ? listComplaints() : listComplaints({ limit: 15 });
    const complaints = isFiltered
      ? allComplaints.filter((c) => this.matchesHistoryQuery(c, trimmedQuery, queryTerms)).slice(0, 15)
      : allComplaints;

    if (complaints.length === 0) {
      if (isFiltered) {
        return `No complaints matching "${trimmedQuery}". Type "history" to view all complaints.`;
      }
      return "You haven't started any complaints yet.";
    }

    const header = isFiltered
      ? `Complaints matching "${trimmedQuery}":\n`
      : 'Your recent complaints:\n';
    const lines = [header];
    for (const c of complaints) {
      const template = getTemplate(c.type);
      const date = c.createdAt.toLocaleDateString();
      lines.push(`#${c.id} - ${template.displayName} - ${this.statusLabel(c)} (${date})`);
      const location = extractLocationValue(c.fields, template) ?? (c.borough?.trim() || null);
      if (location) {
        lines.push(`   Location: ${location}`);
      }
      if (c.confirmationNumber) {
        lines.push(`   SR: ${c.confirmationNumber}`);
      }
    }
    if (complaints.some((c) => c.status === 'draft')) {
      lines.push('');
      lines.push(
        'Draft actions: "resume <id>" to reopen · "edit <id>" to edit · "log <id> <SR>" to record SR · "delete <id>" to remove'
      );
    }
    return lines.join('\n');
  }

  private formatDraftList(drafts: ComplaintData[]): string {
    return drafts
      .map((d) => {
        const template = getTemplate(d.type);
        const location = extractLocationValue(d.fields, template);
        const date = d.createdAt.toLocaleDateString();
        return location
          ? `#${d.id} - ${template.displayName} - ${location} (${date})`
          : `#${d.id} - ${template.displayName} (${date})`;
      })
      .join('\n');
  }

  private matchesHistoryQuery(c: ComplaintData, rawQuery: string, terms: string[]): boolean {
    const template = getTemplate(c.type);
    const location = extractLocationValue(c.fields, template);
    const fieldValues = Object.values(c.fields)
      .filter((v): v is string | boolean => v !== null && v !== undefined && String(v).trim() !== '')
      .map((v) => String(v));

    const searchable = [
      c.type,
      c.type.replace(/-/g, ' '),
      template.displayName,
      location ?? '',
      c.borough ?? '',
      c.status,
      this.statusLabel(c),
      c.nycStatus ?? '',
      c.confirmationNumber ?? '',
      ...fieldValues,
    ]
      .join(' ')
      .toLowerCase();

    const normalizedRaw = rawQuery.toLowerCase();
    if (matchesTerm(searchable, normalizedRaw)) {
      return true;
    }
    return terms.every((term) => matchesTerm(searchable, term));
  }

  /** Reopen a saved draft, display its handoff packet, and enter the SR-number prompt. */
  async resumeDraft(id?: number): Promise<string> {
    let targetId = id;

    if (targetId === undefined) {
      const drafts = listComplaints({ status: 'draft' });
      if (drafts.length === 0) {
        return 'No saved drafts to resume.';
      }
      if (drafts.length > 1) {
        return `Multiple drafts found:\n${this.formatDraftList(drafts)}\n\nRun "resume <id>" to reopen one.`;
      }
      targetId = drafts[0].id!;
    }

    const draft = getComplaint(targetId);
    if (!draft) {
      return `Complaint #${targetId} not found. Type "history" to see your complaints.`;
    }
    if (draft.status !== 'draft') {
      const sr = draft.confirmationNumber ? ` (SR ${draft.confirmationNumber})` : '';
      return `Complaint #${targetId} is already filed${sr}. Type "track" to check its status.`;
    }

    const packet = await prepareHandoff(draft.type, draft.fields);
    if (packet.latitude !== undefined || packet.longitude !== undefined || packet.borough) {
      updateComplaint(draft.id!, {
        ...(packet.latitude !== undefined ? { latitude: packet.latitude } : {}),
        ...(packet.longitude !== undefined ? { longitude: packet.longitude } : {}),
        ...(packet.borough ? { borough: packet.borough } : {}),
      });
    }

    let browserOpened = false;
    if (this.useBrowser) {
      browserOpened = await openInBrowser(packet.portalUrl);
    }

    const message = formatHandoff(packet, browserOpened);

    this.state.currentComplaint = { id: draft.id, type: draft.type };
    this.state.gatheredFields = { ...draft.fields };
    this.clearGeocodeState();
    this.state.awaitingConfirmation = false;
    this.state.awaitingSubmissionNumber = true;
    this.state.pendingComplaintId = draft.id!;
    this.state.messages.push({ role: 'assistant', content: message });
    return message;
  }

  /** Load a saved draft into the confirmation and edit loop so edits update it in place. */
  async editDraft(id?: number): Promise<string> {
    let targetId = id;

    if (targetId === undefined) {
      const drafts = listComplaints({ status: 'draft' });
      if (drafts.length === 0) {
        return 'No saved drafts to edit.';
      }
      if (drafts.length > 1) {
        return `Multiple drafts found:\n${this.formatDraftList(drafts)}\n\nRun "edit <id>" to edit one.`;
      }
      targetId = drafts[0].id!;
    }

    const draft = getComplaint(targetId);
    if (!draft) {
      return `Complaint #${targetId} not found. Type "history" to see your complaints.`;
    }
    if (draft.status !== 'draft') {
      const sr = draft.confirmationNumber ? ` (SR ${draft.confirmationNumber})` : '';
      return `Complaint #${targetId} is already filed${sr}. Type "track" to check its status.`;
    }

    this.state.currentComplaint = { id: draft.id, type: draft.type };
    this.state.gatheredFields = { ...draft.fields };
    this.clearGeocodeState();
    this.state.awaitingSubmissionNumber = false;
    this.state.pendingComplaintId = null;
    return this.showConfirmation();
  }

  /** Attach an NYC 311 SR number to a saved draft and mark it as submitted. */
  logDraftSubmission(id: number, srInput: string): string {
    const draft = getComplaint(id);
    if (!draft) {
      return `Complaint #${id} not found. Type "history" to see your complaints.`;
    }
    if (draft.status !== 'draft') {
      const sr = draft.confirmationNumber ? ` (SR ${draft.confirmationNumber})` : '';
      return `Complaint #${id} is already filed${sr}. Type "track" to check its status.`;
    }

    const srNumber = parseServiceRequestNumber(srInput);
    if (!srNumber) {
      return (
        `Invalid SR number "${srInput}". It should look like "311-XXXXXXXX". ` +
        `Usage: log ${id} <SR>`
      );
    }

    updateComplaint(id, {
      status: 'submitted',
      confirmationNumber: srNumber,
      submittedAt: new Date(),
    });

    if (this.state.awaitingSubmissionNumber && this.state.pendingComplaintId === id) {
      this.reset();
    }

    return (
      `Filed and logged (#${id}, SR ${srNumber}).\n` +
      `Type "track" in a day or two to check its status with NYC.`
    );
  }

  /** Delete a saved draft while refusing to delete already-filed complaints. */
  deleteDraft(id: number): string {
    const complaint = getComplaint(id);
    if (!complaint) {
      return `Complaint #${id} not found. Type "history" to see your complaints.`;
    }
    if (complaint.status !== 'draft') {
      return `Cannot delete complaint #${id} because it is already filed. Only drafts can be deleted.`;
    }

    deleteComplaint(id);
    if (this.state.awaitingSubmissionNumber && this.state.pendingComplaintId === id) {
      this.reset();
    }
    return `Deleted draft #${id}.`;
  }

  private statusLabel(c: ComplaintData): string {
    if (c.nycStatus) return `NYC status: ${c.nycStatus}`;
    if (c.status === 'submitted') return 'Filed (awaiting NYC status)';
    if (c.status === 'confirmed') return 'Confirmed';
    return 'Draft (not filed)';
  }

  /**
   * Check filed complaints against NYC Open Data. Since the portal SR number is
   * not the dataset key, we match by location + date window and surface the best
   * candidate. The dataset lags roughly a day, so recent filings may not appear.
   */
  async trackComplaints(): Promise<string> {
    const filed = listComplaints({ status: 'submitted' });
    if (filed.length === 0) {
      return 'No filed complaints to track yet. File one and paste its SR number, then check back.';
    }

    const lines: string[] = ['Checking NYC Open Data...\n'];
    for (const c of filed) {
      const template = getTemplate(c.type);
      const label = `#${c.id} ${template.displayName}${c.confirmationNumber ? ` (SR ${c.confirmationNumber})` : ''}`;

      try {
        // Already linked to a dataset record: just refresh it.
        if (c.nycUniqueKey) {
          const sr = await getStatusByUniqueKey(c.nycUniqueKey);
          if (sr) {
            updateComplaint(c.id!, { nycStatus: sr.status, nycCheckedAt: new Date() });
            const details = [sr.complaintType];
            const address = sr.incidentAddress?.trim();
            if (address) details.push(address);
            const filedDate = formatShortDate(sr.createdDate);
            if (filedDate) details.push(`filed ${filedDate}`);
            lines.push(`${label}: ${sr.status} - ${details.join(', ')}`);
            if (sr.resolutionDescription) lines.push(`   ${sr.resolutionDescription}`);
            lines.push(`   (wrong match? run "unlink ${c.id}")`);
            continue;
          }
        }

        const filedAfter = c.submittedAt ?? c.createdAt;
        let candidates: TrackedSR[] = [];
        let mode: 'geo' | 'cross' | 'none' = 'none';

        if (c.latitude != null && c.longitude != null) {
          mode = 'geo';
          candidates = await findCandidates({
            latitude: c.latitude,
            longitude: c.longitude,
            borough: c.borough ?? undefined,
            complaintTypes: template.openDataComplaintTypes,
            excludeUniqueKeys: c.nycRejectedKeys,
            filedAfter,
            windowDays: 3,
            limit: 3,
          });
        } else {
          // No coordinates (typical for intersections): match on cross streets.
          const loc = extractLocationValue(c.fields, template);
          const crossStreets = loc ? extractCrossStreets(loc) : null;
          if (crossStreets) {
            mode = 'cross';
            candidates = await findCandidates({
              crossStreets,
              borough: c.borough ?? undefined,
              complaintTypes: template.openDataComplaintTypes,
              excludeUniqueKeys: c.nycRejectedKeys,
              filedAfter,
              windowDays: 3,
              limit: 5,
            });
          }
        }

        if (mode === 'none') {
          lines.push(`${label}: can't auto-match (no coordinates or cross streets). Check status on the NYC portal.`);
          continue;
        }

        const best = candidates[0];
        const typeMatches =
          best !== undefined && matchesComplaintType(best.complaintType, template.openDataComplaintTypes);
        // Geo: confident within 120m. Cross-street: confident only if a single hit.
        const confident =
          typeMatches &&
          (mode === 'geo'
            ? best?.distanceMeters !== undefined && best.distanceMeters <= 120
            : candidates.length === 1);

        if (best && confident) {
          updateComplaint(c.id!, {
            nycUniqueKey: best.uniqueKey,
            nycStatus: best.status,
            nycCheckedAt: new Date(),
          });
          const how = best.distanceMeters !== undefined ? `${Math.round(best.distanceMeters)}m away` : 'cross-street match';
          lines.push(`${label}: ${best.status} - ${best.complaintType} (${how})`);
          if (best.resolutionDescription) lines.push(`   ${best.resolutionDescription}`);
        } else if (candidates.length > 0) {
          lines.push(`${label}: no confident match yet. Candidates:`);
          for (const cand of candidates) {
            const where = cand.distanceMeters !== undefined ? `${Math.round(cand.distanceMeters)}m` : (cand.incidentAddress ?? 'nearby');
            lines.push(`   - ${cand.complaintType} (${cand.status}, ${where})`);
          }
        } else if ((c.nycRejectedKeys?.length ?? 0) > 0) {
          const skipped = c.nycRejectedKeys!.length;
          const recordWord = skipped === 1 ? 'record' : 'records';
          lines.push(
            `${label}: no new match in NYC Open Data yet (${skipped} previously unlinked ${recordWord} skipped). Try again tomorrow.`
          );
        } else {
          lines.push(`${label}: not in NYC Open Data yet (it updates ~daily). Try again tomorrow.`);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'unknown error';
        lines.push(`${label}: couldn't reach NYC Open Data (${msg}).`);
      }
    }
    return lines.join('\n');
  }

  /** Clear the saved NYC Open Data link on a complaint so the next `track` searches again. */
  unlinkComplaint(id: number): string {
    if (!Number.isInteger(id) || id <= 0) {
      return 'Please provide a valid complaint ID (e.g. "unlink 1").';
    }
    const complaint = getComplaint(id);
    if (!complaint) {
      return `Complaint #${id} not found. Type "history" to see your complaints.`;
    }
    if (!complaint.nycUniqueKey) {
      return `Complaint #${id} is not linked to an NYC Open Data record.`;
    }
    const previousKey = complaint.nycUniqueKey;
    const rejectedKeys = [...new Set([...(complaint.nycRejectedKeys ?? []), previousKey])];
    updateComplaint(id, {
      nycUniqueKey: null,
      nycStatus: null,
      nycCheckedAt: null,
      nycRejectedKeys: rejectedKeys,
    });
    const template = getTemplate(complaint.type);
    return `Unlinked #${id} ${template.displayName} from NYC Open Data record ${previousKey}. Future "track" checks will skip it.`;
  }

  reset(): void {
    this.state = {
      currentComplaint: null,
      gatheredFields: {},
      messages: [],
      awaitingConfirmation: false,
      awaitingSubmissionNumber: false,
      pendingComplaintId: null,
      pendingGeocodeLocation: null,
      pendingGeocode: null,
      selectedLocation: null,
      locationCandidates: [],
    };
  }

  getState(): ConversationState {
    return this.snapshotState();
  }
}
