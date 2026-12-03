import { describe, expect, it } from 'vitest';
import { createModel, emptyState } from '../src/shared/model.js';
import { sampleSettings } from '../src/shared/defaults.js';
import { issueFields, mapIssues } from '../src/shared/jira-map.js';
import { recommendWork, reviewWork } from '../src/shared/recommend.js';
import { validateSettings } from '../src/shared/validate.js';

const today = '2026-11-30';

function scenario() {
  const settings = sampleSettings();
  settings.projects[0].back = null;
  settings.projects[0].load = 'off';
  const model = createModel(settings, today), state = emptyState(settings);
  const task = (id, rank, props = {}) => ({ id, rank, name: id, p: 0, s: 0, type: 0, ready: 0, deps: [], work: 1, buffer: 0, ...props });
  return { settings, model, state, task };
}

describe('work recommendations', () => {
  it('offers a priority preview when a routine fix would make agreed support late', () => {
    const { model, state, task } = scenario();
    state.tasks = [task('fix', 0, { work: 2, troubleshooting: true }), task('support', 1, { asked: today, promised: today })];
    const plan = model.schedule(state);
    const [review] = reviewWork(model, state, plan);
    expect(review).toMatchObject({ decision: 'commitment', task: { id: 'support' }, before: 'fix' });
    const draft = model.makeDraft(state, plan, { kind: 'rank', taskId: 'support', to: review.before });
    expect(model.missesFinal(review.task, draft.slots.get('support'))).toBe(false);
    expect(state.tasks.map(t => t.rank)).toEqual([0, 1]);
    expect(plan.get('support').start).toBe(2);
  });

  it('escalates a critical ticket without interrupting active work or moving a fixed start', () => {
    const { model, state, task } = scenario();
    state.tasks = [
      task('project', 0, { started: { who: 0, start: 0 }, work: 2 }),
      task('customer', 1),
      task('incident', 2, { troubleshooting: true, priority: 'Critical' })
    ];
    state.fixed = [{ taskId: 'customer', start: 2, preferred: 0 }];
    const plan = model.schedule(state);
    expect(recommendWork(model, state, plan, 0)).toMatchObject({
      next: { task: { id: 'project' } }, decision: { task: { id: 'incident' }, decision: 'incident' }
    });
    expect(reviewWork(model, state, plan)[0].before).toBeUndefined();
    expect(plan.get('customer').start).toBe(2);
    expect(recommendWork(model, state, plan, 1)).toEqual({ next: null, decision: null, gap: null });
  });

  it('surfaces an infeasible fixed start without recommending work the plan blocks', () => {
    const { model, state, task } = scenario();
    state.tasks = [task('prep', 0, { work: 2 }), task('customer', 1, { deps: ['prep'] })];
    state.fixed = [{ taskId: 'customer', start: 1, preferred: 0 }];
    const plan = model.schedule(state);
    expect(recommendWork(model, state, plan, 0)).toMatchObject({
      next: null,
      decision: { task: { id: 'customer' }, decision: 'fixed', blocked: true }
    });
    state.fixed[0].start = 2;
    expect(recommendWork(model, state, model.schedule(state), 0)).toMatchObject({
      next: { task: { id: 'prep' } }, decision: null
    });
  });

  it('suggests a short fix that fits with buffer and uses age to break competing priorities', () => {
    const { model, state, task } = scenario();
    state.tasks = [
      task('project', 0, { started: { who: 0, start: 1 }, work: 2 }),
      task('too long', 1, { troubleshooting: true, work: 1, buffer: 1, priority: 'High' }),
      task('new', 2, { troubleshooting: true, created: today, priority: 'High' }),
      task('old', 3, { troubleshooting: true, created: '2026-10-01' })
    ];
    const plan = model.schedule(state);
    expect(recommendWork(model, state, plan, 0).gap).toMatchObject({ task: { id: 'old' }, start: 0, length: 1 });
    state.privateTime = [{ who: 0, start: 0, len: 1 }];
    expect(recommendWork(model, state, model.schedule(state), 0).gap).toBeNull();
  });

  it('does not flag a fixed start that was already worked before pausing', () => {
    const { settings, state, task } = scenario();
    state.tasks = [task('customer', 0, { firstStart: 0, history: [{ who: 0, start: 0, end: 1 }] })];
    state.fixed = [{ taskId: 'customer', start: 0, preferred: 0 }];
    const model = createModel(settings, '2026-12-01');
    expect(reviewWork(model, state, model.schedule(state))).toEqual([]);
  });

  it('uses Jira priority, issue type and age while keeping unanswered dates out of commitment review', () => {
    const { settings, state } = scenario();
    settings.general.criticalPriorities = 'P0';
    const validated = validateSettings(settings);
    const issue = { id: 42, key: 'SUP-42', fields: {
      summary: 'Broken feed', issuetype: { name: 'Bug' }, priority: { name: 'P0' }, created: '2026-11-20T10:00:00.000Z', duedate: today
    } };
    expect(issueFields(validated)).toEqual(expect.arrayContaining(['priority', 'created']));
    state.tasks = mapIssues([{ p: 0, issue }], validated, [], today).tasks.map(task => ({ ...task, rank: 0 }));
    expect(state.tasks[0]).toMatchObject({ troubleshooting: true, priority: 'P0', created: '2026-11-20' });
    const model = createModel(validated, today);
    expect(reviewWork(model, state, model.schedule(state))[0].decision).toBe('incident');
    validated.types[state.tasks[0].type].workStream = 'support';
    const support = createModel(validated, today);
    expect(reviewWork(support, state, support.schedule(state))).toEqual([]);
  });
});
