import { z } from 'zod';
import type { Transport } from './pipeline';
import { DEFAULT_EMBEDDING_BATCH_SIZE, embeddingBatches, embeddingConfig } from './retrieval';
import type { EmbeddingTransport } from './retrieval';

const endpoint = z.url().refine((value) => {
  const url = new URL(value);
  return (
    ['http:', 'https:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}, 'Expected a base URL without embedded credentials, query, or fragment');
const apiKeyEnv = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
  .optional();
const price = z.number().finite().nonnegative().optional();
const chatService = z.strictObject({
  baseUrl: endpoint,
  apiKeyEnv,
  model: z.string().trim().min(1),
  maxOutputTokens: z.number().int().positive().optional(),
  inputUsdPerMillion: price,
  outputUsdPerMillion: price,
});
const embeddingService = embeddingConfig.extend({
  baseUrl: endpoint,
  apiKeyEnv,
  inputUsdPerMillion: price,
});
export const serviceConfig = z.strictObject({
  chat: chatService.optional(),
  judge: chatService.extend({ maxCalls: z.number().int().positive().optional() }).optional(),
  embedding: embeddingService.optional(),
});
type ChatService = z.infer<typeof chatService>;
type EmbeddingService = z.infer<typeof embeddingService>;
export function parseServiceConfig(raw: unknown) {
  const parsed = serviceConfig.safeParse(raw);
  if (!parsed.success) throw new Error('BENCHMARK_SERVICE_CONFIG_INVALID');
  return parsed.data;
}

const tokens = z.number().int().nonnegative();
const usage = z
  .object({
    prompt_tokens: tokens.optional(),
    completion_tokens: tokens.optional(),
  })
  .nullish();

function measuredCost(
  inputTokens: number | null,
  inputPrice: number | undefined,
  outputTokens: number | null,
  outputPrice: number | undefined,
) {
  if (inputTokens === null || outputTokens === null) return null;
  if ((inputTokens && inputPrice === undefined) || (outputTokens && outputPrice === undefined))
    return null;
  if (inputPrice === undefined && outputPrice === undefined) return null;
  return (inputTokens * (inputPrice ?? 0) + outputTokens * (outputPrice ?? 0)) / 1_000_000;
}

function postJson(config: { baseUrl: string; apiKeyEnv?: string }, resource: string) {
  const url = new URL(config.baseUrl);
  url.pathname = (url.pathname.replace(/\/+$/u, '') || '/v1') + '/' + resource;
  const key = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
  if (config.apiKeyEnv && !key?.trim()) throw new Error('BENCHMARK_API_KEY_UNAVAILABLE');

  return async (body: unknown, signal: AbortSignal, extraHeaders?: Record<string, string>) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: 'Bearer ' + key } : {}),
        ...extraHeaders,
      },
      redirect: 'error',
      signal,
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('BENCHMARK_PROVIDER_HTTP_ERROR');
    return { value: (await response.json()) as unknown, headers: response.headers };
  };
}

const chatReceipt = z.object({
  choices: z.tuple([z.object({ message: z.object({ content: z.string() }) })]),
  usage,
});
export function createChatTransport(raw: ChatService): Transport {
  const config = chatService.parse(raw);
  const post = postJson(config, 'chat/completions');
  return async ({ system, user }, signal) => {
    const { value } = await post(
      {
        model: config.model,
        temperature: 0,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        ...(config.maxOutputTokens ? { max_tokens: config.maxOutputTokens } : {}),
      },
      signal,
    );
    const reply = chatReceipt.safeParse(value);
    if (!reply.success) throw new Error('BENCHMARK_CHAT_RECEIPT_INVALID');
    const inputTokens = reply.data.usage?.prompt_tokens ?? null;
    const outputTokens = reply.data.usage?.completion_tokens ?? null;
    return {
      text: reply.data.choices[0].message.content,
      inputTokens,
      outputTokens,
      costUsd: measuredCost(
        inputTokens,
        config.inputUsdPerMillion,
        outputTokens,
        config.outputUsdPerMillion,
      ),
    };
  };
}

const embeddingReceipt = z.object({
  data: z.array(
    z.object({ index: z.number().int().nonnegative(), embedding: z.array(z.number().finite()) }),
  ),
  usage,
});
export function createEmbeddingTransport(raw: EmbeddingService): EmbeddingTransport {
  const config = embeddingService.parse(raw);
  const post = postJson(config, 'embeddings');
  return async ({ input, model, dimensions }, signal) => {
    if (model !== config.model || dimensions !== config.dimensions)
      throw new Error('BENCHMARK_EMBEDDING_CONFIG_MISMATCH');
    let inputTokens: number | null = 0;
    const vectors: number[][] = [];
    for (const batch of embeddingBatches(
      input,
      config.maxBatchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE,
    )) {
      signal.throwIfAborted();
      // bge-m3 has a fixed width. Validate rather than asking the server to resize.
      const { value, headers } = await post(
        { model, input: batch, encoding_format: 'float' },
        signal,
        {
          'x-embedding-revision': config.revision,
        },
      );
      const revision = headers.get('x-embedding-revision');
      if (revision !== null && revision !== config.revision)
        throw new Error('BENCHMARK_EMBEDDING_REVISION_MISMATCH');
      const reply = embeddingReceipt.safeParse(value);
      if (!reply.success || reply.data.data.length !== batch.length)
        throw new Error('BENCHMARK_EMBEDDING_RECEIPT_INVALID');
      const sorted = reply.data.data.sort((a, b) => a.index - b.index);
      if (sorted.some((row, i) => row.index !== i || row.embedding.length !== dimensions))
        throw new Error('BENCHMARK_EMBEDDING_RECEIPT_INVALID');
      vectors.push(...sorted.map(({ embedding }) => embedding));
      const used = reply.data.usage?.prompt_tokens;
      inputTokens = inputTokens === null || used === undefined ? null : inputTokens + used;
    }
    return {
      vectors,
      inputTokens,
      outputTokens: 0,
      costUsd: measuredCost(inputTokens, config.inputUsdPerMillion, 0, undefined),
    };
  };
}
