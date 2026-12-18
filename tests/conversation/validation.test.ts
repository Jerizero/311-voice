import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getTemplate, isValidComplaintType } from '../../src/complaints/templates/index.js';
import { hasAllRequiredTemplateFields, isPlainObject, mergeValidatedFields, sanitizeExtractedFields, sanitizeFieldValue, validateClassificationResponse, validateStorageFields } from '../../src/conversation/validation.js';
import type { ComplaintType } from '../../src/complaints/types.js';

describe('template lookup & validation', () => {
  const snowIce = getTemplate('snow-ice');
  const heatHotWater = getTemplate('heat-hot-water');

  it('validates complaint types and throws on unknown or prototype keys', () => {
    assert.equal(isValidComplaintType('snow-ice'), true);
    for (const bad of ['unknown-type', 'constructor', '__proto__', 'toString', null, 123]) assert.equal(isValidComplaintType(bad), false);
    for (const bad of ['constructor', 'toString', '__proto__', 'not-a-type']) assert.throws(() => getTemplate(bad as ComplaintType), /Unknown complaint type/);
  });

  it('sanitizes and merges extracted fields without prototype pollution', () => {
    for (const bad of [null, 'str', 42, ['Sidewalk'], new Date()]) assert.deepEqual(sanitizeExtractedFields(snowIce, bad), {});
    const raw = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"x":1},"prototype":{"y":2},"unknown":"drop","address":"  123 Main St  ","locationType":"Rooftop","extendedArea":{"a":1}}');
    assert.deepEqual(sanitizeExtractedFields(snowIce, raw), { address: '123 Main St' });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.deepEqual(sanitizeExtractedFields(snowIce, { address: '   ', locationType: '  fire HYDRANT  ', extendedArea: ['bad'] }), { locationType: 'Fire hydrant' });
    assert.deepEqual(sanitizeExtractedFields(heatHotWater, { apartmentNumber: 4, buildingAddress: Infinity, landlordContacted: 'true' }), { apartmentNumber: '4', landlordContacted: true });
    assert.equal(sanitizeExtractedFields(heatHotWater, { landlordContacted: false }).landlordContacted, false);

    const existing = { address: '456 Broadway', extendedArea: 'Corner' };
    assert.deepEqual(mergeValidatedFields(existing, snowIce, JSON.parse('{"__proto__":{"pwned":true},"locationType":"sidewalk","extra":"ignored"}')), { address: '456 Broadway', extendedArea: 'Corner', locationType: 'Sidewalk' });
    assert.deepEqual(mergeValidatedFields(existing, snowIce, { extendedArea: null }), { address: '456 Broadway' });
    assert.deepEqual(mergeValidatedFields(existing, snowIce, { extendedArea: '' }), { address: '456 Broadway' });
    assert.deepEqual(mergeValidatedFields({ landlordContacted: true }, heatHotWater, { landlordContacted: 'no' }), { landlordContacted: false });
    assert.equal(({} as Record<string, unknown>).pwned, undefined);
    assert.deepEqual(existing, { address: '456 Broadway', extendedArea: 'Corner' });
  });

  it('checks required template fields and validates classification & storage payloads', () => {
    assert.equal(hasAllRequiredTemplateFields(snowIce, { address: '   ', locationType: 'Sidewalk' }), false);
    assert.equal(hasAllRequiredTemplateFields(snowIce, { address: '123 Main St', locationType: 'Parking lot' }), false);
    assert.equal(hasAllRequiredTemplateFields(snowIce, { address: { s: 1 }, locationType: 'Sidewalk' }), false);
    assert.equal(hasAllRequiredTemplateFields(snowIce, { address: '123 Main St', locationType: 'Sidewalk' }), true);
    const boolField = heatHotWater.optionalFields.find((f) => f.name === 'landlordContacted')!;
    assert.equal(sanitizeFieldValue(boolField, false), false);
    for (const [input, expected] of [['true', true], [' Yes ', true], ['false', false], [' NO ', false], ['maybe', undefined], [1, undefined]] as const) assert.equal(sanitizeFieldValue(boolField, input), expected);

    assert.equal(validateClassificationResponse(null), null);
    assert.deepEqual(validateClassificationResponse({ intent: 'delete-all' }), { kind: 'unclassified' });
    assert.deepEqual(validateClassificationResponse({ intent: 'complaint', complaintType: 'snow-ice', confidence: 0.95 }), { kind: 'complaint', complaintType: 'snow-ice', confidence: 0.95, extractedFields: {} });
    assert.deepEqual(validateClassificationResponse({ intent: 'history', query: ' recent ' }), { kind: 'history', query: 'recent' });
    assert.deepEqual(validateClassificationResponse({ intent: 'cancel' }), { kind: 'cancel' });
    assert.deepEqual(validateClassificationResponse({ needsClarification: true, clarificationQuestion: ' Which? ' }), { kind: 'clarification', clarificationQuestion: 'Which?' });
    for (const bad of [{ complaintType: 'constructor', confidence: 0.95 }, { complaintType: 'not-real', confidence: 0.95 }, { complaintType: 'snow-ice', confidence: 1.5 }, { complaintType: 'snow-ice', confidence: -0.1 }, { complaintType: 'snow-ice', confidence: '0.9' }]) {
      assert.deepEqual(validateClassificationResponse(bad), { kind: 'unclassified' });
    }
    assert.deepEqual(validateClassificationResponse(JSON.parse('{"complaintType":"snow-ice","confidence":0.9,"extractedFields":{"address":" 123 Main St ","locationType":"Bad","__proto__":{"x":1}}}')), { kind: 'complaint', complaintType: 'snow-ice', confidence: 0.9, extractedFields: { address: '123 Main St' } });

    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(Object.create(null)), true);
    assert.equal(isPlainObject([]), false);
    assert.deepEqual(validateStorageFields({ a: 'str', b: true, c: null }), { a: 'str', b: true, c: null });
    assert.throws(() => validateStorageFields({ a: { nested: 1 } }), /expected string, boolean, or null/);
    assert.throws(() => validateStorageFields(JSON.parse('{"__proto__":{"a":1}}')), /Invalid complaint field name/);
    assert.throws(() => validateStorageFields(['arr']), /plain object/);
  });
});
