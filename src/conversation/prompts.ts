import type { ComplaintTemplate, ConversationMessage, Field } from '../complaints/types.js';
import { getAllTemplates } from '../complaints/templates/index.js';
import { hasFieldValue, formatFieldValue } from '../complaints/fields.js';
import { hasVerifiedCoordinates, type GeocoderResult, type NYCLocation } from '../geo/nyc-geocoder.js';

export function buildClassificationPrompt(userMessage: string, history: ConversationMessage[]): string {
  const formatTemplateField = (f: Field): string =>
    f.type === 'select' && f.options ? `${f.name} [${f.options.join(' | ')}]` : f.name;

  const templateInfo = getAllTemplates()
    .map(t => {
      const required = t.requiredFields.map(formatTemplateField).join(', ');
      const optional = t.optionalFields.map(formatTemplateField).join(', ');
      const optionalPart = optional ? `; optional: ${optional}` : '';
      return `- ${t.type}: ${t.description} (required: ${required}${optionalPart})`;
    })
    .join('\n');

  const historyText = history.length > 0
    ? `\nConversation so far:\n${history.map(m => `${m.role}: ${m.content}`).join('\n')}\n`
    : '';

  return `You are a NYC 311 complaint assistant. Your job is to help users file complaints.

Available complaint types with their field names:
${templateInfo}

${historyText}
User's message: "${userMessage}"

Analyze the user's message and respond with a JSON object:
{
  "complaintType": "<type or null if unclear>",
  "confidence": <0.0 to 1.0>,
  "extractedFields": {
    "<use exact field names from the complaint type>": "<value>"
  },
  "needsClarification": <true/false>,
  "clarificationQuestion": "<question to ask if needsClarification is true>",
  "followUpQuestion": "<optional brief, friendly question asking for the next missing required field(s) if any required fields are still missing; omit if all required fields are extracted>"
}

IMPORTANT: Use the exact field names listed above (e.g., "address" not "location", "locationType" not "type").
If complaintType is identified and any required fields are still missing from extractedFields, include a concise, conversational "followUpQuestion" asking for the next missing required field(s) (mentioning valid options for select fields when helpful).

If the user is asking to check the live status or NYC updates on their filed complaint(s), respond with:
{
  "intent": "track"
}

If the user is asking to list or view their saved/local complaint history, respond with:
{
  "intent": "history",
  "query": "<specific filter keyword like location, borough, complaint type, or SR number — or empty string \"\" for general history requests>"
}

If the user wants to cancel or abandon the current complaint:
{
  "intent": "cancel"
}

Only respond with the JSON object, nothing else.`;
}

export function buildFollowUpPrompt(
  template: ComplaintTemplate,
  gatheredFields: Record<string, string | boolean | null>,
  history: ConversationMessage[]
): string {
  const required = template.requiredFields
    .filter(f => !hasFieldValue(gatheredFields[f.name]))
    .map(f => {
      if (f.type === 'select' && f.options) {
        return `- ${f.label} (options: ${f.options.join(', ')})`;
      }
      return `- ${f.label}`;
    });

  const optional = template.optionalFields
    .filter(f => !hasFieldValue(gatheredFields[f.name]))
    .map(f => `- ${f.label} (optional)`);

  const gathered = Object.entries(gatheredFields)
    .filter(([_, v]) => hasFieldValue(v))
    .map(([k, v]) => {
      const field = [...template.requiredFields, ...template.optionalFields].find(f => f.name === k);
      return `- ${field?.label || k}: ${formatFieldValue(v as string | boolean)}`;
    });

  const historyText = history.slice(-6) // Last 6 messages for context
    .map(m => `${m.role}: ${m.content}`)
    .join('\n');

  return `You are a NYC 311 complaint assistant helping gather information for a ${template.displayName} complaint.

Information gathered so far:
${gathered.length > 0 ? gathered.join('\n') : '(none yet)'}

Still needed (required):
${required.length > 0 ? required.join('\n') : '(all required fields collected!)'}

Optional information:
${optional.length > 0 ? optional.join('\n') : '(none)'}

Recent conversation:
${historyText}

Generate a natural, conversational follow-up question to gather the next piece of missing required information.
If all required fields are collected, ask if they want to add any optional information or if they're ready to review and submit.
Keep it brief and friendly.

Respond with just the question text, no JSON or formatting.`;
}

export function buildDeterministicFollowUp(
  template: ComplaintTemplate,
  gatheredFields: Record<string, string | boolean | null>
): string {
  const missing = template.requiredFields.filter(f => !hasFieldValue(gatheredFields[f.name]));
  if (missing.length === 0) {
    return 'Could you provide more details?';
  }

  const formatFieldPrompt = (field: Field): string => {
    if (field.type === 'select' && field.options && field.options.length > 0) {
      return `${field.label} (options: ${field.options.join(', ')})`;
    }
    if (field.type === 'boolean') {
      return `${field.label} (Yes/No)`;
    }
    return field.label;
  };

  if (missing.length === 1) {
    const field = missing[0];
    const trimmedLabel = field.label.trim();
    if (trimmedLabel.endsWith('?')) {
      if (field.type === 'select' && field.options && field.options.length > 0) {
        return `${trimmedLabel} (options: ${field.options.join(', ')})`;
      }
      if (field.type === 'boolean') {
        return `${trimmedLabel} (Yes/No)`;
      }
      return trimmedLabel;
    }
    return `Could you provide: ${formatFieldPrompt(field)}?`;
  }

  return `Could you provide the following details: ${missing.map(formatFieldPrompt).join('; ')}?`;
}

export function buildExtractionPrompt(
  template: ComplaintTemplate,
  userMessage: string,
  gatheredFields: Record<string, string | boolean | null>,
  history: ConversationMessage[] = []
): string {
  const allFields = [...template.requiredFields, ...template.optionalFields];
  const fieldDescriptions = allFields.map(f => {
    const hints: string[] = [];
    if (!f.required) {
      hints.push('optional');
    }
    if (f.type === 'select' && f.options) {
      hints.push(`valid values: ${f.options.join(', ')}`);
    } else if (f.type === 'boolean') {
      hints.push('boolean: true or false');
    }
    return hints.length > 0
      ? `- ${f.name}: ${f.label} (${hints.join('; ')})`
      : `- ${f.name}: ${f.label}`;
  });

  const missingRequired = template.requiredFields
    .filter(f => !hasFieldValue(gatheredFields[f.name]))
    .map(f => {
      if (f.type === 'select' && f.options) {
        return `- ${f.label} (options: ${f.options.join(', ')})`;
      }
      return `- ${f.label}`;
    });

  const historyText = history.length > 0
    ? `\nRecent conversation:\n${history.slice(-6).map(m => `${m.role}: ${m.content}`).join('\n')}\n`
    : '';

  const availableTypes = getAllTemplates().map(t => t.type).join(', ');

  return `Extract information from this user message for a ${template.displayName} complaint.

Available fields:
${fieldDescriptions.join('\n')}

Already gathered:
${JSON.stringify(gatheredFields, null, 2)}

Still needed (required):
${missingRequired.length > 0 ? missingRequired.join('\n') : '(all required fields collected)'}
${historyText}
User message: "${userMessage}"

If the user wants to cancel, abandon, or start over on this complaint, respond with:
{"intent": "cancel"}

If the user says this is actually a different complaint type (available types: ${availableTypes}), respond with:
{"intent": "switch", "complaintType": "<type>", "extractedFields": {"<field>": "<value>"}, "followUpQuestion": "<optional brief, friendly question if required fields are still missing>"}

Otherwise, extract any new or updated field values from the message.
For select fields, match to the closest valid option.
For boolean fields, return JSON true or false (not a string).
If the user asks to remove or clear an optional field, set that field to null. Never set required fields to null.
Respond with a JSON object of field names to values. Only include fields that were mentioned, cleared, or can be inferred.
If any required fields will still be missing after applying the values from this message, also include an optional top-level "followUpQuestion" string with a brief, friendly question asking for the next missing required field(s) (mentioning valid options for select fields when helpful). Omit "followUpQuestion" if all required fields will be present.

IMPORTANT: Use exact field names from the list above.

Example for illegal-parking: {"location": "45th and 9th Ave", "violationType": "Blocking fire hydrant"}
Example for snow-ice (with missing required field): {"address": "135th and Riverside", "followUpQuestion": "What type of location is this? Options: Sidewalk, Corner crossing/crosswalk, Fire hydrant, Bus stop"}`;
}

export interface ConfirmationLocationInfo {
  locationInput: string;
  geocodeResult: GeocoderResult;
  selectedLocation: NYCLocation | null;
  candidates: NYCLocation[];
  needsManualPin: boolean;
}

function formatCandidateLabel(loc: NYCLocation): string {
  const addr = loc.formattedAddress || loc.originalInput;
  if (loc.borough && !addr.toLowerCase().includes(loc.borough.toLowerCase())) {
    return `${addr} (${loc.borough})`;
  }
  return addr;
}

export function buildConfirmationSummary(
  template: ComplaintTemplate,
  fields: Record<string, string | boolean | null>,
  locationInfo?: ConfirmationLocationInfo | null
): string {
  const lines: string[] = [
    `\n${'='.repeat(50)}`,
    `📋 ${template.displayName} Complaint`,
    `${'='.repeat(50)}`,
  ];

  for (const field of template.requiredFields) {
    const value = fields[field.name];
    lines.push(`${field.label}: ${hasFieldValue(value) ? formatFieldValue(value) : '(not provided)'}`);
  }

  const optionalWithValues = template.optionalFields.filter(f => hasFieldValue(fields[f.name]));
  if (optionalWithValues.length > 0) {
    lines.push('');
    lines.push('Additional info:');
    for (const field of optionalWithValues) {
      lines.push(`  ${field.label}: ${formatFieldValue(fields[field.name] as string | boolean)}`);
    }
  }

  if (locationInfo) {
    const { locationInput, geocodeResult, selectedLocation, candidates, needsManualPin } = locationInfo;
    const isVerified = selectedLocation !== null && !geocodeResult.isFallback && hasVerifiedCoordinates(selectedLocation);
    lines.push('', 'Location verification:');
    if (isVerified) {
      lines.push(`  Verified address: ${selectedLocation.formattedAddress || locationInput}`);
      if (selectedLocation.borough) lines.push(`  Borough: ${selectedLocation.borough}`);
      if (needsManualPin) lines.push('  Manual pin required: You will need to drop/confirm the map pin on the NYC 311 portal.');
      if (candidates.length > 1) {
        lines.push('  Matching locations (type a number to switch):');
        candidates.forEach((cand, idx) => {
          lines.push(`    ${idx + 1}. ${formatCandidateLabel(cand)}${cand === selectedLocation ? ' [selected]' : ''}`);
        });
      }
    } else {
      const reason = geocodeResult.error && geocodeResult.error !== 'offline' ? ` (${geocodeResult.error})` : '';
      lines.push(`  Warning: Could not verify "${locationInput}" with NYC GeoSearch${reason}.`);
      lines.push('  Status tracking ("track") will not auto-match without verified coordinates or cross streets.');
      if (needsManualPin) lines.push('  Manual pin required: You will need to drop/confirm the map pin on the NYC 311 portal.');
      lines.push('  Type "edit" to refine the address, or "yes" to proceed with unverified text guidance.');
    }
  }

  lines.push(`${'='.repeat(50)}`, '');
  lines.push(
    locationInfo && locationInfo.candidates.length > 1
      ? `Type a number (1-${locationInfo.candidates.length}) to pick a location, "yes" to file this complaint, "edit" to make changes, or "cancel" to drop it.`
      : 'Type "yes" to file this complaint, "edit" to make changes, or "cancel" to drop it.'
  );

  return lines.join('\n');
}
