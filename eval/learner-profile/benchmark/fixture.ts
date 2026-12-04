import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { goldKey, renderQuestion } from '../longtutor';
import { output } from '../io';
import { referenceCommit } from './data';
import { createMemoryBuilder } from './memory';
import { experimentGroups } from './pipeline';
import type { Adapters, Builder, RunConfig, Transport } from './pipeline';
import type { EvaluationOptions } from './scoring';

export const fixtureTransport: Transport = async ({ fixtureReply }) => {
  if (fixtureReply === undefined) throw new Error('FIXTURE_REPLY_REQUIRED');
  return { text: fixtureReply, inputTokens: null, outputTokens: null, costUsd: 0 };
};

export const fixtureAdapters: Adapters = {
  transport: fixtureTransport,
  createBuilder(method, caseId): Builder {
    if (method.kind === 'profile') return createMemoryBuilder(caseId, true);
    let count = 0;
    return {
      async ingest({ history }) {
        count += history.length;
      },
      async finish(invoke) {
        return [
          {
            id: 'summary-probe',
            text: await invoke({
              system: 'Fixture summary stage',
              user: String(count),
              fixtureReply: `Processed ${count} observations.`,
            }),
          },
        ];
      },
    };
  },
  createSelector: () => async (task, entries, invoke) =>
    JSON.parse(
      await invoke({
        system: 'Fixture selection stage',
        user: JSON.stringify({ task, entries }),
        fixtureReply: JSON.stringify(entries.slice(0, 1).map((entry) => entry.id)),
      }),
    ),
  createAnswerer: () => async (task, view, invoke) =>
    invoke({
      system: 'Fixture answering stage',
      user: JSON.stringify({ task, view }),
      fixtureReply: {
        Q1: '  示例\t事实 ',
        Q2: '两次',
        Q3: '记录未提供',
        diagnosis: 'Procedural  Error',
      }[task.id],
    }),
};

export function fixtureProtocol(
  saveCall: Extract<EvaluationOptions, { mode: 'explicit' }>['saveCall'],
): EvaluationOptions {
  return {
    mode: 'explicit',
    protocol: {
      id: 'synthetic-contract-only',
      referenceCommit,
      denominator: 'expected',
      macroLabels: 'four-official',
      zeroDivision: 'zero',
      diagnosisAccuracy: 'semantic-fallback',
      judgeFailure: 'withhold',
      judge: { model: 'fixed-receipt-no-model', settings: {} },
    },
    limits: { maxCalls: 100, maxInputBytes: 25_000, timeoutMs: 1000 },
    transport: fixtureTransport,
    async judge(request, invoke) {
      const reply = await invoke({
        system: 'Fixture judge stage',
        user: JSON.stringify(request),
        fixtureReply: request.task === 'Q2' ? 'true' : 'false',
      });
      return reply === 'true';
    },
    saveCall,
  };
}

export function writeFixtures(directory: string) {
  const info = {
    content: '一个合成题面',
    type: '单选',
    options: { A: '甲', B: '乙' },
    concepts: ['数学----算术'],
  };
  const current = { question: 'c', response: 0 as const, timestamp: '2026-01-03 12:00:00' };
  const sequences = ['synthetic-a', 'synthetic-b'].map((uid) => ({
    uid,
    sequence: [
      { question: 'h', response: 1, timestamp: '2026-01-01 12:00:00' },
      { question: 'h', response: 0, timestamp: '2026-01-02 12:00:00' },
      current,
    ],
    features: { hidden: 'HIDDEN_STATISTIC' },
  }));
  const gold = sequences.map(({ uid }) => ({
    _key: goldKey(uid, renderQuestion(info, current)),
    memory: [
      { id: 'Q1', query: '示例 IE？', answer: '示例 事实' },
      { id: 'Q2', query: '示例 MR？', answer: '2 次' },
      { id: 'Q3', query: '示例 HC？', answer: '记录未提供' },
    ],
    diagnosis: 'Procedural Error',
    reason: 'HIDDEN_REASON',
    strategy: 'HIDDEN_STRATEGY',
  }));
  const files = {
    questions: ['h', 'c'].map((id) => ({
      id,
      info: { ...info, answer: 'HIDDEN_KEY', solution: 'HIDDEN_SOLUTION' },
    })),
    sequences,
    gold,
  };
  for (const [name, rows] of Object.entries(files))
    writeFileSync(
      join(directory, `${name}.jsonl`),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      { flag: 'wx' },
    );
  const config: RunConfig = {
    runId: 'synthetic-contract',
    repetition: 0,
    rawHistory: true,
    currentDuringEvidence: true,
    adapterVersion: 'synthetic-v1',
    answerer: 'fixed-receipt-no-model',
    maxCalls: 100,
    maxInputBytes: 100_000,
    timeoutMs: 1000,
    methods: [
      {
        id: 'summary-probe',
        kind: 'summary',
        batchSize: 2,
        currentDuringBuild: false,
        queriesDuringBuild: false,
        selectedRead: false,
      },
      {
        id: 'memory-probe',
        kind: 'profile',
        batchSize: 1,
        currentDuringBuild: false,
        queriesDuringBuild: false,
        selectedRead: true,
      },
    ],
  };
  output(join(directory, 'config.json'), config);
}

export function writeMatrixFixtures(directory: string) {
  const info = {
    content: '合成题面（历史）',
    type: '单选',
    options: { A: '历史选项甲', B: '历史选项乙' },
    concepts: ['root----数与代数----方程----配方法', 'root----数与代数----运算----因式分解'],
  };
  const currentInfo = { ...info, content: 'CURRENT_ONLY_MARKER' };
  const current = { question: 'current', response: 0, timestamp: '2026-02-01 12:00:00' } as const;
  const uids = ['matrix-dev-a', 'matrix-dev-b', 'matrix-dev-c', 'matrix-holdout'];
  const sequences = uids.map((uid, index) => ({
    uid,
    sequence: [
      ...Array.from({ length: 18 }, (_, step) => ({
        question: step === 17 ? 'history-new' : 'history',
        response: step % 7 === 0 ? 0 : 1,
        timestamp: `2026-01-${String(step + 1).padStart(2, '0')} 12:00:00`,
        ...(index === 3 && step === 16 ? { studentText: '以后请先给一个简短的例子。' } : {}),
      })),
      current,
    ],
    hidden: 'HIDDEN_STATISTIC',
  }));
  const files = {
    sequences,
    questions: [
      { id: 'history', info },
      { id: 'history-new', info: { ...info, concepts: ['root----几何----图形----面积'] } },
      { id: 'current', info: currentInfo },
    ].map((question) => ({
      ...question,
      info: { ...question.info, answer: 'HIDDEN_KEY', solution: 'HIDDEN_SOLUTION' },
    })),
    gold: uids.map((uid, index) => ({
      _key: goldKey(uid, renderQuestion(currentInfo, current)),
      dev3: index < 3,
      memory: [
        { id: 'Q1', query: '示例 IE？查找 history 的第一次练习。', answer: '示例 事实' },
        { id: 'Q2', query: '示例 MR？方程与运算的相关记录。', answer: '2 次' },
        { id: 'Q3', query: '示例 HC？是否存在其他未记录题？', answer: '记录未提供' },
      ],
      diagnosis: 'Procedural Error',
      reason: 'HIDDEN_REASON',
    })),
  };
  for (const [name, rows] of Object.entries(files))
    writeFileSync(
      join(directory, `${name}.jsonl`),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
      { flag: 'wx' },
    );
  output(join(directory, 'config.json'), {
    runId: 'f118-synthetic-matrix',
    repetition: 0,
    rawHistory: false,
    methods: [],
    currentDuringEvidence: false,
    adapterVersion: 'synthetic-v1',
    answerer: 'fixed-receipt-no-model',
    maxCalls: 3000,
    maxInputBytes: 400_000,
    timeoutMs: 5000,
    groups: [...experimentGroups],
    split: 'all',
    embedding: { model: 'BAAI/bge-m3', revision: 'synthetic-vector-v1', dimensions: 16 },
  } satisfies RunConfig);
}
