import { afterEach, expect, it, vi } from 'vitest';
import { createExperimentBuilder } from '@/eval/learner-profile/benchmark/builders';
import { conceptPaths } from '@/eval/learner-profile/benchmark/data';
import type { HistoryEvent } from '@/eval/learner-profile/benchmark/data';
import { matrixAdapters, semanticJudge } from '@/eval/learner-profile/benchmark/matrix';
import {
  createEmbeddingTransport,
  parseServiceConfig,
} from '@/eval/learner-profile/benchmark/transport';
import { fixtureTransport } from '@/eval/learner-profile/benchmark/fixture';
import { MASTERY_SYSTEM } from '@/lib/learner-mastery/synthesis';

const fence = (text: string) => '\x60\x60\x60json\n' + text + '\n\x60\x60\x60';
const history: HistoryEvent[] = [
  {
    ordinal: 1,
    questionId: 'q1',
    type: '单选',
    content: '解方程：x^2-4=0',
    options: [['A', 'ORIGINAL_OPTION']],
    concepts: ['方程'],
    conceptPaths: ['数与代数 > 方程'],
    recordedTime: null,
    response: 1,
  },
];

it.each(['e0', 'e1'])(
  'feeds %s the references used to validate its fenced model output',
  async (id) => {
    const builder = createExperimentBuilder({ id }, 'case', true);
    await builder.ingest({ history }, async ({ system, user, fixtureReply }) => {
      if (!system.startsWith(MASTERY_SYSTEM)) return fixtureReply!;
      const { evidence } = JSON.parse(user);
      expect(evidence.map(({ evidenceRef }: { evidenceRef: string }) => evidenceRef)).toEqual([
        '1',
      ]);
      expect(system).toContain('assistance 必须为 "unknown"');
      return fence(fixtureReply!);
    });
  },
);

it('keeps overlapping math text in E0 facts while excluding underlying option fields', async () => {
  const builder = createExperimentBuilder({ id: 'e0' }, 'case', true);
  await builder.ingest({ history }, async ({ system, user, fixtureReply }) => {
    if (system.includes('为每条原始轨迹抽取'))
      return JSON.stringify({
        facts: [{ ordinal: 1, extractedFact: '学生在解方程：x^2-4=0题上被评为正确。' }],
      });
    expect(user).toContain('解方程：x^2-4=0');
    expect(user).not.toContain('ORIGINAL_OPTION');
    return fixtureReply!;
  });
});

it('folds plain prose line breaks but rejects structured summaries', async () => {
  const builder = createExperimentBuilder({ id: 'b2' }, 'case', false);
  await builder.ingest({ history }, async () => '第一句。\r\n\n第二句。');
  expect(await builder.finish(async () => '')).toEqual([
    { id: 'summary', text: '第一句。 第二句。' },
  ]);
  for (const structured of ['{"摘要":"甲"}', '# 标题\n内容', '- 第一项', '甲 | 乙\n--- | ---']) {
    await expect(builder.ingest({ history }, async () => structured)).rejects.toThrow(
      'SUMMARY_FORMAT_OR_BUDGET',
    );
  }
});

it('drops the raw hierarchy root and retains routing metadata on parent nodes', async () => {
  expect(conceptPaths(['root----算术----加法', '单段'])).toEqual(['算术 > 加法', '单段']);
  const builder = createExperimentBuilder({ id: 'e3' }, 'case', true);
  const invoke = async ({ fixtureReply }: { fixtureReply?: string }) => fixtureReply!;
  await builder.ingest({ history }, invoke);
  expect(
    (await builder.finish(invoke)).find(({ id }) => id.startsWith('mastery:parent:')),
  ).toMatchObject({ conceptPaths: ['数与代数'], sourceTraceIds: [1] });
});

it('projects model-facing profile entries and accepts fenced selector and judge output', async () => {
  const adapter = matrixAdapters(fixtureTransport);
  const task = { id: 'Q1', category: 'IE', query: '题面' } as const;
  const entries = [{ id: 'parent', text: '记录', conceptPaths: ['方程'], sourceTraceIds: [1] }];
  const select = adapter.createSelector!({
    id: 'e3',
    kind: 'profile',
    batchSize: 16,
    currentDuringBuild: false,
    queriesDuringBuild: false,
    selectedRead: true,
  });
  expect(
    await select(task, entries, async ({ user }) => {
      expect(JSON.parse(user).entries).toEqual([{ id: 'parent', text: '记录' }]);
      return fence('{"ids":["parent"]}');
    }),
  ).toEqual(['parent']);
  await adapter.createAnswerer()(task, { kind: 'profile', entries, history }, async ({ user }) => {
    expect(JSON.parse(user).view).toEqual({
      kind: 'profile',
      entries: [{ id: 'parent', text: '记录' }],
      history,
    });
    return '{}';
  });
  expect(
    await semanticJudge(
      { task: 'Q1', query: '题面', prediction: '甲', reference: '甲' },
      async () => fence('{"correct":true}'),
    ),
  ).toBe(true);
});

afterEach(() => vi.unstubAllGlobals());

it('limits individual embedding requests, restores ordering and aggregates known usage', async () => {
  const model = 'BAAI/bge-m3';
  const config = parseServiceConfig({
    judge: { baseUrl: 'https://fixture.invalid', model: 'judge', maxCalls: 7 },
    embedding: {
      baseUrl: 'https://fixture.invalid',
      model,
      revision: 'fixture',
      dimensions: 1,
      maxBatchSize: 32,
    },
  });
  expect(config.judge?.maxCalls).toBe(7);
  const sizes: number[] = [];
  vi.stubGlobal('fetch', async (_: URL, { body }: RequestInit) => {
    const { input } = JSON.parse(String(body)) as { input: string[] };
    sizes.push(input.length);
    expect(input.length).toBeLessThanOrEqual(32);
    return Response.json({
      data: input.map((value, index) => ({ index, embedding: [Number(value)] })).reverse(),
      usage: { prompt_tokens: input.length * 3 },
    });
  });
  const reply = await createEmbeddingTransport(config.embedding!)(
    {
      model,
      dimensions: 1,
      input: Array.from({ length: 199 }, (_, i) => String(i)),
    },
    new AbortController().signal,
  );
  expect(sizes).toEqual([32, 32, 32, 32, 32, 32, 7]);
  expect(reply.vectors).toEqual(Array.from({ length: 199 }, (_, i) => [i]));
  expect(reply.inputTokens).toBe(597);
});
