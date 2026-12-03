import { z } from 'zod';
import { digest } from '@/lib/learner-memory/contracts';
import { categories, diagnosisLabel, nonblank, parseDataset, taskIds } from './data';
import type { HistoryEvent, Observation, PublicCase, TaskId } from './data';

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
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
  })
  .refine(
    (config) =>
      (config.rawHistory || config.methods.length > 0) &&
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
  .array(z.strictObject({ id: nonblank, text: nonblank }))
  .refine((entries) => new Set(entries.map((entry) => entry.id)).size === entries.length);
export type Entry = z.infer<typeof entriesSchema>[number];
export type View =
  | { kind: 'history'; history: HistoryEvent[] }
  | { kind: 'summary' | 'profile'; entries: Entry[] };
export type Stage = 'build' | 'select' | 'answer' | 'judge';
export type Request = { system: string; user: string; fixtureReply?: string };
const replySchema = z.strictObject({
  text: z.string(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().finite().nonnegative().nullable(),
});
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
};
export type CallRecord = CallScope & {
  number: number;
  inputBytes: number;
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
  return (scope: CallScope): Invoke =>
    async (request) => {
      const inputBytes = Buffer.byteLength(request.system + request.user);
      if (inputBytes > limits.maxInputBytes) throw new InvocationError('INPUT_BUDGET_EXCEEDED');
      if (number >= limits.maxCalls) throw new InvocationError('CALL_BUDGET_EXCEEDED');
      const base = {
        ...scope,
        number: ++number,
        inputBytes,
        requestDigest: digest([request.system, request.user]),
      };
      persist(save, { ...base, status: 'dispatched' });
      const started = Date.now();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let reply: z.infer<typeof replySchema>;
      try {
        reply = replySchema.parse(
          await Promise.race([
            transport(request, controller.signal),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new InvocationError('CALL_TIMEOUT'));
                controller.abort();
              }, limits.timeoutMs);
            }),
          ]),
        );
      } catch (error) {
        const code = failureCode(error, 'TRANSPORT_OR_RECEIPT_FAILED');
        persist(save, { ...base, status: 'failed', error: code, durationMs: Date.now() - started });
        throw new InvocationError(code);
      } finally {
        clearTimeout(timer);
      }
      const { text, ...usage } = reply;
      persist(save, {
        ...base,
        ...usage,
        status: 'received',
        responseDigest: digest(text),
        durationMs: Date.now() - started,
      });
      return text;
    };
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
});
type Prediction = z.infer<typeof prediction>;
export const frozenSchema = z.strictObject({
  version: z.literal(1),
  datasetDigest: nonblank,
  config: runConfig,
  code: z.record(z.string(), nonblank),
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
export const conditions = (config: RunConfig) => [
  ...(config.rawHistory ? ['raw-history'] : []),
  ...config.methods.flatMap((method) => [
    `${method.id}:all`,
    ...(method.selectedRead ? [`${method.id}:selected`] : []),
  ]),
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
  if (
    (config.methods.length && !adapters.createBuilder) ||
    (config.methods.some((method) => method.selectedRead) && !adapters.createSelector)
  )
    throw new Error('METHOD_ADAPTER_REQUIRED');
  const invoke = createLedger(adapters.transport, config, save.call);
  const cases = new Map(data.cases.map((input) => [input.caseId, input]));
  const rows: FrozenRun['rows'] = [];
  for (const { caseId, issue } of data.manifest) {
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
    const answer = async (condition: string, view: View, method?: HistoryMethod) => {
      const predictions: Prediction[] = [];
      for (const task of taskIds) {
        let selectedIds: string[] | undefined;
        let answerView = structuredClone(view);
        if (method && answerView.kind === 'profile') {
          try {
            const selector = adapters.createSelector!(structuredClone(method));
            const available = new Map(answerView.entries.map((entry) => [entry.id, entry]));
            const selection = await selector(
              taskInput(input, task, config),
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
            taskInput(input, task, config),
            answerView,
            invoke({ stage: 'answer', caseId, condition, task }),
          );
          if (typeof raw !== 'string') throw new Error('Expected raw text');
          const label =
            task === 'diagnosis' ? (diagnosisLabel.safeParse(normalized(raw)).data ?? null) : null;
          const valid = task === 'diagnosis' ? label !== null : normalized(raw) !== '';
          predictions.push({ task, raw, label, status: valid ? 'valid' : 'invalid', selectedIds });
        } catch (error) {
          predictions.push({
            ...absent(task, 'failed', failureCode(error, 'ANSWER_FAILED')),
            selectedIds,
          });
        }
      }
      record(condition, digest(view), predictions);
    };
    if (config.rawHistory) {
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
    for (const method of config.methods) {
      const all = `${method.id}:all`;
      const selected = `${method.id}:selected`;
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
        record(
          all,
          null,
          taskIds.map((task) => absent(task, 'not-run', code)),
        );
        if (method.selectedRead)
          record(
            selected,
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
      await answer(all, view);
      if (method.selectedRead) await answer(selected, view, method);
    }
  }
  return { version: 1, datasetDigest: digest(data), config, code, rows };
}
