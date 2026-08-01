/**
 * Web Push plumbing. VAPID keys are generated on first run and kept in the
 * store, so a fresh clone just works — no manual key ceremony.
 */

import webpush from 'web-push';

export class PushService {
  constructor(store, { subject = process.env.DAPLANE_VAPID_SUBJECT ?? 'mailto:daplane@localhost' } = {}) {
    this.store = store;
    this.subject = subject;
    this.keys = null;
  }

  init() {
    const fromEnv =
      process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
        ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
        : null;

    this.keys = fromEnv ?? this.store.getVapid() ?? this.store.setVapid(webpush.generateVAPIDKeys());
    webpush.setVapidDetails(this.subject, this.keys.publicKey, this.keys.privateKey);
    return this.keys;
  }

  get publicKey() {
    return this.keys?.publicKey ?? null;
  }

  /**
   * Deliver a payload to one client. Subscriptions that the push service has
   * retired (404/410) are dropped so we stop retrying them forever.
   *
   * @returns {Promise<{ sent: boolean, reason?: string }>}
   */
  async send(client, payload) {
    if (!client?.subscription) return { sent: false, reason: 'no-subscription' };

    try {
      await webpush.sendNotification(client.subscription, JSON.stringify(payload), {
        TTL: 120, // A flight that has passed is not worth delivering late.
        urgency: 'high',
      });
      return { sent: true };
    } catch (error) {
      const status = error.statusCode;
      if (status === 404 || status === 410) {
        this.store.removeSubscription(client.id);
        return { sent: false, reason: 'subscription-expired' };
      }
      console.error(`[push] send failed for ${client.id}: ${error.message}`);
      return { sent: false, reason: `error-${status ?? 'unknown'}` };
    }
  }
}
