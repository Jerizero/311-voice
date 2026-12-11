import type { ComplaintTemplate, ComplaintType, Field } from '../complaints/types.js';
import { getTemplate, isValidComplaintType } from '../complaints/templates/index.js';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type FieldValue = string | boolean | null;

export type ValidatedClassification =
  | { kind: 'history'; query: string }
  | { kind: 'cancel' }
  | { kind: 'clarification'; clarificationQuestion: string }
  | {
      kind: 'complaint';
      complaintType: ComplaintType;
      confidence: number;
      extractedFields: Record<string, string | boolean>;
    }
  | { kind: 'unclassified' };

/** Check whether a value is a plain JSON object (not null, array, or class instance). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Check whether a value is a valid primitive complaint field value. */
export function isPrimitiveFieldValue(value: unknown): value is FieldValue {
  return value === null || typeof value === 'string' || typeof value === 'boolean';
}

/**
 * Validate and sanitize a single extracted value against its template Field definition.
 * Returns the sanitized value, or undefined if the value is invalid for the field.
 */
export function sanitizeFieldValue(field: Field, value: unknown): string | boolean | undefined {
  if (field.type === 'text') {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  if (field.type === 'boolean') {
    return typeof value === 'boolean' ? value : undefined;
  }

  if (field.type === 'select') {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (field.options && field.options.length > 0) {
      return field.options.includes(trimmed) ? trimmed : undefined;
    }
    return trimmed;
  }

  return undefined;
}

/** Check whether a value satisfies a declared template Field's type and constraints. */
export function isFieldValueValidForField(field: Field, value: unknown): boolean {
  return sanitizeFieldValue(field, value) !== undefined;
}

/** Check whether all required fields of a template have valid, non-empty values. */
export function hasAllRequiredTemplateFields(
  template: ComplaintTemplate,
  fields: Record<string, unknown>
): boolean {
  if (!isPlainObject(fields)) return false;
  return template.requiredFields.every((f) => isFieldValueValidForField(f, fields[f.name]));
}

function buildFieldMap(template: ComplaintTemplate): Map<string, Field> {
  const map = new Map<string, Field>();
  for (const field of [...template.requiredFields, ...template.optionalFields]) {
    map.set(field.name, field);
  }
  return map;
}

/**
 * Validate and sanitize an LLM-extracted fields payload against a complaint template.
 * Rejects non-plain objects, ignores prototype-polluting keys, drops undeclared keys,
 * and validates each value against its declared field type.
 */
export function sanitizeExtractedFields(
  template: ComplaintTemplate,
  raw: unknown
): Record<string, string | boolean> {
  const clean: Record<string, string | boolean> = {};
  if (!isPlainObject(raw)) {
    return clean;
  }

  const fieldMap = buildFieldMap(template);
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    const field = fieldMap.get(key);
    if (!field) continue;

    const sanitized = sanitizeFieldValue(field, raw[key]);
    if (sanitized !== undefined) {
      clean[key] = sanitized;
    }
  }

  return clean;
}

/**
 * Merge newly extracted fields into existing gathered fields using an explicit
 * allowlisted key assignment into a clean record (no Object.assign on untrusted input).
 */
export function mergeValidatedFields(
  existing: Record<string, FieldValue>,
  template: ComplaintTemplate,
  rawExtracted: unknown
): Record<string, FieldValue> {
  const fieldMap = buildFieldMap(template);
  const next: Record<string, FieldValue> = {};

  if (isPlainObject(existing)) {
    for (const key of Object.keys(existing)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (!fieldMap.has(key)) continue;
      const val = existing[key];
      if (isPrimitiveFieldValue(val)) {
        next[key] = val;
      }
    }
  }

  const sanitized = sanitizeExtractedFields(template, rawExtracted);
  for (const key of Object.keys(sanitized)) {
    next[key] = sanitized[key];
  }

  return next;
}

/**
 * Validate a parsed JSON classification response from the LLM.
 * Returns null if the payload is not a plain object or has an invalid intent.
 */
export function validateClassificationResponse(raw: unknown): ValidatedClassification | null {
  if (!isPlainObject(raw)) {
    return null;
  }

  if (raw.intent !== undefined && raw.intent !== null) {
    if (raw.intent === 'history') {
      const query = typeof raw.query === 'string' ? raw.query.trim() : '';
      return { kind: 'history', query };
    }
    if (raw.intent === 'cancel') {
      return { kind: 'cancel' };
    }
    return null;
  }

  if (
    raw.needsClarification === true &&
    typeof raw.clarificationQuestion === 'string' &&
    raw.clarificationQuestion.trim().length > 0
  ) {
    return {
      kind: 'clarification',
      clarificationQuestion: raw.clarificationQuestion.trim(),
    };
  }

  const confidenceValid =
    typeof raw.confidence === 'number' &&
    Number.isFinite(raw.confidence) &&
    raw.confidence >= 0 &&
    raw.confidence <= 1;

  if (isValidComplaintType(raw.complaintType) && confidenceValid) {
    const template = getTemplate(raw.complaintType);
    const extractedFields = sanitizeExtractedFields(template, raw.extractedFields);
    return {
      kind: 'complaint',
      complaintType: raw.complaintType,
      confidence: raw.confidence as number,
      extractedFields,
    };
  }

  return { kind: 'unclassified' };
}

/**
 * Defense-in-depth validation for complaint fields persisted to SQLite.
 * Ensures the input is a plain object without dangerous keys and with only
 * primitive (string | boolean | null) values.
 */
export function validateStorageFields(fields: unknown): Record<string, FieldValue> {
  if (!isPlainObject(fields)) {
    throw new Error('Complaint fields must be a plain object');
  }

  const clean: Record<string, FieldValue> = {};
  for (const key of Object.keys(fields)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new Error(`Invalid complaint field name: ${key}`);
    }
    const value = fields[key];
    if (!isPrimitiveFieldValue(value)) {
      throw new Error(`Invalid value for field "${key}": expected string, boolean, or null`);
    }
    clean[key] = value;
  }

  return clean;
}
