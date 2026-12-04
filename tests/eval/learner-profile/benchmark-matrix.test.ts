import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { prepareDataset } from '@/eval/learner-profile/benchmark/data';
import { fixtureTransport, writeMatrixFixtures } from '@/eval/learner-profile/benchmark/fixture';
import { matrixAdapters } from '@/eval/learner-profile/benchmark/matrix';
import { predict, runConfig } from '@/eval/learner-profile/benchmark/pipeline';
import type { CallRecord, Request } from '@/eval/learner-profile/benchmark/pipeline';
import { fixtureEmbeddingTransport } from '@/eval/learner-profile/benchmark/retrieval';

async function corpus() {
  const directory = mkdtempSync(join(tmpdir(), 'f118-matrix-test-'));
  writeMatrixFixtures(directory);
  const { publicData } = await prepareDataset(
    {
      sequences: join(directory, 'sequences.jsonl'),
      questions: join(directory, 'questions.jsonl'),
      gold: join(directory, 'gold.jsonl'),
    },
    'synthetic',
    18,
  );
  const config = runConfig.parse(JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8')));
  return { publicData, config };
}

it('V05–V07: reuses E3 and the history index, picks from the frozen view, and hides current from Evidence', async () => {
  const { publicData, config } = await corpus();
  const requests: Request[] = [];
  const calls: CallRecord[] = [];
  const traces: Array<{ condition: string; stage: string }> = [];
  const adapters = matrixAdapters(
    async (request, signal) => {
      requests.push(request);
      return fixtureTransport(
        request.fixtureReply &&
          (request.system.startsWith('Select relevant') ||
            request.system.startsWith('Treat the supplied'))
          ? {
              ...request,
              fixtureReply: '\x60\x60\x60json\n' + request.fixtureReply + '\n\x60\x60\x60',
            }
          : request,
        signal,
      );
    },
    fixtureEmbeddingTransport,
    true,
  );
  const run = await predict(
    publicData,
    {
      ...config,
      groups: ['b1', 'b3', 'e3', 'e3:rag'],
      split: 'holdout',
      embedding: { ...config.embedding!, maxBatchSize: 8 },
    },
    adapters,
    {
      call: (call) => calls.push(call),
      trace: (trace) => traces.push(trace),
      row: () => {},
    },
    { fixture: 'test' },
  );
  expect(run.rows.map(({ condition }) => condition)).toEqual([
    'raw-history',
    'raw-hybrid-rag',
    'e3:all',
    'e3:selected',
    'e3:rag',
  ]);
  expect(run.rows.flatMap(({ predictions }) => predictions.map(({ status }) => status))).toEqual(
    Array(20).fill('valid'),
  );
  expect(
    traces.filter(({ condition, stage }) => condition === 'e3' && stage === 'build-input'),
  ).toHaveLength(2);
  expect(
    new Set(
      run.rows
        .filter(({ condition }) => condition.startsWith('e3:'))
        .map(({ viewDigest }) => viewDigest),
    ).size,
  ).toBe(1);
  const retrieved = run.rows.filter(({ condition }) =>
    ['raw-hybrid-rag', 'e3:rag'].includes(condition),
  );
  for (const { predictions } of retrieved) {
    for (const { retrievedOrdinals } of predictions) {
      expect(retrievedOrdinals).toHaveLength(10);
      expect(retrievedOrdinals).toEqual([...retrievedOrdinals!].sort((a, b) => a - b));
      expect(retrievedOrdinals!.every((ordinal) => ordinal <= 18)).toBe(true);
    }
  }
  const embedding = calls.filter(
    ({ kind, status }) => kind === 'embedding' && status === 'received',
  );
  expect(embedding.filter(({ operation }) => operation === 'index')).toHaveLength(3);
  expect(embedding.filter(({ operation }) => operation === 'query')).toHaveLength(8);
  expect(embedding.every(({ stage }) => stage === 'retrieve')).toBe(true);
  for (const { user } of requests) {
    expect(user).not.toMatch(/HIDDEN_|evaluationFingerprint/);
    if (!user.includes('CURRENT_ONLY_MARKER')) continue;
    expect(JSON.parse(user).task).toMatchObject({
      id: 'diagnosis',
      current: { questionId: 'current', response: 0, recordedTime: '2026-02-01 12:00:00' },
    });
  }
  const selection = requests.filter(({ system }) => system.startsWith('Select relevant'));
  expect(selection).toHaveLength(4);
  expect(selection.every(({ user }) => !('history' in JSON.parse(user)))).toBe(true);
});

it('V07: freezes invalid raw diagnosis and parsed valid fields without coercing labels', async () => {
  const { publicData, config } = await corpus();
  const raw = '{"diagnosis":"Outside label","sufficiency":"limited","reason":"fixture"}';
  const adapters = matrixAdapters(
    async (request, signal) =>
      fixtureTransport(
        {
          ...request,
          fixtureReply: request.user.includes('CURRENT_ONLY_MARKER') ? raw : request.fixtureReply,
        },
        signal,
      ),
    undefined,
    true,
  );
  const run = await predict(
    publicData,
    { ...config, groups: ['b1'], split: 'holdout' },
    adapters,
    { call: () => {}, trace: () => {}, row: () => {} },
    {},
  );
  expect(run.rows[0].predictions[0]).toMatchObject({
    task: 'Q1',
    answer: '示例 事实',
    status: 'valid',
  });
  expect(run.rows[0].predictions[3]).toMatchObject({
    task: 'diagnosis',
    raw,
    label: null,
    status: 'invalid',
  });
});
