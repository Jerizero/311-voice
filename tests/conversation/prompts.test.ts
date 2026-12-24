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
