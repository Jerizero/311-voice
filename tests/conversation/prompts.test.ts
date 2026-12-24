import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getTemplate } from '../../src/complaints/templates/index.js';
import { getAllTemplates } from '../../src/complaints/templates/index.js';
import { buildConfirmationSummary, buildFollowUpPrompt } from '../../src/conversation/prompts.js';
import { buildClassificationPrompt } from '../../src/conversation/prompts.js';
import type { ConversationMessage } from '../../src/complaints/types.js';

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

describe('buildClassificationPrompt', () => {
  const countOccurrences = (text: string, needle: string): number =>
    text.split(needle).length - 1;

  it('omits Conversation so far when history is empty and includes userMessage once', () => {
    const msg = 'There is a pothole on 5th Ave';
    const prompt = buildClassificationPrompt(msg, []);

    assert.ok(!prompt.includes('Conversation so far:'), prompt);
    assert.ok(prompt.includes(`User's message: "${msg}"`), prompt);
    assert.equal(countOccurrences(prompt, msg), 1);
  });

  it('excludes a trailing matching user message without mutating caller history', () => {
    const msg = 'Snow on the sidewalk at 123 Main St';
    const history: ConversationMessage[] = [{ role: 'user', content: msg }];
    const snapshot = history.map(m => ({ ...m }));

    const prompt = buildClassificationPrompt(msg, history);

    assert.deepEqual(history, snapshot);
    assert.ok(!prompt.includes('Conversation so far:'), prompt);
    assert.equal(countOccurrences(prompt, msg), 1);
  });

  it('caps prior history at 6 messages and preserves 6 prior entries when trailing duplicate is excluded', () => {
    const current = 'Current turn complaint text';
    const history: ConversationMessage[] = [];
    for (let i = 1; i <= 10; i++) {
      const label = String(i).padStart(2, '0');
      history.push({ role: i % 2 === 1 ? 'user' : 'assistant', content: `prior-msg-${label}` });
    }
    history.push({ role: 'user', content: current });
    const snapshot = history.map(m => ({ ...m }));

    const prompt = buildClassificationPrompt(current, history);

    assert.deepEqual(history, snapshot);
    assert.ok(prompt.includes('Conversation so far:'), prompt);
    for (let i = 1; i <= 4; i++) {
      const label = String(i).padStart(2, '0');
      assert.ok(!prompt.includes(`prior-msg-${label}`), `should exclude prior-msg-${label}`);
    }
    for (let i = 5; i <= 10; i++) {
      const label = String(i).padStart(2, '0');
      assert.ok(prompt.includes(`prior-msg-${label}`), `should include prior-msg-${label}`);
    }
    assert.equal(countOccurrences(prompt, current), 1);
  });

  it('retains a trailing assistant message even if its content matches userMessage', () => {
    const msg = 'Same text';
    const history: ConversationMessage[] = [{ role: 'assistant', content: msg }];

    const prompt = buildClassificationPrompt(msg, history);

    assert.ok(prompt.includes('Conversation so far:'), prompt);
    assert.ok(prompt.includes(`assistant: ${msg}`), prompt);
    assert.equal(countOccurrences(prompt, msg), 2);
  });

  it('includes all static complaint templates consistently across calls', () => {
    const first = buildClassificationPrompt('first message', []);
    const second = buildClassificationPrompt('second message', []);

    for (const template of getAllTemplates()) {
      assert.ok(first.includes(`- ${template.type}: ${template.description}`), template.type);
      assert.ok(second.includes(`- ${template.type}: ${template.description}`), template.type);
    }
  });
});
