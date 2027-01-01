import { afterEach, describe, it } from 'node:test';
import { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import {
  validatePortalUrl,
  getBrowserOpenCommand,
  sanitizeChildEnv,
  openInBrowser,
  formatHandoff,
  extractLocationValue,
  prepareHandoff,
  type HandoffPacket,
} from '../../src/submission/assisted.js';
import { getAllTemplates, getTemplate } from '../../src/complaints/templates/index.js';
import { PORTAL_URLS } from '../../src/submission/selectors.js';

class FakeChildProcess extends EventEmitter {
  unrefCalled = false;
  unref(): this {
    this.unrefCalled = true;
    return this;
  }
}

describe('validatePortalUrl', () => {
  it('accepts DEFAULT_PORTAL and all configured PORTAL_URLS', () => {
    assert.equal(
      validatePortalUrl('https://portal.311.nyc.gov'),
      'https://portal.311.nyc.gov/'
    );
    for (const [type, url] of Object.entries(PORTAL_URLS)) {
      const normalized = validatePortalUrl(url);
      assert.equal(normalized, new URL(url).toString(), `expected valid URL for ${type}`);
    }
  });

  it('rejects non-HTTPS schemes', () => {
    const disallowed = [
      'http://portal.311.nyc.gov/article/?kanumber=KA-01397',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ftp://portal.311.nyc.gov/',
    ];
    for (const url of disallowed) {
      assert.equal(validatePortalUrl(url), null, url);
    }
  });

  it('rejects disallowed hosts and non-default ports', () => {
    const disallowed = [
      'https://example.com/',
      'https://portal.311.nyc.gov.evil.com/article/',
      'https://evilportal.311.nyc.gov/',
      'https://311.nyc.gov/',
      'https://portal.311.nyc.gov:8443/article/',
    ];
    for (const url of disallowed) {
      assert.equal(validatePortalUrl(url), null, url);
    }
  });

  it('rejects URLs with embedded credentials', () => {
    const disallowed = [
      'https://user:pass@portal.311.nyc.gov/',
      'https://user@portal.311.nyc.gov/article/',
      'https://:pass@portal.311.nyc.gov/',
    ];
    for (const url of disallowed) {
      assert.equal(validatePortalUrl(url), null, url);
    }
  });

  it('rejects URLs containing control characters', () => {
    const disallowed = [
      'https://portal.311.nyc.gov/article/?q=a\nb',
      'https://portal.311.nyc.gov/article/?q=a\rb',
      'https://portal.311.nyc.gov/article/?q=a\tb',
      'https://portal.311.nyc.gov/article/?q=a\u0000b',
      'https://portal.311.nyc.gov/article/?q=a\u001fb',
      'https://portal.311.nyc.gov/article/?q=a\u007fb',
    ];
    for (const url of disallowed) {
      assert.equal(validatePortalUrl(url), null, JSON.stringify(url));
    }
  });

  it('rejects malformed or empty URLs', () => {
    assert.equal(validatePortalUrl(''), null);
    assert.equal(validatePortalUrl('not-a-url'), null);
  });
});

describe('getBrowserOpenCommand', () => {
  const url = 'https://portal.311.nyc.gov/article/?kanumber=KA-01397';

  it('uses open on darwin', () => {
    assert.deepEqual(getBrowserOpenCommand(url, 'darwin'), {
      cmd: 'open',
      args: [url],
    });
  });

  it('uses rundll32.exe without cmd.exe on win32', () => {
    assert.deepEqual(getBrowserOpenCommand(url, 'win32'), {
      cmd: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', url],
    });
  });

  it('uses xdg-open on linux', () => {
    assert.deepEqual(getBrowserOpenCommand(url, 'linux'), {
      cmd: 'xdg-open',
      args: [url],
    });
  });
});

describe('openInBrowser', () => {
  const strippedEnvKeys = new Set([
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'BROWSER',
    'NODE_OPTIONS',
    'NODE_TLS_REJECT_UNAUTHORIZED',
  ]);
  const savedStrippedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    savedStrippedEnv.clear();
    for (const key of Object.keys(process.env)) {
      if (strippedEnvKeys.has(key.toUpperCase())) {
        savedStrippedEnv.set(key, process.env[key]);
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    for (const [key, value] of savedStrippedEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    savedStrippedEnv.clear();
  });

  it('returns false without spawning for invalid URLs', async () => {
    let called = false;
    const opened = await openInBrowser('https://evil.example.com/', {
      spawnFn: () => {
        called = true;
        return new FakeChildProcess();
      },
    });
    assert.equal(opened, false);
    assert.equal(called, false);
  });

  it('spawns detached opener, calls unref on spawn, and resolves true', async () => {
    const child = new FakeChildProcess();
    let captured: { cmd: string; args: readonly string[]; options: unknown } | undefined;

    const promise = openInBrowser('https://portal.311.nyc.gov', {
      platform: 'win32',
      spawnFn: (cmd, args, options) => {
        captured = { cmd, args, options };
        queueMicrotask(() => child.emit('spawn'));
        return child;
      },
    });

    const opened = await promise;
    assert.equal(opened, true);
    assert.equal(child.unrefCalled, true);
    assert.deepEqual(captured, {
      cmd: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', 'https://portal.311.nyc.gov/'],
      options: { detached: true, stdio: 'ignore' },
    });

    // Late error after spawn must remain handled and not crash the process.
    assert.doesNotThrow(() => {
      child.emit('error', new Error('late failure'));
    });
  });

  it('resolves false on ENOENT spawn error without throwing', async () => {
    const child = new FakeChildProcess();

    const opened = await openInBrowser(PORTAL_URLS['snow-ice'], {
      platform: 'linux',
      spawnFn: () => {
        queueMicrotask(() => {
          const err = Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' });
          child.emit('error', err);
        });
        return child;
      },
    });

    assert.equal(opened, false);
    assert.equal(child.unrefCalled, false);
  });

  it('resolves false when a real child_process.spawn fails with ENOENT', async () => {
    const opened = await openInBrowser(PORTAL_URLS['snow-ice'], {
      spawnFn: (_cmd, args, options) =>
        spawn('nonexistent-browser-opener-binary-311-voice', args, options),
    });

    assert.equal(opened, false);
  });

  it('resolves false if spawn throws synchronously', async () => {
    const opened = await openInBrowser(PORTAL_URLS['snow-ice'], {
      spawnFn: () => {
        throw new Error('sync spawn failure');
      },
    });

    assert.equal(opened, false);
  });

  it('strips dangerous loader, runtime, and browser override env vars before spawning', async () => {
    const dangerousKeys = [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'DYLD_LIBRARY_PATH',
      'BROWSER',
      'NODE_OPTIONS',
      'NODE_TLS_REJECT_UNAUTHORIZED',
    ] as const;

    const saved = new Map<string, string | undefined>();
    for (const key of dangerousKeys) {
      saved.set(key, process.env[key]);
      process.env[key] = `injected_${key}`;
    }

    try {
      const child = new FakeChildProcess();
      let capturedEnv: NodeJS.ProcessEnv | undefined;

      const opened = await openInBrowser('https://portal.311.nyc.gov', {
        platform: 'linux',
        spawnFn: (_cmd, _args, options) => {
          capturedEnv = options.env;
          queueMicrotask(() => child.emit('spawn'));
          return child;
        },
      });

      assert.equal(opened, true);
      assert.ok(capturedEnv, 'expected explicit env object passed to spawnFn');
      for (const key of dangerousKeys) {
        assert.equal(capturedEnv[key], undefined, `expected ${key} to be stripped`);
      }
      if (process.env.PATH !== undefined) {
        assert.equal(capturedEnv.PATH, process.env.PATH);
      }
    } finally {
      for (const key of dangerousKeys) {
        const prev = saved.get(key);
        if (prev === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prev;
        }
      }
    }
  });
});

describe('sanitizeChildEnv', () => {
  it('removes dangerous keys case-insensitively while preserving safe variables', () => {
    const cleaned = sanitizeChildEnv({
      PATH: '/usr/bin',
      HOME: '/home/user',
      LD_PRELOAD: '/tmp/evil.so',
      LD_LIBRARY_PATH: '/tmp/lib',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      DYLD_LIBRARY_PATH: '/tmp/dylib',
      BROWSER: '/tmp/evil-browser',
      NODE_OPTIONS: '--require /tmp/evil.js',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      browser: '/tmp/lowercase-browser',
    });

    assert.deepEqual(cleaned, {
      PATH: '/usr/bin',
      HOME: '/home/user',
    });
  });
});

describe('formatHandoff', () => {
  const packet: HandoffPacket = {
    type: 'snow-ice',
    displayName: 'Snow or Ice',
    portalUrl: PORTAL_URLS['snow-ice'],
    locationInput: '123 Main Street',
    needsManualPin: false,
    geocodeConfidence: 0.9,
    description: 'Snow or Ice at 123 Main Street.',
    fields: [],
  };

  it('shows fallback portal URL when browserOpened is false', () => {
    const output = formatHandoff(packet, false);
    assert.ok(output.includes(`1. Open the NYC 311 form: ${packet.portalUrl}`));
  });

  it('confirms browser launch when browserOpened is true', () => {
    const output = formatHandoff(packet, true);
    assert.ok(output.includes('1. I opened the NYC 311 form in your browser.'));
    assert.ok(!output.includes(packet.portalUrl));
  });

  it('includes portal URL when browserOpened is true and includeUrl is true', () => {
    const output = formatHandoff(packet, true, { includeUrl: true });
    assert.ok(output.includes('1. I opened the NYC 311 form in your browser.'));
    assert.ok(output.includes(packet.portalUrl));
  });

  it('uses search-page guidance for all search-mapped complaint types', () => {
    const searchTypes = [
      { type: 'noise-residential', displayName: 'Noise - Residential' },
      { type: 'rodent', displayName: 'Rodent Sighting' },
      { type: 'pothole', displayName: 'Pothole / Street Condition' },
      { type: 'graffiti', displayName: 'Graffiti' },
    ] as const;

    for (const { type, displayName } of searchTypes) {
      const searchPacket: HandoffPacket = {
        ...packet,
        type,
        displayName,
        portalUrl: PORTAL_URLS[type],
      };

      const openedOutput = formatHandoff(searchPacket, true);
      assert.ok(
        openedOutput.includes('NYC 311 search page'),
        `expected search page copy for ${type} when browserOpened=true`
      );
      assert.ok(
        openedOutput.includes(`select the matching ${displayName} report form`),
        `expected select-form guidance for ${type} when browserOpened=true`
      );
      assert.ok(!openedOutput.includes('I opened the NYC 311 form'));
      assert.ok(!openedOutput.includes(searchPacket.portalUrl));

      const openedWithUrl = formatHandoff(searchPacket, true, { includeUrl: true });
      assert.ok(openedWithUrl.includes(searchPacket.portalUrl));

      const fallbackOutput = formatHandoff(searchPacket, false);
      assert.ok(
        fallbackOutput.includes('NYC 311 search page'),
        `expected search page copy for ${type} when browserOpened=false`
      );
      assert.ok(fallbackOutput.includes(searchPacket.portalUrl));
    }
  });

  it('renders non-empty collected fields above the description without duplicating location and omits header when empty', () => {
    const emptyOutput = formatHandoff(packet, false);
    assert.ok(!emptyOutput.includes('Details to enter:'));

    const withFields: HandoffPacket = {
      ...packet,
      type: 'noise-residential',
      displayName: 'Noise - Residential',
      portalUrl: PORTAL_URLS['noise-residential'],
      fields: [
        { label: 'Address', value: '123 Main Street' },
        { label: 'Noise Type', value: 'Loud Music/Party' },
        { label: 'Additional Details', value: 'Bass vibrating walls' },
      ],
    };

    const output = formatHandoff(withFields, false);
    assert.ok(output.includes('Details to enter:'));
    assert.ok(!output.includes('- Address: 123 Main Street'), 'location already shown in step 2 should not repeat');
    assert.ok(output.includes('Noise Type: Loud Music/Party'));
    assert.ok(output.includes('Additional Details: Bass vibrating walls'));
    assert.ok(
      output.indexOf('Details to enter:') < output.indexOf('3. Paste this into the description box:'),
      'expected collected fields above copy-paste description'
    );
  });

  it('does not treat /searchable-article as a search page URL', () => {
    const output = formatHandoff(
      { ...packet, portalUrl: 'https://portal.311.nyc.gov/searchable-article/?id=1' },
      true
    );
    assert.ok(output.includes('1. I opened the NYC 311 form in your browser.'));
    assert.ok(!output.includes('NYC 311 search page'));
  });

  it('formats boolean handoff field values as Yes/No instead of true/false', () => {
    const output = formatHandoff(
      {
        ...packet,
        fields: [
          { label: 'Have you contacted your landlord?', value: false as unknown as string },
          { label: 'Recurring issue', value: true as unknown as string },
        ],
      },
      false
    );
    assert.ok(output.includes('- Have you contacted your landlord?: No'), `got: ${output}`);
    assert.ok(output.includes('- Recurring issue: Yes'), `got: ${output}`);
    assert.ok(!output.includes(': false') && !output.includes(': true'));
  });
});

describe('extractLocationValue and template locationField', () => {
  it('resolves a declared required locationField for every registered template', () => {
    const allTemplates = getAllTemplates();
    assert.equal(allTemplates.length, 10);

    for (const template of allTemplates) {
      const requiredNames = template.requiredFields.map((f) => f.name);
      assert.ok(
        requiredNames.includes(template.locationField),
        `${template.type}: locationField "${template.locationField}" must be in requiredFields`
      );

      const fields = { [template.locationField]: '  123 Main Street  ' };
      assert.equal(extractLocationValue(fields, template), '123 Main Street', `${template.type} with template`);
      assert.equal(extractLocationValue(fields), '123 Main Street', `${template.type} without template`);
    }
  });

  it('prefers template.locationField over legacy fallback keys and handles empty values', () => {
    const customTemplate = { ...getTemplate('heat-hot-water'), locationField: 'customLocation' };
    assert.equal(
      extractLocationValue({ customLocation: ' 456 Oak Ave ', address: '123 Main St' }, customTemplate),
      '456 Oak Ave'
    );
    assert.equal(extractLocationValue({ buildingAddress: '   ' }, getTemplate('heat-hot-water')), null);
    assert.equal(extractLocationValue({ buildingAddress: null }), null);
  });
});

describe('prepareHandoff for heat-hot-water', () => {
  it('geocodes buildingAddress, avoids duplicating it, and formats boolean fields', async () => {
    const prevOffline = process.env.GEO_OFFLINE;
    process.env.GEO_OFFLINE = '1';
    try {
      const baseFields = {
        buildingAddress: '  123 Main Street  ',
        apartmentNumber: '4B',
        issueType: 'Heat',
        scope: 'My apartment only',
      };

      const packetFalse = await prepareHandoff('heat-hot-water', {
        ...baseFields,
        landlordContacted: false,
      });

      assert.equal(packetFalse.locationInput, '123 Main Street');
      assert.equal(packetFalse.formattedAddress, '123 Main Street, New York, NY');
      assert.ok(packetFalse.geocodeConfidence > 0);
      assert.ok(packetFalse.description.startsWith('No Heat or Hot Water at 123 Main Street, New York, NY.'));
      assert.ok(!packetFalse.description.includes('Building address:'));
      assert.ok(packetFalse.description.includes('Have you contacted your landlord?: No'));
      assert.ok(!packetFalse.description.includes('false'));
      assert.deepEqual(
        packetFalse.fields.find((f) => f.label === 'Have you contacted your landlord?'),
        { label: 'Have you contacted your landlord?', value: 'No' }
      );

      const formatted = formatHandoff(packetFalse, false);
      assert.ok(formatted.includes('2. In the address box, enter "123 Main Street, New York, NY"'));
      assert.ok(!formatted.includes('2. Enter the location on the form.'));

      const packetTrue = await prepareHandoff('heat-hot-water', {
        ...baseFields,
        landlordContacted: true,
      });
      assert.ok(packetTrue.description.includes('Have you contacted your landlord?: Yes'));
      assert.deepEqual(
        packetTrue.fields.find((f) => f.label === 'Have you contacted your landlord?'),
        { label: 'Have you contacted your landlord?', value: 'Yes' }
      );
    } finally {
      if (prevOffline === undefined) {
        delete process.env.GEO_OFFLINE;
      } else {
        process.env.GEO_OFFLINE = prevOffline;
      }
    }
  });
});

describe('prepareHandoff', () => {
  const originalGeoOffline = process.env.GEO_OFFLINE;
  afterEach(() => {
    if (originalGeoOffline === undefined) delete process.env.GEO_OFFLINE;
    else process.env.GEO_OFFLINE = originalGeoOffline;
  });

  it('sets needsManualPin: false and omits bridge notes for standard NYC street addresses', async () => {
    process.env.GEO_OFFLINE = '1';
    const addresses = [
      '123 Broadway, SoHo',
      '200 Central Park South',
      '2 Columbus Circle',
      '31-10 Steinway St, Astoria',
      '100 Park Ave',
      '50 Bridge St, Brooklyn',
      '41-15 44th St',
      '37-12 90th St, Queens',
      '100 West 42nd St',
    ];
    for (const address of addresses) {
      const handoff = await prepareHandoff('snow-ice', { address });
      assert.equal(handoff.needsManualPin, false, address);
      assert.ok(!handoff.description.includes('pedestrian bridge'), address);
      assert.ok(!handoff.description.includes('non-standard location'), address);
    }
  });

  it('keeps needsManualPin: true and bridge note for non-traditional landmarks and bridges', async () => {
    process.env.GEO_OFFLINE = '1';
    const bridge = await prepareHandoff('snow-ice', { address: 'Brooklyn Bridge' });
    assert.equal(bridge.needsManualPin, true);
    assert.ok(bridge.description.includes('pedestrian bridge/walkway'));

    for (const place of ['Central Park', 'Times Square', '135th and Broadway']) {
      const handoff = await prepareHandoff('snow-ice', { address: place });
      assert.equal(handoff.needsManualPin, true, place);
      assert.ok(handoff.description.includes('non-standard location'), place);
      assert.ok(!handoff.description.includes('pedestrian bridge'), place);
    }
  });

  it('reuses pre-resolved location or null without calling GeoSearch and sets geocodeVerified', async () => {
    delete process.env.GEO_OFFLINE;
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => { fetchCalls++; throw new Error('unexpected fetch'); }) as typeof fetch;
    try {
      const verified = await prepareHandoff('snow-ice', { address: '123 Broadway', locationType: 'Sidewalk' }, {
        originalInput: '123 Broadway', formattedAddress: '123 Broadway, Brooklyn, NY',
        latitude: 40.71, longitude: -73.963, borough: 'Brooklyn',
        isStandardAddress: true, locationType: 'street_address', confidence: 0.92,
      });
      assert.equal(fetchCalls, 0);
      assert.equal(verified.geocodeVerified, true);
      assert.equal(verified.borough, 'Brooklyn');
      assert.equal(verified.latitude, 40.71);
      assert.equal(verified.longitude, -73.963);

      const failed = await prepareHandoff('snow-ice', { address: '123 Broadway' }, null);
      assert.equal(fetchCalls, 0);
      assert.equal(failed.geocodeVerified, false);
      assert.equal(failed.latitude, undefined);

      process.env.GEO_OFFLINE = '1';
      const fallback = await prepareHandoff('snow-ice', { address: '123 Main Street' });
      assert.equal(fallback.geocodeVerified, false);
      assert.equal(fallback.formattedAddress, '123 Main Street, New York, NY');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
