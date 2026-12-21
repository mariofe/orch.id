import type { MemoryOperationInput } from '../../memory/updates.js';
import type { FeatureResult } from './schemas.js';

/**
 * Memory operations that record a completed feature task: a short summary,
 * the changed files and the commit. No diff, no code, no agent conversation.
 * Propose them with `ProjectMemoryManager.propose` and apply after review.
 */
export function featureTaskRecordOperations(
  result: FeatureResult,
  options: { title: string; completedAt?: Date },
): MemoryOperationInput[] {
  const criteria = result.plan?.acceptanceCriteria
    .map((c) => `${c.id} ${c.description}`)
    .join('; ');
  const summary = [
    result.plan?.summary ?? result.review.summary,
    ...(criteria === undefined ? [] : [`Acceptance criteria: ${criteria}.`]),
    result.corrections > 0
      ? 'Validation passed after one correction of the review findings.'
      : 'Validation passed; review approved.',
  ]
    .join(' ')
    .slice(0, 2000);
  return [
    {
      op: 'record-task',
      task: {
        taskId: result.taskId,
        title: options.title.slice(0, 200),
        outcome: 'completed',
        summary,
        files: result.changes.files.map((f) => f.path).slice(0, 200),
        branch: result.branch,
        baseCommit: result.baseCommit,
        commit: result.headCommit,
        completedAt: (options.completedAt ?? new Date()).toISOString(),
      },
    },
  ];
}
