import {describeWorkflow} from '../../vtsuite-core/src/testing/workflow-text.js';
import type { TestingController, TestingState } from './controller.js';
import { asJson, preflightText, summarizeDispatch, summarizeExpectation } from './model.js';

const clip = (value: unknown, length = 150) => typeof value === 'string' ? value.slice(0, length) : '';

export function testingAgentSummary(state: TestingState) {
  const { phase, draft, dirty, publication } = state;
  const release = phase === 'review' && (!draft || state.viewingRelease) ? publication : undefined;
  const spec = release?.specification ?? draft;
  if (!spec || spec.model_id !== state.modelId || phase === 'run') return null;
  const check = !release && !dirty ? state.preflight : undefined;
  const steps = Array.isArray(check?.expanded_steps) ? check.expanded_steps : spec.steps;
  const selected = phase === 'author' && (spec.steps.find(step => step.step_id === state.authorStepId) ?? spec.steps[0]);
  const issues = (items: unknown[]) => items.slice(0, 5).map(issue => clip(preflightText(issue, steps), 220));
  return {
    specificationId: spec.specification_id,
    name: clip(spec.name),
    view: release ? '已发布' : phase === 'review' ? '审核固化' : '编制',
    ...(release ? { publicationRevision: release.publication_revision } : { unsaved: dirty, revision: spec.revision }),
    stepCount: steps.length,
    ...(spec.phases?.length ? {phaseCount:spec.phases.length,workflow:clip(describeWorkflow(spec),1800)} : {}),
    ...(selected && { selectedStep: {
      number: selected.sequence, name: clip(selected.step_name), kind: selected.step_kind,
      trigger: clip(summarizeDispatch(selected.dispatch)), requirement: clip(summarizeExpectation(selected.expectation)),
    } }),
    ...(check && { preflight: {
      errorCount: check.errors.length, warningCount: check.warnings.length,
      errors: issues(check.errors), warnings: issues(check.warnings),
      ...(state.diff && { changeCount: state.diff.changes.length,
        changedFields: state.diff.changes.slice(0, 6).map(item => clip(asJson(item).path)) }),
    } }),
  };
}

/** Supply runtime context only. Never send a chat turn or touch the user's composer. */
export function bindTestingAgent(controller: TestingController, modelId: string, sessionId: string) {
  const owner = crypto.randomUUID();
  const call = controller.call(modelId);
  let previous: string | undefined;
  const sync = (renew = false) => {
    const state = controller.getSnapshot();
    if (state.modelId === modelId && state.phase === 'review') controller.requestAgentDiff(modelId);
    const summary = state.modelId === modelId ? testingAgentSummary(state) : null;
    const signature = JSON.stringify(summary);
    if (!renew && signature === previous) return;
    const open = previous === undefined;
    previous = signature;
    void call('test.ui.context', { sessionId, owner, summary, open }).catch(() => {
      if (previous === signature) previous = undefined;
    });
  };
  sync();
  const unsubscribe = controller.subscribe(sync);
  const timer = globalThis.setInterval(() => sync(true), 30_000);
  return () => {
    unsubscribe();
    globalThis.clearInterval(timer);
    void call('test.ui.context', { sessionId, owner, summary: null }).catch(() => {});
  };
}
