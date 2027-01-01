import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getTemplate } from '../../src/complaints/templates/index.js';
import {
  buildConfirmationSummary,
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
