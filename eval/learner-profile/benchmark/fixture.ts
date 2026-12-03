import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { goldKey, renderQuestion } from '../longtutor';
import { output } from '../io';
import { referenceCommit } from './data';
import { createMemoryBuilder } from './memory';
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
