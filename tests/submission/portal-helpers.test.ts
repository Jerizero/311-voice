import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isNonTraditionalAddress } from '../../src/submission/portal-helpers.js';

describe('isNonTraditionalAddress', () => {
  it('detects intersection with "and"', () => {
    assert.equal(isNonTraditionalAddress('135th and Broadway'), true);
    assert.equal(isNonTraditionalAddress('5th Avenue and 42nd Street'), true);
  });

  it('detects bridge', () => {
    assert.equal(isNonTraditionalAddress('Brooklyn Bridge'), true);
    assert.equal(isNonTraditionalAddress('near the bridge entrance'), true);
  });

  it('detects park', () => {
    assert.equal(isNonTraditionalAddress('Central Park'), true);
  });

  it('detects plaza/square/circle', () => {
    assert.equal(isNonTraditionalAddress('Times Square'), true);
    assert.equal(isNonTraditionalAddress('Herald Plaza'), true);
    assert.equal(isNonTraditionalAddress('Columbus Circle'), true);
  });

  it('detects corner of pattern', () => {
    assert.equal(isNonTraditionalAddress('corner of 5th and Main'), true);
  });

  it('returns false for standard address', () => {
    assert.equal(isNonTraditionalAddress('123 Main Street'), false);
    assert.equal(isNonTraditionalAddress('456 Broadway'), false);
  });

  it('numbered street addresses are traditional; places and intersections are not', () => {
    const cases: [string, boolean][] = [
      ['100 Park Ave', false],
      ['5 Park Place', false],
      ['1 Washington Square N', false],
      ['37-12 90th Street', false],
      ['2 Columbus Circle', false],
      ['123 Broadway, SoHo', false],
      ['200 Central Park South', false],
      ['31-10 Steinway St, Astoria', false],
      ['50 Bridge St, Brooklyn', false],
      ['41-15 44th St', false],
      ['37-12 90th St, Queens', false],
      ['100 West 42nd St', false],
      ['135th and Broadway', true],
      ['5th Avenue and 42nd Street', true],
      ['100 Park Ave and 42nd Street', true],
      ['corner of 5th and Main', true],
      ['Washington Square Park', true],
      ['Union Square', true],
      ['Brooklyn Bridge', true],
    ];
    for (const [input, expected] of cases) {
      assert.equal(isNonTraditionalAddress(input), expected, input);
    }
  });
});
