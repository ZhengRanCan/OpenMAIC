import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { digest } from '@/lib/learner-memory/contracts';
import { goldKey, renderQuestion } from '@/eval/learner-profile/longtutor';
import {
  manifestForSplit,
  parseDataset,
  prepareDataset,
  taskIds,
} from '@/eval/learner-profile/benchmark/data';
import { fixtureProtocol } from '@/eval/learner-profile/benchmark/fixture';
import type { CallRecord, FrozenRun, RunConfig } from '@/eval/learner-profile/benchmark/pipeline';
import { freeze, score } from '@/eval/learner-profile/benchmark/scoring';

async function corpus(skipFirst = false) {
  const directory = mkdtempSync(join(tmpdir(), 'f118-data-score-'));
  const paths = {
    sequences: join(directory, 'sequences.jsonl'),
    questions: join(directory, 'questions.jsonl'),
    gold: join(directory, 'gold.jsonl'),
  };
  const info = {
    content: '合成题',
    type: '单选',
    options: { A: '甲' },
    concepts: ['root----数与代数----方程----配方法', 'root----数与代数----方程----判别式'],
  };
  const current = { question: 'current', response: 1 as const, studentText: 'CURRENT_HIDDEN' };
  const uids = ['syn-a', 'syn-b', 'syn-c', 'syn-d', 'syn-e', 'syn-f'];
  const sequences = uids.map((uid) => ({
    uid,
    sequence: [{ question: 'history', response: 0, studentText: '请用分步讲解。' }, current],
  }));
  const gold = uids.map((uid, i) => ({
    _key: goldKey(uid, renderQuestion(info, current)),
    ...(i < 3 ? { dev3: true } : {}),
    memory: ['Q1', 'Q2', 'Q3'].map((id) => ({ id, query: id, answer: '事实' })),
    diagnosis: 'Procedural Error',
  }));
  const questions = ['current', 'history'].map((id) => ({
    id,
    info: { ...info, answer: 'ANSWER_HIDDEN', solution: 'SOLUTION_HIDDEN' },
  }));
  const files = { sequences: skipFirst ? sequences.slice(1) : sequences, questions, gold };
  for (const [key, path] of Object.entries(paths)) {
    writeFileSync(
      path,
      files[key as keyof typeof files].map((row) => JSON.stringify(row)).join('\n'),
    );
  }
  return prepareDataset(paths, 'synthetic', 1);
}

it('V01 preserves hierarchical concepts and separates development membership from history association', async () => {
  const { publicData } = await corpus(true);
  expect(publicData.cases[0].history[0]).toMatchObject({
    ordinal: 1,
    concepts: ['数与代数', '方程', '配方法', '判别式'],
    conceptPaths: ['数与代数 > 方程 > 配方法', '数与代数 > 方程 > 判别式'],
    studentText: '请用分步讲解。',
  });
  expect(publicData.cases[0].current).not.toHaveProperty('studentText');
  expect(JSON.stringify(publicData)).not.toMatch(/_HIDDEN|syn-a/);
  expect(manifestForSplit(publicData, 'dev-3')).toEqual([
    { caseId: 'case-0001', dev3: true, issue: 'unmatched' },
    { caseId: 'case-0002', dev3: true, issue: null },
    { caseId: 'case-0003', dev3: true, issue: null },
  ]);
  expect(manifestForSplit(publicData, 'holdout').map(({ caseId }) => caseId)).toEqual([
    'case-0004',
    'case-0005',
    'case-0006',
  ]);
  expect(manifestForSplit(publicData)).toHaveLength(6);
  const previousShape = structuredClone(publicData);
  for (const row of previousShape.cases) {
    delete row.current.conceptPaths;
    for (const event of row.history) delete event.conceptPaths;
  }
  expect(parseDataset(previousShape)).toEqual(previousShape);
  previousShape.manifest = previousShape.manifest.map(({ caseId, issue }) => ({ caseId, issue }));
  expect(() => manifestForSplit(previousShape, 'holdout')).toThrow(
    'DEVELOPMENT_MANIFEST_INCOMPLETE',
  );
});

it('V08 scores a frozen holdout in both protocols and journals shared judge calls only once', async () => {
  const { publicData, evaluation } = await corpus();
  const config: RunConfig = {
    runId: 'v08',
    repetition: 0,
    groups: ['b1'],
    rawHistory: false,
    methods: [],
    currentDuringEvidence: false,
    adapterVersion: 'fixture',
    answerer: 'fixture',
    maxCalls: 50,
    maxInputBytes: 10_000,
    timeoutMs: 1000,
  };
  const rows: FrozenRun['rows'] = publicData.cases.slice(0, 5).map(({ caseId }, i) => ({
    caseId,
    condition: 'raw-history',
    viewDigest: 'fixture',
    predictions: taskIds.map((task) => {
      if (task === 'diagnosis') {
        if (i === 4)
          return {
            task,
            raw: '\x60\x60\x60json\n{"diagnosis":"Alias"}\n\x60\x60\x60',
            label: null,
            status: 'invalid',
          };
        return {
          task,
          raw: '{"diagnosis":"Procedural Error","sufficiency":"limited","reason":"仅有正误。"}',
          label: 'Procedural Error',
          sufficiency: 'limited',
          reason: '仅有正误。',
          status: 'valid',
        };
      }
      const answer = i === 3 && task === 'Q2' ? '其他事实' : '事实';
      return { task, raw: JSON.stringify({ answer }), answer, label: null, status: 'valid' };
    }),
  }));
  const stages = ['build', 'retrieve', 'select', 'answer'] as const;
  const predictionCalls: CallRecord[] = stages.map((stage, i) => ({
    caseId: i ? 'case-0004' : 'case-0001',
    condition: 'raw-history',
    stage,
    number: i + 1,
    kind: i === 1 ? 'embedding' : 'llm',
    ...(i === 1 ? { operation: 'query' as const } : {}),
    status: 'received',
    requestDigest: 'request',
    inputBytes: 10,
    outputBytes: 20,
    inputTokens: 1,
    outputTokens: 2,
    costUsd: 0,
    durationMs: 3,
  }));
  const run: FrozenRun = {
    version: 1,
    code: {},
    datasetDigest: digest(publicData),
    config,
    rows,
    callLedgerDigest: digest(predictionCalls),
  };
  const options = fixtureProtocol(() => {});
  if (options.mode !== 'explicit') throw new Error('Missing fixture judge');
  const scored = await score(
    publicData,
    evaluation,
    freeze(run),
    {
      ...options,
      async judge({ task }, invoke) {
        await invoke({ system: 'fixture', user: task, fixtureReply: 'true' });
        if (task === 'Q2') throw new Error('Expected judge failure');
        return true;
      },
    },
    predictionCalls,
    'holdout',
  );
  expect(scored).toMatchObject({
    split: 'holdout',
    predictionSplit: 'all',
    expectedCases: 3,
    protocol: { denominator: 'expected', macroLabels: 'four-official' },
    groups: [
      {
        diagnosis: { denominator: 3, accuracy: 1 / 3, systemFailures: 2 },
        classification: { macroF1: 0.125 },
        sufficiency: { limited: 1, sufficient: 0, unavailable: 2 },
        evidence: { MR: { denominator: 3, judgeFailures: 1, systemFailures: 1 } },
      },
    ],
    officialComparison: {
      protocol: { denominator: 'paired-prediction-rows', macroLabels: 'observed-union' },
      groups: [
        {
          diagnosis: { denominator: 2, accuracy: 1 },
          classification: { macroF1: 1 / 3, macroSet: ['Alias', 'Procedural Error'] },
          evidence: { MR: { judgeFailures: 1 } },
        },
      ],
    },
    costs: {
      build: { dispatched: 0 },
      retrieve: { embeddingCalls: 1, llmCalls: 0, queryCalls: 1, outputBytes: 20 },
      select: { llmCalls: 1 },
      answer: { llmCalls: 1 },
      judge: { llmCalls: 2 },
    },
    frozenPredictionCosts: { build: { llmCalls: 1 } },
  });
  expect(scored.groups[0].grades.find(({ reason }) => !!reason)?.reason).toBe('仅有正误。');
  const mismatch = structuredClone(run);
  const prediction = mismatch.rows[3].predictions[3];
  prediction.label = 'Conceptual Gap';
  prediction.raw = '{"diagnosis":"Conceptual Gap","sufficiency":"limited","reason":"仅有正误。"}';
  const judged: string[] = [];
  const rescored = await score(
    publicData,
    evaluation,
    freeze(mismatch),
    {
      ...options,
      async judge({ prediction: text }) {
        judged.push(text);
        return true;
      },
    },
    predictionCalls,
    'holdout',
  );
  expect(judged).toEqual(['其他事实', 'Alias']);
  expect(
    rescored.groups[0].grades.find(
      ({ caseId, task }) => caseId === 'case-0004' && task === 'diagnosis',
    ),
  ).toMatchObject({ basis: 'exact', correct: false });
  await expect(score(publicData, evaluation, freeze(run), options, [])).rejects.toThrow(
    'FROZEN_INPUT_DIGEST_MISMATCH',
  );
  const narrow = { ...run, config: { ...config, split: 'holdout' as const }, rows: rows.slice(3) };
  await expect(
    score(publicData, evaluation, freeze(narrow), options, predictionCalls, 'dev-3'),
  ).rejects.toThrow('SCORE_SPLIT_OUTSIDE_PREDICTIONS');
});
