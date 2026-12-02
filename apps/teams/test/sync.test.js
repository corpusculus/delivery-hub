// The decision part of the sync script template (scripts/sync.mjs): what one run does, without any network.
import { it, expect } from 'vitest';
import { planSync, planReleases } from '../scripts/sync.mjs';

it('copies new open tasks once, keeps titles current, and closes on whichever side is still open', () => {
  const item = (id, x = {}) => ({ id, title: 'Bug ' + id, url: 'https://bz/' + id, open: true, changed: '2026-11-20T10:00:00Z', ...x });
  const cloud = (key, extId, x = {}) => ({ key, extId, summary: 'Bug ' + extId, done: false, resolved: null, ...x });
  const plan = planSync([
    item('1'),                                                   // new and open → create
    item('2', { open: false }),                                  // closed before it was copied → nothing
    item('3', { title: 'Renamed' }),                             // title changed → update
    item('4', { open: false }),                                  // closed in the original → close in Cloud
    item('5'),                                                   // done in Cloud, untouched since → close the original
    item('6', { changed: '2026-11-25T10:00:00Z' }),              // done in Cloud, but changed in the original after → a person decides
    item('7'),                                                   // already in step → nothing
    item('9', { open: false })                                   // closed in the original, but reopened in Cloud after → a person decides
  ], [
    cloud('C-3', '3'), cloud('C-4', '4'), cloud('C-5', '5', { done: true, resolved: '2026-11-21T09:00:00Z' }),
    cloud('C-6', '6', { done: true, resolved: '2026-11-21T09:00:00Z' }), cloud('C-7', '7'),
    cloud('C-9', '9', { updated: '2026-11-22T10:00:00Z' })
  ]);
  expect(plan.create.map(x => x.id)).toEqual(['1']);
  expect(plan.update.map(x => [x.key, x.item.title])).toEqual([['C-3', 'Renamed']]);
  expect(plan.closeCloud.map(x => x.key)).toEqual(['C-4']);
  expect(plan.closeSource.map(x => x.item.id)).toEqual(['5']);
  expect(plan.conflicts.map(x => x.key)).toEqual(['C-6', 'C-9']);
  const long = 'x'.repeat(300); // Jira keeps the first 250 characters
  expect(planSync([item('8', { title: long })], [cloud('C-8', '8', { summary: long.slice(0, 250) })]).update).toEqual([]);
});

it('turns JFrog releases into released Jira versions once, and sets Fix version on the tasks of the tickets they fix', () => {
  const rel = (name, x = {}) => ({ project: 'CLD', name, date: '2026-11-27', url: 'https://jfrog/' + name + '/', tickets: [], ...x });
  const plan = planReleases(
    [rel('2.4.1', { tickets: ['4512', '4520', '4533'] }), rel('2.4.0'), rel('2.5.0')],
    { CLD: [{ id: '1', name: '2.4.0', description: 'https://jfrog/2.4.0/', released: true, releaseDate: '2026-11-27' }, { id: '2', name: '2.5.0', description: '', released: false, releaseDate: '2026-12-12' }] },
    [{ key: 'CLD-210', extId: '4512', fixVersions: [] }, { key: 'CLD-214', extId: '4520', fixVersions: ['2.4.1'] }, { key: 'OPS-3', extId: '4533', fixVersions: [] }]
  );
  expect(plan.create.map(r => r.name)).toEqual(['2.4.1']);                 // 2.4.0 is already there and in step
  expect(plan.update.map(u => [u.id, u.release.name])).toEqual([['2', '2.5.0']]); // planned by hand: now released, with its link
  expect(plan.fix).toEqual([{ key: 'CLD-210', name: '2.4.1' }]);           // CLD-214 has it already; OPS-3 is another project
});
