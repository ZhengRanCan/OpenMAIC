import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { HistoryEvent } from './data';
import type { Entry, Task } from './pipeline';

export const DEFAULT_EMBEDDING_BATCH_SIZE = 32;
export const embeddingConfig = z.strictObject({
  model: z.literal('BAAI/bge-m3'),
  revision: z.string().trim().min(1),
  dimensions: z.number().int().positive().max(4096),
  maxBatchSize: z.number().int().positive().optional(),
});
export type EmbeddingConfig = z.infer<typeof embeddingConfig>;
export type EmbeddingRequest = Pick<EmbeddingConfig, 'model' | 'dimensions'> & {
  input: string[];
};
export type EmbeddingTransport = (
  request: EmbeddingRequest,
  signal: AbortSignal,
) => Promise<{
  vectors: number[][];
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}>;

type Embed = (request: EmbeddingRequest) => Promise<number[][]>;

export function* embeddingBatches(input: string[], size: number) {
  for (let offset = 0; offset < input.length; offset += size)
    yield input.slice(offset, offset + size);
}

export const RETRIEVAL_LIMIT = 10;
const RRF_K = 60;
const BM25_K = 1.2;
const BM25_B = 0.75;

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase();
}

function tokens(text: string): string[] {
  return (normalize(text).match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) ?? []).flatMap((word) => {
    if (!/^\p{Script=Han}/u.test(word)) return [word];
    const chars = [...word];
    return chars.flatMap((char, i) =>
      i + 1 < chars.length ? [char, char + chars[i + 1]] : [char],
    );
  });
}

function counts(terms: string[]) {
  const result = new Map<string, number>();
  for (const term of terms) result.set(term, (result.get(term) ?? 0) + 1);
  return result;
}

function paths(item: { conceptPaths?: string[]; concepts: string[] }) {
  return item.conceptPaths?.length ? item.conceptPaths : item.concepts;
}

function publicEvent(event: HistoryEvent): HistoryEvent {
  return {
    ordinal: event.ordinal,
    questionId: event.questionId,
    type: event.type,
    content: event.content,
    options: event.options,
    ...(event.conceptPaths ? { conceptPaths: event.conceptPaths } : {}),
    concepts: event.concepts,
    recordedTime: event.recordedTime,
    response: event.response,
    ...(event.studentText ? { studentText: event.studentText } : {}),
  };
}

function queryText(task: Task): string {
  if (task.id !== 'diagnosis') return task.query;
  const current = task.current;
  return [
    current.questionId,
    current.type,
    current.content,
    ...current.options.flat(),
    ...paths(current),
    ...current.concepts,
    current.recordedTime,
  ]
    .filter(Boolean)
    .join('\n');
}

function includesField(query: string, field: string) {
  const term = normalize(field).trim();
  if (!term) return false;
  if (!/^[a-z0-9_-]+$/u.test(term)) return query.includes(term);
  return query.split(/[^a-z0-9_-]+/u).includes(term);
}

function dateFields(text: string) {
  return [...text.matchAll(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})(?!\d)/gu)].map(
    ([, year, month, day]) => [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-'),
  );
}

function fieldMatches(
  event: HistoryEvent,
  query: string,
  explicitOrdinals: Set<number>,
  dates: Set<string>,
  currentQuestionId?: string,
) {
  const recordedTime = normalize(event.recordedTime ?? '');
  const date = dateFields(recordedTime)[0];
  const clock = recordedTime.match(/(?:[t\s])(\d{2}:\d{2}(?::\d{2})?)/u)?.[1];
  const concepts = new Set(
    [...paths(event), ...event.concepts].flatMap((path) => path.split(/\s*>\s*/u)),
  );
  return (
    Number(includesField(query, event.questionId) || event.questionId === currentQuestionId) * 4 +
    Number(explicitOrdinals.has(event.ordinal)) * 4 +
    Number(!!date && dates.has(date)) * 2 +
    Number(!!clock && query.includes(clock.slice(0, 5))) +
    [...concepts].filter((term) => includesField(query, term)).length
  );
}

function relevantProfileRefs(entries: Entry[], task: Task, query: string) {
  const selected = new Set<number>();
  const currentPaths = task.id === 'diagnosis' ? paths(task.current).map(normalize) : [];
  for (const entry of entries) {
    const relevant = entry.conceptPaths?.some((path) => {
      const normalizedPath = normalize(path);
      return (
        currentPaths.some(
          (current) =>
            current === normalizedPath ||
            current.startsWith(normalizedPath + ' > ') ||
            normalizedPath.startsWith(current + ' > '),
        ) || path.split(/\s*>\s*/u).some((term) => includesField(query, term))
      );
    });
    if (relevant) for (const id of entry.sourceTraceIds ?? []) selected.add(id);
  }
  return selected;
}

function unitVectors(vectors: number[][], count: number, dimensions: number) {
  if (
    !Array.isArray(vectors) ||
    vectors.length !== count ||
    vectors.some(
      (vector) =>
        !Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite),
    )
  )
    throw new Error('EMBEDDING_DIMENSION_MISMATCH');
  return vectors.map((vector) => {
    const norm = Math.hypot(...vector);
    return norm ? vector.map((value) => value / norm) : vector.map(() => 0);
  });
}

type Candidate = {
  event: HistoryEvent;
  text: string;
  terms: Map<string, number>;
  length: number;
};

function ranking(
  rows: Candidate[],
  score: (candidate: Candidate, index: number) => number,
  skipZero = true,
) {
  return rows
    .map((row, index) => ({ index, ordinal: row.event.ordinal, score: score(row, index) }))
    .filter((row) => !skipZero || row.score > 0)
    .sort((a, b) => b.score - a.score || a.ordinal - b.ordinal)
    .map((row) => row.index);
}

export function createRetriever(
  history: HistoryEvent[],
  rawConfig: EmbeddingConfig,
  embedIndex: Embed,
) {
  const {
    model,
    dimensions,
    maxBatchSize = DEFAULT_EMBEDDING_BATCH_SIZE,
  } = embeddingConfig.parse(rawConfig);
  const rows = history.map((source) => {
    const event = structuredClone(publicEvent(source));
    const text = JSON.stringify(event);
    const terms = tokens(
      [
        event.content,
        ...event.options.flat(),
        ...paths(event),
        ...event.concepts,
        event.questionId,
        event.type,
        event.recordedTime,
        event.studentText,
      ]
        .filter(Boolean)
        .join(' '),
    );
    return { event, text, terms: counts(terms), length: terms.length };
  });
  const averageLength = rows.reduce((sum, row) => sum + row.length, 0) / rows.length || 1;
  const documentFrequency = counts(rows.flatMap((row) => [...row.terms.keys()]));
  let index: Promise<number[][]> | undefined;
  async function buildIndex() {
    const vectors: number[][] = [];
    for (const input of embeddingBatches(
      rows.map((row) => row.text),
      maxBatchSize,
    )) {
      const batch = await embedIndex({ input, model, dimensions });
      vectors.push(...unitVectors(batch, input.length, dimensions));
    }
    return vectors;
  }

  return async (task: Task, embedQuery: Embed, entries: Entry[] = []): Promise<HistoryEvent[]> => {
    if (!rows.length) return [];
    index ??= buildIndex();
    const dense = await index;
    const query = queryText(task);
    const [queryVector] = unitVectors(
      await embedQuery({ input: [query], model, dimensions }),
      1,
      dimensions,
    );

    const queryTerms = [...new Set(tokens(query))];
    const lexical = ranking(rows, (row) =>
      queryTerms.reduce((total, term) => {
        const tf = row.terms.get(term);
        if (!tf) return total;
        const df = documentFrequency.get(term)!;
        const idf = Math.log1p((rows.length - df + 0.5) / (df + 0.5));
        const lengthPenalty = 1 - BM25_B + (BM25_B * row.length) / averageLength;
        return total + (idf * tf * (BM25_K + 1)) / (tf + BM25_K * lengthPenalty);
      }, 0),
    );
    const semantic = ranking(
      rows,
      (_, i) => dense[i].reduce((total, value, j) => total + value * queryVector[j], 0),
      false,
    );
    const normalizedQuery = normalize(query);
    const explicitOrdinals = new Set(
      [
        ...normalizedQuery.matchAll(
          /(?:\b(?:ordinal|record|event|question)\s*[:#]?\s*|#|第\s*)(\d+)/gu,
        ),
      ].map((match) => Number(match[1])),
    );
    const currentQuestionId = task.id === 'diagnosis' ? task.current.questionId : undefined;
    const dates = new Set(dateFields(normalizedQuery));
    const sourceRefs = relevantProfileRefs(entries, task, normalizedQuery);
    const structured = ranking(
      rows,
      ({ event }) =>
        fieldMatches(event, normalizedQuery, explicitOrdinals, dates, currentQuestionId) +
        (sourceRefs.has(event.ordinal) ? 3 : 0),
    );

    const fused = rows.map(() => 0);
    for (const ordered of [lexical, semantic, structured])
      ordered.forEach((i, rank) => {
        fused[i] += 1 / (RRF_K + rank + 1);
      });
    return ranking(rows, (_, i) => fused[i])
      .slice(0, RETRIEVAL_LIMIT)
      .map((i) => structuredClone(rows[i].event))
      .sort((a, b) => a.ordinal - b.ordinal);
  };
}

export const fixtureEmbeddingTransport: EmbeddingTransport = async ({ input, dimensions }) => ({
  vectors: input.map((text) => {
    const vector = new Array<number>(dimensions).fill(0);
    for (const token of tokens(text)) {
      const hash = createHash('sha256').update(token).digest();
      vector[hash.readUInt32BE(0) % dimensions] += hash[4] & 1 ? 1 : -1;
    }
    return vector;
  }),
  inputTokens: null,
  outputTokens: null,
  costUsd: 0,
});
