/**
 * Prints a fresh VAPID key pair for pinning push identity across redeploys.
 *
 *   npm run keys
 *
 * The server generates and stores its own keys on first run, so this is only
 * needed if you want them in the environment instead (for example when the data
 * file lives on ephemeral storage).
 */

import webpush from 'web-push';

const { publicKey, privateKey } = webpush.generateVAPIDKeys();

console.log('# Add these to your environment (.env, systemd unit, or shell):');
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log('DAPLANE_VAPID_SUBJECT=mailto:you@example.com');
console.log('');
console.log('# Changing these invalidates existing push subscriptions —');
console.log('# every device has to toggle background alerts off and on again.');
