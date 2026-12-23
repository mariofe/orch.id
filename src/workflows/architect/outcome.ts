import type { ArchitectResult } from './schemas.js';

/**
 * What an architect run ended with, and a prompt to implement it. Built from the
 * validated proposal and critique, never by another agent call. The proposal is the
 * final one (after any revisions); blocker/major concerns of the last critique that
 * no revision addressed become required changes.
 */
export interface ArchitectOutcome {
  status: 'accepted' | 'accepted-with-changes';
  /** One sentence saying which solution is final. */
  headline: string;
  title: string;
  summary: string;
  decisions: string[];
  steps: string[];
  /** Blocker/major concerns still open: apply them when implementing. */
  requiredChanges: string[];
  /** Minor concerns: worth considering. */
  optionalChanges: string[];
  openQuestions: string[];
  /** Ready to paste into a feature task. */
  implementationPrompt: string;
}

export function architectOutcome(result: ArchitectResult): ArchitectOutcome {
  const { proposal, critique, accepted, revisions } = result;
  const concern = (c: ArchitectResult['critique']['concerns'][number]) =>
    `${c.topic}: ${c.suggestion || c.description}`;
  const requiredChanges = accepted
    ? []
    : critique.concerns.filter((c) => c.severity !== 'minor').map(concern);
  const optionalChanges = critique.concerns.filter((c) => c.severity === 'minor').map(concern);
  const version =
    revisions === 0 ? 'the first proposal' : `the proposal as revised ${times(revisions)}`;
  const headline = accepted
    ? `Final solution: "${proposal.title}", ${version}. The critic accepted it, so implement it as written.`
    : `Final solution: "${proposal.title}", ${version}, with the ${String(requiredChanges.length)} required change${requiredChanges.length === 1 ? '' : 's'} below. The critic's concerns were not worked into the proposal, so apply them while implementing.`;
  const decisions = proposal.decisions.map((d) => `${d.title}: ${d.decision}`);
  return {
    status: accepted ? 'accepted' : 'accepted-with-changes',
    headline,
    title: proposal.title,
    summary: proposal.summary,
    decisions,
    steps: proposal.steps,
    requiredChanges,
    optionalChanges,
    openQuestions: proposal.openQuestions,
    implementationPrompt: implementationPrompt(result, requiredChanges),
  };
}

function implementationPrompt(result: ArchitectResult, requiredChanges: string[]): string {
  const { proposal } = result;
  const list = (items: readonly string[], numbered = false) =>
    items.map((item, i) => `${numbered ? `${String(i + 1)}.` : '-'} ${oneLine(item)}`);
  const paths = [...new Set(proposal.components.flatMap((c) => c.paths))].slice(0, 20);
  const risks = proposal.risks.filter((r) => r.severity !== 'low');
  const sections = [
    `Implement "${oneLine(proposal.title)}".`,
    '',
    `Goal: ${oneLine(proposal.summary)}`,
    '',
    'Follow these design decisions:',
    ...list(proposal.decisions.map((d) => `${d.title}: ${d.decision}`)),
    '',
    'Steps:',
    ...list(proposal.steps, true),
  ];
  if (requiredChanges.length > 0)
    sections.push('', 'Also address these review concerns:', ...list(requiredChanges));
  if (risks.length > 0)
    sections.push(
      '',
      'Watch for:',
      ...list(
        risks.map((r) => (r.mitigation ? `${r.description} (${r.mitigation})` : r.description)),
      ),
    );
  if (paths.length > 0) sections.push('', `Likely files: ${paths.join(', ')}`);
  if (proposal.openQuestions.length > 0)
    sections.push(
      '',
      'Open questions (decide these, or tell me if they block you):',
      ...list(proposal.openQuestions),
    );
  sections.push('', 'Keep the change focused, and add or update tests for the new behaviour.');
  return sections.join('\n');
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function times(count: number): string {
  return count === 1 ? 'once' : `${String(count)} times`;
}
