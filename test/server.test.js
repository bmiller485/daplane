import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../server/index.js';
import { Poller } from '../server/poller.js';
import { CachedProvider, ProviderError, providers } from '../server/providers.js';
import { Store } from '../server/store.js';
import { createCircleZone, DEFAULT_SETTINGS, normalizeSettings, snoozeUntil } from '../shared/settings.js';

const OBSERVER = { lat: 41.9742, lon: -87.9073, updatedAt: Date.now() };

/* ------------------------------------------------------------------ Providers */

describe('MockProvider', () => {
  it('produces usable aircraft around the observer', async () => {
    const provider = new providers.MockProvider();
    const aircraft = await provider.fetchAircraft({ lat: OBSERVER.lat, lon: OBSERVER.lon, radiusMeters: 20_000 });

    assert.ok(aircraft.length > 0);
    for (const state of aircraft) {
      assert.equal(typeof state.icao24, 'string');
      assert.ok(Number.isFinite(state.lat) && Number.isFinite(state.lon));
      assert.ok(Number.isFinite(state.altitudeMeters));
      assert.equal(state.onGround, false);
    }
  });

  it('moves aircraft as the clock advances', async () => {
    let now = 1_700_000_000_000;
    const provider = new providers.MockProvider({ now: () => now });

    const [first] = await provider.fetchAircraft({ lat: OBSERVER.lat, lon: OBSERVER.lon });
    now += 60_000;
    const [later] = await provider.fetchAircraft({ lat: OBSERVER.lat, lon: OBSERVER.lon });

    assert.notEqual(first.lat, later.lat);
  });
});

describe('OpenSky normalisation', () => {
  it('maps the positional state array onto our shape', async () => {
    const state = [
      'a1b2c3', 'UAL245  ', 'United States', 1_700_000_000, 1_700_000_001,
      -87.9, 41.97, 1800, false, 205.4, 271.2, -3.9, null, 1850, '1200', false, 0,
    ];

    const provider = new providers.OpenSkyProvider({
      fetchImpl: async () => new Response(JSON.stringify({ time: 1, states: [state] }), { status: 200 }),
    });

    const [aircraft] = await provider.fetchAircraft({ lat: 41.97, lon: -87.9, radiusMeters: 10_000 });
    assert.equal(aircraft.icao24, 'a1b2c3');
    assert.equal(aircraft.callsign, 'UAL245');
    assert.equal(aircraft.lat, 41.97);
    assert.equal(aircraft.altitudeMeters, 1850, 'prefers geometric altitude');
    assert.equal(aircraft.groundSpeedMps, 205.4);
    assert.equal(aircraft.onGround, false);
  });

  it('turns a 429 into a retryable ProviderError', async () => {
    const provider = new providers.OpenSkyProvider({
      fetchImpl: async () =>
        new Response('slow down', { status: 429, headers: { 'x-rate-limit-retry-after-seconds': '42' } }),
    });

    await assert.rejects(
      () => provider.fetchAircraft({ lat: 41.97, lon: -87.9, radiusMeters: 10_000 }),
      (error) => error instanceof ProviderError && error.retryAfterSeconds === 42,
    );
  });
});

describe('adsb.fi normalisation', () => {
  it('converts feet, knots and feet-per-minute', async () => {
    const provider = new providers.AdsbFiProvider({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ac: [
              { hex: 'abc123', flight: 'SWA1701 ', lat: 41.97, lon: -87.9, alt_baro: 5000, gs: 250, track: 90, baro_rate: 1000, seen: 3 },
              { hex: 'onground', lat: 41.9, lon: -87.9, alt_baro: 'ground', gs: 12, track: 200 },
            ],
          }),
          { status: 200 },
        ),
    });

    const [flying, parked] = await provider.fetchAircraft({ lat: 41.97, lon: -87.9, radiusMeters: 10_000 });

    assert.equal(flying.callsign, 'SWA1701');
    assert.ok(Math.abs(flying.altitudeMeters - 1524) < 1);
    assert.ok(Math.abs(flying.groundSpeedMps - 128.6) < 0.2);
    assert.ok(Math.abs(flying.verticalRateMps - 5.08) < 0.01);
    assert.equal(parked.onGround, true);
    assert.equal(parked.altitudeMeters, 0);
  });
});

describe('CachedProvider', () => {
  it('serves repeat requests from cache', async () => {
    let calls = 0;
    const cached = new CachedProvider({
      name: 'counter',
      fetchAircraft: async () => {
        calls += 1;
        return [];
      },
    });

    const query = { lat: 41.9742, lon: -87.9073, radiusMeters: 10_000 };
    await cached.fetchAircraft(query);
    await cached.fetchAircraft({ ...query, lat: 41.9744 }); // same 2-decimal cell
    assert.equal(calls, 1);
  });

  it('serves stale data rather than failing when the upstream errors', async () => {
    let calls = 0;
    const cached = new CachedProvider(
      {
        name: 'flaky',
        fetchAircraft: async () => {
          calls += 1;
          if (calls === 1) return [{ icao24: 'first' }];
          throw new ProviderError('rate limited', { status: 429, retryAfterSeconds: 30 });
        },
      },
      { ttlMs: 0 },
    );

    const query = { lat: 41.97, lon: -87.9, radiusMeters: 10_000 };
    assert.equal((await cached.fetchAircraft(query))[0].icao24, 'first');
    assert.equal((await cached.fetchAircraft(query))[0].icao24, 'first', 'stale but useful');
  });

  it('propagates the error when there is nothing cached', async () => {
    const cached = new CachedProvider({
      name: 'broken',
      fetchAircraft: async () => {
        throw new ProviderError('nope', { status: 500 });
      },
    });
    await assert.rejects(() => cached.fetchAircraft({ lat: 0, lon: 0, radiusMeters: 1000 }));
  });
});

/* --------------------------------------------------------------------- Store */

describe('Store', () => {
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'daplane-store-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates clients on demand and persists them', async () => {
    const path = join(dir, 'db.json');
    const store = await new Store(path).load();

    store.setSettings('client-a', { ...DEFAULT_SETTINGS, enabled: false });
    store.setLocation('client-a', { lat: 1, lon: 2, updatedAt: 123 });
    await store.close();

    const reopened = await new Store(path).load();
    const client = reopened.getClient('client-a');
    assert.equal(client.settings.enabled, false);
    assert.deepEqual(client.location, { lat: 1, lon: 2, updatedAt: 123 });
  });

  it('normalises whatever it is handed', async () => {
    const store = await new Store(join(dir, 'db2.json')).load();
    const settings = store.setSettings('client-b', { detection: { radiusMeters: 'huge' } });
    assert.equal(settings.detection.radiusMeters, DEFAULT_SETTINGS.detection.radiusMeters);
  });
});

/* -------------------------------------------------------------------- Poller */

describe('Poller', () => {
  const overheadAircraft = [
    {
      icao24: 'over01',
      callsign: 'TEST1',
      lat: OBSERVER.lat + 0.005,
      lon: OBSERVER.lon,
      altitudeMeters: 1500,
      groundSpeedMps: 100,
      trackDegrees: 180,
      verticalRateMps: 0,
      onGround: false,
    },
  ];

  function harness({ settings = DEFAULT_SETTINGS, location = OBSERVER, aircraft = overheadAircraft } = {}) {
    const sent = [];
    let fetches = 0;

    const store = {
      clients: {
        c1: {
          id: 'c1',
          settings: normalizeSettings(settings),
          location,
          subscription: { endpoint: 'https://push.example/abc' },
          gate: { lastByAircraft: {}, recent: [] },
        },
      },
      listClients() {
        return Object.values(this.clients);
      },
      updateClient(id, patch) {
        Object.assign(this.clients[id], patch);
      },
    };

    const provider = {
      name: 'test',
      fetchAircraft: async () => {
        fetches += 1;
        return aircraft;
      },
    };

    const push = {
      send: async (client, payload) => {
        sent.push(payload);
        return { sent: true };
      },
    };

    return {
      poller: new Poller({ store, provider, push }),
      store,
      sent,
      get fetches() {
        return fetches;
      },
    };
  }

  it('notifies for an aircraft overhead', async () => {
    const h = harness();
    const [result] = await h.poller.tick();

    assert.equal(result.state, 'notified');
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].title, /TEST1/);
    assert.equal(h.sent[0].data.icao24, 'over01');
  });

  it('does not call the provider at all while muted', async () => {
    const h = harness({ settings: { ...DEFAULT_SETTINGS, enabled: false } });
    const [result] = await h.poller.tick();

    assert.equal(result.state, 'muted');
    assert.equal(h.fetches, 0, 'a muted client should cost no API credits');
    assert.equal(h.sent.length, 0);
  });

  it('stays quiet while snoozed', async () => {
    const h = harness({ settings: { ...DEFAULT_SETTINGS, snoozedUntil: snoozeUntil(30) } });
    const [result] = await h.poller.tick();
    assert.equal(result.state, 'muted');
    assert.match(result.detail, /Snoozed/);
  });

  it('stays quiet outside the geofence', async () => {
    const h = harness({
      settings: {
        ...DEFAULT_SETTINGS,
        geofence: {
          enabled: true,
          mode: 'inside',
          maxLocationAgeSeconds: 900,
          zones: [createCircleZone({ lat: 40, lon: -80, radiusMeters: 1000 })],
        },
      },
    });

    const [result] = await h.poller.tick();
    assert.equal(result.state, 'muted');
    assert.equal(h.fetches, 0);
  });

  it('reports a clear sky without notifying', async () => {
    const h = harness({ aircraft: [] });
    const [result] = await h.poller.tick();
    assert.equal(result.state, 'clear');
    assert.equal(h.sent.length, 0);
  });

  it('suppresses a repeat pass of the same aircraft', async () => {
    const h = harness();
    await h.poller.tick();
    const [second] = await h.poller.tick();

    assert.equal(second.state, 'held');
    assert.equal(h.sent.length, 1, 'per-aircraft cooldown should hold the second alert');
  });

  it('skips clients with no push subscription', async () => {
    const h = harness();
    h.store.clients.c1.subscription = null;
    assert.deepEqual(await h.poller.tick(), []);
  });

  it('keeps going when one client throws', async () => {
    const h = harness();
    h.store.clients.c1.settings = normalizeSettings(DEFAULT_SETTINGS);
    h.poller.provider = {
      name: 'boom',
      fetchAircraft: async () => {
        throw new Error('upstream down');
      },
    };

    const [result] = await h.poller.tick();
    assert.equal(result.state, 'error');
    assert.match(result.detail, /upstream down/);
  });
});

/* ----------------------------------------------------------------- HTTP API */

describe('HTTP API', () => {
  let dir;
  let server;
  let base;
  let app;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'daplane-api-'));
    app = await createApp({
      DAPLANE_DB: join(dir, 'db.json'),
      DAPLANE_PROVIDER: 'mock',
      DAPLANE_POLL_SECONDS: '60',
    });

    server = createServer(app.handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server.close();
    await app.store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const json = async (path, options) => {
    const response = await fetch(`${base}${path}`, options);
    return { status: response.status, body: await response.json() };
  };

  const post = (path, payload) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  it('serves the app shell', async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(await response.text(), /daplane/);
  });

  it('serves the shared modules the browser imports', async () => {
    const response = await fetch(`${base}/shared/settings.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
  });

  it('refuses to escape the static roots', async () => {
    const response = await fetch(`${base}/../package.json`, { redirect: 'manual' });
    assert.notEqual(response.status, 200);
  });

  it('exposes a push key and provider in the config', async () => {
    const { status, body } = await json('/api/config');
    assert.equal(status, 200);
    assert.equal(body.provider, 'mock');
    assert.ok(body.vapidPublicKey, 'VAPID keys should be generated on first run');
    assert.equal(body.pollSeconds, 60);
  });

  it('round-trips settings for a client', async () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      detection: { ...DEFAULT_SETTINGS.detection, radiusMeters: 7500 },
      schedule: { enabled: true, days: [1, 2], windows: [{ start: '06:00', end: '10:00' }] },
    };

    const saved = await json('/api/settings', { ...post('', {}), method: 'PUT', body: JSON.stringify({ clientId: 'c1', settings }) });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.settings.detection.radiusMeters, 7500);

    const loaded = await json('/api/settings?clientId=c1');
    assert.deepEqual(loaded.body.settings.schedule.days, [1, 2]);
    assert.equal(loaded.body.pushEnabled, false);
  });

  it('requires a clientId', async () => {
    const { status, body } = await json('/api/settings');
    assert.equal(status, 400);
    assert.match(body.error, /clientId/);
  });

  it('stores a location fix', async () => {
    const { status, body } = await json(
      '/api/location',
      post('', { clientId: 'c1', lat: OBSERVER.lat, lon: OBSERVER.lon, accuracyMeters: 12 }),
    );
    assert.equal(status, 200);
    assert.equal(body.location.lat, OBSERVER.lat);
    assert.ok(body.location.updatedAt > 0);
  });

  it('rejects a location without coordinates', async () => {
    const { status } = await json('/api/location', post('', { clientId: 'c1' }));
    assert.equal(status, 400);
  });

  it('returns traffic, matches and the gating decision', async () => {
    // A fresh client, so the restrictive schedule saved above does not apply.
    const { status, body } = await json(`/api/flights?clientId=c3&lat=${OBSERVER.lat}&lon=${OBSERVER.lon}`);

    assert.equal(status, 200);
    assert.equal(body.provider, 'mock');
    assert.ok(body.aircraftCount > 0);
    assert.equal(body.decision.allowed, true);
    assert.ok(Array.isArray(body.matches));
    for (const match of body.matches) {
      assert.ok(match.description.title.length > 0);
      assert.ok(Number.isFinite(match.distanceMeters));
    }
  });

  it('reports why it would stay quiet', async () => {
    await json('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'c2', settings: { ...DEFAULT_SETTINGS, enabled: false } }),
    });

    const { body } = await json(`/api/flights?clientId=c2&lat=${OBSERVER.lat}&lon=${OBSERVER.lon}`);
    assert.equal(body.decision.allowed, false);
    assert.equal(body.decision.reason, 'disabled');
  });

  it('needs coordinates to look at the sky', async () => {
    const { status } = await json('/api/flights?clientId=never-seen');
    assert.equal(status, 400);
  });

  it('registers and clears a push subscription', async () => {
    const subscription = {
      endpoint: 'https://push.example/endpoint',
      keys: { p256dh: 'key', auth: 'auth' },
    };

    assert.equal((await json('/api/push/subscribe', post('', { clientId: 'c1', subscription }))).status, 200);
    assert.equal((await json('/api/settings?clientId=c1')).body.pushEnabled, true);

    assert.equal((await json('/api/push/unsubscribe', post('', { clientId: 'c1' }))).status, 200);
    assert.equal((await json('/api/settings?clientId=c1')).body.pushEnabled, false);
  });

  it('rejects a subscription with no endpoint', async () => {
    const { status } = await json('/api/push/subscribe', post('', { clientId: 'c1', subscription: {} }));
    assert.equal(status, 400);
  });

  it('404s unknown routes and rejects bad JSON', async () => {
    assert.equal((await json('/api/nope')).status, 404);
    const bad = await fetch(`${base}/api/location`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    });
    assert.equal(bad.status, 400);
  });
});
