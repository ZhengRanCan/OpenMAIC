import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { digest } from '@/lib/learner-memory/contracts';
import { prepareDataset, parseDataset } from '@/eval/learner-profile/benchmark/data';
import {
  fixtureAdapters,
  fixtureProtocol,
  writeFixtures,
} from '@/eval/learner-profile/benchmark/fixture';
import { normalized, predict, runConfig } from '@/eval/learner-profile/benchmark/pipeline';
import type { Adapters, CallRecord } from '@/eval/learner-profile/benchmark/pipeline';
import { freeze, score, summarizeCalls } from '@/eval/learner-profile/benchmark/scoring';

function corpus() {
  const dir = mkdtempSync(join(tmpdir(), 'f117-test-'));
  writeFixtures(dir);
  return {
    paths: {
      sequences: join(dir, 'sequences.jsonl'),
      questions: join(dir, 'questions.jsonl'),
      gold: join(dir, 'gold.jsonl'),
    },
    config: runConfig.parse(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))),
  };
}

async function run(adapters?: Adapters) {
  const { paths, config } = corpus();
  const data = await prepareDataset(paths, 'synthetic', 2);
  const calls: CallRecord[] = [];
  const predicted = await predict(
    data.publicData,
    config,
    adapters ?? fixtureAdapters,
    {
      call: (record) => calls.push(record),
      trace: () => {},
      row: () => {},
    },
    { fixture: 'test' },
  );
  return { ...data, predicted, calls };
}

it('projects public fields and keeps current outcomes, history order and unknown answers separate', async () => {
  const { paths } = corpus();
  const { publicData, evaluation } = await prepareDataset(paths, 'synthetic', 2);
  const first = publicData.cases[0];
  expect(first.current).toMatchObject({
    response: 0,
    recordedTime: '2026-01-03 12:00:00',
    questionId: 'c',
  });
  expect(first.history.map((row) => [row.ordinal, row.questionId, row.response])).toEqual([
    [1, 'h', 1],
    [2, 'h', 0],
  ]);
  expect(first.history[0]).not.toHaveProperty('answer');
  expect(first.history[0]).not.toHaveProperty('help');
  expect(JSON.stringify(publicData)).not.toMatch(/HIDDEN_|synthetic-a|Procedural Error|示例 事实/);
  expect(evaluation.value.references[0]).toMatchObject({
    reason: 'HIDDEN_REASON',
    diagnosis: 'Procedural Error',
  });
  expect(() => parseDataset({ ...publicData, references: evaluation })).toThrow();
  await expect(prepareDataset(paths, 'longtutor-human-gold1000')).rejects.toThrow(
    'DATASET_MANIFEST_MISMATCH',
  );
});

it('retains missing, ambiguous, damaged and unjoinable cases in the manifest', async () => {
  const { paths } = corpus();
  const gold = readFileSync(paths.gold, 'utf8')
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row));
  const rows = readFileSync(paths.sequences, 'utf8').trim().split('\n');
  writeFileSync(
    paths.gold,
    [
      gold[0],
      gold[1],
      { ...gold[0], _key: 'missing' },
      { ...gold[0], _key: 'invalid', diagnosis: 'NOT_A_LABEL' },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n'),
  );
  const second = JSON.parse(rows[1]);
  second.sequence[0].question = 'missing-historical-question';
  writeFileSync(paths.sequences, [rows[0], rows[0], JSON.stringify(second), '{}'].join('\n'));
  const data = await prepareDataset(paths, 'synthetic', 2);
  expect(data.publicData.manifest.map((row) => row.issue)).toEqual([
    'duplicate-match',
    'missing-history-question',
    'unmatched',
    'invalid-gold',
  ]);
  expect(data.publicData.issues.invalidSequences).toBe(1);
  expect(data.publicData.cases).toEqual([]);
  expect(data.evaluation.value.references).toHaveLength(3);
});

it('shares one fixed snapshot, permits only remote-free cloned task views, and tracks selection cost once', async () => {
  const observed: string[][] = [];
  const built: number[][] = [];
  const { predicted, calls } = await run({
    ...fixtureAdapters,
    createBuilder(method) {
      const ordinals: number[] = [];
      return {
        async ingest(input) {
          expect(input.current).toBeUndefined();
          expect(input.queries).toBeUndefined();
          ordinals.push(...input.history.map((event) => event.ordinal));
          input.history[0].content = 'mutated';
        },
        async finish() {
          built.push(ordinals);
          return [{ id: method.id, text: 'frozen card' }];
        },
      };
    },
    createSelector: () => async (_task, entries, invoke) => {
      const ids = entries.map((entry) => entry.id);
      entries[0].text = 'mutated by selector';
      await invoke({ system: 'select', user: '', fixtureReply: 'ok' });
      return ids;
    },
    createAnswerer: () => async (task, view) => {
      if (view.kind !== 'history') {
        observed.push(view.entries.map((entry) => entry.text));
        view.entries[0].text = 'mutated by answerer';
      } else {
        expect(
          view.history.every((row) => row.questionId === 'h' && row.content !== 'mutated'),
        ).toBe(true);
      }
      return task.id === 'diagnosis' ? 'Procedural Error' : 'unknown';
    },
  });
  expect(built).toEqual([
    [1, 2],
    [1, 2],
    [1, 2],
    [1, 2],
  ]);
  expect(observed).toHaveLength(24);
  expect(observed.every((entries) => entries[0] === 'frozen card')).toBe(true);
  const pair = predicted.rows.filter(
    ({ caseId, condition }) => caseId === 'case-0001' && condition.startsWith('memory'),
  );
  expect(pair[0].viewDigest).toBe(pair[1].viewDigest);
  expect(pair[1].predictions[0].selectedIds).toEqual(['memory-probe']);
  expect(summarizeCalls(calls).select).toMatchObject({ dispatched: 8, received: 8 });
});

it('runs the real kernel adapter on fixture receipts and scores only a frozen artifact', async () => {
  const { publicData, evaluation, predicted, calls } = await run();
  expect(summarizeCalls(calls)).toMatchObject({
    build: { dispatched: 6, received: 6 },
    select: { dispatched: 8 },
    answer: { dispatched: 32 },
  });
  expect(
    predicted.rows.every(
      (row) => row.viewDigest && row.predictions.every((p) => p.status === 'valid'),
    ),
  ).toBe(true);
  const artifact = freeze(predicted);
  const result = await score(
    publicData,
    evaluation,
    artifact,
    fixtureProtocol(() => {}),
  );
  expect(result.groups).toHaveLength(4);
  expect(result.groups[0]).toMatchObject({
    evidenceScore: 1,
    diagnosis: { accuracy: 1 },
    classification: { macroF1: 0.25 },
  });
  expect(result.judgeCosts).toMatchObject({ dispatched: 8, received: 8 });
  const pending = await score(publicData, evaluation, artifact, { mode: 'pending' });
  expect(pending.groups[0]).toMatchObject({
    evidenceScore: null,
    diagnosis: { accuracy: null },
    evidence: { MR: { unscored: 2 } },
  });
  const tampered = structuredClone(artifact);
  tampered.value.rows[0].predictions[0].raw = 'edited after freeze';
  await expect(score(publicData, evaluation, tampered, { mode: 'pending' })).rejects.toThrow(
    'FROZEN_INPUT_DIGEST_MISMATCH',
  );
  const changedGold = structuredClone(evaluation.value);
  changedGold.references[0].answers.Q1 = 'new gold';
  await expect(
    score(publicData, { digest: digest(changedGold), value: changedGold }, artifact, {
      mode: 'pending',
    }),
  ).rejects.toThrow('FROZEN_INPUT_DIGEST_MISMATCH');
  expect(normalized(' \u001cA\u0085B\u00a0 ')).toBe('A B');
});

it('distinguishes missing rows, invalid labels and failed judges without relabeling predictions', async () => {
  const { publicData, evaluation, predicted } = await run({
    ...fixtureAdapters,
    createAnswerer: () => async (task) =>
      task.id === 'diagnosis' ? 'unofficial alias' : 'semantic',
  });
  predicted.rows = predicted.rows.filter((row) => row.caseId !== 'case-0002');
  const options = fixtureProtocol(() => {});
  if (options.mode !== 'explicit') throw new Error('Expected explicit options');
  const artifact = freeze(predicted);
  const report = await score(publicData, evaluation, artifact, {
    ...options,
    judge: async ({ task }) => {
      if (task === 'Q2') throw new Error('fixture failure');
      return true;
    },
  });
  expect(report.groups[0]).toMatchObject({
    evidenceScore: null,
    evidence: { MR: { denominator: 2, unscored: 1, evaluationFailures: 1, systemFailures: 1 } },
    diagnosis: { denominator: 2, valid: 0, accuracy: 0.5 },
    classification: { macroF1: 0, anomalousLabels: 1, missingOutput: 1 },
  });
  expect(report.groups[0].classification.columns).toContain('unofficial alias');
  const paired = await score(publicData, evaluation, artifact, {
    ...options,
    protocol: {
      ...options.protocol,
      denominator: 'paired-prediction-rows',
      macroLabels: 'observed-union',
      judgeFailure: 'incorrect',
    },
    judge: async () => {
      throw new Error('unavailable');
    },
  });
  expect(paired.groups[0]).toMatchObject({
    evidenceScore: 0,
    diagnosis: {
      expected: 2,
      denominator: 1,
      accuracy: 0,
      evaluationFailures: 1,
      scored: 1,
      coverage: { scored: 0.5 },
    },
    classification: { macroSet: ['Procedural Error', 'unofficial alias'], macroF1: 0 },
  });
});

it('does not pass the history or another answer through the selector and fails out-of-snapshot selection', async () => {
  const { predicted } = await run({
    ...fixtureAdapters,
    createSelector: () => async (task, available) => {
      expect(available.every((entry) => Object.keys(entry).sort().join(',') === 'id,text')).toBe(
        true,
      );
      expect(task).not.toHaveProperty('history');
      expect(task).not.toHaveProperty('answer');
      return ['out-of-snapshot'];
    },
  });
  expect(
    predicted.rows
      .filter((row) => row.condition.endsWith(':selected'))
      .every((row) =>
        row.predictions.every((prediction) => prediction.error === 'SELECTION_FAILED'),
      ),
  ).toBe(true);
  expect(
    predicted.rows
      .filter((row) => row.condition === 'memory-probe:all')
      .every((row) => row.predictions.every((prediction) => prediction.status === 'valid')),
  ).toBe(true);
});
