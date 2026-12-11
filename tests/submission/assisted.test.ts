import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
process.env.GEO_OFFLINE = '1';
import { prepareHandoff } from '../../src/submission/assisted.js';
import type { ComplaintType } from '../../src/complaints/types.js';

describe('prepareHandoff defense-in-depth', () => {
  it('skips non-primitive field values and rejects invalid complaint types', async () => {
    const packet = await prepareHandoff('snow-ice', {
      address: '123 Main St',
      locationType: { bad: 'object' } as unknown as string,
      extendedArea: ['an', 'array'] as unknown as string,
    });
    assert.equal(packet.locationInput, '123 Main St');
    assert.ok(!packet.description.includes('[object Object]') && !packet.description.includes('an,array'));
    assert.deepEqual(packet.fields, [{ label: 'Address or intersection', value: '123 Main St' }]);

    const badLoc = await prepareHandoff('snow-ice', { address: { street: '123' } as unknown as string, locationType: 'Sidewalk' });
    assert.equal(badLoc.locationInput, null);
    assert.ok(!badLoc.description.includes('[object Object]'));
    await assert.rejects(() => prepareHandoff('constructor' as ComplaintType, { address: '123 Main St' }), /Unknown complaint type/);
  });
});
