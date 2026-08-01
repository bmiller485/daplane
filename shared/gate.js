/**
 * Rate limiting for notifications: the difference between a useful app and one
 * you uninstall on day two.
 *
 * Three independent limits, all configured under `settings.quiet`:
 *   - a per-airframe cooldown, so one aircraft loitering nearby alerts once;
 *   - a global minimum gap between any two notifications;
 *   - a rolling hourly cap.
 */

export class NotificationGate {
  constructor(state = {}) {
    /** @type {Map<string, number>} icao24 -> epoch ms of last alert */
    this.lastByAircraft = new Map(Object.entries(state.lastByAircraft ?? {}));
    /** @type {number[]} epoch ms of recent alerts, oldest first */
    this.recent = Array.isArray(state.recent) ? [...state.recent] : [];
  }

  /**
   * @returns {{ allowed: boolean, reason?: 'aircraft-cooldown'|'min-gap'|'hourly-cap' }}
   */
  check(icao24, quiet, now = Date.now()) {
    this.#prune(now);

    const last = this.lastByAircraft.get(icao24);
    if (last !== undefined && now - last < quiet.perAircraftCooldownSeconds * 1000) {
      return { allowed: false, reason: 'aircraft-cooldown' };
    }

    const lastAny = this.recent[this.recent.length - 1];
    if (lastAny !== undefined && now - lastAny < quiet.minSecondsBetweenNotifications * 1000) {
      return { allowed: false, reason: 'min-gap' };
    }

    if (this.recent.length >= quiet.maxPerHour) {
      return { allowed: false, reason: 'hourly-cap' };
    }

    return { allowed: true };
  }

  /** Record that a notification was actually delivered. */
  record(icao24, now = Date.now()) {
    this.lastByAircraft.set(icao24, now);
    this.recent.push(now);
    this.#prune(now);
  }

  /** Convenience: check and, when allowed, record in one call. */
  tryConsume(icao24, quiet, now = Date.now()) {
    const result = this.check(icao24, quiet, now);
    if (result.allowed) this.record(icao24, now);
    return result;
  }

  toJSON() {
    return {
      lastByAircraft: Object.fromEntries(this.lastByAircraft),
      recent: this.recent,
    };
  }

  #prune(now) {
    const hourAgo = now - 3600 * 1000;
    while (this.recent.length > 0 && this.recent[0] < hourAgo) this.recent.shift();

    // Keep the per-aircraft map from growing without bound on a long-running
    // server: a day-old entry can never block anything.
    const dayAgo = now - 24 * 3600 * 1000;
    for (const [icao24, timestamp] of this.lastByAircraft) {
      if (timestamp < dayAgo) this.lastByAircraft.delete(icao24);
    }
  }
}
