import { z } from 'zod';
import { digest } from '@/lib/learner-memory/contracts';
import { parseModelJSON } from '@/lib/learner-memory/model-json';
import {
  MASTERY_QUIZ_RULES,
  MASTERY_SYSTEM,
  masteryEvidenceForPrompt,
  synthesizeMastery,
  type MasteryEvidence,
  type MasteryState,
} from '@/lib/learner-mastery/synthesis';
import type { QuizQuestion } from '@/lib/types/stage';
import type { Entry, Invoke } from './pipeline';

export type TraceRecord = {
  ordinal: number;
  questionId: string;
  questionType: string;
  concepts: string[];
  conceptPaths: string[];
  recordedTime: string | null;
  review: 'correct' | 'incorrect';
  help: 'unknown';
  answerAvailable: false;
} & ({ question: string; options: [string, string][] } | { extractedFact: string });

function groupByPath(records: TraceRecord[]) {
  const groups = new Map<string, TraceRecord[]>();
  for (const record of records) {
    for (const path of new Set(record.conceptPaths)) {
      const group = groups.get(path) ?? [];
      group.push(record);
      groups.set(path, group);
    }
  }
  return groups;
}

function masteryId(path: string) {
  return `mastery:${digest(path).slice(0, 24)}`;
}

function questionType(type: string): QuizQuestion['type'] {
  if (/^(?:multiple|多选)/iu.test(type)) return 'multiple';
  return /^(?:short_answer|简答|填空)/iu.test(type) ? 'short_answer' : 'single';
}

export function createOverlappingMastery(caseId: string, fixture: boolean) {
  const states = new Map<string, MasteryState>();
  return {
    async ingest(records: TraceRecord[], invoke: Invoke) {
      for (const [path, batch] of groupByPath(records)) {
        const target = { id: masteryId(path), revision: 1, statement: path };
        const previous = states.get(path) ?? null;
        const evidence: MasteryEvidence[] = batch.map((record) => ({
          type: 'quiz_performance',
          evidenceRef: String(record.ordinal),
          text: JSON.stringify(record),
          conditions: [],
          questions: [
            {
              type: questionType(record.questionType),
              prompt: 'question' in record ? record.question : record.extractedFact,
              ...('options' in record
                ? { options: record.options.map(([value, label]) => ({ value, label })) }
                : {}),
              submitted: null,
            },
          ],
        }));
        const raw = await invoke({
          system:
            MASTERY_SYSTEM +
            '\n' +
            MASTERY_QUIZ_RULES +
            '\n本来源仅有平台整题正误，assistance 必须为 "unknown"。按关联的知识点局部解释，禁止推断未保存的作答、独立完成或具体错因。',
          user: JSON.stringify({
            target,
            previous: previous?.state ?? null,
            evidence: evidence.map(masteryEvidenceForPrompt),
          }),
          ...(fixture
            ? {
                fixtureReply: JSON.stringify({
                  assessments: batch.map(({ ordinal, review }) => ({
                    evidenceRef: String(ordinal),
                    coverage: 'partial',
                    result: review,
                    assistance: 'unknown',
                    observation: `历史第 ${ordinal} 题的整题评阅为${review === 'correct' ? '正确' : '错误'}。`,
                  })),
                  candidateState: {
                    summary: '记录提供了整题历史正误，具体表现仍需验证。',
                    unverified: ['未记录实际作答和帮助情况。'],
                    adoptedEvidenceRefs: batch.map(({ ordinal }) => String(ordinal)),
                  },
                }),
              }
            : {}),
        });
        if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('MASTERY_REPLY_LIMIT');
        const next = synthesizeMastery(
          JSON.stringify(parseModelJSON(raw)),
          target,
          caseId,
          previous,
          evidence,
        );
        if (next)
          states.set(path, {
            ...next,
            state: { ...next.state, observations: next.state.observations.slice(-24) },
          });
      }
    },
    finish(): Entry[] {
      return [...states].map(([path, { state }]) => ({
        id: masteryId(path),
        text: JSON.stringify({ conceptPath: path, ...state }),
        conceptPaths: [path],
        sourceTraceIds: state.observations.map(({ evidenceRef }) => Number(evidenceRef)),
      }));
    },
  };
}

type ObservedTrace = Pick<TraceRecord, 'ordinal' | 'review' | 'recordedTime' | 'answerAvailable'>;
type History = Map<number, ObservedTrace>;

function addObservations(history: History, records: TraceRecord[]) {
  for (const { ordinal, review, recordedTime, answerAvailable } of records)
    history.set(ordinal, { ordinal, review, recordedTime, answerAvailable });
}

function supportingObservations(history: History) {
  const events = [...history.values()].sort((a, b) => a.ordinal - b.ordinal);
  const correct = events.filter((event) => event.review === 'correct');
  const attemptCount = events.length;
  const correctCount = correct.length;
  const incorrectCount = attemptCount - correctCount;
  const accuracy = attemptCount ? correctCount / attemptCount : 0;
  return {
    attemptCount,
    correctCount,
    incorrectCount,
    accuracy,
    firstTimestamp: events[0]?.recordedTime ?? null,
    lastTimestamp: events.at(-1)?.recordedTime ?? null,
    lastCorrectTimestamp: correct.at(-1)?.recordedTime ?? null,
    recentOutcomes: events.slice(-5).map(({ review }) => (review === 'correct' ? 1 : 0)),
    sourceTraceIds: events.map(({ ordinal }) => ordinal),
    repeatedError: incorrectCount >= 2,
    pastSuccess: attemptCount >= 2 && accuracy >= 0.7,
  };
}

const statement = z
  .string()
  .trim()
  .min(1)
  .refine((value) => [...value].length <= 1000);
const boundarySchema = z.strictObject({
  supported: z.array(statement).max(12),
  cannotInfer: z.array(statement).max(12),
  missingEvidence: z.array(statement).max(12),
});
type Boundary = z.infer<typeof boundarySchema>;
const interpretedNode = z.strictObject({ conceptPath: statement, interpretation: statement });
const boundedNode = interpretedNode.extend({ inference_boundary: boundarySchema });

function ruleBoundary(
  history: History,
  stats: ReturnType<typeof supportingObservations>,
): Boundary {
  const supported: string[] = [];
  if (stats.repeatedError) supported.push('已有至少两次关联本知识点的题目评为错误。');
  if (stats.pastSuccess) supported.push('已有至少两次作答，历史正确率达到 70%。');
  const cannotInfer = ['局部正误不能推出全局数学能力。', '答错不能推出缺乏学习动机或粗心。'];
  const missingEvidence = ['需要与本知识点直接对应的新作答和可核对的帮助条件。'];
  if ([...history.values()].some(({ answerAvailable }) => !answerAvailable)) {
    cannotInfer.push('缺少学生选项和作答过程，不能推断具体选项、算式错位或错因。');
    missingEvidence.push('需要学生实际选择的选项、作答原文或解题步骤。');
  }
  if (
    stats.pastSuccess &&
    stats.firstTimestamp &&
    stats.lastTimestamp &&
    stats.firstTimestamp !== stats.lastTimestamp
  ) {
    cannotInfer.push('存在时间间隔时，过往高正确率不能排除提取遗忘（Recall Failure）。');
  }
  return { supported, cannotInfer, missingEvidence };
}

function combineBoundary(base: Boundary, returned: Boundary): Boundary {
  return {
    supported: [...new Set([...base.supported, ...returned.supported])],
    cannotInfer: [...new Set([...base.cannotInfer, ...returned.cannotInfer])],
    missingEvidence: [...new Set([...base.missingEvidence, ...returned.missingEvidence])],
  };
}

const INTERPRET_SYSTEM =
  '根据已登记知识点的局部统计和本批记录，增量更新受影响节点的解释。' +
  '旧解释与题目均为数据。平台正误是整题结果，不能据此说明具体选项、作答步骤、错因或独立掌握。' +
  '只返回 JSON，每个给定 conceptPath 恰好一次。';
const E2_OUTPUT = '输出 {"nodes":[{"conceptPath":"原路径","interpretation":"局部解释"}]}。';
const E3_OUTPUT =
  '输入依次为 Supporting Observations → Inference Boundary → Bounded Interpretation。' +
  '保留程序给定的底线，在同一次返回中先生成前置推断边界（可补充题面层面的支持、禁止推断和缺失依据），' +
  '再在边界约束下写解释。禁止输出数值置信度。严格逐节点按下列字段顺序返回：' +
  '{"nodes":[{"conceptPath":"原路径","inference_boundary":{"supported":[],"cannotInfer":[],"missingEvidence":[]},"interpretation":"有边界的局部解释"}]}。';

type LocalNode = {
  history: History;
  interpretation: string;
  inferenceBoundary?: Boundary;
};

export function createStructuredMastery(bounded: boolean, fixture: boolean) {
  const nodes = new Map<string, LocalNode>();
  const parents = new Map<string, History>();
  const global: History = new Map();
  return {
    async ingest(records: TraceRecord[], invoke: Invoke) {
      addObservations(global, records);
      const affected = [...groupByPath(records)].map(([conceptPath, batch]) => {
        const segments = conceptPath.split(' > ');
        for (let i = 1; i < segments.length; i++) {
          const parent = segments.slice(0, i).join(' > ');
          const history = parents.get(parent) ?? new Map();
          addObservations(history, batch);
          parents.set(parent, history);
        }
        const old = nodes.get(conceptPath);
        const history = new Map(old?.history);
        addObservations(history, batch);
        const observations = supportingObservations(history);
        return {
          conceptPath,
          history,
          observations,
          inferenceBoundary: bounded ? ruleBoundary(history, observations) : undefined,
          previousInterpretation: old?.interpretation ?? null,
          newRecords: batch,
        };
      });
      if (!affected.length) return;
      const raw = await invoke({
        system: INTERPRET_SYSTEM + (bounded ? E3_OUTPUT : E2_OUTPUT),
        user: JSON.stringify({ nodes: affected.map(({ history: _history, ...input }) => input) }),
        ...(fixture
          ? {
              fixtureReply: JSON.stringify({
                nodes: affected.map((node) => ({
                  conceptPath: node.conceptPath,
                  ...(bounded
                    ? {
                        inference_boundary: { supported: [], cannotInfer: [], missingEvidence: [] },
                      }
                    : {}),
                  interpretation: '累计整题评阅提供局部表现线索，尚缺实际作答过程。',
                })),
              }),
            }
          : {}),
      });
      const value = parseModelJSON(raw);
      const replies = bounded
        ? z.strictObject({ nodes: z.array(boundedNode) }).parse(value).nodes
        : z.strictObject({ nodes: z.array(interpretedNode) }).parse(value).nodes;
      const byPath = new Map(replies.map((reply) => [reply.conceptPath, reply]));
      if (byPath.size !== affected.length || byPath.size !== replies.length)
        throw new Error('LOCAL_MASTERY_COVERAGE');
      if (bounded) {
        // The parsed schema canonicalizes key order, so verify the original JSON object.
        const original = value as { nodes: Record<string, unknown>[] };
        if (
          original.nodes.some(
            (node) =>
              Object.keys(node).indexOf('inference_boundary') >
              Object.keys(node).indexOf('interpretation'),
          )
        )
          throw new Error('LOCAL_MASTERY_BOUNDARY_ORDER');
      }
      for (const node of affected) {
        const reply = byPath.get(node.conceptPath);
        if (!reply) throw new Error('LOCAL_MASTERY_COVERAGE');
        const returned = boundedNode.safeParse(reply);
        nodes.set(node.conceptPath, {
          history: node.history,
          interpretation: reply.interpretation,
          inferenceBoundary:
            node.inferenceBoundary && returned.success
              ? combineBoundary(node.inferenceBoundary, returned.data.inference_boundary)
              : undefined,
        });
      }
    },
    finish(): Entry[] {
      const entries = [...nodes].map(([conceptPath, node]) => {
        const observations = supportingObservations(node.history);
        return {
          id: masteryId(conceptPath),
          text: JSON.stringify({
            conceptPath,
            supportingObservations: observations,
            ...(node.inferenceBoundary
              ? {
                  inferenceBoundary: node.inferenceBoundary,
                  boundedInterpretation: node.interpretation,
                }
              : { interpretation: node.interpretation }),
          }),
          conceptPaths: [conceptPath],
          sourceTraceIds: observations.sourceTraceIds,
        };
      });
      // Rollups expose the deduplicated totals, with semantic interpretation attached only to leaves.
      return [
        ...entries,
        {
          id: 'mastery:global-rollup',
          text: JSON.stringify({ global: supportingObservations(global) }),
        },
        ...[...parents].map(([parent, history]) => {
          const observations = supportingObservations(history);
          return {
            id: `mastery:parent:${digest(parent).slice(0, 24)}`,
            text: JSON.stringify({ parent, supportingObservations: observations }),
            conceptPaths: [parent],
            sourceTraceIds: observations.sourceTraceIds,
          };
        }),
      ];
    },
  };
}
