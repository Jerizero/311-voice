import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import {
  validatePortalUrl,
  getBrowserOpenCommand,
  openInBrowser,
  formatHandoff,
  prepareHandoff,
  type HandoffPacket,
} from '../../src/submission/assisted.js';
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
});
