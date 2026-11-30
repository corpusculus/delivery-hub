import { describe, it, expect } from 'vitest';
import { period, periodOf, defaultPeriod, shiftPeriod, validateSap, ruleJql, buildTimesheets, snapshotOf, changesSince, sheetRows } from '../src/shared/timesheet.js';
import { createService } from '../src/service.js';
import { liveSettings, sampleSettings } from '../src/shared/defaults.js';
import { toXlsx } from '../static/sap/xlsx.js';

const memStore = (init = {}) => { const m = new Map(Object.entries(init)); return { get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), claim: async k => !m.has(k) && !!m.set(k, 1), m }; };
const P = period('2026-11-A');
const person = (accountId, extra = {}) => ({ accountId, name: accountId.toUpperCase(), hoursPerDay: 8, days: [0, 1, 2, 3, 4], holidays: [], inTeam: true, ...extra });
const rules = [
  { name: 'ACME support', costCenter: '4100', from: '', to: '' },
  { name: 'ACME execution', costCenter: '4200', from: '', to: '2026-11-10' },
  { name: 'ACME execution', costCenter: '4250', from: '2026-11-11', to: '' }
];

describe('SAP periods', () => {
  it('splits a month at the 20th', () => {
    expect(period('2026-11-A')).toMatchObject({ from: '2026-11-01', to: '2026-11-20' });
    expect(period('2026-02-B')).toMatchObject({ from: '2026-02-21', to: '2026-02-28' });
    expect(periodOf('2026-12-31').key).toBe('2026-12-B');
    expect(shiftPeriod('2026-01-A', -1).key).toBe('2025-12-B');
    expect(shiftPeriod('2026-01-B', 1).key).toBe('2026-02-A');
    expect(() => period('2026-13-A')).toThrow(/valid period/);
  });
  it('defaults to the period ending today, else the last one that ended', () => {
    expect(defaultPeriod('2026-11-20').key).toBe('2026-11-A');
    expect(defaultPeriod('2026-11-25').key).toBe('2026-11-A');
    expect(defaultPeriod('2026-11-30').key).toBe('2026-11-B');
    expect(defaultPeriod('2026-12-05').key).toBe('2026-11-B');
  });
});

describe('SAP settings', () => {
  it('checks rules', () => {
    expect(validateSap({ rules: [{ name: ' A ', costCenter: '41-00', jql: 'project = A' }], exportGroup: 'sap' })).toEqual({ rules: [{ name: 'A', costCenter: '41-00', from: '', to: '', project: '', types: [], jql: 'project = A' }], exportGroup: 'sap' });
    expect(() => validateSap({ rules: [{ name: 'A', costCenter: '=1+1', jql: 'x' }] })).toThrow(/cost center/);
    expect(() => validateSap({ rules: [{ name: 'A', jql: 'project = A ORDER BY rank' }] })).toThrow(/ORDER BY/);
    expect(() => validateSap({ rules: [{ name: 'A', jql: 'x', from: '2026-02-01', to: '2026-01-01' }] })).toThrow(/before/);
    expect(() => validateSap({ rules: [{ name: '', jql: 'x' }] })).toThrow(/name/);
    expect(() => validateSap({ rules: [{ name: 'A' }] })).toThrow(/choose a project/);
    expect(() => validateSap({ rules: [{ name: 'A', project: 'acme' }] })).toThrow(/Jira project/);
    const [r] = validateSap({ rules: [{ name: 'A', project: 'ACME', types: ['Service request', 'Incident', 'Incident'] }] }).rules;
    expect(r.types).toEqual(['Service request', 'Incident']);
    expect(ruleJql(r)).toBe('project = "ACME" AND issuetype in ("Service request", "Incident")');
    expect(ruleJql({ project: 'ACME', types: [], jql: 'labels = sales' })).toBe('project = "ACME" AND (labels = sales)');
    expect(ruleJql({ types: ['Say "hi"'], jql: '' })).toBe('issuetype in ("Say \\"hi\\"")');
  });
});

describe('buildTimesheets', () => {
  const day = (date, minutes, issueKey = 'ACME-1', extra = {}) => ({ accountId: 'ana', issueKey, date, minutes, reason: null, ...extra });

  it('puts every logged minute on a row and checks each day against the working hours', () => {
    const logs = [
      day('2026-11-02', 300, 'ACME-1'), day('2026-11-02', 180, 'ACME-2'), // Monday: support 5 h + execution 3 h
      day('2026-11-11', 480, 'ACME-2'), // execution after the cost center change
      day('2026-11-03', 480, 'INT-1', { reason: 'Vacation' }),
      day('2026-11-04', 240, 'X-9'), // no rule
      day('2026-11-21', 480) // outside the period
    ];
    const { sheets, problems } = buildTimesheets({ logs, rules, matches: { 'ACME-1': [0], 'ACME-2': [1, 2] }, people: [person('ana', { holidays: ['2026-11-05'] })], period: P });
    const [s] = sheets;
    expect(s.days).toHaveLength(20);
    expect(s.rows.map(r => [r.label, r.costCenter, r.total])).toEqual([
      ['ACME support', '4100', 5], ['ACME execution', '4200', 3], ['ACME execution', '4250', 8], ['Unassigned', '', 4], ['Vacation', '', 8]
    ]);
    expect(s.total).toBe(28);
    expect(s.expected[1]).toBe(8); // Monday 2 Nov
    expect(s.expected[0]).toBe(0); // Sunday 1 Nov
    expect(s.expected[4]).toBe(0); // holiday 5 Nov
    expect(problems.filter(p => p.kind === 'unmatched').map(p => p.issueKey)).toEqual(['X-9']);
    const short = problems.filter(p => p.kind === 'mismatch').map(p => p.date);
    expect(short).toContain('2026-11-04'); // 4 of 8 h
    expect(short).not.toContain('2026-11-02');
    expect(short).not.toContain('2026-11-03'); // vacation counts
    expect(short).not.toContain('2026-11-05'); // holiday, nothing expected
  });

  it('hides why someone is away when asked, and flags people outside every team', () => {
    const logs = [day('2026-11-02', 480, 'INT-2', { reason: 'Sick leave' })];
    const { sheets, problems } = buildTimesheets({ logs, rules, matches: {}, people: [person('ana', { hideReason: true, inTeam: false, days: [0] })], period: P });
    expect(sheets[0].rows.map(r => r.label)).toEqual(['Time off']);
    expect(problems.some(p => p.kind === 'noTeam')).toBe(true);
    expect(problems.filter(p => p.kind === 'mismatch').map(p => p.date)).toEqual(['2026-11-09', '2026-11-16']); // part time: Mondays only
  });

  it('lists cells that changed since the export', () => {
    const build = logs => buildTimesheets({ logs, rules, matches: { 'ACME-1': [0] }, people: [person('ana')], period: P }).sheets;
    const sent = snapshotOf(build([day('2026-11-02', 480)]));
    expect(changesSince(sent, build([day('2026-11-02', 480)]))).toEqual([]);
    expect(changesSince(sent, build([day('2026-11-02', 240), day('2026-11-02', 240, 'X-1')]))).toEqual([
      { accountId: 'ana', name: 'ANA', row: 'ACME support', date: '2026-11-02', was: 8, now: 4 },
      { accountId: 'ana', name: 'ANA', row: 'Unassigned', date: '2026-11-02', was: 0, now: 4 }
    ]);
  });

  it('writes a workbook with one sheet per person', () => {
    const { sheets } = buildTimesheets({ logs: [day('2026-11-02', 480)], rules, matches: { 'ACME-1': [0] }, people: [person('ana'), person('bo')], period: P });
    const rows = sheetRows(sheets[0], P);
    expect(rows[2].slice(0, 4)).toEqual(['Activity', 'Cost center', 1, 2]);
    expect(rows[3]).toEqual(['ACME support', '4100', '', 8, ...Array(18).fill(''), 8]);
    const text = new TextDecoder().decode(toXlsx(sheets.map(s => ({ name: s.name, rows: sheetRows(s, P) }))));
    expect(text).toContain('<sheet name="ANA" sheetId="1"');
    expect(text).toContain('<sheet name="BO" sheetId="2"');
    expect(text).toContain('xl/worksheets/sheet2.xml');
  });
});

describe('SAP export routes', () => {
  const ctx = (accountId, admin = false) => ({ accountId, isAdmin: async () => admin });
  function setup() {
    const settings = liveSettings(sampleSettings());
    settings.people = [
      { name: 'Ana', role: '', access: 'team', skills: [], accountId: 'ana', days: [0, 1, 2, 3, 4], hoursPerDay: 8, pmProjects: [], archived: false },
      { name: 'Bo', role: '', access: 'pm', skills: [], accountId: 'bo', days: [0, 1, 2, 3, 4], hoursPerDay: 8, pmProjects: [], archived: false },
      { name: 'Cy', role: '', access: 'member', skills: [], accountId: 'cy', days: [0, 1, 2, 3, 4], hoursPerDay: 8, pmProjects: [], archived: false }
    ];
    settings.general = { ...settings.general, absenceToJira: true, absenceIssues: { Vacation: 'INT-1' } };
    const store = memStore({ settings, sap: { rules: [{ name: 'ACME support', costCenter: '4100', from: '', to: '', jql: 'project = ACME' }], exportGroup: 'sap-export' } });
    const wl = (id, accountId, started, hours) => ({ id, author: { accountId, displayName: accountId }, started: started + 'T09:00:00.000+0000', timeSpentSeconds: hours * 3600 });
    const queries = [];
    const jira = {
      myGroups: async () => [],
      search: async ({ jql }) => {
        queries.push(jql);
        if (jql.startsWith('(project = ACME)')) return { issues: [{ id: '1', key: 'ACME-1' }], isLast: true };
        return { issues: [
          { id: '1', key: 'ACME-1', fields: { worklog: { total: 2, worklogs: [wl('a', 'cy', '2026-11-02', 8), wl('b', 'zed', '2026-11-02', 2)] } } },
          { id: '2', key: 'INT-1', fields: { worklog: { total: 1, worklogs: [wl('c', 'cy', '2026-11-03', 8)] } } }
        ], isLast: true };
      },
      worklogs: async () => [],
      parseJql: async queries => ({ queries: queries.map(q => ({ query: q, errors: q.includes('bad') ? ['Field bad does not exist.'] : [] })) })
    };
    return { store, queries, service: createService({ store, jira, today: () => '2026-11-25' }) };
  }

  it('gives exporters everyone, including people outside every team', async () => {
    const { service, queries } = setup();
    const r = await service.handle('getSap', ctx('admin', true), {});
    expect(r.access).toBe('export');
    expect(r.period.key).toBe('2026-11-A');
    expect(queries[0]).toBe('worklogDate >= "2026-11-01" AND worklogDate <= "2026-11-20"');
    const cy = r.sheets.find(s => s.accountId === 'cy');
    expect(cy.rows.map(x => [x.label, x.costCenter, x.total])).toEqual([['ACME support', '4100', 8], ['Vacation', '', 8]]);
    expect(r.sheets.map(s => s.name)).toEqual(['Ana', 'Bo', 'Cy', 'zed']);
    expect(r.problems.some(p => p.kind === 'noTeam' && p.accountId === 'zed')).toBe(true);
  });

  it('shows team managers their team, project managers without the reason, and members nothing', async () => {
    const { service, queries } = setup();
    const pm = await service.handle('getSap', ctx('bo'), { period: '2026-11-A' });
    expect(pm.access).toBe('view');
    expect(queries[0]).toContain('worklogAuthor in ("ana","bo","cy")');
    expect(pm.sheets.map(s => s.accountId)).toEqual(['ana', 'bo', 'cy']);
    expect(pm.sheets.find(s => s.accountId === 'cy').rows.map(x => x.label)).toEqual(['ACME support', 'Time off']);
    expect((await service.handle('getSap', ctx('ana'), {})).sheets.find(s => s.accountId === 'cy').rows.map(x => x.label)).toContain('Vacation');
    expect((await service.handle('getSap', ctx('cy'), {})).error).toMatch(/SAP export group/);
    expect((await service.handle('exportSap', ctx('ana'), { period: '2026-11-A' })).error).toMatch(/Only the SAP export group/);
  });

  it('saves rules checked by Jira and records what was exported', async () => {
    const { service, store } = setup();
    expect((await service.handle('saveSap', ctx('admin', true), { rules: [{ name: 'X', jql: 'bad = 1' }] })).error).toBe('X: Field bad does not exist.');
    const saved = await service.handle('saveSap', ctx('admin', true), { rules: [{ name: 'ACME support', costCenter: '4100', jql: 'project = ACME' }], exportGroup: 'sap' });
    expect(saved.exportGroup).toBe('sap');
    const out = await service.handle('exportSap', ctx('admin', true), { period: '2026-11-A' });
    expect(out.sheets).toHaveLength(4);
    expect(store.m.get('sap-export:2026-11-A').cells.cy['cc:4100|ACME support'][1]).toBe(8);
    expect((await service.handle('getSap', ctx('admin', true), { period: '2026-11-A' })).exported.changes).toEqual([]);
  });

  it('removes a leaver from stored exports', async () => {
    const { service, store } = setup();
    await service.handle('exportSap', ctx('admin', true), { period: '2026-11-A' });
    expect(Object.keys(store.m.get('sap-export:2026-11-A').cells.cy)).toContain('off:Vacation');
    expect((await service.handle('forgetPerson', ctx('admin', true), { index: 2 })).error).toBeUndefined();
    expect(store.m.get('sap-export:2026-11-A').cells.cy).toBeUndefined();
    expect(store.m.get('sap-export:2026-11-A').cells.zed).toBeDefined(); // everyone else stays
  });

  it('lets the export group in by Jira group, but only admins change the group', async () => {
    const svc = createService({ store: memStore({ sap: { rules: [], exportGroup: 'sap-export' }, settings: liveSettings(sampleSettings()) }), jira: { myGroups: async () => ['sap-export'], search: async () => ({ issues: [], isLast: true }), parseJql: async () => ({ queries: [] }) }, today: () => '2026-11-25' });
    expect((await svc.handle('saveSap', ctx('sapper'), { rules: [], exportGroup: 'other' })).exportGroup).toBe('sap-export');
    expect((await svc.handle('getSap', ctx('sapper'), {})).access).toBe('export');
  });
});
