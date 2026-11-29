import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration, formatDuration } from '../src/lib/duration.js';

const cfg6 = { hoursPerDay: 6, daysPerWeek: 5 };

test('parses Jira-style units', () => {
  assert.equal(parseDuration('30m'), 1800);
  assert.equal(parseDuration('2h'), 7200);
  assert.equal(parseDuration('1d 3h'), 11 * 3600);
  assert.equal(parseDuration('2w 1d 4h 30m'), (80 + 8 + 4) * 3600 + 1800);
  assert.equal(parseDuration('1.5h'), 5400);
  assert.equal(parseDuration(' 1D  2H '), 10 * 3600);
});

test('plain number means minutes, rounded', () => {
  assert.equal(parseDuration('90'), 5400);
  assert.equal(parseDuration('0'), 0);
});

test('respects hours per day', () => {
  assert.equal(parseDuration('1d', cfg6), 6 * 3600);
  assert.equal(parseDuration('1w', cfg6), 30 * 3600);
});

test('rejects garbage and empty', () => {
  for (const bad of ['', '   ', '2x', '2 hours', '-1h', 'h', null, undefined]) {
    assert.equal(parseDuration(bad), null, String(bad));
  }
});

test('formats in full units', () => {
  assert.equal(formatDuration(0), '0m');
  assert.equal(formatDuration(5400), '1h 30m');
  assert.equal(formatDuration(10 * 3600), '1d 2h');
  assert.equal(formatDuration(50 * 3600), '1w 1d 2h');
  assert.equal(formatDuration(6 * 3600, cfg6), '1d');
});

test('formatHours never rolls up into days (mixed hours-per-day fields)', async () => {
  const { formatHours } = await import('../src/lib/duration.js');
  assert.equal(formatHours(0), '0h');
  assert.equal(formatHours(1800), '30m');
  assert.equal(formatHours(31 * 3600 + 17 * 60), '31h 17m');
  assert.equal(formatHours(40 * 3600), '40h');
});
