import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  describeSchedule,
  formatTimeOfDay,
  isWithinSchedule,
  nextScheduleOpening,
  parseTimeOfDay,
} from '../shared/schedule.js';

/** Local-time date helper: `at(dayOfWeek)` is not enough, so build real dates. */
const at = (isoLocal) => new Date(isoLocal);

describe('parseTimeOfDay', () => {
  it('parses valid clock times', () => {
    assert.equal(parseTimeOfDay('00:00'), 0);
    assert.equal(parseTimeOfDay('07:30'), 450);
    assert.equal(parseTimeOfDay('23:59'), 1439);
    assert.equal(parseTimeOfDay('9:05'), 545);
  });

  it('rejects nonsense', () => {
    for (const value of ['24:00', '12:60', 'noon', '', '1200', null, undefined, 7]) {
      assert.equal(parseTimeOfDay(value), null, `expected null for ${JSON.stringify(value)}`);
    }
  });
});

describe('formatTimeOfDay', () => {
  it('is the inverse of parseTimeOfDay', () => {
    assert.equal(formatTimeOfDay(450), '07:30');
    assert.equal(formatTimeOfDay(0), '00:00');
    assert.equal(formatTimeOfDay(1439), '23:59');
  });

  it('wraps out-of-range minutes', () => {
    assert.equal(formatTimeOfDay(1440), '00:00');
    assert.equal(formatTimeOfDay(-60), '23:00');
  });
});

describe('isWithinSchedule', () => {
  // 2026-08-03 is a Monday, 2026-08-08 a Saturday.
  const weekdayMorning = at('2026-08-03T08:30:00');
  const weekdayNight = at('2026-08-03T23:30:00');
  const saturdayMorning = at('2026-08-08T08:30:00');

  it('allows everything when disabled', () => {
    const schedule = { enabled: false, days: [], windows: [] };
    assert.equal(isWithinSchedule(schedule, weekdayNight), true);
  });

  it('allows everything when there are no windows', () => {
    assert.equal(isWithinSchedule({ enabled: true, days: [1], windows: [] }, weekdayNight), true);
  });

  it('respects a simple daytime window', () => {
    const schedule = { enabled: true, days: [0, 1, 2, 3, 4, 5, 6], windows: [{ start: '08:00', end: '21:00' }] };
    assert.equal(isWithinSchedule(schedule, weekdayMorning), true);
    assert.equal(isWithinSchedule(schedule, weekdayNight), false);
  });

  it('respects the day-of-week filter', () => {
    const weekdaysOnly = { enabled: true, days: [1, 2, 3, 4, 5], windows: [{ start: '08:00', end: '21:00' }] };
    assert.equal(isWithinSchedule(weekdaysOnly, weekdayMorning), true);
    assert.equal(isWithinSchedule(weekdaysOnly, saturdayMorning), false);
  });

  it('treats the window boundaries as half-open', () => {
    const schedule = { enabled: true, days: [1], windows: [{ start: '08:00', end: '09:00' }] };
    assert.equal(isWithinSchedule(schedule, at('2026-08-03T08:00:00')), true);
    assert.equal(isWithinSchedule(schedule, at('2026-08-03T09:00:00')), false);
    assert.equal(isWithinSchedule(schedule, at('2026-08-03T07:59:00')), false);
  });

  it('carries an overnight window into the next morning', () => {
    // Monday 22:00 to 02:00 — Monday night and the small hours of Tuesday.
    const schedule = { enabled: true, days: [1], windows: [{ start: '22:00', end: '02:00' }] };

    assert.equal(isWithinSchedule(schedule, at('2026-08-03T22:30:00')), true, 'Monday night');
    assert.equal(isWithinSchedule(schedule, at('2026-08-04T01:00:00')), true, 'Tuesday small hours');
    assert.equal(isWithinSchedule(schedule, at('2026-08-04T03:00:00')), false, 'Tuesday after the window');
    assert.equal(isWithinSchedule(schedule, at('2026-08-04T22:30:00')), false, 'Tuesday night is not selected');
  });

  it('supports several windows in one day', () => {
    const commute = {
      enabled: true,
      days: [1, 2, 3, 4, 5],
      windows: [{ start: '07:00', end: '09:00' }, { start: '17:00', end: '19:00' }],
    };
    assert.equal(isWithinSchedule(commute, at('2026-08-03T07:30:00')), true);
    assert.equal(isWithinSchedule(commute, at('2026-08-03T12:00:00')), false);
    assert.equal(isWithinSchedule(commute, at('2026-08-03T18:00:00')), true);
  });

  it('ignores malformed windows without blowing up', () => {
    const schedule = { enabled: true, days: [1], windows: [{ start: 'oops', end: '09:00' }] };
    assert.equal(isWithinSchedule(schedule, weekdayMorning), false);
  });
});

describe('nextScheduleOpening', () => {
  it('returns null while the schedule is already open', () => {
    const schedule = { enabled: true, days: [1], windows: [{ start: '08:00', end: '21:00' }] };
    assert.equal(nextScheduleOpening(schedule, at('2026-08-03T09:00:00')), null);
  });

  it('finds the next open minute', () => {
    const schedule = { enabled: true, days: [1], windows: [{ start: '08:00', end: '21:00' }] };
    const next = nextScheduleOpening(schedule, at('2026-08-03T06:00:00'));
    assert.equal(next.getHours(), 8);
    assert.equal(next.getMinutes(), 0);
  });

  it('crosses days to find the next matching weekday', () => {
    const schedule = { enabled: true, days: [6], windows: [{ start: '10:00', end: '12:00' }] };
    const next = nextScheduleOpening(schedule, at('2026-08-03T09:00:00')); // Monday
    assert.equal(next.getDay(), 6);
    assert.equal(next.getHours(), 10);
  });

  it('returns null when the schedule can never open', () => {
    const schedule = { enabled: true, days: [], windows: [{ start: 'bad', end: 'bad' }] };
    // No parsable window means "always on", so there is nothing to wait for.
    assert.equal(nextScheduleOpening(schedule, at('2026-08-03T09:00:00')), null);
  });
});

describe('describeSchedule', () => {
  it('summarises a weekday commute schedule', () => {
    const summary = describeSchedule({
      enabled: true,
      days: [1, 2, 3, 4, 5],
      windows: [{ start: '07:00', end: '09:00' }, { start: '17:00', end: '20:00' }],
    });
    assert.equal(summary, 'Mon–Fri, 07:00–09:00 and 17:00–20:00');
  });

  it('says "Any time" when unrestricted', () => {
    assert.equal(describeSchedule({ enabled: false }), 'Any time');
    assert.equal(describeSchedule({ enabled: true, days: [1], windows: [] }), 'Any time');
  });

  it('lists non-contiguous days individually', () => {
    const summary = describeSchedule({
      enabled: true,
      days: [0, 6],
      windows: [{ start: '10:00', end: '12:00' }],
    });
    assert.equal(summary, 'Sun, Sat, 10:00–12:00');
  });
});
