import { join } from 'node:path';
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { digest } from '@/lib/learner-memory/contracts';
import { createOutput, output, readRecords, sourceFiles } from '../io';
import { parseDataset, prepareDataset } from './data';
import { fixtureAdapters, fixtureProtocol, writeFixtures } from './fixture';
import { predict, runConfig } from './pipeline';
import type { CallRecord } from './pipeline';
import { freeze, score, summarizeCalls } from './scoring';

function journal(path: string) {
  writeFileSync(path, '', { flag: 'wx' });
  return (row: unknown) => appendFileSync(path, JSON.stringify(row) + '\n');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'fixture' && args.length === 1) {
    writeFixtures(createOutput(args[0], []));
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
  } else if (command === 'predict-fixture' && args.length === 3) {
    const [publicPath, configPath, target] = args;
    const data = parseDataset(readRecords(publicPath));
    if (data.source !== 'synthetic') throw new Error('FIXTURE_REQUIRES_SYNTHETIC_INPUT');
    const config = runConfig.parse(readRecords(configPath));
    if (config.adapterVersion !== 'synthetic-v1' || config.answerer !== 'fixed-receipt-no-model')
      throw new Error('FIXTURE_CONFIGURATION_MISMATCH');
    const directory = createOutput(target, [publicPath, configPath]);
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
    const frozen = freeze(
      await predict(
        data,
        config,
        fixtureAdapters,
        {
          call(record) {
            callLog(record);
            calls.push(record);
          },
          trace: journal(join(directory, 'inputs-and-views.jsonl')),
          row: journal(join(directory, 'prediction-journal.jsonl')),
        },
        code,
      ),
    );
    output(join(directory, 'predictions.json'), frozen);
    output(join(directory, 'costs.json'), {
      predictionDigest: frozen.digest,
      byStage: summarizeCalls(calls),
    });
    console.log(
      JSON.stringify({ predictionDigest: frozen.digest, rows: frozen.value.rows.length }),
    );
  } else if (
    command === 'score' &&
    (args.length === 4 || (args.length === 5 && args[4] === '--synthetic'))
  ) {
    const [publicPath, evaluationPath, predictionsPath, target, fixture] = args;
    const data = parseDataset(readRecords(publicPath));
    if (fixture && data.source !== 'synthetic') throw new Error('FIXTURE_REQUIRES_SYNTHETIC_INPUT');
    const directory = createOutput(target, [publicPath, evaluationPath, predictionsPath]);
    const report = await score(
      data,
      readRecords(evaluationPath),
      readRecords(predictionsPath),
      fixture
        ? fixtureProtocol(journal(join(directory, 'judge-calls.jsonl')))
        : { mode: 'pending' },
    );
    output(join(directory, 'report.json'), report);
    console.log(JSON.stringify({ protocol: report.protocol.id, conditions: report.groups.length }));
  } else {
    throw new Error(
      'USAGE: fixture OUT | prepare SEQUENCES QUESTIONS GOLD OUT [--synthetic HISTORY_SIZE] | predict-fixture PUBLIC CONFIG OUT | score PUBLIC EVALUATION PREDICTIONS OUT [--synthetic]',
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
