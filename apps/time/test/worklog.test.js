import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sumWorklogs, nextRemaining, buildFieldValue, canChangeWorklog, worklogsToCsv } from '../src/lib/worklog.js';

test('sums worked and charged', () => {
  assert.deepEqual(sumWorklogs([]), { timeSpentSeconds: 0, chargedSeconds: 0 });
  assert.deepEqual(
    sumWorklogs([{ timeSpentSeconds: 3600, chargedSeconds: 1800 }, { timeSpentSeconds: 600, chargedSeconds: 0 }]),
    { timeSpentSeconds: 4200, chargedSeconds: 1800 },
  );
});

test('remaining follows worked time, clamps at 0, explicit wins, no estimate stays empty', () => {
  assert.equal(nextRemaining(7200, 3600), 3600);
  assert.equal(nextRemaining(1800, 3600), 0);
  assert.equal(nextRemaining(0, -3600), 3600); // deleting a worklog gives time back
  assert.equal(nextRemaining(7200, 3600, 600), 600);
  assert.equal(nextRemaining(undefined, 3600), undefined);
});

test('field value drops empty numbers and carries a text summary', () => {
  assert.deepEqual(buildFieldValue({ timeSpentSeconds: 7200, chargedSeconds: 5400 }), {
    timeSpentSeconds: 7200,
    chargedSeconds: 5400,
    text: 'spent 2h · charged 1h 30m',
  });
  assert.equal(
    buildFieldValue({ originalEstimateSeconds: 28800, remainingEstimateSeconds: 21600, timeSpentSeconds: 7200, chargedSeconds: 0 }).text,
    'est 1d · spent 2h · rem 6h · charged 0m',
  );
});

test('worklog permissions', () => {
  const own = { EDIT_OWN_WORKLOGS: true, DELETE_OWN_WORKLOGS: true };
  assert.equal(canChangeWorklog(own, true, 'edit'), true);
  assert.equal(canChangeWorklog(own, false, 'edit'), false);
  assert.equal(canChangeWorklog({ DELETE_ALL_WORKLOGS: true }, false, 'delete'), true);
  assert.equal(canChangeWorklog({}, true, 'delete'), false);
});

test('csv: BOM, semicolons, comma decimals, formula and quote escaping', () => {
  const csv = worklogsToCsv([{
    issueKey: 'AB-1', fieldName: 'Dev Time', userName: 'Ana', accountId: 'x1', started: '2026-11-27',
    timeSpentSeconds: 5400, chargedSeconds: 3600, comment: '=SUM(A1); "hi"',
  }]);
  assert.equal(csv[0], '﻿');
  const [header, row] = csv.slice(1).split('\r\n');
  assert.equal(header, 'Issue Key;Field;User;Account ID;Date;Worked (h);Charged (h);Comment;Worked (min);Charged (min)');
  assert.equal(row, `AB-1;Dev Time;Ana;x1;2026-11-27;1,50;1,00;"'=SUM(A1); ""hi""";90;60`);
  assert.ok(worklogsToCsv([{ comment: '\t=1+1', timeSpentSeconds: 0, chargedSeconds: 0 }]).endsWith(`;'\t=1+1;0;0`));
});

test('csv: the whole-minute columns add up to the report total where rounded hours do not', () => {
  const rows = Array.from({ length: 6 }, () => ({ timeSpentSeconds: 600, chargedSeconds: 600 })); // six 10-minute worklogs = 1h
  const cells = worklogsToCsv(rows).split('\r\n').slice(1).map((line) => line.split(';'));
  assert.equal(cells.reduce((sum, c) => sum + Number(c[8]), 0), 60);
  assert.equal(cells.reduce((sum, c) => sum + Number(c[9]), 0), 60);
});

test('worklog form: charged defaults to time spent, remaining optional, errors are readable', async () => {
  const { parseWorklogForm } = await import('../src/lib/worklog.js');
  assert.deepEqual(parseWorklogForm({ timeSpent: '2h', charged: '', started: '2026-11-27', comment: 'x', remaining: '' }), {
    payload: { timeSpentSeconds: 7200, chargedSeconds: 7200, started: '2026-11-27', comment: 'x', remainingEstimateSeconds: undefined },
  });
  assert.equal(parseWorklogForm({ timeSpent: '2h', charged: '0', started: '2026-11-27' }).payload.chargedSeconds, 0);
  assert.equal(parseWorklogForm({ timeSpent: '1d', charged: '1d', started: '2026-11-27', remaining: '3h' }, { hoursPerDay: 6, daysPerWeek: 5 }).payload.timeSpentSeconds, 6 * 3600);
  assert.equal(parseWorklogForm({ timeSpent: '2h', charged: '', started: '2026-11-27', remaining: '3h' }).payload.remainingEstimateSeconds, 10800);
  assert.match(parseWorklogForm({ timeSpent: '', started: '2026-11-27' }).error, /Time spent/);
  assert.match(parseWorklogForm({ timeSpent: '2h', charged: 'abc', started: '2026-11-27' }).error, /Charged/);
  assert.match(parseWorklogForm({ timeSpent: '2h', started: '' }).error, /Date/);
});

test('totalsBy groups worked and charged, biggest charged first', async () => {
  const { totalsBy } = await import('../src/lib/worklog.js');
  const logs = [
    { userName: 'Ana', timeSpentSeconds: 3600, chargedSeconds: 3600 },
    { userName: 'Ivo', timeSpentSeconds: 7200, chargedSeconds: 0 },
    { userName: 'Ana', timeSpentSeconds: 1800, chargedSeconds: 1800 },
  ];
  assert.deepEqual(totalsBy(logs, (w) => w.userName), [
    { key: 'Ana', first: logs[0], count: 2, timeSpentSeconds: 5400, chargedSeconds: 5400 },
    { key: 'Ivo', first: logs[1], count: 1, timeSpentSeconds: 7200, chargedSeconds: 0 },
  ]);
  assert.deepEqual(totalsBy([], (w) => w.x), []);
});
