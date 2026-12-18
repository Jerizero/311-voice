import type { ComplaintTemplate, ComplaintType, Field } from '../complaints/types.js';
import { getTemplate, isValidComplaintType } from '../complaints/templates/index.js';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type FieldValue = string | boolean | null;
export type ValidatedClassification =
  | { kind: 'history'; query: string }
  | { kind: 'cancel' }
  | { kind: 'clarification'; clarificationQuestion: string }
  | { kind: 'complaint'; complaintType: ComplaintType; confidence: number; extractedFields: Record<string, string | boolean> }
  | { kind: 'unclassified' };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isPrimitiveFieldValue(value: unknown): value is FieldValue {
  return value === null || typeof value === 'string' || typeof value === 'boolean';
}

export function sanitizeFieldValue(field: Field, value: unknown): string | boolean | undefined {
  if (field.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    const norm = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return norm === 'true' || norm === 'yes' ? true : norm === 'false' || norm === 'no' ? false : undefined;
  }
  if (field.type === 'text' && typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (field.type === 'text') return trimmed;
  if (field.type === 'select') return !field.options?.length ? trimmed : field.options.find((o) => o.toLowerCase() === trimmed.toLowerCase());
  return undefined;
}

export function hasAllRequiredTemplateFields(template: ComplaintTemplate, fields: Record<string, unknown>): boolean {
  return isPlainObject(fields) && template.requiredFields.every((f) => sanitizeFieldValue(f, fields[f.name]) !== undefined);
}

function buildFieldMap(template: ComplaintTemplate): Map<string, Field> {
  return new Map([...template.requiredFields, ...template.optionalFields].map((f) => [f.name, f]));
}

export function sanitizeExtractedFields(template: ComplaintTemplate, raw: unknown): Record<string, string | boolean> {
  const clean: Record<string, string | boolean> = {};
  if (!isPlainObject(raw)) return clean;
  const fieldMap = buildFieldMap(template);
  for (const key of Object.keys(raw)) {
    const field = !DANGEROUS_KEYS.has(key) ? fieldMap.get(key) : undefined;
    const sanitized = field ? sanitizeFieldValue(field, raw[key]) : undefined;
    if (sanitized !== undefined) clean[key] = sanitized;
  }
  return clean;
}

export function mergeValidatedFields(
  existing: Record<string, FieldValue>,
  template: ComplaintTemplate,
  rawExtracted: unknown,
  allowClear = true
): Record<string, FieldValue> {
  const fieldMap = buildFieldMap(template);
  const next: Record<string, FieldValue> = {};
  if (isPlainObject(existing)) {
    for (const key of Object.keys(existing)) {
      if (!DANGEROUS_KEYS.has(key) && fieldMap.has(key) && isPrimitiveFieldValue(existing[key])) next[key] = existing[key];
    }
  }
  if (isPlainObject(rawExtracted)) {
    for (const key of Object.keys(rawExtracted)) {
      if (DANGEROUS_KEYS.has(key) || !fieldMap.has(key)) continue;
      const val = rawExtracted[key];
      if (val === null || (typeof val === 'string' && !val.trim())) {
        if (allowClear) delete next[key];
      } else {
        const sanitized = sanitizeFieldValue(fieldMap.get(key)!, val);
        if (sanitized !== undefined) next[key] = sanitized;
      }
    }
  }
  return next;
}

export function validateClassificationResponse(raw: unknown): ValidatedClassification | null {
  if (!isPlainObject(raw)) return null;
  if (raw.intent === 'history') return { kind: 'history', query: typeof raw.query === 'string' ? raw.query.trim() : '' };
  if (raw.intent === 'cancel') return { kind: 'cancel' };
  if (raw.needsClarification === true && typeof raw.clarificationQuestion === 'string' && raw.clarificationQuestion.trim()) {
    return { kind: 'clarification', clarificationQuestion: raw.clarificationQuestion.trim() };
  }
  const confidenceValid = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence) && raw.confidence >= 0 && raw.confidence <= 1;
  if (isValidComplaintType(raw.complaintType) && confidenceValid) {
    return { kind: 'complaint', complaintType: raw.complaintType, confidence: raw.confidence as number, extractedFields: sanitizeExtractedFields(getTemplate(raw.complaintType), raw.extractedFields) };
  }
  return { kind: 'unclassified' };
}

export function validateStorageFields(fields: unknown): Record<string, FieldValue> {
  if (!isPlainObject(fields)) throw new Error('Complaint fields must be a plain object');
  const clean: Record<string, FieldValue> = {};
  for (const key of Object.keys(fields)) {
    if (DANGEROUS_KEYS.has(key)) throw new Error(`Invalid complaint field name: ${key}`);
    if (!isPrimitiveFieldValue(fields[key])) throw new Error(`Invalid value for field "${key}": expected string, boolean, or null`);
    clean[key] = fields[key];
  }
  return clean;
}
