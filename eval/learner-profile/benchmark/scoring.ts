import { z } from 'zod';
import { digest } from '@/lib/learner-memory/contracts';
import { parseModelJSON } from '@/lib/learner-memory/model-json';
import {
  categories,
  diagnosisLabel,
  labels,
  manifestForSplit,
  nonblank,
  parseDataset,
  referenceCommit,
  parseEvaluation,
  taskIds,
} from './data';
import type { SampleSplit, TaskId } from './data';
import { conditions, createLedger, failureCode, frozenSchema, normalized } from './pipeline';
import type { CallRecord, FrozenRun, Invoke, RunConfig, Transport } from './pipeline';

const explicitProtocol = z.strictObject({
  id: nonblank,
  referenceCommit: z.literal(referenceCommit),
  denominator: z.enum(['expected', 'paired-prediction-rows']),
  macroLabels: z.enum(['four-official', 'observed-union']),
  zeroDivision: z.enum(['zero', 'withhold']),
  diagnosisAccuracy: z.enum(['semantic-fallback', 'valid-label-only']),
  judgeFailure: z.enum(['incorrect', 'withhold']),
  judge: z.strictObject({ model: nonblank, settings: z.record(z.string(), z.json()) }),
});
export type JudgeRequest = {
  task: TaskId;
  query: string;
  reference: string;
  prediction: string;
};
export type EvaluationOptions =
  | { mode: 'pending' }
  | {
      mode: 'explicit';
      protocol: z.input<typeof explicitProtocol>;
      judge: (request: JudgeRequest, invoke: Invoke) => Promise<boolean>;
      transport: Transport;
      limits: Pick<RunConfig, 'maxCalls' | 'maxInputBytes' | 'timeoutMs'>;
      saveCall: (record: CallRecord) => void;
    };

type Protocol = z.infer<typeof explicitProtocol>;
type Grade = {
  caseId: string;
  task: TaskId;
  raw: string | null;
  runStatus: FrozenRun['rows'][number]['predictions'][number]['status'] | 'missing-row';
  runError?: string;
  basis:
    | 'exact'
    | 'judge'
    | 'invalid-output'
    | 'judge-pending'
    | 'judge-failed'
    | 'excluded-by-protocol'
    | 'missing-reference';
  correct: boolean | null;
  fault?: string;
  included: boolean;
  goldLabel?: string;
  predictionLabel?: string;
  sufficiency?: 'sufficient' | 'limited';
  reason?: string;
};
const ratio = (n: number, d: number) => (d ? n / d : null);

export function summarizeCalls(records: CallRecord[]) {
  const final = [...new Map(records.map((record) => [record.number, record])).values()];
  return Object.fromEntries(
    (['build', 'retrieve', 'select', 'answer', 'judge'] as const).map((stage) => {
      const calls = final.filter((call) => call.stage === stage);
      const usage = (key: 'inputTokens' | 'outputTokens' | 'costUsd') => ({
        knownTotal: calls.reduce((sum, call) => sum + (call[key] ?? 0), 0),
        unknown: calls.filter((call) => call[key] == null).length,
      });
      return [
        stage,
        {
          dispatched: calls.length,
          received: calls.filter((call) => call.status === 'received').length,
          failed: calls.filter((call) => call.status === 'failed').length,
          outcomeUnknown: calls.filter((call) => call.status === 'dispatched').length,
          llmCalls: calls.filter((call) => call.kind !== 'embedding').length,
          embeddingCalls: calls.filter((call) => call.kind === 'embedding').length,
          indexCalls: calls.filter((call) => call.operation === 'index').length,
          queryCalls: calls.filter((call) => call.operation === 'query').length,
          inputBytes: calls.reduce((sum, call) => sum + call.inputBytes, 0),
          outputBytes: calls.reduce((sum, call) => sum + (call.outputBytes ?? 0), 0),
          durationMs: calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0),
          inputTokens: usage('inputTokens'),
          outputTokens: usage('outputTokens'),
          costUsd: usage('costUsd'),
        },
      ];
    }),
  );
}

function coverage(grades: Grade[]) {
  const included = grades.filter((grade) => grade.included);
  const correct = included.filter((grade) => grade.correct === true).length;
  const unscored = included.filter((grade) => grade.correct === null).length;
  const generated = grades.filter((grade) => grade.raw !== null).length;
  const valid = grades.filter((grade) => grade.runStatus === 'valid').length;
  const scored = grades.filter((grade) => grade.correct !== null).length;
  return {
    expected: grades.length,
    generated,
    valid,
    scored,
    unscored: grades.length - scored,
    coverage: {
      generated: ratio(generated, grades.length),
      valid: ratio(valid, grades.length),
      scored: ratio(scored, grades.length),
    },
    systemFailures: grades.filter((grade) =>
      ['failed', 'not-run', 'missing-row', 'invalid'].includes(grade.runStatus),
    ).length,
    evaluationFailures: grades.filter((grade) => grade.fault !== undefined).length,
    judgeFailures: grades.filter((grade) => grade.basis === 'judge-failed').length,
    missingReferences: grades.filter((grade) => grade.fault === 'REFERENCE_UNAVAILABLE').length,
    denominator: included.length,
    correct,
    accuracy: unscored ? null : ratio(correct, included.length),
  };
}

function diagnosticCounts(grades: Grade[], protocol: Protocol | null) {
  const pairs = grades.filter((grade) => grade.included && grade.goldLabel !== undefined);
  const observed = [
    ...new Set(pairs.flatMap((grade) => [grade.goldLabel!, grade.predictionLabel!])),
  ].sort();
  const columns = [...new Set([...labels, ...observed])];
  const confusion = labels.map((gold) => ({
    gold,
    counts: columns.map(
      (predicted) =>
        pairs.filter((grade) => grade.goldLabel === gold && grade.predictionLabel === predicted)
          .length,
    ),
  }));
  const metrics = (label: string) => {
    const tp = pairs.filter((r) => r.goldLabel === label && r.predictionLabel === label).length;
    const fp = pairs.filter((r) => r.goldLabel !== label && r.predictionLabel === label).length;
    const fn = pairs.filter((r) => r.goldLabel === label && r.predictionLabel !== label).length;
    const otherwise = protocol?.zeroDivision === 'zero' ? 0 : null;
    return {
      label,
      tp,
      fp,
      fn,
      precision: ratio(tp, tp + fp) ?? otherwise,
      recall: ratio(tp, tp + fn) ?? otherwise,
      f1: ratio(2 * tp, 2 * tp + fp + fn) ?? otherwise,
    };
  };
  const macroSet = protocol?.macroLabels === 'observed-union' ? observed : [...labels];
  const f1 = macroSet.map((label) => metrics(label).f1);
  return {
    perClass: labels.map(metrics),
    columns,
    confusion,
    observed,
    macroSet,
    macroF1:
      protocol &&
      pairs.length &&
      pairs.length === grades.filter((grade) => grade.included).length &&
      f1.every((x) => x !== null)
        ? ratio(
            f1.reduce<number>((sum, x) => sum + x!, 0),
            f1.length,
          )
        : null,
    missingOutput: grades.filter((grade) => !grade.predictionLabel).length,
    anomalousLabels: grades.filter(
      (grade) => grade.predictionLabel && !diagnosisLabel.safeParse(grade.predictionLabel).success,
    ).length,
  };
}

// Keep a returned label string for the official observed-label comparison,
// even if it is out of vocabulary. Invalid JSON has no extractable label.
function rawDiagnosis(raw: string | null) {
  if (!raw) return null;
  try {
    const value = parseModelJSON(raw);
    return value &&
      typeof value === 'object' &&
      'diagnosis' in value &&
      typeof value.diagnosis === 'string'
      ? value.diagnosis
      : null;
  } catch {
    return null;
  }
}

export function freeze(run: FrozenRun) {
  const value = frozenSchema.parse(run);
  return { digest: digest(value), value };
}

export async function score(
  rawData: unknown,
  rawReferences: unknown,
  rawFrozen: unknown,
  options: EvaluationOptions,
  predictionCalls: CallRecord[] = [],
  requestedSplit?: SampleSplit,
) {
  const data = parseDataset(rawData);
  const references = parseEvaluation(rawReferences);
  const frozen = z.strictObject({ digest: nonblank, value: frozenSchema }).parse(rawFrozen);
  if (
    digest(frozen.value) !== frozen.digest ||
    (frozen.value.callLedgerDigest && frozen.value.callLedgerDigest !== digest(predictionCalls)) ||
    frozen.value.datasetDigest !== digest(data) ||
    references.datasetDigest !== frozen.value.datasetDigest ||
    data.evaluationFingerprint !==
      digest({ sourceHash: references.sourceHash, references: references.references })
  )
    throw new Error('FROZEN_INPUT_DIGEST_MISMATCH');
  const predictionSplit = frozen.value.config.split ?? 'all';
  const split = requestedSplit ?? predictionSplit;
  if (predictionSplit !== 'all' && split !== predictionSplit)
    throw new Error('SCORE_SPLIT_OUTSIDE_PREDICTIONS');
  const manifest = manifestForSplit(data, split);
  const predictionCases = new Set(
    manifestForSplit(data, predictionSplit).map(({ caseId }) => caseId),
  );
  const scoringCases = new Set(manifest.map(({ caseId }) => caseId));
  const refs = new Map(references.references.map((row) => [row.caseId, row]));
  if (
    refs.size !== references.references.length ||
    data.manifest.some(({ caseId, issue }) => refs.has(caseId) !== (issue !== 'invalid-gold')) ||
    data.cases.some((row) => digest(row.queries) !== digest(refs.get(row.caseId)?.queries))
  )
    throw new Error('REFERENCE_MANIFEST_MISMATCH');
  const conditionIds = conditions(frozen.value.config);
  const rows = new Map<string, FrozenRun['rows'][number]>();
  for (const row of frozen.value.rows) {
    const key = JSON.stringify([row.condition, row.caseId]);
    if (
      !predictionCases.has(row.caseId) ||
      !conditionIds.includes(row.condition) ||
      rows.has(key) ||
      row.predictions.some((prediction, index) => prediction.task !== taskIds[index])
    )
      throw new Error('PREDICTION_MANIFEST_MISMATCH');
    rows.set(key, row);
  }
  const configured = options.mode === 'explicit' ? explicitProtocol.parse(options.protocol) : null;
  const structured = frozen.value.config.groups !== undefined;
  const primary =
    configured && structured
      ? ({
          ...configured,
          denominator: 'expected',
          macroLabels: 'four-official',
          zeroDivision: 'zero',
          diagnosisAccuracy: 'semantic-fallback',
          judgeFailure: 'incorrect',
        } as const)
      : configured;
  const official = configured
    ? ({
        ...configured,
        denominator: 'paired-prediction-rows',
        macroLabels: 'observed-union',
        zeroDivision: 'zero',
        diagnosisAccuracy: 'semantic-fallback',
        judgeFailure: 'incorrect',
      } as const)
    : null;
  const calls: CallRecord[] = [];
  const judge =
    options.mode === 'explicit'
      ? createLedger(options.transport, options.limits, (record) => {
          options.saveCall(record);
          calls.push(record);
        })
      : null;
  const judgeOutcomes = new Map<string, { correct: boolean; fault?: never } | { fault: string }>();

  async function evaluate(protocol: Protocol | null, officialLabels: boolean) {
    const groups = [];
    for (const condition of conditionIds) {
      const grades: Grade[] = [];
      for (const { caseId, issue } of manifest) {
        const ref = refs.get(caseId);
        const row = rows.get(JSON.stringify([condition, caseId]));
        const included =
          protocol?.denominator !== 'paired-prediction-rows' || (!!row && !!ref && !issue);
        for (const [i, task] of taskIds.entries()) {
          const prediction = row?.predictions[i];
          const raw = prediction?.raw ?? null;
          const text = structured
            ? task === 'diagnosis'
              ? normalized(prediction?.label ?? (officialLabels ? rawDiagnosis(raw) : null))
              : normalized(prediction?.answer ?? null)
            : normalized(raw);
          const gold =
            ref && (task === 'diagnosis' ? ref.diagnosis : normalized(ref.answers[task]));
          const grade: Grade = {
            caseId,
            task,
            raw,
            runStatus: prediction?.status ?? 'missing-row',
            runError: prediction?.error,
            included,
            basis: 'judge-pending',
            correct: null,
            ...(task === 'diagnosis'
              ? {
                  goldLabel: ref?.diagnosis,
                  predictionLabel: text,
                  sufficiency: prediction?.sufficiency,
                  reason: prediction?.reason,
                }
              : {}),
          };
          grades.push(grade);
          if (!gold) grade.fault = 'REFERENCE_UNAVAILABLE';
          if (!included) {
            grade.basis = 'excluded-by-protocol';
          } else if (!gold) {
            grade.basis = 'missing-reference';
          } else if (
            !text ||
            (structured && !officialLabels && prediction?.status !== 'valid') ||
            (task === 'diagnosis' &&
              protocol?.diagnosisAccuracy === 'valid-label-only' &&
              !diagnosisLabel.safeParse(text).success)
          ) {
            grade.basis = 'invalid-output';
            grade.correct = false;
          } else if (text === gold) {
            grade.basis = 'exact';
            grade.correct = true;
          } else if (
            task === 'diagnosis' &&
            (protocol?.diagnosisAccuracy === 'valid-label-only' ||
              (structured && diagnosisLabel.safeParse(text).success))
          ) {
            grade.basis = 'exact';
            grade.correct = false;
          } else if (options.mode === 'explicit' && judge) {
            const key = JSON.stringify([caseId, condition, task, text]);
            let outcome = judgeOutcomes.get(key);
            if (!outcome) {
              try {
                const result = await options.judge(
                  {
                    task,
                    query:
                      task === 'diagnosis'
                        ? 'Choose the correct diagnosis label.'
                        : normalized(ref!.queries[task]),
                    reference: gold,
                    prediction: text,
                  },
                  judge({ stage: 'judge', caseId, condition, task }),
                );
                if (typeof result !== 'boolean') throw new Error('Invalid judge reply');
                outcome = { correct: result };
              } catch (error) {
                outcome = { fault: failureCode(error, 'JUDGE_FAILED') };
              }
              judgeOutcomes.set(key, outcome);
            }
            if (outcome.fault !== undefined) {
              grade.basis = 'judge-failed';
              grade.fault = outcome.fault;
              grade.correct = protocol!.judgeFailure === 'incorrect' ? false : null;
            } else {
              grade.basis = 'judge';
              grade.correct = outcome.correct;
            }
          }
        }
      }
      const evidence = Object.fromEntries(
        Object.entries(categories).map(([task, category]) => [
          category,
          coverage(grades.filter((grade) => grade.task === task)),
        ]),
      );
      const values = Object.values(evidence).map((row) => row.accuracy);
      const diagnoses = grades.filter((grade) => grade.task === 'diagnosis');
      const diagnosisCoverage = coverage(diagnoses);
      const includedDiagnoses = diagnoses.filter((grade) => grade.included);
      groups.push({
        condition,
        evidence: protocol
          ? evidence
          : Object.fromEntries(
              Object.entries(evidence).map(([key, value]) => [key, { ...value, accuracy: null }]),
            ),
        diagnosis: protocol ? diagnosisCoverage : { ...diagnosisCoverage, accuracy: null },
        classification: diagnosticCounts(diagnoses, protocol),
        sufficiency: {
          sufficient: includedDiagnoses.filter((grade) => grade.sufficiency === 'sufficient')
            .length,
          limited: includedDiagnoses.filter((grade) => grade.sufficiency === 'limited').length,
          unavailable: includedDiagnoses.filter((grade) => grade.sufficiency === undefined).length,
        },
        evidenceScore:
          protocol && values.every((value) => value !== null)
            ? values.reduce<number>((sum, value) => sum + value!, 0) / values.length
            : null,
        grades,
      });
    }
    return groups;
  }

  const groups = await evaluate(primary, false);
  const officialComparison = official
    ? { protocol: official, groups: await evaluate(official, true) }
    : null;
  const predictionCount = predictionCalls.reduce((max, call) => Math.max(max, call.number), 0);
  const scoredPredictionCalls = predictionCalls.filter((call) => scoringCases.has(call.caseId));
  const allCalls = [
    ...scoredPredictionCalls,
    ...calls.map((call) => ({
      ...call,
      number: call.number + predictionCount,
    })),
  ];
  const costsByCondition = Object.fromEntries(
    [...new Set(allCalls.map((call) => call.condition))].map((condition) => [
      condition,
      summarizeCalls(allCalls.filter((call) => call.condition === condition)),
    ]),
  );
  return {
    version: 1,
    dataset: data.source,
    datasetDigest: frozen.value.datasetDigest,
    split,
    predictionSplit,
    expectedCases: manifest.length,
    runId: frozen.value.config.runId,
    repetition: frozen.value.config.repetition,
    predictionDigest: frozen.digest,
    referenceDigest: digest(references),
    goldSourceHash: references.sourceHash,
    protocol: primary ?? { id: 'pending', referenceCommit },
    judgeLimits: options.mode === 'explicit' ? options.limits : null,
    judgeCosts: summarizeCalls(calls).judge,
    costs: summarizeCalls(allCalls),
    frozenPredictionCosts: summarizeCalls(predictionCalls),
    costsByCondition,
    groups,
    officialComparison,
  };
}
