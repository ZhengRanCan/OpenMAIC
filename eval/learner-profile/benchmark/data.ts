import { createHash } from 'node:crypto';
import { z } from 'zod';
import { digest } from '@/lib/learner-memory/contracts';
import {
  bankSchema,
  sequenceSchema,
  jsonl,
  fileHash,
  goldKey,
  renderQuestion,
  conceptSegments,
} from '../longtutor';

export const referenceCommit = 'ba40af3b9e976f5960c42a15a645c0e9c3a7d718';
export const labels = [
  'Recall Failure',
  'Conceptual Gap',
  'Procedural Error',
  'Transfer Deficit',
] as const;
export const diagnosisLabel = z.enum(labels);
export const sampleSplit = z.enum(['all', 'dev-3', 'holdout']);
export type SampleSplit = z.infer<typeof sampleSplit>;

// SHA256 of the exact Gold join keys from the F113 sample whose file hash is
// recorded in its verification. Match Gold before associating history so an
// unjoinable development case remains excluded from the holdout denominator.
const developmentKeys = new Set([
  'd0b66cf5ba7d5b14f47a9986188ca156c21abd3720970c2194a1337e816d2cff',
  'fa04379e128cbcb2f76a2ff666a0d2b17129a376d72cd499578c2399e09755db',
  '281ce6f5b7a966e8621fdf71a0e23ea167c9326b9a4388f44362f15b6fc319ac',
]);
export const categories = { Q1: 'IE', Q2: 'MR', Q3: 'HC' } as const;
export const queryIds = ['Q1', 'Q2', 'Q3'] as const;
export const taskIds = [...queryIds, 'diagnosis'] as const;
export type TaskId = (typeof taskIds)[number];
export const nonblank = z.string().refine((value) => !!value.trim(), 'Expected nonblank text');
const threeStrings = z.strictObject({ Q1: nonblank, Q2: nonblank, Q3: nonblank });
const observation = z.strictObject({
  questionId: nonblank,
  content: z.string(),
  type: z.string(),
  options: z.array(z.tuple([z.string(), z.string()])),
  concepts: z.array(z.string()),
  conceptPaths: z.array(nonblank).optional(),
  recordedTime: z.string().nullable(),
  response: z.union([z.literal(0), z.literal(1)]),
});
const historyEvent = observation.extend({
  ordinal: z.number().int().positive(),
  studentText: nonblank.optional(),
});
export type HistoryEvent = z.infer<typeof historyEvent>;
export type Observation = z.infer<typeof observation>;
const publicCase = z.strictObject({
  caseId: nonblank,
  history: z.array(historyEvent),
  current: observation,
  queries: threeStrings,
});
export type PublicCase = z.infer<typeof publicCase>;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const dataset = z.strictObject({
  version: z.literal(1),
  source: z.enum(['longtutor-human-gold1000', 'synthetic']),
  referenceCommit: z.literal(referenceCommit),
  historySize: z.number().int().positive(),
  tasks: z.tuple([z.literal('Q1'), z.literal('Q2'), z.literal('Q3'), z.literal('diagnosis')]),
  inputHashes: z.strictObject({ sequences: sha, questions: sha }),
  evaluationFingerprint: sha,
  issues: z.strictObject({
    invalidSequences: z.number().int().nonnegative(),
    missingCurrentQuestions: z.number().int().nonnegative(),
  }),
  manifest: z
    .array(
      z.strictObject({
        caseId: nonblank,
        dev3: z.literal(true).optional(),
        issue: z
          .enum([
            'unmatched',
            'duplicate-match',
            'missing-history-question',
            'history-length',
            'invalid-gold',
          ])
          .nullable(),
      }),
    )
    .min(1),
  cases: z.array(publicCase),
});
export type Dataset = z.infer<typeof dataset>;

export function manifestForSplit(data: Dataset, split: SampleSplit = 'all') {
  if (split === 'all') return data.manifest;
  const development = data.manifest.filter((row) => row.dev3);
  if (development.length !== 3) throw new Error('DEVELOPMENT_MANIFEST_INCOMPLETE');
  const rows = split === 'dev-3' ? development : data.manifest.filter((row) => !row.dev3);
  if (!rows.length) throw new Error('SAMPLE_SPLIT_EMPTY');
  return rows;
}
const referenceSet = z.strictObject({
  datasetDigest: sha,
  sourceHash: sha,
  references: z.array(
    z.strictObject({
      caseId: nonblank,
      queries: threeStrings,
      answers: threeStrings,
      diagnosis: diagnosisLabel,
      reason: z.string().optional(),
    }),
  ),
});
const evaluationArtifact = z.strictObject({ digest: sha, value: referenceSet });

export function parseEvaluation(value: unknown) {
  const artifact = evaluationArtifact.parse(value);
  if (digest(artifact.value) !== artifact.digest) throw new Error('EVALUATION_DIGEST_MISMATCH');
  return artifact.value;
}

export function parseDataset(value: unknown): Dataset {
  const data = dataset.parse(value);
  const manifest = new Map(data.manifest.map((row) => [row.caseId, row.issue]));
  const ids = new Set(data.cases.map((row) => row.caseId));
  if (
    manifest.size !== data.manifest.length ||
    ids.size !== data.cases.length ||
    (data.source === 'longtutor-human-gold1000' &&
      (data.historySize !== 199 || manifest.size !== 1000)) ||
    data.manifest.some((row) => ids.has(row.caseId) !== (row.issue === null)) ||
    data.cases.some(
      (row) =>
        manifest.get(row.caseId) !== null ||
        row.history.length !== data.historySize ||
        row.history.some(
          (event, i) =>
            event.ordinal !== i + 1 ||
            (data.source !== 'synthetic' && event.studentText !== undefined),
        ),
    )
  )
    throw new Error('DATASET_MANIFEST_MISMATCH');
  return data;
}

const goldRow = z.object({
  memory: z
    .array(z.object({ id: nonblank.optional(), query: nonblank, answer: nonblank }))
    .length(3),
  diagnosis: diagnosisLabel,
  reason: z.string().optional(),
});
const keyRow = z.object({ _key: nonblank, dev3: z.unknown().optional() });
const syntheticSequenceSchema = sequenceSchema.extend({
  sequence: z
    .array(
      sequenceSchema.shape.sequence.element.extend({
        studentText: nonblank.optional(),
      }),
    )
    .min(2),
});
type Info = z.infer<typeof bankSchema>['info'];
type Item = z.infer<typeof sequenceSchema>['sequence'][number];

export function conceptPaths(values: string[]) {
  return [
    ...new Set(
      values.flatMap((value) => {
        const path = value.split('----');
        const segments = (path.length > 1 ? path.slice(1) : path)
          .map((segment) => segment.trim())
          .filter(Boolean);
        return segments.length ? [segments.join(' > ')] : [];
      }),
    ),
  ];
}

function project(info: Info, item: Item): Observation {
  return {
    questionId: item.question,
    content: info.content,
    type: info.type,
    options: Object.entries(info.options),
    concepts: conceptSegments(info.concepts),
    conceptPaths: conceptPaths(info.concepts),
    recordedTime: item.timestamp ?? null,
    response: item.response,
  };
}

export async function prepareDataset(
  paths: { sequences: string; questions: string; gold: string },
  source: Dataset['source'],
  syntheticHistorySize?: number,
) {
  const historySize =
    source === 'synthetic' ? z.number().int().positive().parse(syntheticHistorySize) : 199;
  const fingerprint = async () => ({
    sequences: await fileHash(paths.sequences),
    questions: await fileHash(paths.questions),
    gold: await fileHash(paths.gold),
  });
  const hashes = await fingerprint();
  const bank = new Map<string, Info>();
  for await (const raw of jsonl(paths.questions)) {
    const row = bankSchema.parse(raw);
    if (bank.has(row.id)) throw new Error('QUESTION_BANK_DUPLICATE');
    bank.set(row.id, row.info);
  }
  const matches = new Map<
    string,
    { manifest: Dataset['manifest'][number]; matches: number; input?: PublicCase }
  >();
  const refs: z.infer<typeof referenceSet>['references'] = [];
  // Gold anchors the expected denominator, including missing and ambiguous associations.
  for await (const raw of jsonl(paths.gold)) {
    const { _key: key, dev3: syntheticDevelopmentCase } = keyRow.parse(raw);
    const dev3 =
      source === 'synthetic'
        ? syntheticDevelopmentCase === true
        : developmentKeys.has(createHash('sha256').update(key).digest('hex'));
    if (matches.has(key)) throw new Error('GOLD_KEY_DUPLICATE');
    const caseId = `case-${String(matches.size + 1).padStart(4, '0')}`;
    const reference = goldRow.safeParse(raw);
    const valid =
      reference.success &&
      reference.data.memory.every((row, i) => !row.id || row.id === queryIds[i]);
    matches.set(key, {
      manifest: {
        caseId,
        ...(dev3 ? { dev3: true } : {}),
        issue: valid ? 'unmatched' : 'invalid-gold',
      },
      matches: 0,
    });
    if (!valid) continue;
    const [ie, mr, hc] = reference.data.memory;
    refs.push({
      caseId,
      queries: { Q1: ie.query, Q2: mr.query, Q3: hc.query },
      answers: { Q1: ie.answer, Q2: mr.answer, Q3: hc.answer },
      diagnosis: reference.data.diagnosis,
      reason: reference.data.reason,
    });
  }
  const byId = new Map(refs.map((ref) => [ref.caseId, ref]));
  const issues = { invalidSequences: 0, missingCurrentQuestions: 0 };
  for await (const raw of jsonl(paths.sequences, () => issues.invalidSequences++)) {
    const row = (source === 'synthetic' ? syntheticSequenceSchema : sequenceSchema).safeParse(raw);
    if (!row.success) {
      issues.invalidSequences++;
      continue;
    }
    const { sequence, uid } = row.data;
    const current = sequence.at(-1)!;
    const info = bank.get(current.question);
    if (!info) {
      issues.missingCurrentQuestions++;
      continue;
    }
    const match = matches.get(goldKey(uid, renderQuestion(info, current)));
    if (!match || match.manifest.issue === 'invalid-gold') continue;
    const { caseId } = match.manifest;
    if (++match.matches > 1) {
      match.manifest.issue = 'duplicate-match';
      delete match.input;
      continue;
    }
    if (sequence.length !== historySize + 1) {
      match.manifest.issue = 'history-length';
      continue;
    }
    const history: HistoryEvent[] = [];
    for (const [i, item] of sequence.slice(0, -1).entries()) {
      const question = bank.get(item.question);
      if (!question) break;
      history.push({
        ...project(question, item),
        ordinal: i + 1,
        ...('studentText' in item && typeof item.studentText === 'string'
          ? { studentText: item.studentText }
          : {}),
      });
    }
    if (history.length !== historySize) {
      match.manifest.issue = 'missing-history-question';
      continue;
    }
    match.manifest.issue = null;
    match.input = {
      caseId,
      history,
      current: project(info, current),
      queries: byId.get(caseId)!.queries,
    };
  }
  if (digest(await fingerprint()) !== digest(hashes))
    throw new Error('SOURCE_CHANGED_DURING_PREPARATION');
  const publicData = parseDataset({
    version: 1,
    source,
    referenceCommit,
    historySize,
    tasks: taskIds,
    inputHashes: { sequences: hashes.sequences, questions: hashes.questions },
    evaluationFingerprint: digest({ sourceHash: hashes.gold, references: refs }),
    issues,
    manifest: [...matches.values()].map((match) => match.manifest),
    cases: [...matches.values()].flatMap((match) => (match.input ? [match.input] : [])),
  });
  if (
    source === 'longtutor-human-gold1000' &&
    publicData.manifest.filter(({ dev3 }) => dev3).length !== developmentKeys.size
  )
    throw new Error('DEVELOPMENT_MANIFEST_INCOMPLETE');
  const evaluation = referenceSet.parse({
    datasetDigest: digest(publicData),
    sourceHash: hashes.gold,
    references: refs,
  });
  return { publicData, evaluation: { digest: digest(evaluation), value: evaluation } };
}
