import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getTemplate } from '../../src/complaints/templates/index.js';
import {
  buildClassificationPrompt,
  buildConfirmationSummary,
  buildDeterministicFollowUp,
  buildExtractionPrompt,
  buildFollowUpPrompt,
} from '../../src/conversation/prompts.js';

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

describe('inline followUpQuestion prompts and deterministic fallback', () => {
  it('requests optional followUpQuestion in buildClassificationPrompt', () => {
    const prompt = buildClassificationPrompt('Loud music next door', []);
    assert.ok(prompt.includes('"followUpQuestion"'), prompt);
    assert.ok(prompt.includes('required:'), prompt);
    assert.ok(prompt.includes('noise-residential'), prompt);
  });

  it('includes required field labels, select options, recent turns, and followUpQuestion in buildExtractionPrompt', () => {
    const noiseTemplate = getTemplate('noise-residential');
    const prompt = buildExtractionPrompt(
      noiseTemplate,
      '420 West 42nd Street',
      {},
      [
        { role: 'user', content: 'Loud noise from my neighbor' },
        { role: 'assistant', content: 'What is the address?' },
      ]
    );
    assert.ok(prompt.includes('"followUpQuestion"'), prompt);
    assert.ok(prompt.includes('Type of noise'), prompt);
    assert.ok(prompt.includes('Loud music/party'), prompt);
    assert.ok(prompt.includes('Still needed (required):'), prompt);
    assert.ok(prompt.includes('Recent conversation:'), prompt);
    assert.ok(prompt.includes('Loud noise from my neighbor'), prompt);
    assert.ok(prompt.includes('What is the address?'), prompt);
  });

  it('formats deterministic follow-up questions for missing required fields', () => {
    const snowTemplate = getTemplate('snow-ice');
    const singleSelect = buildDeterministicFollowUp(snowTemplate, { address: '456 Broadway' });
    assert.ok(singleSelect.includes('Location type'), singleSelect);
    assert.ok(singleSelect.includes('Sidewalk'), singleSelect);
    assert.ok(singleSelect.includes('Bus stop'), singleSelect);

    const multipleMissing = buildDeterministicFollowUp(snowTemplate, {});
    assert.ok(multipleMissing.includes('Address or intersection'), multipleMissing);
    assert.ok(multipleMissing.includes('Location type'), multipleMissing);
    assert.ok(multipleMissing.includes('Sidewalk'), multipleMissing);

    const blockedTemplate = getTemplate('blocked-sidewalk');
    const questionLabel = buildDeterministicFollowUp(blockedTemplate, { address: '100 Main St' });
    assert.equal(questionLabel, 'What is blocking the sidewalk?');

    const complete = buildDeterministicFollowUp(snowTemplate, {
      address: '456 Broadway',
      locationType: 'Sidewalk',
    });
    assert.equal(complete, 'Could you provide more details?');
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

describe('buildExtractionPrompt', () => {
  it('marks optional fields, boolean type hints, select options, and null-clearing rules for heat-hot-water', () => {
    const heatTemplate = getTemplate('heat-hot-water');
    const prompt = buildExtractionPrompt(
      heatTemplate,
      'Remove my phone number and yes I contacted my landlord',
      {
        buildingAddress: '123 Main Street',
        apartmentNumber: '4B',
        issueType: 'Heat',
        scope: 'My apartment only',
        contactPhone: '555-123-4567',
      }
    );

    assert.ok(prompt.includes('- buildingAddress: Building address\n'), prompt);
    assert.ok(prompt.includes('- apartmentNumber: Apartment number\n'), prompt);
    assert.ok(
      prompt.includes('- issueType: What is missing (valid values: Heat, Hot water, Both heat and hot water)\n'),
      prompt
    );
    assert.ok(
      prompt.includes('- scope: Scope of issue (valid values: My apartment only, Entire building)\n'),
      prompt
    );
    assert.ok(
      prompt.includes('- contactPhone: Contact phone number (for HPD inspector) (optional)\n'),
      prompt
    );
    assert.ok(
      prompt.includes(
        '- landlordContacted: Have you contacted your landlord? (optional; boolean: true or false)\n'
      ),
      prompt
    );

    assert.ok(prompt.includes('For boolean fields, return JSON true or false'), prompt);
    assert.ok(
      prompt.includes('If the user asks to remove or clear an optional field, set that field to null.'),
      prompt
    );
    assert.ok(prompt.includes('Never set required fields to null.'), prompt);
  });

  it('marks optional fields and preserves select options and clearing rules for snow-ice', () => {
    const snowIceTemplate = getTemplate('snow-ice');
    const prompt = buildExtractionPrompt(
      snowIceTemplate,
      'Clear the extended area',
      {
        address: '456 Broadway',
        locationType: 'Sidewalk',
        extendedArea: 'Two blocks',
      }
    );

    assert.ok(prompt.includes('- address: Address or intersection\n'), prompt);
    assert.ok(
      prompt.includes(
        '- locationType: Location type (valid values: Sidewalk, Corner crossing/crosswalk, Fire hydrant, Bus stop)\n'
      ),
      prompt
    );
    assert.ok(
      prompt.includes(
        '- extendedArea: Extended area description (if covering multiple blocks) (optional)\n'
      ),
      prompt
    );
    assert.ok(
      prompt.includes('If the user asks to remove or clear an optional field, set that field to null.'),
      prompt
    );
    assert.ok(prompt.includes('Never set required fields to null.'), prompt);
  });
});
