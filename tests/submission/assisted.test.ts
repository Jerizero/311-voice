import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.GEO_OFFLINE = '1';

import { prepareHandoff } from '../../src/submission/assisted.js';
import type { ComplaintType } from '../../src/complaints/types.js';

describe('prepareHandoff defense-in-depth', () => {
  it('never writes [object Object] into description or fields when given non-primitive values', async () => {
    const packet = await prepareHandoff('snow-ice', {
      address: '123 Main St',
      locationType: { bad: 'object' } as unknown as string,
      extendedArea: ['an', 'array'] as unknown as string,
    });

    assert.equal(packet.locationInput, '123 Main St');
    assert.ok(!packet.description.includes('[object Object]'), `got: ${packet.description}`);
    assert.ok(!packet.description.includes('an,array'), `got: ${packet.description}`);
    assert.deepEqual(packet.fields, [{ label: 'Address or intersection', value: '123 Main St' }]);
  });

  it('handles non-string location values safely without crashing', async () => {
    const packet = await prepareHandoff('snow-ice', {
      address: { street: '123 Main St' } as unknown as string,
      locationType: 'Sidewalk',
    });

    assert.equal(packet.locationInput, null);
    assert.ok(!packet.description.includes('[object Object]'));
    assert.deepEqual(packet.fields, [{ label: 'Location type', value: 'Sidewalk' }]);
  });

  it('rejects invalid complaint types', async () => {
    await assert.rejects(
      () => prepareHandoff('constructor' as ComplaintType, { address: '123 Main St' }),
      /Unknown complaint type/
    );
  });
});
