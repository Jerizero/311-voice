import { GoogleGenerativeAI } from '@google/generative-ai';
import type {
  ComplaintType,
  ConversationState,
} from '../complaints/types.js';
import { getTemplate, getAllTemplates, isValidComplaintType } from '../complaints/templates/index.js';
import {
  buildClassificationPrompt,
  buildFollowUpPrompt,
  buildExtractionPrompt,
  buildConfirmationSummary,
} from './prompts.js';
import { createComplaint, getComplaint, updateComplaint, listComplaints } from '../storage/complaints.js';
import { prepareHandoff, openInBrowser, formatHandoff, extractLocationValue } from '../submission/assisted.js';
import { findCandidates, getStatusByUniqueKey, type TrackedSR } from '../tracking/nyc-opendata.js';
import { extractCrossStreets } from '../geo/nyc-geocoder.js';
import type { ComplaintData } from '../complaints/types.js';
import { logger } from '../utils/logger.js';
import { sanitizeInlineText, sanitizeTerminalLine, sanitizeTerminalText } from '../utils/terminal-sanitize.js';

/** Parse an NYC 311 SR reference (311-XXXXXXXX) or a bare digit run. */
function parseServiceRequestNumber(text: string): string | null {
  const match = text.match(/\b(311-\d{5,}|\d{7,})\b/i);
  return match ? match[1] : null;
}

const MODEL_NAME = 'gemini-3.1-pro-preview';

export type GenerateFn = (prompt: string) => Promise<string>;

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

/** Keep only non-blank, terminal-sanitized string and boolean entries from a parsed LLM field payload. */
function sanitizeExtractedFields(raw: unknown): Record<string, string | boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const sanitized: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof value === 'string') {
      const cleaned = sanitizeInlineText(value);
      if (cleaned.length > 0) {
        sanitized[key] = cleaned;
      }
    } else if (typeof value === 'boolean') {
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

  constructor(apiKey?: string, useBrowser = true, generateFn?: GenerateFn) {
    if (generateFn) {
      this.generateFn = generateFn;
    } else {
      const key = apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
      if (!key) {
        throw new Error('GEMINI_API_KEY or GOOGLE_API_KEY environment variable required');
      }
      const genAI = new GoogleGenerativeAI(key);
      this.generateFn = async (prompt: string) => {
        const model = genAI.getGenerativeModel({ model: MODEL_NAME });
        const result = await model.generateContent(prompt);
        return result.response.text();
      };
    }
    this.useBrowser = useBrowser;
    this.state = {
      currentComplaint: null,
      gatheredFields: {},
      messages: [],
      awaitingConfirmation: false,
      awaitingSubmissionNumber: false,
      pendingComplaintId: null,
    };
  }

  private async generate(prompt: string): Promise<string> {
    return this.generateFn(prompt);
  }

  async processMessage(userMessage: string): Promise<string> {
    this.state.messages.push({ role: 'user', content: userMessage });

    if (this.state.awaitingSubmissionNumber) {
      return this.handleSubmissionNumberResponse(userMessage);
    }

    if (this.state.awaitingConfirmation) {
      return this.handleConfirmationResponse(userMessage);
    }

    if (!this.state.currentComplaint?.type) {
      return this.classifyAndStart(userMessage);
    }

    return this.continueGathering(userMessage);
  }

  private async classifyAndStart(userMessage: string): Promise<string> {
    const prompt = buildClassificationPrompt(userMessage, this.state.messages);
    const responseText = await this.generate(prompt);

    const parsed = parseJsonResponse<{
      complaintType?: unknown;
      confidence?: number;
      extractedFields?: unknown;
      needsClarification?: boolean;
      clarificationQuestion?: unknown;
      intent?: 'history' | 'cancel';
      query?: string;
    }>(responseText);

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return "I couldn't understand that. Could you describe what you'd like to report?";
    }

    if (parsed.intent === 'history') {
      return this.handleHistoryQuery(parsed.query || '');
    }

    if (parsed.intent === 'cancel') {
      this.reset();
      return 'Okay, cancelled. What would you like to do?';
    }

    if (parsed.needsClarification && typeof parsed.clarificationQuestion === 'string') {
      const clarification = sanitizeTerminalText(parsed.clarificationQuestion).trim();
      if (clarification) {
        this.state.messages.push({ role: 'assistant', content: clarification });
        return clarification;
      }
    }

    if (
      isValidComplaintType(parsed.complaintType) &&
      typeof parsed.confidence === 'number' &&
      parsed.confidence > 0.5
    ) {
      this.state.currentComplaint = { type: parsed.complaintType };
      this.state.gatheredFields = sanitizeExtractedFields(parsed.extractedFields);

      if (this.hasAllRequiredFields()) {
        return this.showConfirmation();
      }

      const followUp = await this.generateFollowUp();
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
    if (lower === 'cancel' || lower === 'nevermind' || lower === 'never mind') {
      this.reset();
      return 'Okay, cancelled. What would you like to do?';
    }

    const isEditTurn = this.hasAllRequiredFields();
    if (isEditTurn && (lower === 'yes' || lower === 'submit' || lower === 'confirm')) {
      return this.submitComplaint();
    }

    const templateFields = [...template.requiredFields, ...template.optionalFields];
    const fieldByName = new Map(templateFields.map((f) => [f.name, f]));

    const extractPrompt = buildExtractionPrompt(template, userMessage, this.state.gatheredFields);
    const responseText = await this.generate(extractPrompt);

    const extracted = parseJsonResponse<Record<string, unknown>>(responseText);
    let changed = false;
    if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
      for (const [key, value] of Object.entries(extracted)) {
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
        const normalized = typeof value === 'string' ? sanitizeInlineText(value) : value;
        if (!isValidFieldValue(normalized)) continue;

        if (this.state.gatheredFields[key] !== normalized) {
          this.state.gatheredFields[key] = normalized;
          changed = true;
        }
      }
    }

    if (isEditTurn && !changed) {
      const fieldLabels = templateFields.map((f) => f.label).join(', ');
      const summary = buildConfirmationSummary(template, this.state.gatheredFields);
      const noChangeMessage =
        `No details were changed. You can update: ${fieldLabels}.\n${summary}`;
      this.state.awaitingConfirmation = true;
      this.state.messages.push({ role: 'assistant', content: noChangeMessage });
      return noChangeMessage;
    }

    if (this.hasAllRequiredFields()) {
      return this.showConfirmation();
    }

    const followUp = await this.generateFollowUp();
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

  private async generateFollowUp(): Promise<string> {
    const template = getTemplate(this.state.currentComplaint!.type as ComplaintType);
    const prompt = buildFollowUpPrompt(template, this.state.gatheredFields, this.state.messages);
    const response = await this.generate(prompt);
    return sanitizeTerminalText(response).trim() || 'Could you provide more details?';
  }

  private showConfirmation(): string {
    const template = getTemplate(this.state.currentComplaint!.type as ComplaintType);
    const summary = buildConfirmationSummary(template, this.state.gatheredFields);
    this.state.awaitingConfirmation = true;
    this.state.messages.push({ role: 'assistant', content: summary });
    return summary;
  }

  private async handleConfirmationResponse(userMessage: string): Promise<string> {
    const lower = userMessage.toLowerCase().trim();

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

    const complaint = createComplaint(type, this.state.gatheredFields);
    const packet = await prepareHandoff(type, this.state.gatheredFields);

    // Persist geocoded location for later status tracking.
    updateComplaint(complaint.id!, {
      ...(packet.latitude !== undefined ? { latitude: packet.latitude } : {}),
      ...(packet.longitude !== undefined ? { longitude: packet.longitude } : {}),
      ...(packet.borough ? { borough: packet.borough } : {}),
    });

    let browserOpened = false;
    if (this.useBrowser) {
      browserOpened = await openInBrowser(packet.portalUrl);
    }

    const message = formatHandoff(packet, browserOpened);

    // Await the SR number instead of pretending the complaint was filed.
    this.state.awaitingConfirmation = false;
    this.state.awaitingSubmissionNumber = true;
    this.state.pendingComplaintId = complaint.id!;
    this.state.messages.push({ role: 'assistant', content: message });
    return message;
  }

  private handleSubmissionNumberResponse(userMessage: string): string {
    const id = this.state.pendingComplaintId;
    const lower = userMessage.toLowerCase().trim();

    if (lower === 'skip' || lower === 'later' || lower === 'cancel' || lower === 'no') {
      const message =
        `No problem. It's saved as a draft (#${id}). ` +
        `Type "history" to find it later, or file it and paste the SR number then.\n\n` +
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

  private handleHistoryQuery(_query: string): string {
    return this.showHistory();
  }

  /** Format the recent-complaints list with honest, per-status labels. */
  showHistory(): string {
    const complaints = listComplaints({ limit: 15 });

    if (complaints.length === 0) {
      return "You haven't started any complaints yet.";
    }

    const lines = ['Your recent complaints:\n'];
    for (const c of complaints) {
      const template = getTemplate(c.type);
      const date = c.createdAt.toLocaleDateString();
      lines.push(`#${c.id} - ${template.displayName} - ${this.statusLabel(c)} (${date})`);
      if (c.confirmationNumber) {
        const sr = sanitizeTerminalLine(c.confirmationNumber).trim();
        if (sr) lines.push(`   SR: ${sr}`);
      }
    }
    return lines.join('\n');
  }

  private statusLabel(c: ComplaintData): string {
    const nycStatus = c.nycStatus ? sanitizeTerminalLine(c.nycStatus).trim() : '';
    if (nycStatus) return `NYC status: ${nycStatus}`;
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
      const srRef = c.confirmationNumber ? sanitizeTerminalLine(c.confirmationNumber).trim() : '';
      const label = `#${c.id} ${template.displayName}${srRef ? ` (SR ${srRef})` : ''}`;

      try {
        // Already linked to a dataset record: just refresh it.
        if (c.nycUniqueKey) {
          const sr = await getStatusByUniqueKey(c.nycUniqueKey);
          if (sr) {
            const status = sanitizeTerminalLine(sr.status);
            updateComplaint(c.id!, { nycStatus: status, nycCheckedAt: new Date() });
            lines.push(`${label}: ${status}`);
            if (sr.resolutionDescription) lines.push(`   ${sanitizeInlineText(sr.resolutionDescription)}`);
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
            filedAfter,
            windowDays: 3,
            limit: 3,
          });
        } else {
          // No coordinates (typical for intersections): match on cross streets.
          const loc = extractLocationValue(c.fields);
          const crossStreets = loc ? extractCrossStreets(loc) : null;
          if (crossStreets) {
            mode = 'cross';
            candidates = await findCandidates({
              crossStreets,
              borough: c.borough ?? undefined,
              complaintTypes: template.openDataComplaintTypes,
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
          const status = sanitizeTerminalLine(best.status);
          updateComplaint(c.id!, {
            nycUniqueKey: sanitizeTerminalLine(best.uniqueKey),
            nycStatus: status,
            nycCheckedAt: new Date(),
          });
          const how = best.distanceMeters !== undefined ? `${Math.round(best.distanceMeters)}m away` : 'cross-street match';
          lines.push(`${label}: ${status} - ${sanitizeTerminalLine(best.complaintType)} (${how})`);
          if (best.resolutionDescription) lines.push(`   ${sanitizeInlineText(best.resolutionDescription)}`);
        } else if (candidates.length > 0) {
          lines.push(`${label}: no confident match yet. Candidates:`);
          for (const cand of candidates) {
            const where = cand.distanceMeters !== undefined
              ? `${Math.round(cand.distanceMeters)}m`
              : (cand.incidentAddress ? sanitizeInlineText(cand.incidentAddress) : 'nearby');
            lines.push(`   - ${sanitizeTerminalLine(cand.complaintType)} (${sanitizeTerminalLine(cand.status)}, ${where})`);
          }
        } else {
          lines.push(`${label}: not in NYC Open Data yet (it updates ~daily). Try again tomorrow.`);
        }
      } catch (error) {
        const msg = sanitizeTerminalLine(error instanceof Error ? error.message : 'unknown error');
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
    const previousKey = sanitizeTerminalLine(complaint.nycUniqueKey);
    updateComplaint(id, {
      nycUniqueKey: null,
      nycStatus: null,
      nycCheckedAt: null,
    });
    const template = getTemplate(complaint.type);
    return `Unlinked #${id} ${template.displayName} (was key ${previousKey}). Run "track" to search for a new match.`;
  }

  reset(): void {
    this.state = {
      currentComplaint: null,
      gatheredFields: {},
      messages: [],
      awaitingConfirmation: false,
      awaitingSubmissionNumber: false,
      pendingComplaintId: null,
    };
  }

  getState(): ConversationState {
    return { ...this.state };
  }
}
