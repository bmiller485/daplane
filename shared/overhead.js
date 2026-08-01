/**
 * Turns a list of aircraft states into the subset that counts as "overhead",
 * plus the descriptive bits the notification needs.
 */

import { bearingDegrees, closestApproach, compassPoint, haversineMeters } from './geo.js';

/**
 * @typedef {object} Aircraft
 * @property {string} icao24         unique airframe id
 * @property {string} [callsign]
 * @property {number} lat
 * @property {number} lon
 * @property {number|null} altitudeMeters   barometric/geometric altitude
 * @property {number|null} groundSpeedMps
 * @property {number|null} trackDegrees
 * @property {number|null} verticalRateMps
 * @property {boolean} onGround
 * @property {string|null} [originCountry]
 * @property {number|null} [lastContact]    epoch seconds
 */

/**
 * @param {Aircraft[]} aircraft
 * @param {{lat: number, lon: number}} observer
 * @param {object} detection normalised `settings.detection`
 * @returns {object[]} matches, nearest first
 */
export function findOverhead(aircraft, observer, detection) {
  const {
    radiusMeters,
    maxAltitudeMeters,
    minAltitudeMeters,
    lookaheadSeconds,
    includeOnGround,
  } = detection;

  const matches = [];

  for (const state of aircraft ?? []) {
    if (!state || !Number.isFinite(state.lat) || !Number.isFinite(state.lon)) continue;
    if (state.onGround && !includeOnGround) continue;

    const altitude = state.altitudeMeters;
    if (Number.isFinite(altitude)) {
      if (altitude > maxAltitudeMeters) continue;
      if (altitude < minAltitudeMeters) continue;
    }

    const distanceMeters = haversineMeters(observer, state);
    const approach = closestApproach(observer, state, lookaheadSeconds);
    const closestMeters = Math.min(distanceMeters, approach.distanceMeters);

    if (closestMeters > radiusMeters) continue;

    matches.push({
      ...state,
      distanceMeters,
      bearingDegrees: bearingDegrees(observer, state),
      compass: compassPoint(bearingDegrees(observer, state)),
      closestApproachMeters: approach.distanceMeters,
      secondsToClosest: approach.secondsAway,
      /** True when it is already within the radius rather than merely inbound. */
      overheadNow: distanceMeters <= radiusMeters,
    });
  }

  return matches.sort((a, b) => {
    const byOverhead = Number(b.overheadNow) - Number(a.overheadNow);
    if (byOverhead !== 0) return byOverhead;
    return a.closestApproachMeters - b.closestApproachMeters;
  });
}

/** Metres -> "1.2 km" / "800 m", or feet/miles when `units` is 'imperial'. */
export function formatDistance(meters, units = 'metric') {
  if (!Number.isFinite(meters)) return '—';
  if (units === 'imperial') {
    const miles = meters / 1609.344;
    return miles < 0.5 ? `${Math.round(meters * 3.28084)} ft` : `${miles.toFixed(1)} mi`;
  }
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(1)} km`;
}

/** Metres -> "3,400 ft" (altitudes read naturally in feet almost everywhere). */
export function formatAltitude(meters) {
  if (!Number.isFinite(meters)) return 'altitude unknown';
  const feet = Math.round((meters * 3.28084) / 50) * 50;
  return `${feet.toLocaleString('en-US')} ft`;
}

/** Metres per second -> "480 kt". */
export function formatSpeed(mps) {
  if (!Number.isFinite(mps)) return '—';
  return `${Math.round(mps * 1.94384)} kt`;
}

export function aircraftLabel(match) {
  const callsign = (match.callsign ?? '').trim();
  return callsign || match.icao24?.toUpperCase() || 'Unknown aircraft';
}

/** Title + body for the notification describing the best current match. */
export function describeMatch(match, units = 'metric') {
  const label = aircraftLabel(match);
  const climb =
    Number.isFinite(match.verticalRateMps) && Math.abs(match.verticalRateMps) > 1.5
      ? match.verticalRateMps > 0 ? ', climbing' : ', descending'
      : '';

  const title = match.overheadNow
    ? `✈︎ ${label} overhead`
    : `✈︎ ${label} inbound`;

  const proximity = match.overheadNow
    ? `${formatDistance(match.distanceMeters, units)} away to the ${match.compass}`
    : `passing within ${formatDistance(match.closestApproachMeters, units)} in ${Math.round(match.secondsToClosest)}s`;

  const body = `${formatAltitude(match.altitudeMeters)}${climb} · ${proximity} · ${formatSpeed(match.groundSpeedMps)}`;

  return { title, body };
}
