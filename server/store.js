/**
 * Tiny JSON-file store. One record per client (a browser/device), holding its
 * settings, last known position, push subscription and notification history.
 *
 * A single-user app does not need a database; it does need its settings to
 * survive a restart.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { DEFAULT_SETTINGS, normalizeSettings } from '../shared/settings.js';

export class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { version: 1, clients: {}, vapid: null };
    this.writeTimer = null;
    this.writing = Promise.resolve();
  }

  async load() {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = {
        version: 1,
        clients: parsed.clients ?? {},
        vapid: parsed.vapid ?? null,
      };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn(`[store] could not read ${this.filePath}: ${error.message} — starting fresh`);
      }
      await this.flush();
    }
    return this;
  }

  getClient(clientId) {
    if (!clientId) return null;
    if (!this.data.clients[clientId]) {
      this.data.clients[clientId] = {
        id: clientId,
        settings: normalizeSettings(DEFAULT_SETTINGS),
        location: null,
        subscription: null,
        gate: { lastByAircraft: {}, recent: [] },
        createdAt: Date.now(),
        lastSeen: Date.now(),
      };
      this.save();
    }
    this.data.clients[clientId].lastSeen = Date.now();
    return this.data.clients[clientId];
  }

  listClients() {
    return Object.values(this.data.clients);
  }

  updateClient(clientId, patch) {
    const client = this.getClient(clientId);
    Object.assign(client, patch);
    this.save();
    return client;
  }

  setSettings(clientId, settings) {
    const client = this.getClient(clientId);
    client.settings = normalizeSettings(settings);
    this.save();
    return client.settings;
  }

  setLocation(clientId, location) {
    const client = this.getClient(clientId);
    client.location = location;
    this.save();
    return client.location;
  }

  setSubscription(clientId, subscription) {
    const client = this.getClient(clientId);
    client.subscription = subscription;
    this.save();
    return client;
  }

  removeSubscription(clientId) {
    const client = this.data.clients[clientId];
    if (client) {
      client.subscription = null;
      this.save();
    }
  }

  getVapid() {
    return this.data.vapid;
  }

  setVapid(keys) {
    this.data.vapid = keys;
    this.save();
    return keys;
  }

  /** Debounced persistence — callers can fire this freely. */
  save() {
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.flush().catch((error) => console.error('[store] write failed:', error.message));
    }, 250);
    this.writeTimer.unref?.();
  }

  async flush() {
    // Serialise writes and swap atomically so a crash mid-write cannot truncate
    // the file.
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const temp = `${this.filePath}.tmp`;
      await writeFile(temp, JSON.stringify(this.data, null, 2), 'utf8');
      await rename(temp, this.filePath);
    });
    return this.writing;
  }

  async close() {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    await this.flush();
  }
}
