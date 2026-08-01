import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { destinationPoint } from '../shared/geo.js';
import { NotificationGate } from '../shared/gate.js';
import {
  aircraftLabel,
  describeMatch,
  findOverhead,
  formatAltitude,
  formatDistance,
  formatSpeed,
} from '../shared/overhead.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../shared/settings.js';

const OBSERVER = { lat: 41.9742, lon: -87.9073 };
const DETECTION = normalizeSettings(DEFAULT_SETTINGS).detection;

function aircraftAt(bearing, distanceMeters, overrides = {}) {
  return {
    icao24: 'abc123',
    callsign: 'TEST1',
    ...destinationPoint(OBSERVER, bearing, distanceMeters),
    altitudeMeters: 2000,
    groundSpeedMps: 0,
    trackDegrees: null,
    verticalRateMps: 0,
    onGround: false,
    ...overrides,
  };
}

describe('findOverhead', () => {
  it('matches an aircraft inside the radius', () => {
    const matches = findOverhead([aircraftAt(0, 2000)], OBSERVER, DETECTION);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].overheadNow, true);
    assert.equal(matches[0].compass, 'N');
    assert.ok(Math.abs(matches[0].distanceMeters - 2000) < 20);
  });

  it('ignores an aircraft beyond the radius', () => {
    assert.equal(findOverhead([aircraftAt(0, 20_000)], OBSERVER, DETECTION).length, 0);
  });

  it('ignores traffic above the altitude ceiling', () => {
    const cruising = aircraftAt(0, 1000, { altitudeMeters: 11_500 });
    assert.equal(findOverhead([cruising], OBSERVER, DETECTION).length, 0);
  });

  it('respects an altitude floor', () => {
    const detection = { ...DETECTION, minAltitudeMeters: 3000 };
    assert.equal(findOverhead([aircraftAt(0, 1000, { altitudeMeters: 500 })], OBSERVER, detection).length, 0);
    assert.equal(findOverhead([aircraftAt(0, 1000, { altitudeMeters: 4000 })], OBSERVER, detection).length, 1);
  });

  it('skips aircraft on the ground unless asked', () => {
    const taxiing = aircraftAt(0, 1000, { onGround: true, altitudeMeters: 0 });
    assert.equal(findOverhead([taxiing], OBSERVER, DETECTION).length, 0);
    assert.equal(findOverhead([taxiing], OBSERVER, { ...DETECTION, includeOnGround: true }).length, 1);
  });

  it('catches inbound traffic still outside the radius', () => {
    // 12 km south at 250 m/s northbound: outside the 5 km radius now, overhead
    // in under a minute.
    const inbound = aircraftAt(180, 12_000, { groundSpeedMps: 250, trackDegrees: 0 });
    const matches = findOverhead([inbound], OBSERVER, DETECTION);

    assert.equal(matches.length, 1);
    assert.equal(matches[0].overheadNow, false);
    assert.ok(matches[0].closestApproachMeters < 500);
    assert.ok(matches[0].secondsToClosest > 0 && matches[0].secondsToClosest <= DETECTION.lookaheadSeconds);
  });

  it('does not flag inbound traffic when lookahead is off', () => {
    const inbound = aircraftAt(180, 12_000, { groundSpeedMps: 250, trackDegrees: 0 });
    assert.equal(findOverhead([inbound], OBSERVER, { ...DETECTION, lookaheadSeconds: 0 }).length, 0);
  });

  it('sorts overhead traffic first, then by closest approach', () => {
    const far = aircraftAt(0, 4500, { icao24: 'far' });
    const near = aircraftAt(0, 800, { icao24: 'near' });
    const inbound = aircraftAt(180, 11_000, { icao24: 'inbound', groundSpeedMps: 250, trackDegrees: 0 });

    const matches = findOverhead([inbound, far, near], OBSERVER, DETECTION);
    assert.deepEqual(matches.map((match) => match.icao24), ['near', 'far', 'inbound']);
  });

  it('skips entries with no usable position', () => {
    const junk = [null, {}, { lat: 'x', lon: 'y' }, { lat: 41.97 }];
    assert.equal(findOverhead(junk, OBSERVER, DETECTION).length, 0);
    assert.equal(findOverhead(undefined, OBSERVER, DETECTION).length, 0);
  });

  it('keeps aircraft whose altitude is unknown', () => {
    const matches = findOverhead([aircraftAt(0, 1000, { altitudeMeters: null })], OBSERVER, DETECTION);
    assert.equal(matches.length, 1);
  });
});

describe('formatting', () => {
  it('formats distances by magnitude', () => {
    assert.equal(formatDistance(850), '850 m');
    assert.equal(formatDistance(2400), '2.4 km');
    assert.equal(formatDistance(null), '—');
    assert.equal(formatDistance(3218, 'imperial'), '2.0 mi');
    assert.equal(formatDistance(200, 'imperial'), '656 ft');
  });

  it('formats altitude in rounded feet', () => {
    assert.equal(formatAltitude(1000), '3,300 ft');
    assert.equal(formatAltitude(null), 'altitude unknown');
  });

  it('formats speed in knots', () => {
    assert.equal(formatSpeed(100), '194 kt');
    assert.equal(formatSpeed(null), '—');
  });

  it('labels aircraft by callsign, falling back to the airframe id', () => {
    assert.equal(aircraftLabel({ callsign: ' UAL245 ', icao24: 'a1b2c3' }), 'UAL245');
    assert.equal(aircraftLabel({ callsign: '   ', icao24: 'a1b2c3' }), 'A1B2C3');
    assert.equal(aircraftLabel({}), 'Unknown aircraft');
  });
});

describe('describeMatch', () => {
  it('describes an aircraft currently overhead', () => {
    const [match] = findOverhead([aircraftAt(180, 1200, { verticalRateMps: 5 })], OBSERVER, DETECTION);
    const { title, body } = describeMatch(match);

    assert.match(title, /TEST1 overhead/);
    assert.match(body, /6,550 ft/);
    assert.match(body, /climbing/);
    assert.match(body, /to the S/);
  });

  it('describes inbound traffic with a countdown', () => {
    const inbound = aircraftAt(180, 12_000, { groundSpeedMps: 250, trackDegrees: 0 });
    const [match] = findOverhead([inbound], OBSERVER, DETECTION);
    const { title, body } = describeMatch(match);

    assert.match(title, /inbound/);
    assert.match(body, /passing within/);
    assert.match(body, /in \d+s/);
  });
});

describe('NotificationGate', () => {
  const quiet = { minSecondsBetweenNotifications: 300, perAircraftCooldownSeconds: 1800, maxPerHour: 6 };
  const t0 = Date.parse('2026-08-03T12:00:00Z');
  const minutes = (n) => t0 + n * 60_000;

  it('allows the first alert', () => {
    const gate = new NotificationGate();
    assert.equal(gate.check('abc', quiet, t0).allowed, true);
  });

  it('holds a repeat for the same aircraft', () => {
    const gate = new NotificationGate();
    gate.record('abc', t0);
    assert.deepEqual(gate.check('abc', quiet, minutes(10)), { allowed: false, reason: 'aircraft-cooldown' });
    assert.equal(gate.check('abc', quiet, minutes(31)).allowed, true);
  });

  it('enforces a minimum gap between different aircraft', () => {
    const gate = new NotificationGate();
    gate.record('abc', t0);
    assert.deepEqual(gate.check('xyz', quiet, minutes(2)), { allowed: false, reason: 'min-gap' });
    assert.equal(gate.check('xyz', quiet, minutes(6)).allowed, true);
  });

  it('enforces the hourly cap and lets it roll off', () => {
    const gate = new NotificationGate();
    for (let i = 0; i < 6; i += 1) gate.record(`plane${i}`, minutes(i * 6));

    assert.deepEqual(gate.check('another', quiet, minutes(40)), { allowed: false, reason: 'hourly-cap' });
    // Once the first alert is more than an hour old there is room again.
    assert.equal(gate.check('another', quiet, minutes(61)).allowed, true);
  });

  it('round-trips through JSON so server restarts do not reset quiet time', () => {
    const gate = new NotificationGate();
    gate.record('abc', t0);

    const revived = new NotificationGate(JSON.parse(JSON.stringify(gate)));
    assert.deepEqual(revived.check('abc', quiet, minutes(5)), { allowed: false, reason: 'aircraft-cooldown' });
  });

  it('tryConsume only records when it allows', () => {
    const gate = new NotificationGate();
    assert.equal(gate.tryConsume('abc', quiet, t0).allowed, true);
    assert.equal(gate.tryConsume('abc', quiet, minutes(1)).allowed, false);
    assert.equal(gate.recent.length, 1);
  });

  it('forgets aircraft older than a day', () => {
    const gate = new NotificationGate();
    gate.record('abc', t0);
    gate.check('other', quiet, minutes(60 * 25));
    assert.equal(gate.lastByAircraft.has('abc'), false);
  });
});
