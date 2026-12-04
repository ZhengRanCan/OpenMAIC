import { afterEach, expect, it, vi } from 'vitest';
import type { HistoryEvent } from '@/eval/learner-profile/benchmark/data';
import type { Task } from '@/eval/learner-profile/benchmark/pipeline';
import {
  createRetriever,
  fixtureEmbeddingTransport,
} from '@/eval/learner-profile/benchmark/retrieval';
import {
  createChatTransport,
  createEmbeddingTransport,
  parseServiceConfig,
} from '@/eval/learner-profile/benchmark/transport';
import type { EmbeddingRequest } from '@/eval/learner-profile/benchmark/retrieval';

const config = { model: 'BAAI/bge-m3', dimensions: 2, revision: 'synthetic-test' } as const;
const task: Task = {
  id: 'Q1',
  category: 'IE',
  query: '第23道记录 光学 > 透镜 2026 年 1 月 7 日 03:00',
};
const history: HistoryEvent[] = Array.from({ length: 25 }, (_, i) => ({
  ordinal: i + 1,
  questionId: 'history-' + (i + 1),
  type: '单选',
  content: i === 23 ? '透镜折射' : '合成展示',
  options: [['A', '甲']],
  concepts: [],
  conceptPaths: [],
  recordedTime: i === 22 ? '2026-01-07 03:00:00' : null,
  response: 0,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('V06 combines exact fields, BM25 and cosine, shares one history index, and returns chronological Top-K', async () => {
  const index = vi.fn(async ({ input }: EmbeddingRequest) =>
    input.map((_, i) => [i === 24 ? 1 : 0, i === 24 ? 0 : 1]),
  );
  const query = vi.fn(async () => [[1, 0]]);
  const source = history.map((event) => ({ ...event, gold: 'HIDDEN_GOLD' }));
  const retrieve = createRetriever(source, config, index);
  const first = await retrieve(task, query);
  const second = await retrieve(task, query, [
    { id: 'node', text: '画像条目', conceptPaths: ['光学 > 透镜'], sourceTraceIds: [22] },
  ]);
  expect(index).toHaveBeenCalledTimes(1);
  expect(index.mock.calls[0][0].input).toHaveLength(25);
  expect(index.mock.calls[0][0].input.every((value) => value.includes('history-'))).toBe(true);
  expect(JSON.stringify(index.mock.calls)).not.toMatch(/CURRENT_ONLY|HIDDEN_/);
  expect(JSON.stringify(second)).not.toContain('HIDDEN_GOLD');
  expect(query).toHaveBeenCalledTimes(2);
  expect(first).toHaveLength(10);
  expect(second).toHaveLength(10);
  expect(first.map(({ ordinal }) => ordinal)).toEqual(
    [...first].sort((a, b) => a.ordinal - b.ordinal).map(({ ordinal }) => ordinal),
  );
  expect(first.map(({ ordinal }) => ordinal)).toEqual(expect.arrayContaining([23, 24, 25]));
  expect(second.map(({ ordinal }) => ordinal)).toEqual(expect.arrayContaining([22, 23, 24, 25]));

  await retrieve(
    {
      id: 'diagnosis',
      labels: ['Recall Failure', 'Conceptual Gap', 'Procedural Error', 'Transfer Deficit'],
      current: { ...history[0], content: 'CURRENT_ONLY', questionId: 'current' },
    },
    query,
  );
  expect(query).toHaveBeenLastCalledWith(
    expect.objectContaining({ input: [expect.stringContaining('CURRENT_ONLY')] }),
  );
  expect(index).toHaveBeenCalledTimes(1);
});

it('V06 rejects malformed vectors and produces deterministic fixture vectors of the declared size', async () => {
  const request: EmbeddingRequest = {
    model: config.model,
    dimensions: config.dimensions,
    input: ['透镜'],
  };
  const signal = new AbortController().signal;
  const first = await fixtureEmbeddingTransport(request, signal);
  expect(first.vectors[0]).toHaveLength(2);
  expect(await fixtureEmbeddingTransport(request, signal)).toEqual(first);
  const retrieve = createRetriever(history, config, async () => [[1, 0]]);
  await expect(retrieve(task, async () => [[1, 0]])).rejects.toThrow(
    'EMBEDDING_DIMENSION_MISMATCH',
  );
});

it('dispatches only the intended fields to OpenAI-compatible mocked chat and embedding endpoints', async () => {
  vi.stubEnv('F118_TEST_CREDENTIAL', 'mock-header-token');
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { content: '{"answer":"甲"}' } }],
        usage: { prompt_tokens: 9, completion_tokens: 2 },
      }),
    )
    .mockResolvedValueOnce(
      Response.json(
        {
          data: [
            { index: 1, embedding: [0, 1] },
            { index: 0, embedding: [1, 0] },
          ],
          usage: { prompt_tokens: 12 },
        },
        { headers: { 'x-embedding-revision': config.revision } },
      ),
    );
  vi.stubGlobal('fetch', fetch);
  const service = parseServiceConfig({
    chat: {
      baseUrl: 'https://benchmark.invalid',
      model: 'mock-model',
      apiKeyEnv: 'F118_TEST_CREDENTIAL',
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 3,
    },
    embedding: { baseUrl: 'https://benchmark.invalid/v1/', ...config },
  });
  const signal = new AbortController().signal;
  const answered = await createChatTransport(service.chat!)(
    { system: 'system', user: 'user', fixtureReply: 'never sent' },
    signal,
  );
  expect(answered).toEqual({
    text: '{"answer":"甲"}',
    inputTokens: 9,
    outputTokens: 2,
    costUsd: 0.000024,
  });
  const [chatUrl, chatOptions] = fetch.mock.calls[0] as [URL, RequestInit];
  expect(chatUrl.pathname).toBe('/v1/chat/completions');
  expect(chatOptions.signal).toBe(signal);
  expect(chatOptions.headers).toMatchObject({ authorization: 'Bearer mock-header-token' });
  expect(JSON.parse(String(chatOptions.body))).toEqual({
    model: 'mock-model',
    temperature: 0,
    messages: [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'user' },
    ],
  });
  const embedded = await createEmbeddingTransport(service.embedding!)(
    { model: config.model, dimensions: config.dimensions, input: ['one', 'two'] },
    signal,
  );
  expect(embedded).toEqual({
    vectors: [
      [1, 0],
      [0, 1],
    ],
    inputTokens: 12,
    outputTokens: 0,
    costUsd: null,
  });
  const [embeddingUrl, embeddingOptions] = fetch.mock.calls[1] as [URL, RequestInit];
  expect(embeddingUrl.pathname).toBe('/v1/embeddings');
  expect(embeddingOptions.headers).toMatchObject({ 'x-embedding-revision': config.revision });
  expect(JSON.parse(String(embeddingOptions.body))).toEqual({
    model: config.model,
    input: ['one', 'two'],
    encoding_format: 'float',
  });
  expect(() =>
    parseServiceConfig({
      chat: { baseUrl: 'https://embedded:secret@benchmark.invalid', model: 'model' },
    }),
  ).toThrow('BENCHMARK_SERVICE_CONFIG_INVALID');
});
