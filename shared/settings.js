/**
 * Settings schema, defaults, normalisation, and the single decision function
 * that says whether a notification may be sent right now.
 *
 * The same module runs in the browser (to grey out the UI and to gate
 * foreground alerts) and on the server (to gate background push), so the two
 * can never disagree about what "quiet" means.
 */

import { haversineMeters, pointInCircle, pointInPolygon } from './geo.js';
import { isWithinSchedule, nextScheduleOpening, parseTimeOfDay } from './schedule.js';

export const NOTIFY_OK = 'ok';
export const NOTIFY_DISABLED = 'disabled';
export const NOTIFY_SNOOZED = 'snoozed';
export const NOTIFY_OUTSIDE_SCHEDULE = 'outside-schedule';
export const NOTIFY_OUTSIDE_GEOFENCE = 'outside-geofence';
export const NOTIFY_NO_LOCATION = 'no-location';
export const NOTIFY_STALE_LOCATION = 'stale-location';

export const DEFAULT_SETTINGS = Object.freeze({
  /** Master switch. One tap silences everything without losing configuration. */
  enabled: true,
  /** Epoch millis; alerts stay muted until then. `null` when not snoozed. */
  snoozedUntil: null,

  detection: {
    /** How close overhead counts as overhead. */
    radiusMeters: 5000,
    /** Ignore anything above this — cruise traffic you cannot hear or see. */
    maxAltitudeMeters: 10000,
    minAltitudeMeters: 0,
    /** Also alert on aircraft projected to enter the radius this soon. */
    lookaheadSeconds: 120,
    includeOnGround: false,
  },

  quiet: {
    /** Floor on the gap between any two notifications. */
    minSecondsBetweenNotifications: 300,
    /** Do not re-alert for the same aircraft within this window. */
    perAircraftCooldownSeconds: 1800,
    maxPerHour: 6,
  },

  schedule: {
    enabled: false,
    days: [0, 1, 2, 3, 4, 5, 6],
    windows: [{ start: '08:00', end: '21:00' }],
  },

  geofence: {
    enabled: false,
    /** 'inside' = only alert within a zone; 'outside' = only alert away from them. */
    mode: 'inside',
    /** Ignore position fixes older than this when gating. */
    maxLocationAgeSeconds: 900,
    zones: [],
  },
});

let idCounter = 0;
function makeId(prefix) {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

export function createCircleZone({ name = 'Home', lat, lon, radiusMeters = 1500 }) {
  return {
    id: makeId('zone'),
    name,
    type: 'circle',
    enabled: true,
    center: { lat: Number(lat), lon: Number(lon) },
    radiusMeters: Number(radiusMeters),
  };
}

export function createPolygonZone({ name = 'Area', ring }) {
  return {
    id: makeId('zone'),
    name,
    type: 'polygon',
    enabled: true,
    ring: (ring ?? []).map((point) => ({ lat: Number(point.lat), lon: Number(point.lon) })),
  };
}

const num = (value, fallback, { min = -Infinity, max = Infinity } = {}) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

/**
 * Coerce arbitrary (stored, posted, hand-edited) input into a complete, safe
 * settings object. Unknown fields are dropped; bad values fall back to defaults.
 */
export function normalizeSettings(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const d = DEFAULT_SETTINGS;

  const detection = raw.detection ?? {};
  const quiet = raw.quiet ?? {};
  const schedule = raw.schedule ?? {};
  const geofence = raw.geofence ?? {};

  const minAltitude = num(detection.minAltitudeMeters, d.detection.minAltitudeMeters, { min: 0, max: 25000 });
  const maxAltitude = num(detection.maxAltitudeMeters, d.detection.maxAltitudeMeters, { min: 0, max: 25000 });

  const snoozedUntil = Number(raw.snoozedUntil);

  return {
    enabled: bool(raw.enabled, d.enabled),
    snoozedUntil: Number.isFinite(snoozedUntil) && snoozedUntil > 0 ? snoozedUntil : null,

    detection: {
      radiusMeters: num(detection.radiusMeters, d.detection.radiusMeters, { min: 100, max: 100000 }),
      maxAltitudeMeters: Math.max(minAltitude, maxAltitude),
      minAltitudeMeters: minAltitude,
      lookaheadSeconds: num(detection.lookaheadSeconds, d.detection.lookaheadSeconds, { min: 0, max: 900 }),
      includeOnGround: bool(detection.includeOnGround, d.detection.includeOnGround),
    },

    quiet: {
      minSecondsBetweenNotifications: num(
        quiet.minSecondsBetweenNotifications,
        d.quiet.minSecondsBetweenNotifications,
        { min: 0, max: 86400 },
      ),
      perAircraftCooldownSeconds: num(
        quiet.perAircraftCooldownSeconds,
        d.quiet.perAircraftCooldownSeconds,
        { min: 0, max: 86400 },
      ),
      maxPerHour: num(quiet.maxPerHour, d.quiet.maxPerHour, { min: 1, max: 120 }),
    },

    schedule: {
      enabled: bool(schedule.enabled, d.schedule.enabled),
      days: normalizeDays(schedule.days, d.schedule.days),
      windows: normalizeWindows(schedule.windows, d.schedule.windows),
    },

    geofence: {
      enabled: bool(geofence.enabled, d.geofence.enabled),
      mode: geofence.mode === 'outside' ? 'outside' : 'inside',
      maxLocationAgeSeconds: num(
        geofence.maxLocationAgeSeconds,
        d.geofence.maxLocationAgeSeconds,
        { min: 30, max: 86400 },
      ),
      zones: normalizeZones(geofence.zones),
    },
  };
}

function normalizeDays(days, fallback) {
  if (!Array.isArray(days)) return [...fallback];
  const cleaned = [...new Set(days.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))];
  return cleaned.sort((a, b) => a - b);
}

function normalizeWindows(windows, fallback) {
  if (!Array.isArray(windows)) return fallback.map((w) => ({ ...w }));
  const cleaned = windows
    .filter((w) => parseTimeOfDay(w?.start) !== null && parseTimeOfDay(w?.end) !== null)
    .map((w) => ({ start: w.start.trim(), end: w.end.trim() }));
  return cleaned;
}

function normalizeZones(zones) {
  if (!Array.isArray(zones)) return [];
  return zones
    .map((zone) => {
      if (!zone || typeof zone !== 'object') return null;
      const base = {
        id: typeof zone.id === 'string' && zone.id ? zone.id : makeId('zone'),
        name: typeof zone.name === 'string' && zone.name.trim() ? zone.name.trim() : 'Zone',
        enabled: bool(zone.enabled, true),
      };

      if (zone.type === 'polygon') {
        const ring = Array.isArray(zone.ring)
          ? zone.ring
              .map((point) => ({ lat: Number(point?.lat), lon: Number(point?.lon) }))
              .filter((point) => Number.isFinite(point.lat) && Number.isFinite(point.lon))
          : [];
        if (ring.length < 3) return null;
        return { ...base, type: 'polygon', ring };
      }

      const lat = Number(zone.center?.lat);
      const lon = Number(zone.center?.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      return {
        ...base,
        type: 'circle',
        center: { lat, lon },
        radiusMeters: num(zone.radiusMeters, 1500, { min: 50, max: 200000 }),
      };
    })
    .filter(Boolean);
}

/** Is `location` inside any enabled zone? */
export function isInsideAnyZone(location, zones) {
  return (zones ?? []).some((zone) => {
    if (zone.enabled === false) return false;
    if (zone.type === 'polygon') return pointInPolygon(location, zone.ring);
    return pointInCircle(location, zone.center, zone.radiusMeters);
  });
}

/** Distance to the nearest enabled zone edge; `null` when there are none. */
export function distanceToNearestZone(location, zones) {
  const distances = (zones ?? [])
    .filter((zone) => zone.enabled !== false && zone.type === 'circle')
    .map((zone) => haversineMeters(location, zone.center) - zone.radiusMeters);
  return distances.length ? Math.min(...distances) : null;
}

/**
 * The one place that decides whether an alert may fire.
 *
 * @param {object} settings normalised settings
 * @param {{ now?: Date, location?: {lat, lon, updatedAt?: number} | null }} context
 * @returns {{ allowed: boolean, reason: string, message: string, resumesAt?: Date }}
 */
export function notificationDecision(settings, { now = new Date(), location = null } = {}) {
  const config = normalizeSettings(settings);
  const nowMs = now.getTime();

  if (!config.enabled) {
    return { allowed: false, reason: NOTIFY_DISABLED, message: 'Notifications are switched off' };
  }

  if (config.snoozedUntil && config.snoozedUntil > nowMs) {
    return {
      allowed: false,
      reason: NOTIFY_SNOOZED,
      message: `Snoozed until ${new Date(config.snoozedUntil).toLocaleTimeString()}`,
      resumesAt: new Date(config.snoozedUntil),
    };
  }

  if (!isWithinSchedule(config.schedule, now)) {
    const resumesAt = nextScheduleOpening(config.schedule, now);
    return {
      allowed: false,
      reason: NOTIFY_OUTSIDE_SCHEDULE,
      message: resumesAt
        ? `Outside your schedule — resumes ${resumesAt.toLocaleString()}`
        : 'Outside your schedule',
      ...(resumesAt ? { resumesAt } : {}),
    };
  }

  const activeZones = config.geofence.zones.filter((zone) => zone.enabled !== false);
  if (config.geofence.enabled && activeZones.length > 0) {
    if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lon)) {
      return {
        allowed: false,
        reason: NOTIFY_NO_LOCATION,
        message: 'Waiting for a location fix to check your geofence',
      };
    }

    const ageSeconds = Number.isFinite(location.updatedAt)
      ? (nowMs - location.updatedAt) / 1000
      : 0;
    if (ageSeconds > config.geofence.maxLocationAgeSeconds) {
      return {
        allowed: false,
        reason: NOTIFY_STALE_LOCATION,
        message: `Last location fix is ${Math.round(ageSeconds / 60)} min old`,
      };
    }

    const inside = isInsideAnyZone(location, activeZones);
    const wantInside = config.geofence.mode === 'inside';
    if (inside !== wantInside) {
      return {
        allowed: false,
        reason: NOTIFY_OUTSIDE_GEOFENCE,
        message: wantInside
          ? 'You are outside your notification zones'
          : 'You are inside a muted zone',
      };
    }
  }

  return { allowed: true, reason: NOTIFY_OK, message: 'Watching for flights overhead' };
}

/** Snooze helper used by the UI buttons. */
export function snoozeUntil(minutes, now = new Date()) {
  return now.getTime() + minutes * 60 * 1000;
}

/** Next occurrence of `hour`:00 local time, strictly in the future. */
export function snoozeUntilHour(hour, now = new Date()) {
  const target = new Date(now.getTime());
  target.setHours(hour, 0, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target.getTime();
}
