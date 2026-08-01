import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { destinationPoint } from '../shared/geo.js';
import {
  createCircleZone,
  createPolygonZone,
  DEFAULT_SETTINGS,
  distanceToNearestZone,
  isInsideAnyZone,
  normalizeSettings,
  notificationDecision,
  snoozeUntil,
  snoozeUntilHour,
  NOTIFY_DISABLED,
  NOTIFY_NO_LOCATION,
  NOTIFY_OK,
  NOTIFY_OUTSIDE_GEOFENCE,
  NOTIFY_OUTSIDE_SCHEDULE,
  NOTIFY_SNOOZED,
  NOTIFY_STALE_LOCATION,
} from '../shared/settings.js';

const HOME = { lat: 41.9742, lon: -87.9073 };
const home = (overrides = {}) => ({ ...HOME, updatedAt: Date.now(), ...overrides });

describe('normalizeSettings', () => {
  it('fills in defaults for empty input', () => {
    const settings = normalizeSettings({});
    assert.equal(settings.enabled, DEFAULT_SETTINGS.enabled);
    assert.equal(settings.detection.radiusMeters, DEFAULT_SETTINGS.detection.radiusMeters);
    assert.deepEqual(settings.geofence.zones, []);
  });

  it('survives garbage input', () => {
    for (const input of [null, undefined, 42, 'nope', []]) {
      const settings = normalizeSettings(input);
      assert.equal(typeof settings.enabled, 'boolean');
      assert.equal(typeof settings.detection.radiusMeters, 'number');
    }
  });

  it('clamps out-of-range numbers', () => {
    const settings = normalizeSettings({
      detection: { radiusMeters: 10_000_000, lookaheadSeconds: -5 },
      quiet: { maxPerHour: 0 },
    });
    assert.equal(settings.detection.radiusMeters, 100_000);
    assert.equal(settings.detection.lookaheadSeconds, 0);
    assert.equal(settings.quiet.maxPerHour, 1);
  });

  it('keeps the altitude band coherent when min exceeds max', () => {
    const settings = normalizeSettings({
      detection: { minAltitudeMeters: 5000, maxAltitudeMeters: 1000 },
    });
    assert.ok(settings.detection.maxAltitudeMeters >= settings.detection.minAltitudeMeters);
  });

  it('drops malformed schedule windows and duplicate days', () => {
    const settings = normalizeSettings({
      schedule: { days: [1, 1, 2, 9, -1, 'x'], windows: [{ start: '08:00', end: '09:00' }, { start: 'x' }] },
    });
    assert.deepEqual(settings.schedule.days, [1, 2]);
    assert.equal(settings.schedule.windows.length, 1);
  });

  it('drops unusable zones but keeps valid ones', () => {
    const settings = normalizeSettings({
      geofence: {
        zones: [
          { type: 'circle', center: { lat: 'x', lon: 1 } },
          { type: 'polygon', ring: [{ lat: 0, lon: 0 }] },
          createCircleZone({ name: 'Home', lat: 41.97, lon: -87.9, radiusMeters: 800 }),
        ],
      },
    });
    assert.equal(settings.geofence.zones.length, 1);
    assert.equal(settings.geofence.zones[0].name, 'Home');
  });

  it('ignores an expired snooze value', () => {
    assert.equal(normalizeSettings({ snoozedUntil: 0 }).snoozedUntil, null);
    assert.equal(normalizeSettings({ snoozedUntil: 'later' }).snoozedUntil, null);
    const future = Date.now() + 60_000;
    assert.equal(normalizeSettings({ snoozedUntil: future }).snoozedUntil, future);
  });
});

describe('zone helpers', () => {
  const circle = createCircleZone({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radiusMeters: 1000 });
  const polygon = createPolygonZone({
    name: 'Park',
    ring: [
      { lat: 42.0, lon: -88.0 },
      { lat: 42.1, lon: -88.0 },
      { lat: 42.1, lon: -87.9 },
      { lat: 42.0, lon: -87.9 },
    ],
  });

  it('detects membership of circles and polygons', () => {
    assert.equal(isInsideAnyZone(HOME, [circle]), true);
    assert.equal(isInsideAnyZone(destinationPoint(HOME, 0, 2000), [circle]), false);
    assert.equal(isInsideAnyZone({ lat: 42.05, lon: -87.95 }, [polygon]), true);
    assert.equal(isInsideAnyZone({ lat: 41.0, lon: -87.95 }, [polygon]), false);
  });

  it('ignores disabled zones', () => {
    assert.equal(isInsideAnyZone(HOME, [{ ...circle, enabled: false }]), false);
  });

  it('measures distance to the nearest circular zone edge', () => {
    const away = destinationPoint(HOME, 90, 3000);
    const distance = distanceToNearestZone(away, [circle]);
    assert.ok(Math.abs(distance - 2000) < 50, `got ${distance}`);
    assert.equal(distanceToNearestZone(away, []), null);
  });
});

describe('notificationDecision', () => {
  it('allows alerts with default settings', () => {
    const decision = notificationDecision(DEFAULT_SETTINGS, { location: home() });
    assert.equal(decision.allowed, true);
    assert.equal(decision.reason, NOTIFY_OK);
  });

  it('blocks when the master switch is off', () => {
    const decision = notificationDecision({ ...DEFAULT_SETTINGS, enabled: false }, { location: home() });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, NOTIFY_DISABLED);
  });

  it('blocks while snoozed and resumes afterwards', () => {
    const now = new Date('2026-08-03T12:00:00');
    const settings = { ...DEFAULT_SETTINGS, snoozedUntil: snoozeUntil(30, now) };

    const during = notificationDecision(settings, { now, location: home() });
    assert.equal(during.reason, NOTIFY_SNOOZED);

    const after = notificationDecision(settings, {
      now: new Date(now.getTime() + 31 * 60_000),
      location: home(),
    });
    assert.equal(after.reason, NOTIFY_OK);
  });

  it('blocks outside the schedule and reports when it resumes', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      schedule: { enabled: true, days: [1], windows: [{ start: '08:00', end: '21:00' }] },
    };
    const decision = notificationDecision(settings, {
      now: new Date('2026-08-03T23:00:00'),
      location: home(),
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, NOTIFY_OUTSIDE_SCHEDULE);
    assert.ok(decision.resumesAt instanceof Date);
  });

  it('blocks outside the geofence and allows inside it', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      geofence: {
        enabled: true,
        mode: 'inside',
        maxLocationAgeSeconds: 900,
        zones: [createCircleZone({ lat: HOME.lat, lon: HOME.lon, radiusMeters: 1000 })],
      },
    };

    assert.equal(notificationDecision(settings, { location: home() }).reason, NOTIFY_OK);

    const away = { ...destinationPoint(HOME, 45, 5000), updatedAt: Date.now() };
    assert.equal(notificationDecision(settings, { location: away }).reason, NOTIFY_OUTSIDE_GEOFENCE);
  });

  it('inverts the test in "outside" mode', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      geofence: {
        enabled: true,
        mode: 'outside',
        maxLocationAgeSeconds: 900,
        zones: [createCircleZone({ lat: HOME.lat, lon: HOME.lon, radiusMeters: 1000 })],
      },
    };

    assert.equal(notificationDecision(settings, { location: home() }).reason, NOTIFY_OUTSIDE_GEOFENCE);
    const away = { ...destinationPoint(HOME, 45, 5000), updatedAt: Date.now() };
    assert.equal(notificationDecision(settings, { location: away }).reason, NOTIFY_OK);
  });

  it('needs a location before it can judge a geofence', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      geofence: {
        enabled: true,
        mode: 'inside',
        maxLocationAgeSeconds: 900,
        zones: [createCircleZone({ lat: HOME.lat, lon: HOME.lon })],
      },
    };
    assert.equal(notificationDecision(settings, { location: null }).reason, NOTIFY_NO_LOCATION);
  });

  it('refuses to trust a stale fix', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      geofence: {
        enabled: true,
        mode: 'inside',
        maxLocationAgeSeconds: 300,
        zones: [createCircleZone({ lat: HOME.lat, lon: HOME.lon, radiusMeters: 1000 })],
      },
    };
    const stale = home({ updatedAt: Date.now() - 20 * 60_000 });
    assert.equal(notificationDecision(settings, { location: stale }).reason, NOTIFY_STALE_LOCATION);
  });

  it('does not gate on location when the geofence has no active zones', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      geofence: { enabled: true, mode: 'inside', maxLocationAgeSeconds: 900, zones: [] },
    };
    assert.equal(notificationDecision(settings, { location: null }).reason, NOTIFY_OK);
  });

  it('applies the master switch before anything else', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      enabled: false,
      schedule: { enabled: true, days: [], windows: [{ start: '00:00', end: '00:01' }] },
    };
    assert.equal(notificationDecision(settings, { location: null }).reason, NOTIFY_DISABLED);
  });
});

describe('snooze helpers', () => {
  it('snoozes by minutes', () => {
    const now = new Date('2026-08-03T12:00:00');
    assert.equal(snoozeUntil(45, now) - now.getTime(), 45 * 60_000);
  });

  it('snoozes to the next occurrence of an hour', () => {
    const evening = new Date('2026-08-03T22:00:00');
    const until = new Date(snoozeUntilHour(7, evening));
    assert.equal(until.getHours(), 7);
    assert.equal(until.getDate(), evening.getDate() + 1);

    const dawn = new Date('2026-08-03T05:00:00');
    assert.equal(new Date(snoozeUntilHour(7, dawn)).getDate(), dawn.getDate());
  });
});
