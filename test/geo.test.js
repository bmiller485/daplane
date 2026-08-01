import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bearingDegrees,
  boundingBox,
  closestApproach,
  compassPoint,
  destinationPoint,
  haversineMeters,
  pointInCircle,
  pointInPolygon,
} from '../shared/geo.js';

const OHARE = { lat: 41.9742, lon: -87.9073 };
const MIDWAY = { lat: 41.7868, lon: -87.7522 };

describe('haversineMeters', () => {
  it('measures a known city-scale distance', () => {
    // O'Hare to Midway is roughly 24 km.
    const distance = haversineMeters(OHARE, MIDWAY);
    assert.ok(distance > 23_000 && distance < 25_000, `got ${distance}`);
  });

  it('is zero for the same point and symmetric', () => {
    assert.equal(haversineMeters(OHARE, OHARE), 0);
    assert.ok(Math.abs(haversineMeters(OHARE, MIDWAY) - haversineMeters(MIDWAY, OHARE)) < 1e-6);
  });
});

describe('bearingDegrees / compassPoint', () => {
  it('points north for a point directly above', () => {
    const north = { lat: OHARE.lat + 0.5, lon: OHARE.lon };
    assert.ok(Math.abs(bearingDegrees(OHARE, north)) < 0.001);
    assert.equal(compassPoint(bearingDegrees(OHARE, north)), 'N');
  });

  it('points east for a point directly right', () => {
    const east = { lat: OHARE.lat, lon: OHARE.lon + 0.5 };
    assert.ok(Math.abs(bearingDegrees(OHARE, east) - 90) < 0.5);
    assert.equal(compassPoint(bearingDegrees(OHARE, east)), 'E');
  });

  it('maps degrees onto sixteen compass points', () => {
    assert.equal(compassPoint(0), 'N');
    assert.equal(compassPoint(180), 'S');
    assert.equal(compassPoint(225), 'SW');
    assert.equal(compassPoint(359), 'N');
    assert.equal(compassPoint(-90), 'W');
  });
});

describe('destinationPoint', () => {
  it('round-trips with haversineMeters', () => {
    const target = destinationPoint(OHARE, 42, 12_000);
    assert.ok(Math.abs(haversineMeters(OHARE, target) - 12_000) < 1);
    assert.ok(Math.abs(bearingDegrees(OHARE, target) - 42) < 0.1);
  });
});

describe('boundingBox', () => {
  it('contains the circle it was built from', () => {
    const box = boundingBox(OHARE, 5000);
    for (const bearing of [0, 45, 90, 135, 180, 225, 270, 315]) {
      const edge = destinationPoint(OHARE, bearing, 5000);
      assert.ok(edge.lat >= box.lamin && edge.lat <= box.lamax, `lat out of box at ${bearing}`);
      assert.ok(edge.lon >= box.lomin && edge.lon <= box.lomax, `lon out of box at ${bearing}`);
    }
  });

  it('clamps at the poles instead of producing nonsense', () => {
    const box = boundingBox({ lat: 90, lon: 0 }, 50_000);
    assert.ok(box.lamax <= 90);
    assert.ok(box.lomin >= -180 && box.lomax <= 180);
  });
});

describe('pointInCircle', () => {
  it('includes the boundary and excludes beyond it', () => {
    const edge = destinationPoint(OHARE, 90, 1000);
    assert.equal(pointInCircle(edge, OHARE, 1001), true);
    assert.equal(pointInCircle(edge, OHARE, 999), false);
  });
});

describe('pointInPolygon', () => {
  const square = [
    { lat: 41.9, lon: -87.9 },
    { lat: 42.0, lon: -87.9 },
    { lat: 42.0, lon: -87.8 },
    { lat: 41.9, lon: -87.8 },
  ];

  it('detects inside and outside', () => {
    assert.equal(pointInPolygon({ lat: 41.95, lon: -87.85 }, square), true);
    assert.equal(pointInPolygon({ lat: 41.95, lon: -87.95 }, square), false);
    assert.equal(pointInPolygon({ lat: 42.5, lon: -87.85 }, square), false);
  });

  it('handles a concave shape', () => {
    const u = [
      { lat: 0, lon: 0 },
      { lat: 0, lon: 4 },
      { lat: 4, lon: 4 },
      { lat: 4, lon: 3 },
      { lat: 1, lon: 3 },
      { lat: 1, lon: 1 },
      { lat: 4, lon: 1 },
      { lat: 4, lon: 0 },
    ];
    assert.equal(pointInPolygon({ lat: 0.5, lon: 2 }, u), true);
    assert.equal(pointInPolygon({ lat: 3, lon: 2 }, u), false);
  });

  it('rejects degenerate rings', () => {
    assert.equal(pointInPolygon({ lat: 0, lon: 0 }, []), false);
    assert.equal(pointInPolygon({ lat: 0, lon: 0 }, [{ lat: 0, lon: 0 }]), false);
  });
});

describe('closestApproach', () => {
  it('projects an inbound aircraft to a near miss', () => {
    // 10 km due south, tracking north at 200 m/s: overhead in about 50 s.
    const aircraft = {
      ...destinationPoint(OHARE, 180, 10_000),
      groundSpeedMps: 200,
      trackDegrees: 0,
    };

    const result = closestApproach(OHARE, aircraft, 120);
    assert.ok(result.distanceMeters < 200, `expected a near miss, got ${result.distanceMeters}`);
    assert.ok(Math.abs(result.secondsAway - 50) < 5, `expected ~50s, got ${result.secondsAway}`);
  });

  it('reports the current distance for an outbound aircraft', () => {
    const aircraft = {
      ...destinationPoint(OHARE, 180, 10_000),
      groundSpeedMps: 200,
      trackDegrees: 180, // heading away
    };

    const result = closestApproach(OHARE, aircraft, 120);
    assert.equal(result.secondsAway, 0);
    assert.ok(Math.abs(result.distanceMeters - 10_000) < 50);
  });

  it('falls back to the current position without speed or track', () => {
    const aircraft = { ...destinationPoint(OHARE, 90, 3000), groundSpeedMps: null, trackDegrees: null };
    const result = closestApproach(OHARE, aircraft, 300);
    assert.equal(result.secondsAway, 0);
    assert.ok(Math.abs(result.distanceMeters - 3000) < 5);
  });

  it('does not look past the lookahead window', () => {
    const aircraft = {
      ...destinationPoint(OHARE, 180, 100_000),
      groundSpeedMps: 200,
      trackDegrees: 0,
    };
    const result = closestApproach(OHARE, aircraft, 60);
    assert.ok(result.distanceMeters > 80_000, 'should still be far away within 60 s');
  });
});
