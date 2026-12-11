import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getTemplate, isValidComplaintType } from '../../src/complaints/templates/index.js';
import {
  hasAllRequiredTemplateFields,
  isFieldValueValidForField,
  isPlainObject,
  mergeValidatedFields,
  sanitizeExtractedFields,
  validateClassificationResponse,
  validateStorageFields,
} from '../../src/conversation/validation.js';
import type { ComplaintType } from '../../src/complaints/types.js';

describe('template lookup hardening', () => {
  it('accepts valid complaint types and rejects unknown or prototype keys', () => {
    assert.equal(isValidComplaintType('snow-ice'), true);
    assert.equal(isValidComplaintType('heat-hot-water'), true);
    assert.equal(isValidComplaintType('unknown-type'), false);
    assert.equal(isValidComplaintType('constructor'), false);
    assert.equal(isValidComplaintType('__proto__'), false);
    assert.equal(isValidComplaintType('toString'), false);
    assert.equal(isValidComplaintType('valueOf'), false);
    assert.equal(isValidComplaintType(null), false);
    assert.equal(isValidComplaintType(123), false);
  });

  it('throws in getTemplate for unknown or prototype keys', () => {
    assert.throws(() => getTemplate('constructor' as ComplaintType), /Unknown complaint type/);
    assert.throws(() => getTemplate('toString' as ComplaintType), /Unknown complaint type/);
    assert.throws(() => getTemplate('__proto__' as ComplaintType), /Unknown complaint type/);
    assert.throws(() => getTemplate('not-a-type' as ComplaintType), /Unknown complaint type/);
  });
});

describe('sanitizeExtractedFields and mergeValidatedFields', () => {
  const snowIce = getTemplate('snow-ice');
  const heatHotWater = getTemplate('heat-hot-water');

  it('rejects non-plain objects cleanly', () => {
    assert.deepEqual(sanitizeExtractedFields(snowIce, null), {});
    assert.deepEqual(sanitizeExtractedFields(snowIce, 'string'), {});
    assert.deepEqual(sanitizeExtractedFields(snowIce, 42), {});
    assert.deepEqual(sanitizeExtractedFields(snowIce, ['Sidewalk']), {});
    assert.deepEqual(sanitizeExtractedFields(snowIce, new Date()), {});
  });

  it('strips __proto__, constructor, prototype, and undeclared keys without polluting Object.prototype', () => {
    const raw = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":{"x":1},"prototype":{"y":2},"unknownKey":"drop","address":"  123 Main St  ","locationType":"Sidewalk"}'
    );
    const clean = sanitizeExtractedFields(snowIce, raw);

    assert.deepEqual(clean, {
      address: '123 Main St',
      locationType: 'Sidewalk',
    });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(clean, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(clean, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(clean, 'unknownKey'), false);
  });

  it('trims text fields, rejects empty strings and non-strings, and validates select options', () => {
    const clean = sanitizeExtractedFields(snowIce, {
      address: '   ',
      locationType: 'Rooftop',
      extendedArea: { nested: 'obj' },
    });
    assert.deepEqual(clean, {});

    const clean2 = sanitizeExtractedFields(snowIce, {
      address: ['123 Main St'],
      locationType: '  Fire hydrant  ',
      extendedArea: '  Two blocks  ',
    });
    assert.deepEqual(clean2, {
      locationType: 'Fire hydrant',
      extendedArea: 'Two blocks',
    });
  });

  it('requires booleans for boolean fields and rejects stringified booleans', () => {
    const bad = sanitizeExtractedFields(heatHotWater, {
      address: '100 Broadway',
      issueType: 'No heat',
      scope: 'Entire building',
      landlordContacted: 'true',
    });
    assert.equal('landlordContacted' in bad, false);

    const good = sanitizeExtractedFields(heatHotWater, {
      address: '100 Broadway',
      issueType: 'No heat',
      scope: 'Entire building',
      landlordContacted: false,
    });
    assert.equal(good.landlordContacted, false);
  });

  it('merges into a clean record without mutating the original or polluting prototypes', () => {
    const existing = { address: '456 Broadway' };
    const raw = JSON.parse(
      '{"__proto__":{"pwned":true},"locationType":"Sidewalk","extra":"ignored"}'
    );
    const merged = mergeValidatedFields(existing, snowIce, raw);

    assert.deepEqual(merged, {
      address: '456 Broadway',
      locationType: 'Sidewalk',
    });
    assert.equal(({} as Record<string, unknown>).pwned, undefined);
    assert.deepEqual(existing, { address: '456 Broadway' });
  });
});

describe('hasAllRequiredTemplateFields', () => {
  const snowIce = getTemplate('snow-ice');

  it('returns false when a required text field is empty whitespace', () => {
    assert.equal(
      hasAllRequiredTemplateFields(snowIce, { address: '   ', locationType: 'Sidewalk' }),
      false
    );
  });

  it('returns false when a required select field does not match field.options', () => {
    assert.equal(
      hasAllRequiredTemplateFields(snowIce, { address: '123 Main St', locationType: 'Parking lot' }),
      false
    );
  });

  it('returns false when a required field is an object or array', () => {
    assert.equal(
      hasAllRequiredTemplateFields(snowIce, { address: { street: 'Main' }, locationType: 'Sidewalk' }),
      false
    );
    assert.equal(
      hasAllRequiredTemplateFields(snowIce, { address: ['123 Main St'], locationType: 'Sidewalk' }),
      false
    );
  });

  it('returns true when all required fields have valid values', () => {
    assert.equal(
      hasAllRequiredTemplateFields(snowIce, { address: '123 Main St', locationType: 'Sidewalk' }),
      true
    );
  });

  it('validates boolean fields accurately', () => {
    const boolField = getTemplate('heat-hot-water').optionalFields.find(
      (f) => f.name === 'landlordContacted'
    )!;
    assert.equal(isFieldValueValidForField(boolField, true), true);
    assert.equal(isFieldValueValidForField(boolField, false), true);
    assert.equal(isFieldValueValidForField(boolField, 'true'), false);
    assert.equal(isFieldValueValidForField(boolField, null), false);
  });
});

describe('validateClassificationResponse', () => {
  it('returns null for non-plain objects or unknown intents', () => {
    assert.equal(validateClassificationResponse(null), null);
    assert.equal(validateClassificationResponse([]), null);
    assert.equal(validateClassificationResponse('text'), null);
    assert.equal(validateClassificationResponse({ intent: 'delete-all' }), null);
  });

  it('handles valid intents and clarifications', () => {
    assert.deepEqual(validateClassificationResponse({ intent: 'history', query: '  recent  ' }), {
      kind: 'history',
      query: 'recent',
    });
    assert.deepEqual(validateClassificationResponse({ intent: 'cancel' }), { kind: 'cancel' });
    assert.deepEqual(
      validateClassificationResponse({
        needsClarification: true,
        clarificationQuestion: '  Which address?  ',
      }),
      { kind: 'clarification', clarificationQuestion: 'Which address?' }
    );
  });

  it('rejects unknown complaintType, prototype keys, and out-of-bounds confidence as unclassified', () => {
    assert.deepEqual(
      validateClassificationResponse({ complaintType: 'constructor', confidence: 0.95 }),
      { kind: 'unclassified' }
    );
    assert.deepEqual(
      validateClassificationResponse({ complaintType: 'not-real', confidence: 0.95 }),
      { kind: 'unclassified' }
    );
    assert.deepEqual(
      validateClassificationResponse({ complaintType: 'snow-ice', confidence: 1.5 }),
      { kind: 'unclassified' }
    );
    assert.deepEqual(
      validateClassificationResponse({ complaintType: 'snow-ice', confidence: -0.1 }),
      { kind: 'unclassified' }
    );
    assert.deepEqual(
      validateClassificationResponse({ complaintType: 'snow-ice', confidence: '0.9' }),
      { kind: 'unclassified' }
    );
  });

  it('sanitizes extractedFields on a valid classification', () => {
    const raw = JSON.parse(
      '{"complaintType":"snow-ice","confidence":0.9,"extractedFields":{"address":" 123 Main St ","locationType":"Invalid","__proto__":{"x":1},"nested":{"a":1}}}'
    );
    const result = validateClassificationResponse(raw);
    assert.deepEqual(result, {
      kind: 'complaint',
      complaintType: 'snow-ice',
      confidence: 0.9,
      extractedFields: { address: '123 Main St' },
    });
  });
});

describe('isPlainObject and validateStorageFields', () => {
  it('validates primitive fields and rejects non-primitives or dangerous keys', () => {
    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(Object.create(null)), true);
    assert.equal(isPlainObject([]), false);
    assert.equal(isPlainObject(null), false);

    assert.deepEqual(
      validateStorageFields({ a: 'str', b: true, c: null }),
      { a: 'str', b: true, c: null }
    );
    assert.throws(() => validateStorageFields({ a: { nested: 1 } }), /expected string, boolean, or null/);
    assert.throws(() => validateStorageFields({ a: ['arr'] }), /expected string, boolean, or null/);
    assert.throws(() => validateStorageFields({ a: 123 }), /expected string, boolean, or null/);
    assert.throws(
      () => validateStorageFields(JSON.parse('{"__proto__":{"a":1}}')),
      /Invalid complaint field name/
    );
    assert.throws(() => validateStorageFields(['not', 'object']), /plain object/);
  });
});
