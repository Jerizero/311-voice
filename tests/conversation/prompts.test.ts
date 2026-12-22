import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getTemplate } from '../../src/complaints/templates/index.js';
import { buildConfirmationSummary, buildFollowUpPrompt } from '../../src/conversation/prompts.js';

describe('boolean field formatting in conversation prompts', () => {
  const heatTemplate = getTemplate('heat-hot-water');
  const baseFields = {
    buildingAddress: '123 Main Street',
    apartmentNumber: '4B',
    issueType: 'Heat',
    scope: 'My apartment only',
  };

  it('renders false and true boolean optional fields as No and Yes in confirmation summary', () => {
    const summaryNo = buildConfirmationSummary(heatTemplate, {
      ...baseFields,
      landlordContacted: false,
    });
    assert.ok(summaryNo.includes('Have you contacted your landlord?: No'), summaryNo);
    assert.ok(!summaryNo.includes('false'), summaryNo);

    const summaryYes = buildConfirmationSummary(heatTemplate, {
      ...baseFields,
      landlordContacted: true,
    });
    assert.ok(summaryYes.includes('Have you contacted your landlord?: Yes'), summaryYes);
    assert.ok(!summaryYes.includes('true'), summaryYes);

    const summaryOmitted = buildConfirmationSummary(heatTemplate, {
      ...baseFields,
      landlordContacted: null,
    });
    assert.ok(!summaryOmitted.includes('Have you contacted your landlord?'), summaryOmitted);
  });

  it('renders false and true boolean fields as No and Yes in follow-up prompt', () => {
    const promptNo = buildFollowUpPrompt(
      heatTemplate,
      { buildingAddress: '123 Main Street', landlordContacted: false },
      []
    );
    assert.ok(promptNo.includes('- Have you contacted your landlord?: No'), promptNo);
    assert.ok(!promptNo.includes('- Have you contacted your landlord? (optional)'), promptNo);

    const promptYes = buildFollowUpPrompt(
      heatTemplate,
      { buildingAddress: '123 Main Street', landlordContacted: true },
      []
    );
    assert.ok(promptYes.includes('- Have you contacted your landlord?: Yes'), promptYes);
  });
});

describe('location verification in buildConfirmationSummary', () => {
  const snowTemplate = getTemplate('snow-ice');
  const fields = { address: '123 Broadway', locationType: 'Sidewalk' };
  const manhattan = {
    originalInput: '123 Broadway', formattedAddress: '123 Broadway, Manhattan, NY',
    latitude: 40.709, longitude: -74.011, borough: 'Manhattan' as const,
    isStandardAddress: true, locationType: 'street_address' as const, confidence: 0.9,
  };
  const brooklyn = { ...manhattan, formattedAddress: '123 Broadway, Brooklyn, NY', latitude: 40.71, longitude: -73.963, borough: 'Brooklyn' as const };

  it('renders verified address, borough, manual-pin notice, and numbered candidates', () => {
    const summary = buildConfirmationSummary(snowTemplate, fields, {
      locationInput: '123 Broadway',
      geocodeResult: { success: true, location: manhattan, alternatives: [brooklyn] },
      selectedLocation: manhattan, candidates: [manhattan, brooklyn], needsManualPin: true,
    });
    assert.ok(summary.includes('Verified address: 123 Broadway, Manhattan, NY'));
    assert.ok(summary.includes('Borough: Manhattan'));
    assert.ok(summary.includes('Manual pin required'));
    assert.ok(summary.includes('1. 123 Broadway, Manhattan, NY [selected]'));
    assert.ok(summary.includes('2. 123 Broadway, Brooklyn, NY'));
    assert.ok(summary.includes('Type a number (1-2)'));
  });

  it('renders warning mentioning track auto-matching limits on fallback or failure', () => {
    const unverified = { ...manhattan, latitude: undefined, longitude: undefined };
    const fallback = buildConfirmationSummary(snowTemplate, fields, {
      locationInput: '123 Broadway', geocodeResult: { success: true, isFallback: true, error: 'offline', location: unverified },
      selectedLocation: unverified, candidates: [], needsManualPin: false,
    });
    assert.ok(fallback.includes('Warning: Could not verify "123 Broadway"') && fallback.includes('track'));
    assert.ok(fallback.includes('"edit"') && fallback.includes('"yes"'));

    const failed = buildConfirmationSummary(snowTemplate, fields, {
      locationInput: 'somewhere weird', geocodeResult: { success: false, error: 'NYC GeoSearch timed out' },
      selectedLocation: null, candidates: [], needsManualPin: false,
    });
    assert.ok(failed.includes('NYC GeoSearch timed out') && failed.includes('track'));
  });
});
