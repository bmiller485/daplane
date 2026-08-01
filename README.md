# daplane ✈︎

Get a notification when a flight is passing overhead — and, just as importantly,
*not* get one the rest of the time.

- **Overhead detection.** Live ADS-B traffic filtered to a radius around you,
  with an altitude ceiling so you only hear about aircraft you could actually
  see or hear. It also projects each aircraft's track, so you can be told a
  minute *before* it passes over.
- **One-tap mute.** A master switch in the app bar, plus 30 min / 2 h / 8 h /
  "until 7am" snoozes. Notifications carry a **Snooze 30 min** action, so you can
  silence the app from the notification itself.
- **Geofence.** Only alert inside your zones (home, the garden, the office roof)
  — or invert it and only alert when you are *away* from them.
- **Schedule.** Days of the week plus one or more time-of-day ranges, including
  overnight ranges that cross midnight.
- **Rate limits.** A per-airframe cooldown, a minimum gap between alerts and an
  hourly cap, so a busy approach path cannot spam you.
- **Background alerts.** Web Push from your own server, so the notification
  arrives with the app closed.

Installable as a PWA: open it on your phone and "Add to Home Screen".

## Quick start

```bash
npm install
npm run demo          # simulated traffic, no API account needed
# open http://localhost:8787
```

`npm run demo` flies four fictional aircraft past you on a loop — enough to see
alerts fire and to tune the settings. For real traffic:

```bash
npm start
```

## Traffic sources

Pick one with `DAPLANE_PROVIDER`:

| Value | Source | Notes |
| --- | --- | --- |
| `opensky` (default) | [OpenSky Network](https://opensky-network.org) | Works anonymously but is tightly rate limited. Register a free account, create an API client, and set `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` for a much larger daily allowance. |
| `adsbfi` | [adsb.fi](https://adsb.fi) open data | Community feed, no key needed. Coverage depends on nearby volunteer receivers. |
| `mock` | Simulated | For development and demos. |

Responses are cached briefly and shared between clients, and a rate-limited
provider serves its last good answer rather than erroring. The background poller
checks the gate *before* it fetches, so a snoozed or out-of-hours client costs no
API credits at all.

## Configuration

All optional — the defaults run fine on a laptop.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `8787` / `0.0.0.0` | Listen address. |
| `DAPLANE_PROVIDER` | `opensky` | Traffic source (see above). |
| `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` | — | OpenSky API client credentials. |
| `DAPLANE_POLL_SECONDS` | `60` | How often the background poller looks at the sky. |
| `DAPLANE_CACHE_TTL_MS` | `10000` | Upstream response cache lifetime. |
| `DAPLANE_DB` | `data/daplane.json` | Where settings, subscriptions and quiet-time state live. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | generated on first run | Web Push identity. `npm run keys` prints a pair. |
| `DAPLANE_VAPID_SUBJECT` | `mailto:daplane@localhost` | Contact address sent to push services. |
| `DAPLANE_TLS_CERT` / `DAPLANE_TLS_KEY` | — | Serve HTTPS directly instead of plain HTTP. |

### HTTPS is not optional on a phone

Notifications, service workers and geolocation need a *secure context*.
`http://localhost` counts; `http://192.168.1.x` does not. To use the app from a
phone, pick one:

- put the server behind a reverse proxy with a real certificate (Caddy,
  nginx, Tailscale Funnel, Cloudflare Tunnel);
- point `DAPLANE_TLS_CERT` / `DAPLANE_TLS_KEY` at a certificate — a self-signed
  one works if you accept it on the device;
- during development, forward the port over SSH so the phone sees `localhost`.

On iOS, Web Push only works once the app has been added to the Home Screen —
Safari tabs cannot receive push. Add it first, then turn on **Background alerts**.

## How the gating works

Everything funnels through one function, `notificationDecision()` in
`shared/settings.js`, which returns the first reason an alert should be
suppressed:

1. master switch off
2. snoozed
3. outside the schedule
4. no location fix, or one too old to trust
5. outside (or, in `outside` mode, inside) the geofence

`shared/` is served to the browser and imported by the server, so the status
line in the UI and the background poller are running literally the same code —
they cannot disagree about whether you wanted to be disturbed.

Rate limiting lives in `shared/gate.js` and is applied after that: per-airframe
cooldown, then the global minimum gap, then the hourly cap. Its state is
persisted, so restarting the server does not reset your quiet time.

## Layout

```
shared/     geo maths, schedule, geofence, gating, rate limiting  (browser + server)
server/     HTTP API, static hosting, traffic providers, push, background poller
public/     the PWA — UI, service worker, manifest, icons
scripts/    icon generation
test/       node:test suites (112 assertions, no network needed)
```

## Tests

```bash
npm test
```

Covers the geo maths (including closest-approach projection), schedule windows
across midnight, settings normalisation against hostile input, every branch of
the notification decision, the rate-limiting gate, provider response parsing and
caching, the store, the poller, and the HTTP API end to end.

## Running it for real

Any always-on machine works — a Raspberry Pi is plenty. Example systemd unit:

```ini
[Unit]
Description=daplane
After=network-online.target

[Service]
WorkingDirectory=/opt/daplane
ExecStart=/usr/bin/node server/index.js
Environment=DAPLANE_PROVIDER=opensky
Environment=OPENSKY_CLIENT_ID=...
Environment=OPENSKY_CLIENT_SECRET=...
Restart=always

[Install]
WantedBy=multi-user.target
```

Your phone only needs to reach the server to change settings and report
position; the alerts themselves arrive through the push service.

## Limits worth knowing

- Coverage is only as good as ADS-B reception in your area. Military and some
  general-aviation traffic does not broadcast position at all.
- The geofence is evaluated against the last position your phone reported. The
  browser only reports position while the app is open, so if you leave the house
  with the app closed, the server keeps using the last fix until it goes stale
  (`geofence.maxLocationAgeSeconds`, 15 minutes by default), then stops alerting
  rather than guessing.
- Altitudes come from the aircraft and are usually barometric; treat them as
  approximate.
