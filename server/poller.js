/**
 * Background watcher. Every tick it walks the clients that have a push
 * subscription, asks the shared gate whether they want to be disturbed, and
 * only then spends a provider request looking at their patch of sky.
 *
 * Checking the gate *before* fetching matters: while you are snoozed, asleep or
 * out of your geofence, the app costs nothing and makes no requests.
 */

import { NotificationGate } from '../shared/gate.js';
import { describeMatch, findOverhead } from '../shared/overhead.js';
import { notificationDecision, NOTIFY_OK } from '../shared/settings.js';

export class Poller {
  constructor({ store, provider, push, intervalMs = 60_000 }) {
    this.store = store;
    this.provider = provider;
    this.push = push;
    this.intervalMs = intervalMs;
    this.timer = null;
    this.running = false;
    this.lastTickAt = null;
    this.lastError = null;
    this.status = new Map();
  }

  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => {
      this.tick().catch((error) => {
        this.lastError = error.message;
        console.error('[poller] tick failed:', error.message);
      });
    }, this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over every subscribed client. Safe to call directly in tests. */
  async tick(now = new Date()) {
    if (this.running) return [];
    this.running = true;
    this.lastTickAt = now.getTime();

    try {
      const results = [];
      for (const client of this.store.listClients()) {
        if (!client.subscription) continue;
        try {
          results.push(await this.checkClient(client, now));
        } catch (error) {
          this.status.set(client.id, { at: now.getTime(), state: 'error', detail: error.message });
          results.push({ clientId: client.id, state: 'error', detail: error.message });
        }
      }
      return results;
    } finally {
      this.running = false;
    }
  }

  async checkClient(client, now = new Date()) {
    const settings = client.settings;
    const location = client.location;

    const decision = notificationDecision(settings, { now, location });
    if (decision.reason !== NOTIFY_OK) {
      const state = { clientId: client.id, state: 'muted', detail: decision.message };
      this.status.set(client.id, { at: now.getTime(), ...state });
      return state;
    }

    if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lon)) {
      const state = { clientId: client.id, state: 'muted', detail: 'No location on file' };
      this.status.set(client.id, { at: now.getTime(), ...state });
      return state;
    }

    const aircraft = await this.provider.fetchAircraft({
      lat: location.lat,
      lon: location.lon,
      radiusMeters: Math.max(settings.detection.radiusMeters * 2, 15000),
    });

    const matches = findOverhead(aircraft, location, settings.detection);
    if (matches.length === 0) {
      const state = { clientId: client.id, state: 'clear', detail: `${aircraft.length} aircraft in range` };
      this.status.set(client.id, { at: now.getTime(), ...state });
      return state;
    }

    const gate = new NotificationGate(client.gate);
    const nowMs = now.getTime();

    for (const match of matches) {
      const verdict = gate.check(match.icao24, settings.quiet, nowMs);
      if (!verdict.allowed) continue;

      const { title, body } = describeMatch(match);
      const sent = await this.push.send(client, {
        title,
        body,
        tag: `daplane-${match.icao24}`,
        data: {
          icao24: match.icao24,
          callsign: match.callsign,
          distanceMeters: Math.round(match.distanceMeters),
          altitudeMeters: match.altitudeMeters,
          bearingDegrees: Math.round(match.bearingDegrees),
          at: nowMs,
        },
      });

      if (sent.sent) {
        gate.record(match.icao24, nowMs);
        this.store.updateClient(client.id, { gate: gate.toJSON() });
        const state = { clientId: client.id, state: 'notified', detail: `${title} — ${body}` };
        this.status.set(client.id, { at: nowMs, ...state });
        return state;
      }

      if (sent.reason === 'subscription-expired' || sent.reason === 'no-subscription') break;
    }

    this.store.updateClient(client.id, { gate: gate.toJSON() });
    const state = {
      clientId: client.id,
      state: 'held',
      detail: `${matches.length} overhead, suppressed by your quiet settings`,
    };
    this.status.set(client.id, { at: nowMs, ...state });
    return state;
  }

  statusFor(clientId) {
    return this.status.get(clientId) ?? null;
  }
}
