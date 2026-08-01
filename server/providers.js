/**
 * Flight data providers.
 *
 * Every provider exposes `fetchAircraft({ lat, lon, radiusMeters })` and returns
 * the normalised `Aircraft` shape from `shared/overhead.js`, so the rest of the
 * app never has to care where the traffic came from.
 *
 * Selected with DAPLANE_PROVIDER: `opensky` (default), `adsbfi`, or `mock`.
 */

import { boundingBox, destinationPoint } from '../shared/geo.js';

const FEET_TO_M = 0.3048;
const KNOTS_TO_MPS = 0.514444;
const FPM_TO_MPS = 0.00508;
const METERS_PER_NM = 1852;

class ProviderError extends Error {
  constructor(message, { status = null, retryAfterSeconds = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export { ProviderError };

/* ------------------------------------------------------------------ OpenSky */

/**
 * OpenSky Network. Works anonymously (heavily rate limited) or with an API
 * client id/secret, which is free for registered users and gets a much larger
 * daily credit allowance.
 */
class OpenSkyProvider {
  name = 'opensky';

  constructor({ clientId, clientSecret, fetchImpl = fetch } = {}) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.fetch = fetchImpl;
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  get authenticated() {
    return Boolean(this.clientId && this.clientSecret);
  }

  async #accessToken() {
    if (!this.authenticated) return null;
    if (this.token && Date.now() < this.tokenExpiresAt - 30_000) return this.token;

    const response = await this.fetch(
      'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: this.clientId,
          client_secret: this.clientSecret,
        }),
      },
    );

    if (!response.ok) {
      throw new ProviderError(`OpenSky auth failed (${response.status})`, { status: response.status });
    }

    const payload = await response.json();
    this.token = payload.access_token;
    this.tokenExpiresAt = Date.now() + (payload.expires_in ?? 1800) * 1000;
    return this.token;
  }

  async fetchAircraft({ lat, lon, radiusMeters }) {
    const box = boundingBox({ lat, lon }, radiusMeters);
    const url = new URL('https://opensky-network.org/api/states/all');
    url.searchParams.set('lamin', box.lamin.toFixed(4));
    url.searchParams.set('lomin', box.lomin.toFixed(4));
    url.searchParams.set('lamax', box.lamax.toFixed(4));
    url.searchParams.set('lomax', box.lomax.toFixed(4));

    const headers = { accept: 'application/json' };
    const token = await this.#accessToken();
    if (token) headers.authorization = `Bearer ${token}`;

    const response = await this.fetch(url, { headers });
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('x-rate-limit-retry-after-seconds'));
      throw new ProviderError('OpenSky rate limit reached', {
        status: 429,
        retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : 60,
      });
    }
    if (!response.ok) {
      throw new ProviderError(`OpenSky request failed (${response.status})`, { status: response.status });
    }

    const payload = await response.json();
    return (payload.states ?? []).map(fromOpenSkyState).filter(Boolean);
  }
}

/** OpenSky returns positional arrays; the index order is fixed by their API. */
function fromOpenSkyState(state) {
  const [
    icao24, callsign, originCountry, , lastContact, lon, lat,
    baroAltitude, onGround, velocity, trueTrack, verticalRate, ,
    geoAltitude,
  ] = state;

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  return {
    icao24: String(icao24 ?? '').trim(),
    callsign: (callsign ?? '').trim() || null,
    originCountry: originCountry ?? null,
    lat,
    lon,
    altitudeMeters: numberOrNull(geoAltitude ?? baroAltitude),
    groundSpeedMps: numberOrNull(velocity),
    trackDegrees: numberOrNull(trueTrack),
    verticalRateMps: numberOrNull(verticalRate),
    onGround: Boolean(onGround),
    lastContact: numberOrNull(lastContact),
  };
}

/* ------------------------------------------------------------------- adsb.fi */

/**
 * adsb.fi open data — community ADS-B feed, no key required, natively radial.
 * Useful as a fallback when OpenSky credits run out.
 */
class AdsbFiProvider {
  name = 'adsbfi';

  constructor({ fetchImpl = fetch } = {}) {
    this.fetch = fetchImpl;
  }

  async fetchAircraft({ lat, lon, radiusMeters }) {
    // The endpoint takes a radius in nautical miles and caps it at 250.
    const distanceNm = Math.min(250, Math.max(1, Math.ceil(radiusMeters / METERS_PER_NM)));
    const url = `https://opendata.adsb.fi/api/v2/lat/${lat.toFixed(4)}/lon/${lon.toFixed(4)}/dist/${distanceNm}`;

    const response = await this.fetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) {
      throw new ProviderError(`adsb.fi request failed (${response.status})`, { status: response.status });
    }

    const payload = await response.json();
    return (payload.ac ?? payload.aircraft ?? []).map(fromAdsbFi).filter(Boolean);
  }
}

function fromAdsbFi(entry) {
  const lat = numberOrNull(entry.lat);
  const lon = numberOrNull(entry.lon);
  if (lat === null || lon === null) return null;

  const onGround = entry.alt_baro === 'ground';
  const altitudeFeet = onGround ? 0 : numberOrNull(entry.alt_geom ?? entry.alt_baro);

  return {
    icao24: String(entry.hex ?? '').trim(),
    callsign: (entry.flight ?? '').trim() || null,
    originCountry: null,
    lat,
    lon,
    altitudeMeters: altitudeFeet === null ? null : altitudeFeet * FEET_TO_M,
    groundSpeedMps: multiplyOrNull(numberOrNull(entry.gs), KNOTS_TO_MPS),
    trackDegrees: numberOrNull(entry.track ?? entry.true_heading),
    verticalRateMps: multiplyOrNull(numberOrNull(entry.baro_rate ?? entry.geom_rate), FPM_TO_MPS),
    onGround,
    lastContact: Math.round(Date.now() / 1000 - (numberOrNull(entry.seen) ?? 0)),
  };
}

/* --------------------------------------------------------------------- Mock */

/**
 * Deterministic simulated traffic so the app can be demoed, developed and
 * screenshotted without network access or API credits. Aircraft fly straight
 * lines past the observer on fixed offsets, driven by the clock.
 */
class MockProvider {
  name = 'mock';

  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
  }

  async fetchAircraft({ lat, lon }) {
    const observer = { lat, lon };
    const seconds = this.now() / 1000;

    const flights = [
      { icao24: 'a1b2c3', callsign: 'UAL245', track: 75, speed: 190, altitude: 1800, period: 420, offset: 0 },
      { icao24: 'd4e5f6', callsign: 'SWA1701', track: 250, speed: 230, altitude: 3200, period: 660, offset: 120 },
      { icao24: '070809', callsign: 'N512DA', track: 340, speed: 65, altitude: 900, period: 900, offset: 300 },
      { icao24: 'aa11bb', callsign: 'DAL88', track: 110, speed: 250, altitude: 9200, period: 1500, offset: 60 },
    ];

    return flights.map((flight) => {
      // Position along a leg that runs from 25 km before the observer to 25 km past.
      const phase = ((seconds + flight.offset) % flight.period) / flight.period;
      const alongTrackMeters = (phase - 0.5) * 50000;
      // Give each aircraft a small lateral miss distance so they are not all
      // dead overhead at the same instant.
      const lateralMeters = ((flight.icao24.charCodeAt(0) % 7) - 3) * 600;

      const alongPoint = destinationPoint(observer, flight.track, -alongTrackMeters);
      const position = destinationPoint(alongPoint, (flight.track + 90) % 360, lateralMeters);

      return {
        icao24: flight.icao24,
        callsign: flight.callsign,
        originCountry: 'Simulation',
        lat: position.lat,
        lon: position.lon,
        altitudeMeters: flight.altitude,
        groundSpeedMps: flight.speed,
        trackDegrees: flight.track,
        verticalRateMps: Math.sin(phase * Math.PI * 2) * 3,
        onGround: false,
        lastContact: Math.round(seconds),
      };
    });
  }
}

/* ------------------------------------------------------------------- Caching */

/**
 * Wraps a provider with a short-lived cache keyed on a coarse position, so a
 * handful of clients polling at once cost one upstream request.
 */
export class CachedProvider {
  constructor(provider, { ttlMs = 10_000 } = {}) {
    this.provider = provider;
    this.ttlMs = ttlMs;
    this.entries = new Map();
    this.name = provider.name;
    this.cooldownUntil = 0;
  }

  async fetchAircraft(query) {
    const key = [
      query.lat.toFixed(2),
      query.lon.toFixed(2),
      Math.round(query.radiusMeters / 1000),
    ].join(':');

    const cached = this.entries.get(key);
    const now = Date.now();
    if (cached && now - cached.at < this.ttlMs) return cached.aircraft;

    if (now < this.cooldownUntil) {
      if (cached) return cached.aircraft;
      throw new ProviderError('Provider is rate limited, no cached data available', { status: 429 });
    }

    try {
      const aircraft = await this.provider.fetchAircraft(query);
      this.entries.set(key, { at: now, aircraft });
      this.#evict(now);
      return aircraft;
    } catch (error) {
      if (error instanceof ProviderError && error.status === 429) {
        this.cooldownUntil = now + (error.retryAfterSeconds ?? 60) * 1000;
      }
      // Serve stale rather than nothing — a slightly old sky beats an error.
      if (cached) return cached.aircraft;
      throw error;
    }
  }

  #evict(now) {
    for (const [key, entry] of this.entries) {
      if (now - entry.at > Math.max(this.ttlMs * 10, 300_000)) this.entries.delete(key);
    }
  }
}

/* ------------------------------------------------------------------- Factory */

export function createProvider(env = process.env) {
  const kind = (env.DAPLANE_PROVIDER ?? 'opensky').toLowerCase();
  const ttlMs = Number(env.DAPLANE_CACHE_TTL_MS ?? 10_000);

  let provider;
  switch (kind) {
    case 'mock':
      provider = new MockProvider();
      break;
    case 'adsbfi':
      provider = new AdsbFiProvider();
      break;
    case 'opensky':
    default:
      provider = new OpenSkyProvider({
        clientId: env.OPENSKY_CLIENT_ID,
        clientSecret: env.OPENSKY_CLIENT_SECRET,
      });
      break;
  }

  return new CachedProvider(provider, { ttlMs });
}

export const providers = {
  OpenSkyProvider,
  AdsbFiProvider,
  MockProvider,
};

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function multiplyOrNull(value, factor) {
  return value === null ? null : value * factor;
}
