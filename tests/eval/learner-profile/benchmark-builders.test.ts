import { expect, it } from 'vitest';
import { createExperimentBuilder } from '@/eval/learner-profile/benchmark/builders';
import type { HistoryEvent } from '@/eval/learner-profile/benchmark/data';
import type { Invoke, Request } from '@/eval/learner-profile/benchmark/pipeline';
import { MASTERY_SYSTEM } from '@/lib/learner-mastery/synthesis';

const primary = '数与代数 > 方程 > 配方法';
const secondary = '数与代数 > 方程 > 移项';

function question(ordinal: number, conceptPaths = [primary], response: 0 | 1 = 1): HistoryEvent {
  return {
    ordinal,
    questionId: `q-${ordinal}`,
    type: '单选',
    content: `RAW_QUESTION_${ordinal}`,
    options: [['A', `RAW_OPTION_${ordinal}`]],
    concepts: ['配方法'],
    conceptPaths,
    recordedTime: `2026-01-${String(ordinal).padStart(2, '0')} 12:00:00`,
    response,
  };
}

function capture() {
  const requests: Request[] = [];
  const invoke: Invoke = async (request) => {
    requests.push(request);
    expect(request.fixtureReply).toBeDefined();
    return request.fixtureReply!;
  };
  return { requests, invoke };
}

it('V02 feeds the same compressed evidence to overlapping Memory and Mastery and keeps raw detail in E1', async () => {
  const history = [question(1), question(2)];
  for (const id of ['e0', 'e1']) {
    const builder = createExperimentBuilder({ id }, 'case', true);
    const { requests, invoke } = capture();
    await builder.ingest({ history: history.slice(0, 1) }, invoke);
    await builder.ingest({ history: history.slice(1) }, invoke);
    const extract = requests.filter(({ system }) => system.includes('为每条原始轨迹抽取'));
    expect(extract).toHaveLength(id === 'e0' ? 2 : 0);
    const target = requests.filter(({ system }) => system.startsWith(MASTERY_SYSTEM));
    const memory = requests.filter(({ system }) => system.includes('维护四区学习画像'));
    for (const stage of [target, memory]) {
      expect(stage).toHaveLength(2);
      for (const { user } of stage) {
        if (id === 'e0') {
          expect(user).not.toMatch(/RAW_QUESTION_|RAW_OPTION_/);
          expect(user).toContain('extractedFact');
        } else {
          expect(user).toMatch(/RAW_QUESTION_/);
          expect(user).toMatch(/RAW_OPTION_/);
        }
      }
    }
    const view = await builder.finish(invoke);
    expect(view.some(({ id }) => id.startsWith('memory:learning_experiences:'))).toBe(true);
    expect(view.some(({ conceptPaths }) => conceptPaths?.includes(primary))).toBe(true);
    if (id === 'e0') expect(JSON.stringify(view)).not.toMatch(/RAW_QUESTION_|RAW_OPTION_/);
  }
});

it('V01/V03 deduplicates shared knowledge-point ancestors, only interprets changed nodes and skips objective Memory', async () => {
  for (const id of ['e2', 'e3']) {
    const builder = createExperimentBuilder({ id }, 'case', true);
    const { requests, invoke } = capture();
    await builder.ingest(
      { history: [question(1, [primary, secondary]), question(2, [secondary], 0)] },
      invoke,
    );
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0].user).nodes).toHaveLength(2);
    expect((await builder.finish(invoke)).some(({ id }) => id.startsWith('memory:'))).toBe(false);

    await builder.ingest(
      {
        history: [{ ...question(3), studentText: '请优先用图来讲解。' }],
      },
      invoke,
    );
    expect(requests).toHaveLength(3);
    expect(requests[1].user).toContain('请优先用图来讲解。');
    expect(requests[1].user).not.toMatch(/RAW_QUESTION_|RAW_OPTION_|"review"/);
    expect(
      JSON.parse(requests[2].user).nodes.map((node: { conceptPath: string }) => node.conceptPath),
    ).toEqual([primary]);

    const view = await builder.finish(invoke);
    expect(view.find(({ id }) => id.startsWith('memory:'))?.text).toContain('请优先用图来讲解。');
    expect(view.some(({ id }) => id.startsWith('memory:learning_experiences'))).toBe(false);
    const global = JSON.parse(view.find(({ id }) => id === 'mastery:global-rollup')!.text).global;
    expect(global).toMatchObject({ attemptCount: 3, correctCount: 2, sourceTraceIds: [1, 2, 3] });
    const parent = view
      .filter(({ id }) => id.startsWith('mastery:parent:'))
      .map(({ text }) => JSON.parse(text));
    expect(parent).toHaveLength(2);
    expect(
      parent.every(({ supportingObservations }) => supportingObservations.attemptCount === 3),
    ).toBe(true);
    expect(
      view.find(({ conceptPaths }) => conceptPaths?.includes(secondary))?.sourceTraceIds,
    ).toEqual([1, 2]);
  }
});

it('V04 retains deterministic boundaries before interpretation and rejects reordered model output', async () => {
  const { requests, invoke } = capture();
  const builder = createExperimentBuilder({ id: 'e3' }, 'case', true);
  await builder.ingest({ history: [question(1), question(2)] }, invoke);
  expect(requests).toHaveLength(1);
  const system = requests[0].system;
  expect(system).toContain('Supporting Observations → Inference Boundary → Bounded Interpretation');
  const view = await builder.finish(invoke);
  const node = JSON.parse(view.find(({ conceptPaths }) => conceptPaths?.includes(primary))!.text);
  expect(Object.keys(node)).toEqual([
    'conceptPath',
    'supportingObservations',
    'inferenceBoundary',
    'boundedInterpretation',
  ]);
  expect(node.supportingObservations).toMatchObject({ pastSuccess: true, recentOutcomes: [1, 1] });
  expect(node.inferenceBoundary.cannotInfer.join()).toMatch(/算式错位/);
  expect(node.inferenceBoundary.cannotInfer.join()).toMatch(/Recall Failure/);
  expect(JSON.stringify(node)).not.toMatch(/confidence/);

  const invalid = createExperimentBuilder({ id: 'e3' }, 'case', true);
  await expect(
    invalid.ingest({ history: [question(1)] }, async () =>
      JSON.stringify({
        nodes: [
          {
            conceptPath: primary,
            interpretation: '输出顺序错误。',
            inference_boundary: { supported: [], cannotInfer: [], missingEvidence: [] },
          },
        ],
      }),
    ),
  ).rejects.toThrow('LOCAL_MASTERY_BOUNDARY_ORDER');
});

it('uses a rolling single-paragraph summary with a Unicode code-point budget', async () => {
  const builder = createExperimentBuilder({ id: 'b2' }, 'case', false);
  const exact = '😀'.repeat(2000);
  await builder.ingest({ history: [question(1)] }, async () => exact);
  await expect(
    builder.ingest({ history: [question(2)] }, async ({ user }) => {
      expect(JSON.parse(user).previousSummary).toBe(exact);
      return exact + '😀';
    }),
  ).rejects.toThrow('SUMMARY_FORMAT_OR_BUDGET');
});
