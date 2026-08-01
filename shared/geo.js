/**
 * Geographic helpers shared by the browser app, the server poller and the tests.
 * Distances are metres, angles are degrees unless stated otherwise.
 */

const EARTH_RADIUS_M = 6371008.8;

const toRad = (deg) => (deg * Math.PI) / 180;
const toDeg = (rad) => (rad * 180) / Math.PI;

/** Great-circle distance between two `{lat, lon}` points, in metres. */
export function haversineMeters(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from `a` to `b`, normalised to [0, 360). */
export function bearingDegrees(a, b) {
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLon = toRad(b.lon - a.lon);

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

const COMPASS = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
];

/** Human friendly compass point, e.g. 200 -> "SSW". */
export function compassPoint(bearing) {
  const index = Math.round((((bearing % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS[index];
}

/** Point reached by travelling `distanceMeters` from `origin` on `bearing`. */
export function destinationPoint(origin, bearing, distanceMeters) {
  const angular = distanceMeters / EARTH_RADIUS_M;
  const lat1 = toRad(origin.lat);
  const lon1 = toRad(origin.lon);
  const brng = toRad(bearing);

  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(angular) +
      Math.cos(lat1) * Math.sin(angular) * Math.cos(brng),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(angular) * Math.cos(lat1),
      Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2),
    );

  return {
    lat: toDeg(lat2),
    lon: ((toDeg(lon2) + 540) % 360) - 180,
  };
}

/**
 * Latitude/longitude box that fully contains a circle. Used to ask flight
 * providers for the smallest useful slice of sky.
 */
export function boundingBox(center, radiusMeters) {
  const latDelta = toDeg(radiusMeters / EARTH_RADIUS_M);
  const cosLat = Math.cos(toRad(center.lat));
  // Near the poles the longitude span degenerates; clamp to the whole range.
  const lonDelta =
    Math.abs(cosLat) < 1e-6 ? 180 : toDeg(radiusMeters / (EARTH_RADIUS_M * cosLat));

  return {
    lamin: clampLat(center.lat - latDelta),
    lamax: clampLat(center.lat + latDelta),
    lomin: Math.max(-180, center.lon - Math.min(180, lonDelta)),
    lomax: Math.min(180, center.lon + Math.min(180, lonDelta)),
  };
}

function clampLat(lat) {
  return Math.max(-90, Math.min(90, lat));
}

/** True when `point` lies inside the circle. */
export function pointInCircle(point, center, radiusMeters) {
  return haversineMeters(point, center) <= radiusMeters;
}

/**
 * Ray-casting point-in-polygon for a ring of `{lat, lon}` vertices.
 * The ring may be open or closed; winding order does not matter.
 */
export function pointInPolygon(point, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;

  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const yi = ring[i].lat;
    const xi = ring[i].lon;
    const yj = ring[j].lat;
    const xj = ring[j].lon;

    const straddles = yi > point.lat !== yj > point.lat;
    if (!straddles) continue;

    const xAtLat = ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
    if (point.lon < xAtLat) inside = !inside;
  }
  return inside;
}

/**
 * Distance from the observer to the aircraft's closest point of approach,
 * assuming it holds its current track and speed.
 *
 * Returns `{ distanceMeters, secondsAway }` where `secondsAway` is clamped to
 * `[0, lookaheadSeconds]`. Aircraft without a usable track/speed fall back to
 * their current position.
 */
export function closestApproach(observer, aircraft, lookaheadSeconds) {
  const now = haversineMeters(observer, aircraft);
  const speed = Number(aircraft.groundSpeedMps);
  const track = Number(aircraft.trackDegrees);

  if (!Number.isFinite(speed) || speed <= 0 || !Number.isFinite(track)) {
    return { distanceMeters: now, secondsAway: 0 };
  }

  // Sample the projected track; a coarse pass followed by a local refinement is
  // plenty for the few-kilometre scales we care about and avoids trig edge cases.
  let best = { distanceMeters: now, secondsAway: 0 };
  const coarseStep = Math.max(1, lookaheadSeconds / 60);

  for (let t = coarseStep; t <= lookaheadSeconds; t += coarseStep) {
    const projected = destinationPoint(aircraft, track, speed * t);
    const distance = haversineMeters(observer, projected);
    if (distance < best.distanceMeters) {
      best = { distanceMeters: distance, secondsAway: t };
    }
  }

  const fineStep = coarseStep / 10;
  const from = Math.max(0, best.secondsAway - coarseStep);
  const to = Math.min(lookaheadSeconds, best.secondsAway + coarseStep);
  for (let t = from; t <= to; t += fineStep) {
    const projected = destinationPoint(aircraft, track, speed * t);
    const distance = haversineMeters(observer, projected);
    if (distance < best.distanceMeters) {
      best = { distanceMeters: distance, secondsAway: t };
    }
  }

  return best;
}
