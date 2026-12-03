import { SECTIONS, emptySnapshot, sourceKey } from '@/lib/learner-memory/contracts';
import {
  prepareClassroomMemory,
  applyClassroomMemory,
} from '@/lib/learner-memory/classroom-transition';
import type { ClassroomMemorySource } from '@/lib/learner-memory/profile-memory-snapshot';
import { eventSources } from '../engine';
import { eventSchema } from '../contracts';
import { fixtureMemory } from '../fixture';
import type { Builder } from './pipeline';

/** Direct Memory kernel adapter. Batch size and task visibility are controlled by the caller. */
export function createMemoryBuilder(caseId: string, fixture: boolean): Builder {
  let snapshot = emptySnapshot<ClassroomMemorySource>();
  const originals = new Map<string, ClassroomMemorySource>();
  return {
    async ingest({ history }, invoke) {
      const pending = history.flatMap((item) =>
        eventSources(
          eventSchema.parse({
            id: `history-${item.ordinal}`,
            learnerId: caseId,
            ordinal: item.ordinal,
            occurredAt: null,
            recordedTime: item.recordedTime ?? undefined,
            questionId: item.questionId,
            concepts: item.concepts,
            kind: 'quiz',
            origin: 'public',
            parts: [
              {
                question: `${item.type}: ${item.content}`,
                options: item.options.map(([key, value]) => `${key}: ${value}`),
                review: item.response === 1 ? 'correct' : 'incorrect',
                help: 'unknown',
              },
            ],
          }),
        ),
      );
      while (pending.length) {
        const keys = new Set(snapshot.pieces.flatMap((piece) => piece.supports.map(sourceKey)));
        const prior = [...originals.values()].filter((source) => keys.has(sourceKey(source)));
        const prepared = prepareClassroomMemory(snapshot, pending, prior);
        const result = applyClassroomMemory(
          prepared,
          await invoke({
            system: prepared.prompt.system,
            user: prepared.prompt.user,
            ...(fixture ? { fixtureReply: fixtureMemory(prepared) } : {}),
          }),
        );
        if (result.decisions.some((decision) => decision.action === 'defer'))
          throw new Error('MEMORY_DEFERRED');
        snapshot = result.snapshot;
        for (const source of prepared.batch) originals.set(sourceKey(source), source);
        pending.splice(0, prepared.batch.length);
      }
    },
    async finish() {
      const pieces = new Map(snapshot.pieces.map((piece) => [piece.id, piece]));
      return SECTIONS.flatMap((section) =>
        snapshot.sections[section].flatMap((id) => {
          const piece = pieces.get(id)!;
          return piece.restrictions.length
            ? []
            : [
                {
                  id,
                  text: [`[${section}] ${piece.text}`, ...piece.conditions].join('\n'),
                },
              ];
        }),
      );
    },
  };
}
