/**
 * daplane front end.
 *
 * Imports the same gating modules the server uses (served from /shared), so the
 * status you see in the UI is exactly the rule the background poller applies.
 */

import { NotificationGate } from '/shared/gate.js';
import { haversineMeters } from '/shared/geo.js';
import {
  aircraftLabel,
  describeMatch,
  formatAltitude,
  formatDistance,
  formatSpeed,
} from '/shared/overhead.js';
import { DAY_NAMES, describeSchedule } from '/shared/schedule.js';
import {
  DEFAULT_SETTINGS,
  createCircleZone,
  isInsideAnyZone,
  normalizeSettings,
  notificationDecision,
  snoozeUntil,
  snoozeUntilHour,
  NOTIFY_OK,
} from '/shared/settings.js';

const $ = (id) => document.getElementById(id);

const STORAGE = {
  clientId: 'daplane.clientId',
  settings: 'daplane.settings',
  gate: 'daplane.gate',
};

const state = {
  clientId: ensureClientId(),
  config: { pollSeconds: 60, provider: 'unknown', vapidPublicKey: null },
  settings: normalizeSettings(DEFAULT_SETTINGS),
  location: null,
  matches: [],
  aircraftCount: 0,
  lastCheckedAt: null,
  providerError: null,
  pushEnabled: false,
  gate: new NotificationGate(readJson(STORAGE.gate, {})),
  saveTimer: null,
  pollTimer: null,
};

/* ---------------------------------------------------------------- Bootstrap */

init().catch((error) => {
  console.error(error);
  toast(`Startup failed: ${error.message}`);
});

async function init() {
  state.settings = normalizeSettings(readJson(STORAGE.settings, DEFAULT_SETTINGS));

  buildDayPicker();
  bindEvents();
  render();

  await Promise.all([loadConfig(), loadServerSettings()]);
  await registerServiceWorker();
  applySnoozeFromNotification();

  startLocationWatch();
  startPolling();
  setInterval(render, 30_000); // keeps relative times and snooze countdowns fresh
}

function ensureClientId() {
  let id = localStorage.getItem(STORAGE.clientId);
  if (!id) {
    id = (crypto.randomUUID?.() ?? `c${Date.now()}${Math.random().toString(36).slice(2)}`);
    localStorage.setItem(STORAGE.clientId, id);
  }
  return id;
}

async function loadConfig() {
  try {
    const response = await fetch('/api/config');
    state.config = await response.json();
    $('provider-line').textContent =
      `Traffic from ${state.config.provider} · background check every ${state.config.pollSeconds}s`;
  } catch {
    $('provider-line').textContent = 'Server unreachable — running on this device only';
  }
}

async function loadServerSettings() {
  try {
    const response = await fetch(`/api/settings?clientId=${encodeURIComponent(state.clientId)}`);
    if (!response.ok) return;
    const payload = await response.json();

    // The server is the source of truth once it knows this client: it is what
    // the background poller reads.
    state.settings = normalizeSettings(payload.settings);
    state.pushEnabled = payload.pushEnabled;
    if (payload.location) state.location = payload.location;
    persistLocal();
    render();
  } catch {
    /* offline is fine — local settings still drive the foreground */
  }
}

/* ------------------------------------------------------------- Persistence */

function persistLocal() {
  localStorage.setItem(STORAGE.settings, JSON.stringify(state.settings));
}

/** Local write is immediate; the server write is debounced. */
function saveSettings({ immediate = false } = {}) {
  state.settings = normalizeSettings(state.settings);
  persistLocal();
  render();

  clearTimeout(state.saveTimer);
  const push = async () => {
    try {
      await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: state.clientId, settings: state.settings }),
      });
    } catch {
      toast('Saved on this device — server unreachable');
    }
  };

  if (immediate) push();
  else state.saveTimer = setTimeout(push, 400);
}

/* -------------------------------------------------------------- Service worker */

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/sw.js');
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    state.pushEnabled = Boolean(subscription) && state.pushEnabled;
    render();
  } catch (error) {
    console.warn('Service worker registration failed', error);
  }
}

/**
 * The notification's "Snooze 30 min" action reaches us either as a message from
 * the service worker (app already open) or as `?snooze=30` on a cold start.
 */
function applySnoozeFromNotification() {
  const snooze = (minutes) => {
    state.settings.snoozedUntil = snoozeUntil(minutes);
    saveSettings({ immediate: true });
    toast(`Snoozed until ${formatClock(state.settings.snoozedUntil)}`);
  };

  navigator.serviceWorker?.addEventListener('message', (event) => {
    if (event.data?.type === 'snooze') snooze(Number(event.data.minutes) || 30);
  });

  const requested = Number(new URLSearchParams(location.search).get('snooze'));
  if (Number.isFinite(requested) && requested > 0) {
    snooze(requested);
    history.replaceState(null, '', location.pathname);
  }
}

async function enablePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    toast('This browser cannot do background alerts. Add the app to your home screen and try again.');
    return false;
  }
  if (!state.config.vapidPublicKey) {
    toast('Server has no push keys configured');
    return false;
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    toast('Notification permission denied');
    return false;
  }

  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  const subscription =
    existing ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(state.config.vapidPublicKey),
    }));

  const response = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: state.clientId, subscription: subscription.toJSON() }),
  });
  if (!response.ok) {
    toast('Could not register for background alerts');
    return false;
  }

  state.pushEnabled = true;
  toast('Background alerts on');
  return true;
}

async function disablePush() {
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch {
    /* ignore */
  }
  await fetch('/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: state.clientId }),
  }).catch(() => {});
  state.pushEnabled = false;
  toast('Background alerts off');
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((char) => char.charCodeAt(0)));
}

/* -------------------------------------------------------------- Location */

function startLocationWatch() {
  if (!('geolocation' in navigator)) {
    toast('This device has no geolocation');
    return;
  }

  let lastSent = 0;
  navigator.geolocation.watchPosition(
    (position) => {
      const next = {
        lat: position.coords.latitude,
        lon: position.coords.longitude,
        accuracyMeters: position.coords.accuracy,
        updatedAt: Date.now(),
      };
      const isFirstFix = !state.location;
      const moved = state.location ? haversineMeters(state.location, next) : Infinity;
      state.location = next;
      render();

      // The poll loop starts before the fix arrives; look at the sky as soon as
      // we know where "here" is rather than waiting out the interval.
      if (isFirstFix) checkSky().catch(() => {});

      // Only bother the server when the fix is meaningfully new: it needs a
      // recent position to evaluate the geofence, not a stream of jitter.
      const stale = Date.now() - lastSent > 120_000;
      if (moved > 50 || stale) {
        lastSent = Date.now();
        fetch('/api/location', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: state.clientId, ...next }),
        }).catch(() => {});
      }
    },
    (error) => {
      toast(`Location unavailable: ${error.message}`);
      render();
    },
    { enableHighAccuracy: true, maximumAge: 30_000, timeout: 20_000 },
  );
}

/* --------------------------------------------------------------- Polling */

function startPolling() {
  const runSoon = () => {
    clearTimeout(state.pollTimer);
    const seconds = Math.max(15, Number(state.config.pollSeconds) || 60);
    state.pollTimer = setTimeout(poll, seconds * 1000);
  };

  const poll = async () => {
    try {
      if (document.visibilityState === 'visible') await checkSky();
    } finally {
      runSoon();
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkSky().catch(() => {});
  });

  checkSky().catch(() => {});
  runSoon();
}

async function checkSky() {
  if (!state.location) return;

  const params = new URLSearchParams({
    clientId: state.clientId,
    lat: String(state.location.lat),
    lon: String(state.location.lon),
  });

  const response = await fetch(`/api/flights?${params}`);
  if (!response.ok) {
    state.providerError = `Server error ${response.status}`;
    render();
    return;
  }

  const payload = await response.json();
  state.matches = payload.matches ?? [];
  state.aircraftCount = payload.aircraftCount ?? 0;
  state.providerError = payload.providerError ?? null;
  state.lastCheckedAt = payload.generatedAt ?? Date.now();

  maybeNotifyForeground();
  render();
}

/**
 * Foreground notifications. The background poller handles the app-closed case;
 * this covers the app being open, and gives instant feedback while tuning.
 */
function maybeNotifyForeground() {
  if (state.pushEnabled) return; // the server is already alerting for this client
  if (Notification?.permission !== 'granted') return;

  const decision = notificationDecision(state.settings, { location: state.location });
  if (decision.reason !== NOTIFY_OK) return;

  for (const match of state.matches) {
    const verdict = state.gate.tryConsume(match.icao24, state.settings.quiet);
    if (!verdict.allowed) continue;

    const { title, body } = match.description ?? describeMatch(match);
    new Notification(title, { body, tag: `daplane-${match.icao24}`, icon: '/icon-192.png' });
    localStorage.setItem(STORAGE.gate, JSON.stringify(state.gate));
    break;
  }
}

/* ---------------------------------------------------------------- Rendering */

function render() {
  renderStatus();
  renderFlights();
  renderNotifications();
  renderGeofence();
  renderSchedule();
  renderDetection();
}

function renderStatus() {
  const decision = notificationDecision(state.settings, { location: state.location });
  const card = $('status-card');
  const overheadNow = state.matches.filter((match) => match.overheadNow);

  card.classList.remove('status--live', 'status--muted', 'status--alert');

  if (!decision.allowed) {
    card.classList.add('status--muted');
    $('status-state').textContent = 'Muted';
    $('status-detail').textContent = decision.message;
  } else if (overheadNow.length > 0) {
    card.classList.add('status--alert');
    $('status-state').textContent = `${overheadNow.length} overhead`;
    $('status-detail').textContent = (overheadNow[0].description ?? describeMatch(overheadNow[0])).body;
  } else {
    card.classList.add('status--live');
    $('status-state').textContent = 'Watching';
    $('status-detail').textContent = state.providerError
      ? `Traffic feed problem: ${state.providerError}`
      : decision.message;
  }

  $('meta-checked').textContent = state.lastCheckedAt ? relativeTime(state.lastCheckedAt) : '—';
  $('meta-count').textContent = state.lastCheckedAt ? `${state.aircraftCount} aircraft` : '—';
  $('meta-position').textContent = state.location
    ? `${state.location.lat.toFixed(3)}, ${state.location.lon.toFixed(3)}`
    : 'waiting…';

  const toggle = $('master-toggle');
  toggle.setAttribute('aria-checked', String(state.settings.enabled));
  const snoozed = state.settings.snoozedUntil && state.settings.snoozedUntil > Date.now();
  $('master-toggle-label').textContent = !state.settings.enabled
    ? 'Alerts off'
    : snoozed
      ? `Snoozed · ${formatClock(state.settings.snoozedUntil)}`
      : 'Alerts on';
}

function renderFlights() {
  const list = $('flight-list');
  list.replaceChildren();

  if (state.matches.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'flights__empty';
    empty.textContent = state.lastCheckedAt
      ? 'Nothing overhead right now.'
      : 'Waiting for the first look at the sky…';
    list.append(empty);
    return;
  }

  for (const match of state.matches.slice(0, 8)) {
    const item = document.createElement('li');
    item.className = `flight${match.overheadNow ? ' flight--overhead' : ''}`;

    const arrow = document.createElement('div');
    arrow.className = 'flight__arrow';
    arrow.textContent = '➤';
    arrow.style.transform = `rotate(${(match.trackDegrees ?? 0) - 90}deg)`;
    arrow.title = `Heading ${Math.round(match.trackDegrees ?? 0)}°`;

    const body = document.createElement('div');
    body.className = 'flight__body';

    const title = document.createElement('div');
    title.className = 'flight__title';
    title.append(aircraftLabel(match));
    if (!match.overheadNow) {
      const tag = document.createElement('span');
      tag.className = 'flight__sub';
      tag.textContent = `in ${Math.round(match.secondsToClosest)}s`;
      title.append(tag);
    }

    const sub = document.createElement('div');
    sub.className = 'flight__sub';
    sub.textContent = [
      `${formatDistance(match.distanceMeters)} ${match.compass}`,
      formatAltitude(match.altitudeMeters),
      formatSpeed(match.groundSpeedMps),
    ].join(' · ');

    body.append(title, sub);
    item.append(arrow, body);
    list.append(item);
  }
}

function renderNotifications() {
  $('push-toggle').checked = state.pushEnabled;
  const permission = typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
  $('push-hint').textContent =
    permission === 'denied'
      ? 'Notifications are blocked in your browser settings — allow them to use alerts.'
      : state.pushEnabled
        ? 'On — your server will alert you with the app closed.'
        : 'Get notified even when the app is closed.';
}

function renderGeofence() {
  const { geofence } = state.settings;
  $('geofence-enabled').checked = geofence.enabled;
  $('geofence-mode').value = geofence.mode;
  $('geofence-body').disabled = !geofence.enabled;

  const list = $('zone-list');
  list.replaceChildren();

  if (geofence.zones.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'hint';
    empty.textContent = 'No zones yet — add one at your current location.';
    list.append(empty);
  }

  for (const zone of geofence.zones) {
    const inside = state.location && isInsideAnyZone(state.location, [zone]);
    const item = document.createElement('li');
    item.className = `zone${inside ? ' zone--here' : ''}`;

    const label = document.createElement('label');
    label.className = 'switch';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = zone.enabled !== false;
    checkbox.addEventListener('change', () => {
      zone.enabled = checkbox.checked;
      saveSettings();
    });
    const track = document.createElement('span');
    track.className = 'switch__track';
    const thumb = document.createElement('span');
    thumb.className = 'switch__thumb';
    track.append(thumb);
    label.append(checkbox, track);

    const body = document.createElement('div');
    body.className = 'zone__body';

    const name = document.createElement('input');
    name.type = 'text';
    name.value = zone.name;
    name.className = 'zone__name';
    name.setAttribute('aria-label', 'Zone name');
    name.addEventListener('change', () => {
      zone.name = name.value.trim() || 'Zone';
      saveSettings();
    });

    const detail = document.createElement('span');
    detail.className = 'zone__detail';
    detail.textContent =
      zone.type === 'polygon'
        ? `${zone.ring.length}-point area${inside ? ' · you are here' : ''}`
        : `${formatDistance(zone.radiusMeters)} around ${zone.center.lat.toFixed(3)}, ${zone.center.lon.toFixed(3)}${inside ? ' · you are here' : ''}`;

    body.append(name, detail);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${zone.name}`);
    remove.addEventListener('click', () => {
      state.settings.geofence.zones = geofence.zones.filter((candidate) => candidate.id !== zone.id);
      saveSettings();
    });

    item.append(label, body, remove);
    list.append(item);
  }

  const activeZones = geofence.zones.filter((zone) => zone.enabled !== false);
  $('geofence-status').textContent = !state.location
    ? 'Waiting for a location fix.'
    : activeZones.length === 0
      ? 'No active zones, so the geofence is not restricting anything.'
      : isInsideAnyZone(state.location, activeZones)
        ? 'You are inside a zone right now.'
        : 'You are outside every zone right now.';
}

function renderSchedule() {
  const { schedule } = state.settings;
  $('schedule-enabled').checked = schedule.enabled;
  $('schedule-body').disabled = !schedule.enabled;
  $('schedule-summary').textContent = describeSchedule(schedule);

  for (const button of $('day-picker').querySelectorAll('button')) {
    const day = Number(button.dataset.day);
    button.setAttribute('aria-pressed', String(schedule.days.includes(day)));
  }

  const list = $('window-list');
  list.replaceChildren();

  if (schedule.windows.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'hint';
    empty.textContent = 'No time ranges — alerts are allowed all day.';
    list.append(empty);
  }

  schedule.windows.forEach((window, index) => {
    const item = document.createElement('li');
    item.className = 'window';

    const start = timeInput(window.start, (value) => {
      schedule.windows[index] = { ...window, start: value };
      saveSettings();
    });
    const to = document.createElement('span');
    to.textContent = 'to';
    const end = timeInput(window.end, (value) => {
      schedule.windows[index] = { ...window, end: value };
      saveSettings();
    });

    const note = document.createElement('span');
    note.textContent = window.end < window.start ? 'overnight' : '';

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', 'Remove time range');
    remove.addEventListener('click', () => {
      schedule.windows.splice(index, 1);
      saveSettings();
    });

    item.append(start, to, end, note, remove);
    list.append(item);
  });
}

function timeInput(value, onChange) {
  const input = document.createElement('input');
  input.type = 'time';
  input.value = value;
  input.addEventListener('change', () => onChange(input.value));
  return input;
}

function renderDetection() {
  const { detection, quiet } = state.settings;

  setRange('detect-radius', detection.radiusMeters, formatDistance(detection.radiusMeters));
  setRange('detect-altitude', detection.maxAltitudeMeters, formatAltitude(detection.maxAltitudeMeters));
  setRange('detect-lookahead', detection.lookaheadSeconds, `${detection.lookaheadSeconds}s`);
  setRange(
    'quiet-gap',
    quiet.minSecondsBetweenNotifications,
    quiet.minSecondsBetweenNotifications >= 60
      ? `${Math.round(quiet.minSecondsBetweenNotifications / 60)} min`
      : `${quiet.minSecondsBetweenNotifications}s`,
  );
  setRange('quiet-max', quiet.maxPerHour, `${quiet.maxPerHour}/hr`);
}

function setRange(id, value, label) {
  const input = $(id);
  if (document.activeElement !== input) input.value = String(value);
  $(`${id}-out`).textContent = label;
}

function buildDayPicker() {
  const picker = $('day-picker');
  picker.replaceChildren();

  DAY_NAMES.forEach((name, day) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'day';
    button.dataset.day = String(day);
    button.textContent = name;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      const { days } = state.settings.schedule;
      state.settings.schedule.days = days.includes(day)
        ? days.filter((candidate) => candidate !== day)
        : [...days, day].sort((a, b) => a - b);
      saveSettings();
    });
    picker.append(button);
  });
}

/* ------------------------------------------------------------------ Events */

function bindEvents() {
  $('master-toggle').addEventListener('click', async () => {
    const next = !state.settings.enabled;
    state.settings.enabled = next;
    if (next) {
      state.settings.snoozedUntil = null;
      if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        await Notification.requestPermission();
      }
    }
    saveSettings({ immediate: true });
    toast(next ? 'Alerts on' : 'Alerts off');
  });

  $('snooze-chips').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;

    if (button.dataset.snoozeHour !== undefined) {
      const hour = Number(button.dataset.snoozeHour);
      state.settings.snoozedUntil = snoozeUntilHour(hour);
      toast(`Snoozed until ${formatClock(state.settings.snoozedUntil)}`);
    } else {
      const minutes = Number(button.dataset.snooze);
      state.settings.snoozedUntil = minutes > 0 ? snoozeUntil(minutes) : null;
      toast(minutes > 0 ? `Snoozed until ${formatClock(state.settings.snoozedUntil)}` : 'Snooze cancelled');
    }
    saveSettings({ immediate: true });
  });

  $('refresh-now').addEventListener('click', () => {
    checkSky().catch((error) => toast(error.message));
  });

  $('push-toggle').addEventListener('change', async (event) => {
    if (event.target.checked) {
      state.pushEnabled = await enablePush();
    } else {
      await disablePush();
    }
    render();
  });

  $('test-notification').addEventListener('click', async () => {
    if (state.pushEnabled) {
      const response = await fetch('/api/push/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: state.clientId }),
      });
      toast(response.ok ? 'Test push sent' : 'Test push failed');
      return;
    }

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      toast('Notification permission denied');
      return;
    }
    new Notification('✈︎ daplane test', {
      body: 'This is what an overhead flight will look like.',
      icon: '/icon-192.png',
    });
  });

  $('geofence-enabled').addEventListener('change', (event) => {
    state.settings.geofence.enabled = event.target.checked;
    saveSettings();
  });

  $('geofence-mode').addEventListener('change', (event) => {
    state.settings.geofence.mode = event.target.value;
    saveSettings();
  });

  $('zone-radius').addEventListener('input', (event) => {
    $('zone-radius-out').textContent = formatDistance(Number(event.target.value));
  });

  $('add-zone-here').addEventListener('click', () => {
    if (!state.location) {
      toast('No location fix yet');
      return;
    }
    const radius = Number($('zone-radius').value);
    state.settings.geofence.zones.push(
      createCircleZone({
        name: state.settings.geofence.zones.length === 0 ? 'Home' : `Zone ${state.settings.geofence.zones.length + 1}`,
        lat: state.location.lat,
        lon: state.location.lon,
        radiusMeters: radius,
      }),
    );
    if (!state.settings.geofence.enabled) state.settings.geofence.enabled = true;
    saveSettings({ immediate: true });
    toast('Zone added');
  });

  $('schedule-enabled').addEventListener('change', (event) => {
    state.settings.schedule.enabled = event.target.checked;
    saveSettings();
  });

  $('add-window').addEventListener('click', () => {
    state.settings.schedule.windows.push({ start: '09:00', end: '17:00' });
    if (!state.settings.schedule.enabled) state.settings.schedule.enabled = true;
    saveSettings({ immediate: true });
  });

  bindRange('detect-radius', (value) => {
    state.settings.detection.radiusMeters = value;
  });
  bindRange('detect-altitude', (value) => {
    state.settings.detection.maxAltitudeMeters = value;
  });
  bindRange('detect-lookahead', (value) => {
    state.settings.detection.lookaheadSeconds = value;
  });
  bindRange('quiet-gap', (value) => {
    state.settings.quiet.minSecondsBetweenNotifications = value;
  });
  bindRange('quiet-max', (value) => {
    state.settings.quiet.maxPerHour = value;
  });
}

function bindRange(id, apply) {
  $(id).addEventListener('input', (event) => {
    apply(Number(event.target.value));
    saveSettings();
  });
}

/* ------------------------------------------------------------------- Utils */

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function relativeTime(timestamp) {
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

function formatClock(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

let toastTimer = null;
function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    element.hidden = true;
  }, 3200);
}
