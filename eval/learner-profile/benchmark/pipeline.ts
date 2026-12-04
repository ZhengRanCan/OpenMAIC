import { z } from 'zod';
import { digest } from '@/lib/learner-memory/contracts';
import { parseModelJSON } from '@/lib/learner-memory/model-json';
import {
  categories,
  diagnosisLabel,
  manifestForSplit,
  nonblank,
  parseDataset,
  taskIds,
} from './data';
import type { HistoryEvent, Observation, PublicCase, TaskId } from './data';
import { createRetriever, embeddingConfig } from './retrieval';
import type { EmbeddingRequest, EmbeddingTransport } from './retrieval';

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const experimentGroups = ['b1', 'b2', 'b3', 'e0', 'e1', 'e2', 'e3', 'e3:rag'] as const;
const historyMethod = z.strictObject({
  id: identifier,
  kind: z.enum(['summary', 'profile']),
  batchSize: z.number().int().positive(),
  currentDuringBuild: z.boolean(),
  queriesDuringBuild: z.boolean(),
  selectedRead: z.boolean(),
});
export const runConfig = z
  .strictObject({
    runId: identifier,
    repetition: z.number().int().nonnegative(),
    rawHistory: z.boolean(),
    methods: z.array(historyMethod),
    currentDuringEvidence: z.boolean(),
    adapterVersion: nonblank,
    answerer: nonblank,
    maxCalls: z.number().int().positive(),
    maxInputBytes: z.number().int().positive(),
    timeoutMs: z.number().int().positive().max(300_000),
    groups: z.array(z.enum(experimentGroups)).min(1).optional(),
    split: z.enum(['dev-3', 'holdout', 'all']).optional(),
    embedding: embeddingConfig.optional(),
  })
  .refine(
    (config) =>
      (config.groups
        ? !config.rawHistory &&
          config.methods.length === 0 &&
          !config.currentDuringEvidence &&
          new Set(config.groups).size === config.groups.length &&
          (!config.groups.some((group) => group === 'b3' || group === 'e3:rag') ||
            !!config.embedding)
        : config.rawHistory || config.methods.length > 0) &&
      new Set(config.methods.map(({ id }) => id)).size === config.methods.length &&
      config.methods.every((method) => method.kind === 'profile' || !method.selectedRead),
    'Expected unique method IDs and at least one condition. Selection requires a profile.',
  );
export type RunConfig = z.infer<typeof runConfig>;
type HistoryMethod = z.infer<typeof historyMethod>;
export type Task =
  | { id: 'Q1' | 'Q2' | 'Q3'; category: 'IE' | 'MR' | 'HC'; query: string; current?: Observation }
  | { id: 'diagnosis'; current: Observation; labels: typeof diagnosisLabel.options };
const entriesSchema = z
  .array(
    z.strictObject({
      id: nonblank,
      text: nonblank,
      sourceTraceIds: z.array(z.number().int().positive()).optional(),
      conceptPaths: z.array(nonblank).optional(),
    }),
  )
  .refine((entries) => new Set(entries.map((entry) => entry.id)).size === entries.length);
export type Entry = z.infer<typeof entriesSchema>[number];
export type View =
  | { kind: 'history'; history: HistoryEvent[] }
  | { kind: 'summary' | 'profile'; entries: Entry[]; history?: HistoryEvent[] };
export type Stage = 'build' | 'retrieve' | 'select' | 'answer' | 'judge';
export type Request = { system: string; user: string; fixtureReply?: string };
const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().finite().nonnegative().nullable(),
});
const replySchema = usageSchema.extend({ text: z.string() }).strict();
export type Transport = (
  request: Request,
  signal: AbortSignal,
) => Promise<z.infer<typeof replySchema>>;
export type Invoke = (request: Request) => Promise<string>;
type CallScope = {
  stage: Stage;
  caseId: string;
  condition: string;
  task?: TaskId;
  historyThrough?: number;
  operation?: 'index' | 'query';
};
export type CallRecord = CallScope & {
  number: number;
  inputBytes: number;
  outputBytes?: number;
  kind?: 'llm' | 'embedding';
  requestDigest: string;
  responseDigest?: string;
  status: 'dispatched' | 'received' | 'failed';
  error?: string;
  durationMs?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd?: number | null;
};
export type Builder = {
  // A fresh instance receives only its next ordered batch.
  ingest(
    input: { history: HistoryEvent[]; current?: Observation; queries?: PublicCase['queries'] },
    invoke: Invoke,
  ): Promise<void>;
  finish(invoke: Invoke): Promise<Entry[]>;
};
export type Adapters = {
  createBuilder?(method: HistoryMethod, caseId: string): Builder;
  createSelector?(
    method: HistoryMethod,
  ): (task: Task, available: Entry[], invoke: Invoke) => Promise<string[]>;
  createAnswerer(): (task: Task, view: View, invoke: Invoke) => Promise<string>;
  transport: Transport;
  embeddingTransport?: EmbeddingTransport;
};

class InvocationError extends Error {}
class JournalError extends Error {}
export function failureCode(error: unknown, fallback: string) {
  if (error instanceof JournalError) throw error;
  return error instanceof InvocationError ? error.message : fallback;
}

function persist<T>(save: (value: T) => void, value: T) {
  try {
    save(value);
  } catch (error) {
    throw new JournalError('JOURNAL_WRITE_FAILED', { cause: error });
  }
}

export function createLedger(
  transport: Transport,
  limits: Pick<RunConfig, 'maxCalls' | 'maxInputBytes' | 'timeoutMs'>,
  save: (record: CallRecord) => void,
) {
  let number = 0;
  async function call<T extends z.infer<typeof usageSchema>>(
    scope: CallScope,
    kind: 'llm' | 'embedding',
    input: string,
    execute: (signal: AbortSignal) => Promise<T>,
    render: (reply: T) => string,
    requestDigest = digest(input),
  ) {
    const inputBytes = Buffer.byteLength(input);
    if (inputBytes > limits.maxInputBytes) throw new InvocationError('INPUT_BUDGET_EXCEEDED');
    if (number >= limits.maxCalls) throw new InvocationError('CALL_BUDGET_EXCEEDED');
    const base = {
      ...scope,
      number: ++number,
      inputBytes,
      kind,
      requestDigest,
    };
    persist(save, { ...base, status: 'dispatched' });
    const started = Date.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reply: T;
    try {
      reply = await Promise.race([
        execute(controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new InvocationError('CALL_TIMEOUT'));
            controller.abort();
          }, limits.timeoutMs);
        }),
      ]);
    } catch (error) {
      const code = failureCode(error, 'TRANSPORT_OR_RECEIPT_FAILED');
      persist(save, { ...base, status: 'failed', error: code, durationMs: Date.now() - started });
      throw new InvocationError(code);
    } finally {
      clearTimeout(timer);
    }
    const text = render(reply);
    persist(save, {
      ...base,
      ...usageSchema.parse(reply),
      status: 'received',
      responseDigest: digest(text),
      outputBytes: Buffer.byteLength(text),
      durationMs: Date.now() - started,
    });
    return reply;
  }
  const invoke =
    (scope: CallScope): Invoke =>
    async (request) =>
      (
        await call(
          scope,
          'llm',
          request.system + request.user,
          async (signal) => replySchema.parse(await transport(request, signal)),
          (reply) => reply.text,
          digest([request.system, request.user]),
        )
      ).text;
  return Object.assign(invoke, {
    async embed(scope: CallScope, request: EmbeddingRequest, send: EmbeddingTransport) {
      const reply = await call(
        scope,
        'embedding',
        JSON.stringify(request),
        async (signal) => {
          const value = await send(request, signal);
          usageSchema.parse(value);
          if (
            value.vectors.length !== request.input.length ||
            value.vectors.some(
              (vector) => vector.length !== request.dimensions || !vector.every(Number.isFinite),
            )
          )
            throw new Error('INVALID_EMBEDDING');
          return value;
        },
        (value) => JSON.stringify(value.vectors),
      );
      return reply.vectors;
    },
  });
}

// Matches Python str.split() whitespace, including ASCII information separators.
export const normalized = (text: string | null) =>
  (text ?? '')
    .split(
      /[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u,
    )
    .filter(Boolean)
    .join(' ');

const prediction = z.strictObject({
  task: z.enum(taskIds),
  raw: z.string().nullable(),
  label: diagnosisLabel.nullable(),
  status: z.enum(['valid', 'invalid', 'failed', 'not-run']),
  error: nonblank.optional(),
  selectedIds: z.array(nonblank).optional(),
  retrievedOrdinals: z.array(z.number().int().positive()).optional(),
  answer: nonblank.optional(),
  sufficiency: z.enum(['sufficient', 'limited']).optional(),
  reason: nonblank.optional(),
});
type Prediction = z.infer<typeof prediction>;
export const frozenSchema = z.strictObject({
  version: z.literal(1),
  datasetDigest: nonblank,
  config: runConfig,
  code: z.record(z.string(), nonblank),
  callLedgerDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  rows: z.array(
    z.strictObject({
      caseId: nonblank,
      condition: nonblank,
      viewDigest: nonblank.nullable(),
      predictions: z.array(prediction).length(4),
    }),
  ),
});
export type FrozenRun = z.infer<typeof frozenSchema>;
function methodsFor(config: RunConfig): HistoryMethod[] {
  if (!config.groups) return config.methods;
  const ids = new Set(config.groups.map((id) => (id === 'e3:rag' ? 'e3' : id)));
  ids.delete('b1');
  ids.delete('b3');
  return [...ids].map((id) => ({
    id,
    kind: id === 'b2' ? 'summary' : 'profile',
    batchSize: 16,
    currentDuringBuild: false,
    queriesDuringBuild: false,
    selectedRead: id !== 'b2' && config.groups!.includes(id),
  }));
}
function methodConditions(config: RunConfig, method: HistoryMethod) {
  return [
    ...(config.groups && method.id === 'b2'
      ? ['summary']
      : !config.groups || config.groups.some((group) => group === method.id)
        ? [`${method.id}:all`]
        : []),
    ...(method.selectedRead ? [`${method.id}:selected`] : []),
    ...(method.id === 'e3' && config.groups?.includes('e3:rag') ? ['e3:rag'] : []),
  ];
}
export const conditions = (config: RunConfig) => [
  ...(config.rawHistory || config.groups?.includes('b1') ? ['raw-history'] : []),
  ...(config.groups?.includes('b3') ? ['raw-hybrid-rag'] : []),
  ...methodsFor(config).flatMap((method) => methodConditions(config, method)),
];
const absent = (task: TaskId, status: 'not-run' | 'failed', error: string): Prediction => ({
  task,
  raw: null,
  label: null,
  status,
  error,
});

function taskInput(input: PublicCase, task: TaskId, config: RunConfig): Task {
  return task === 'diagnosis'
    ? { id: task, current: structuredClone(input.current), labels: [...diagnosisLabel.options] }
    : {
        id: task,
        category: categories[task],
        query: input.queries[task],
        ...(config.currentDuringEvidence ? { current: structuredClone(input.current) } : {}),
      };
}

const evidenceReply = z.strictObject({ answer: nonblank });
const diagnosisReply = z.strictObject({
  diagnosis: diagnosisLabel,
  sufficiency: z.enum(['sufficient', 'limited']),
  reason: nonblank,
});

function parsePrediction(task: TaskId, raw: string, structured: boolean): Prediction {
  const invalid = { task, raw, label: null, status: 'invalid' } as const;
  if (!structured) {
    const label =
      task === 'diagnosis' ? (diagnosisLabel.safeParse(normalized(raw)).data ?? null) : null;
    return {
      ...invalid,
      label,
      status: (task === 'diagnosis' ? label !== null : normalized(raw) !== '')
        ? 'valid'
        : 'invalid',
    };
  }
  let value: unknown;
  try {
    value = parseModelJSON(raw);
  } catch {
    return invalid;
  }
  if (task !== 'diagnosis') {
    const parsed = evidenceReply.safeParse(value);
    return parsed.success ? { ...invalid, ...parsed.data, status: 'valid' } : invalid;
  }
  const parsed = diagnosisReply.safeParse(value);
  if (!parsed.success) return invalid;
  const { diagnosis: label, sufficiency, reason } = parsed.data;
  return { ...invalid, label, sufficiency, reason, status: 'valid' };
}

type Trace =
  | {
      caseId: string;
      condition: string;
      stage: 'build-input';
      first: number;
      last: number;
      current: boolean;
      queries: boolean;
    }
  | {
      caseId: string;
      condition: string;
      stage: 'view';
      digest: string;
      historyThrough: number;
      entries?: Entry[];
    }
  | { caseId: string; condition: string; stage: 'build-failed'; error: string };

export async function predict(
  rawData: unknown,
  rawConfig: unknown,
  adapters: Adapters,
  save: {
    call: (record: CallRecord) => void;
    trace: (record: Trace) => void;
    row: (row: FrozenRun['rows'][number]) => void;
  },
  code: FrozenRun['code'],
): Promise<FrozenRun> {
  const data = parseDataset(rawData);
  const config = runConfig.parse(rawConfig);
  const methods = methodsFor(config);
  if (
    (methods.length && !adapters.createBuilder) ||
    (methods.some((method) => method.selectedRead) && !adapters.createSelector)
  )
    throw new Error('METHOD_ADAPTER_REQUIRED');
  if (
    config.groups?.some((group) => group === 'b3' || group === 'e3:rag') &&
    !adapters.embeddingTransport
  )
    throw new Error('EMBEDDING_ADAPTER_REQUIRED');
  const invoke = createLedger(adapters.transport, config, save.call);
  const cases = new Map(data.cases.map((input) => [input.caseId, input]));
  const rows: FrozenRun['rows'] = [];
  for (const { caseId, issue } of manifestForSplit(data, config.split)) {
    const input = cases.get(caseId);
    const record = (condition: string, viewDigest: string | null, predictions: Prediction[]) => {
      const row = { caseId, condition, viewDigest, predictions };
      save.row(structuredClone(row));
      rows.push(row);
    };
    if (!input) {
      for (const condition of conditions(config))
        record(
          condition,
          null,
          taskIds.map((task) => absent(task, 'not-run', issue!)),
        );
      continue;
    }
    const retriever =
      config.embedding && adapters.embeddingTransport
        ? createRetriever(input.history, config.embedding, (request) =>
            invoke.embed(
              { stage: 'retrieve', caseId, condition: 'shared-history-index', operation: 'index' },
              request,
              adapters.embeddingTransport!,
            ),
          )
        : undefined;
    const answer = async (
      condition: string,
      view: View,
      method?: HistoryMethod,
      retrieve = false,
    ) => {
      const predictions: Prediction[] = [];
      for (const task of taskIds) {
        let selectedIds: string[] | undefined;
        let retrievedOrdinals: number[] | undefined;
        const taskView = taskInput(input, task, config);
        let answerView = structuredClone(view);
        if (retrieve) {
          try {
            const history = await retriever!(
              taskView,
              (request) =>
                invoke.embed(
                  { stage: 'retrieve', caseId, condition, task, operation: 'query' },
                  request,
                  adapters.embeddingTransport!,
                ),
              answerView.kind === 'profile' ? answerView.entries : undefined,
            );
            retrievedOrdinals = history.map(({ ordinal }) => ordinal);
            answerView = { ...answerView, history };
          } catch (error) {
            predictions.push(absent(task, 'failed', failureCode(error, 'RETRIEVAL_FAILED')));
            continue;
          }
        }
        if (method && answerView.kind === 'profile') {
          try {
            const selector = adapters.createSelector!(structuredClone(method));
            const available = new Map(answerView.entries.map((entry) => [entry.id, entry]));
            const selection = await selector(
              taskView,
              structuredClone(answerView.entries),
              invoke({ stage: 'select', caseId, condition, task }),
            );
            if (
              !Array.isArray(selection) ||
              new Set(selection).size !== selection.length ||
              selection.some((id) => !available.has(id))
            )
              throw new Error('Invalid selection');
            selectedIds = [...selection];
            answerView = { kind: 'profile', entries: selectedIds.map((id) => available.get(id)!) };
          } catch (error) {
            predictions.push(absent(task, 'failed', failureCode(error, 'SELECTION_FAILED')));
            continue;
          }
        }
        try {
          const raw = await adapters.createAnswerer()(
            taskView,
            answerView,
            invoke({ stage: 'answer', caseId, condition, task }),
          );
          if (typeof raw !== 'string') throw new Error('Expected raw text');
          predictions.push({
            ...parsePrediction(task, raw, !!config.groups),
            selectedIds,
            retrievedOrdinals,
          });
        } catch (error) {
          predictions.push({
            ...absent(task, 'failed', failureCode(error, 'ANSWER_FAILED')),
            selectedIds,
            retrievedOrdinals,
          });
        }
      }
      record(condition, digest(view), predictions);
    };
    if (config.rawHistory || config.groups?.includes('b1')) {
      const view = { kind: 'history', history: input.history } as const;
      save.trace({
        caseId,
        condition: 'raw-history',
        stage: 'view',
        digest: digest(view),
        historyThrough: input.history.length,
      });
      await answer('raw-history', view);
    }
    if (config.groups?.includes('b3'))
      await answer('raw-hybrid-rag', { kind: 'history', history: [] }, undefined, true);
    for (const method of methods) {
      const reads = methodConditions(config, method);
      const build = (historyThrough: number) =>
        invoke({ stage: 'build', caseId, condition: method.id, historyThrough });
      let entries: Entry[];
      try {
        const builder = adapters.createBuilder!(structuredClone(method), caseId);
        for (let i = 0; i < input.history.length; i += method.batchSize) {
          const batch = input.history.slice(i, i + method.batchSize);
          persist(save.trace, {
            caseId,
            condition: method.id,
            stage: 'build-input',
            first: i + 1,
            last: i + batch.length,
            current: method.currentDuringBuild,
            queries: method.queriesDuringBuild,
          });
          await builder.ingest(
            structuredClone({
              history: batch,
              current: method.currentDuringBuild ? input.current : undefined,
              queries: method.queriesDuringBuild ? input.queries : undefined,
            }),
            build(i + batch.length),
          );
        }
        entries = entriesSchema.parse(await builder.finish(build(input.history.length)));
      } catch (error) {
        const code = failureCode(error, 'BUILD_FAILED');
        save.trace({ caseId, condition: method.id, stage: 'build-failed', error: code });
        for (const condition of reads)
          record(
            condition,
            null,
            taskIds.map((task) => absent(task, 'not-run', code)),
          );
        continue;
      }
      const view = { kind: method.kind, entries };
      save.trace({
        caseId,
        condition: method.id,
        stage: 'view',
        digest: digest(view),
        historyThrough: input.history.length,
        entries: structuredClone(entries),
      });
      for (const condition of reads) {
        await answer(
          condition,
          view,
          condition.endsWith(':selected') ? method : undefined,
          condition === 'e3:rag',
        );
      }
    }
  }
  return { version: 1, datasetDigest: digest(data), config, code, rows };
}
