/**
 * daplane server: serves the PWA and exposes the small JSON API it talks to.
 *
 * Deliberately dependency-light — node:http plus `web-push`. Run it on a
 * machine that stays awake (a Pi, a NAS, a cheap VPS) and background alerts
 * keep working with the app closed.
 */

import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NotificationGate } from '../shared/gate.js';
import { describeMatch, findOverhead } from '../shared/overhead.js';
import { normalizeSettings, notificationDecision, DEFAULT_SETTINGS } from '../shared/settings.js';
import { Poller } from './poller.js';
import { CachedProvider, createProvider, ProviderError } from './providers.js';
import { PushService } from './push.js';
import { Store } from './store.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUBLIC_DIR = join(ROOT, 'public');
const SHARED_DIR = join(ROOT, 'shared');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export async function createApp(env = process.env) {
  const store = await new Store(env.DAPLANE_DB ?? join(ROOT, 'data', 'daplane.json')).load();
  const push = new PushService(store);
  push.init();

  const provider = createProvider(env);
  const pollSeconds = Number(env.DAPLANE_POLL_SECONDS ?? 60);
  const poller = new Poller({ store, provider, push, intervalMs: pollSeconds * 1000 });

  const handler = createHandler({ store, push, provider, poller, pollSeconds });
  return { handler, store, push, provider, poller, pollSeconds };
}

function createHandler({ store, push, provider, poller, pollSeconds }) {
  return async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);

    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi({ req, res, url, store, push, provider, poller, pollSeconds });
        return;
      }
      await serveStatic(url.pathname, res);
    } catch (error) {
      const status = error.statusCode ?? 500;
      if (status >= 500) console.error('[server]', error);
      if (!res.headersSent) sendJson(res, status, { error: error.message });
      else res.end();
    }
  };
}

/* ----------------------------------------------------------------------- API */

async function handleApi({ req, res, url, store, push, provider, poller, pollSeconds }) {
  const route = `${req.method} ${url.pathname}`;

  switch (route) {
    case 'GET /api/config': {
      sendJson(res, 200, {
        vapidPublicKey: push.publicKey,
        provider: provider.name,
        pollSeconds,
        defaults: DEFAULT_SETTINGS,
      });
      return;
    }

    case 'GET /api/settings': {
      const client = requireClient(store, url.searchParams.get('clientId'));
      sendJson(res, 200, {
        settings: client.settings,
        location: client.location,
        pushEnabled: Boolean(client.subscription),
        status: poller.statusFor(client.id),
      });
      return;
    }

    case 'PUT /api/settings': {
      const body = await readJson(req);
      const client = requireClient(store, body.clientId);
      const settings = store.setSettings(client.id, body.settings);
      sendJson(res, 200, { settings });
      return;
    }

    case 'POST /api/location': {
      const body = await readJson(req);
      const client = requireClient(store, body.clientId);
      const lat = Number(body.lat);
      const lon = Number(body.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        sendJson(res, 400, { error: 'lat and lon are required' });
        return;
      }
      const location = store.setLocation(client.id, {
        lat,
        lon,
        accuracyMeters: Number.isFinite(Number(body.accuracyMeters)) ? Number(body.accuracyMeters) : null,
        updatedAt: Date.now(),
      });
      sendJson(res, 200, { location });
      return;
    }

    case 'GET /api/flights': {
      await handleFlights({ res, url, store, provider });
      return;
    }

    case 'POST /api/push/subscribe': {
      const body = await readJson(req);
      const client = requireClient(store, body.clientId);
      if (!body.subscription?.endpoint) {
        sendJson(res, 400, { error: 'subscription is required' });
        return;
      }
      store.setSubscription(client.id, body.subscription);
      sendJson(res, 200, { pushEnabled: true });
      return;
    }

    case 'POST /api/push/unsubscribe': {
      const body = await readJson(req);
      store.removeSubscription(body.clientId);
      sendJson(res, 200, { pushEnabled: false });
      return;
    }

    case 'POST /api/push/test': {
      const body = await readJson(req);
      const client = requireClient(store, body.clientId);
      const result = await push.send(client, {
        title: '✈︎ daplane test',
        body: 'Background alerts are working. This is what an overhead flight will look like.',
        tag: 'daplane-test',
        data: { test: true, at: Date.now() },
      });
      sendJson(res, result.sent ? 200 : 400, result);
      return;
    }

    case 'POST /api/poll-now': {
      const body = await readJson(req);
      const client = requireClient(store, body.clientId);
      const result = await poller.checkClient(client, new Date());
      sendJson(res, 200, result);
      return;
    }

    default:
      sendJson(res, 404, { error: `No route for ${route}` });
  }
}

/**
 * The foreground view of the sky. Returns the raw traffic, the overhead
 * matches, and why the app would or would not alert right now — the client
 * renders all three so the gating is never a mystery.
 */
async function handleFlights({ res, url, store, provider }) {
  const clientId = url.searchParams.get('clientId');
  const client = clientId ? store.getClient(clientId) : null;
  const settings = normalizeSettings(client?.settings ?? DEFAULT_SETTINGS);

  const lat = Number(url.searchParams.get('lat') ?? client?.location?.lat);
  const lon = Number(url.searchParams.get('lon') ?? client?.location?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    sendJson(res, 400, { error: 'lat and lon are required' });
    return;
  }

  const observer = { lat, lon, updatedAt: Date.now() };
  const decision = notificationDecision(settings, { location: observer });

  let aircraft = [];
  let providerError = null;
  try {
    aircraft = await provider.fetchAircraft({
      lat,
      lon,
      radiusMeters: Math.max(settings.detection.radiusMeters * 2, 15000),
    });
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    providerError = error.message;
  }

  const matches = findOverhead(aircraft, observer, settings.detection).map((match) => ({
    ...match,
    description: describeMatch(match),
  }));

  // Report what the quiet rules would do, without consuming any budget.
  const gate = new NotificationGate(client?.gate);
  const gateVerdict = matches.length ? gate.check(matches[0].icao24, settings.quiet) : { allowed: true };

  sendJson(res, 200, {
    generatedAt: Date.now(),
    observer: { lat, lon },
    provider: provider.name,
    providerError,
    aircraftCount: aircraft.length,
    nearby: aircraft
      .map((state) => ({ ...state }))
      .slice(0, 200),
    matches,
    decision,
    gate: gateVerdict,
  });
}

function requireClient(store, clientId) {
  if (!clientId || typeof clientId !== 'string') {
    const error = new Error('clientId is required');
    error.statusCode = 400;
    throw error;
  }
  return store.getClient(clientId);
}

/* -------------------------------------------------------------------- Static */

async function serveStatic(pathname, res) {
  const requested = pathname === '/' ? '/index.html' : pathname;

  // `/shared/*` is served straight from the module directory so the browser and
  // the server literally run the same gating code.
  const [baseDir, relative] = requested.startsWith('/shared/')
    ? [SHARED_DIR, requested.slice('/shared/'.length)]
    : [PUBLIC_DIR, requested.slice(1)];

  const target = join(baseDir, normalize(relative).replace(/^(\.\.[/\\])+/, ''));
  if (!target.startsWith(baseDir)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  try {
    const info = await stat(target);
    if (!info.isFile()) throw Object.assign(new Error('Not a file'), { code: 'ENOENT' });

    const body = await readFile(target);
    res.writeHead(200, {
      'content-type': MIME[extname(target)] ?? 'application/octet-stream',
      'content-length': body.length,
      // The service worker must never be served stale or it cannot update.
      'cache-control': target.endsWith('sw.js') ? 'no-cache' : 'no-cache, must-revalidate',
    });
    res.end(body);
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    throw error;
  }
}

/* --------------------------------------------------------------------- Utils */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

/* ---------------------------------------------------------------- Entrypoint */

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '0.0.0.0';

  const app = await createApp();
  app.poller.start();

  const { server, scheme } = await createServerForEnv(app.handler);
  server.listen(port, host, () => {
    console.log(`daplane listening on ${scheme}://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(`  provider: ${app.provider.name}   poll: every ${app.pollSeconds}s`);
    if (app.provider instanceof CachedProvider && app.provider.name === 'opensky' && !process.env.OPENSKY_CLIENT_ID) {
      console.log('  note: no OPENSKY_CLIENT_ID set — using anonymous access, which is rate limited.');
    }
  });

  const shutdown = async () => {
    app.poller.stop();
    server.close();
    await app.store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function createServerForEnv(handler) {
  const certPath = process.env.DAPLANE_TLS_CERT;
  const keyPath = process.env.DAPLANE_TLS_KEY;

  // Notifications and service workers need a secure context. localhost counts
  // as secure; reaching the app from a phone on the LAN does not, so allow a
  // self-signed cert to be dropped in.
  if (certPath && keyPath) {
    const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
    return { server: createHttpsServer({ cert, key }, handler), scheme: 'https' };
  }
  return { server: createHttpServer(handler), scheme: 'http' };
}
