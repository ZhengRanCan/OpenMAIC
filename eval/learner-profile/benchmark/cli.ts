import { dirname, join } from 'node:path';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { digest } from '@/lib/learner-memory/contracts';
import { createOutput, output, readRecords, sourceFiles } from '../io';
import { parseDataset, prepareDataset, referenceCommit } from './data';
import {
  fixtureAdapters,
  fixtureProtocol,
  fixtureTransport,
  writeFixtures,
  writeMatrixFixtures,
} from './fixture';
import { matrixAdapters, semanticJudge } from './matrix';
import { frozenSchema, predict, runConfig } from './pipeline';
import type { CallRecord } from './pipeline';
import { freeze, score, summarizeCalls } from './scoring';
import type { EvaluationOptions } from './scoring';
import { DEFAULT_EMBEDDING_BATCH_SIZE, fixtureEmbeddingTransport } from './retrieval';
import { createChatTransport, createEmbeddingTransport, parseServiceConfig } from './transport';

function journal(path: string) {
  writeFileSync(path, '', { flag: 'wx' });
  return (row: unknown) => appendFileSync(path, JSON.stringify(row) + '\n');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (
    command === 'fixture' &&
    (args.length === 1 || (args.length === 2 && args[1] === '--matrix'))
  ) {
    const directory = createOutput(args[0], []);
    if (args[1] === '--matrix') writeMatrixFixtures(directory);
    else writeFixtures(directory);
  } else if (
    command === 'prepare' &&
    (args.length === 4 || (args.length === 6 && args[4] === '--synthetic'))
  ) {
    const [sequences, questions, gold, target, , length] = args;
    const data = await prepareDataset(
      { sequences, questions, gold },
      length === undefined ? 'longtutor-human-gold1000' : 'synthetic',
      Number(length),
    );
    const directory = createOutput(target, [sequences, questions, gold]);
    output(join(directory, 'public.json'), data.publicData);
    output(join(directory, 'evaluation.json'), data.evaluation);
    console.log(
      JSON.stringify({
        expected: data.publicData.manifest.length,
        associated: data.publicData.cases.length,
      }),
    );
  } else if (
    (command === 'predict-fixture' && args.length === 3) ||
    (command === 'predict' && args.length === 4)
  ) {
    const [publicPath, configPath, target, servicePath] = args;
    const fixture = command === 'predict-fixture';
    const data = parseDataset(readRecords(publicPath));
    let config = runConfig.parse(readRecords(configPath));
    let adapters;
    if (fixture) {
      if (data.source !== 'synthetic') throw new Error('FIXTURE_REQUIRES_SYNTHETIC_INPUT');
      if (config.adapterVersion !== 'synthetic-v1' || config.answerer !== 'fixed-receipt-no-model')
        throw new Error('FIXTURE_CONFIGURATION_MISMATCH');
      adapters = config.groups
        ? matrixAdapters(fixtureTransport, fixtureEmbeddingTransport, true)
        : fixtureAdapters;
    } else {
      const service = parseServiceConfig(readRecords(servicePath));
      if (!config.groups || !service.chat) throw new Error('MATRIX_CHAT_CONFIG_REQUIRED');
      if (config.answerer !== service.chat.model) throw new Error('ANSWERER_MODEL_MISMATCH');
      const needsRetrieval = config.groups.includes('b3') || config.groups.includes('e3:rag');
      if (
        needsRetrieval &&
        (!service.embedding ||
          service.embedding.model !== config.embedding?.model ||
          service.embedding.revision !== config.embedding.revision ||
          service.embedding.dimensions !== config.embedding.dimensions)
      )
        throw new Error('EMBEDDING_CONFIG_MISMATCH');
      if (needsRetrieval && config.embedding && service.embedding) {
        const providerBatchSize = service.embedding.maxBatchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE;
        config = {
          ...config,
          embedding: {
            ...config.embedding,
            maxBatchSize: Math.min(
              providerBatchSize,
              config.embedding.maxBatchSize ?? providerBatchSize,
            ),
          },
        };
      }
      adapters = matrixAdapters(
        createChatTransport(service.chat),
        service.embedding ? createEmbeddingTransport(service.embedding) : undefined,
      );
    }
    const directory = createOutput(target, [
      publicPath,
      configPath,
      ...(servicePath ? [servicePath] : []),
    ]);
    const callLog = journal(join(directory, 'calls.jsonl'));
    const calls: CallRecord[] = [];
    const folder = 'eval/learner-profile/benchmark';
    const code = {
      ...sourceFiles(),
      ...Object.fromEntries(
        readdirSync(folder)
          .filter((file) => file.endsWith('.ts'))
          .sort()
          .map((file) => {
            const path = `${folder}/${file}`;
            return [path, digest(readFileSync(path, 'utf8'))];
          }),
      ),
    };
    const run = await predict(
      data,
      config,
      adapters,
      {
        call(record) {
          callLog(record);
          calls.push(record);
        },
        trace: journal(join(directory, 'inputs-and-views.jsonl')),
        row: journal(join(directory, 'prediction-journal.jsonl')),
      },
      code,
    );
    const frozen = freeze({
      ...run,
      ...(config.groups ? { callLedgerDigest: digest(calls) } : {}),
    });
    output(join(directory, 'predictions.json'), frozen);
    output(join(directory, 'costs.json'), {
      predictionDigest: frozen.digest,
      byStage: summarizeCalls(calls),
    });
    console.log(
      JSON.stringify({ predictionDigest: frozen.digest, rows: frozen.value.rows.length }),
    );
  } else if (command === 'score' && args.length >= 4) {
    const [publicPath, evaluationPath, predictionsPath, target, ...flags] = args;
    let fixture = false;
    let services: string | undefined;
    let split: 'dev-3' | 'holdout' | 'all' | undefined;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--synthetic' && !fixture) fixture = true;
      else if (flags[i] === '--services' && !services && flags[i + 1]) services = flags[++i];
      else if (flags[i] === '--split' && !split) {
        const value = flags[++i];
        if (value !== 'dev-3' && value !== 'holdout' && value !== 'all')
          throw new Error('INVALID_SCORE_SPLIT');
        split = value;
      } else throw new Error('INVALID_SCORE_ARGUMENT');
    }
    if (fixture && services) throw new Error('INCOMPATIBLE_SCORING_MODES');
    const data = parseDataset(readRecords(publicPath));
    if (fixture && data.source !== 'synthetic') throw new Error('FIXTURE_REQUIRES_SYNTHETIC_INPUT');
    const predictions = readRecords(predictionsPath);
    const directory = createOutput(target, [
      publicPath,
      evaluationPath,
      predictionsPath,
      ...(services ? [services] : []),
    ]);
    let options: EvaluationOptions = { mode: 'pending' };
    if (fixture) {
      options = fixtureProtocol(journal(join(directory, 'judge-calls.jsonl')));
    } else if (services) {
      const service = parseServiceConfig(readRecords(services));
      if (!service.judge) throw new Error('JUDGE_CONFIG_REQUIRED');
      const { maxCalls, ...judgeService } = service.judge;
      if (!predictions || typeof predictions !== 'object' || !('value' in predictions))
        throw new Error('INVALID_FROZEN_PREDICTION');
      const { config } = frozenSchema.parse(predictions.value);
      options = {
        mode: 'explicit',
        protocol: {
          id: 'f118-dual',
          referenceCommit,
          denominator: 'expected',
          macroLabels: 'four-official',
          zeroDivision: 'zero',
          diagnosisAccuracy: 'semantic-fallback',
          judgeFailure: 'incorrect',
          judge: { model: service.judge.model, settings: { temperature: 0 } },
        },
        limits: {
          maxCalls: maxCalls ?? config.maxCalls,
          maxInputBytes: config.maxInputBytes,
          timeoutMs: config.timeoutMs,
        },
        transport: createChatTransport(judgeService),
        judge: semanticJudge,
        saveCall: journal(join(directory, 'judge-calls.jsonl')),
      };
    }
    const callPath = join(dirname(predictionsPath), 'calls.jsonl');
    const predictionCalls: CallRecord[] | undefined = existsSync(callPath)
      ? readFileSync(callPath, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : undefined;
    const report = await score(
      data,
      readRecords(evaluationPath),
      predictions,
      options,
      predictionCalls,
      split,
    );
    output(join(directory, 'report.json'), report);
    console.log(JSON.stringify({ protocol: report.protocol.id, conditions: report.groups.length }));
  } else {
    throw new Error(
      'USAGE: fixture OUT [--matrix] | prepare SEQUENCES QUESTIONS GOLD OUT [--synthetic HISTORY_SIZE] | predict-fixture PUBLIC CONFIG OUT | predict PUBLIC CONFIG OUT SERVICES | score PUBLIC EVALUATION PREDICTIONS OUT [--split dev-3|holdout|all] [--synthetic|--services SERVICES]',
    );
  }
}

main().catch((error: unknown) => {
  // Schema errors and OS exceptions may contain input values and local paths.
  const message = error instanceof Error ? error.message : '';
  console.error(
    /^[A-Z_]+$/.test(message) || message.startsWith('USAGE:')
      ? message
      : 'BENCHMARK_COMMAND_FAILED',
  );
  process.exitCode = 1;
});
