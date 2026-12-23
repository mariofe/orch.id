import { architectOutcome } from './outcome.js';
import type { ArchitectResult, ArchitectureProposal, Critique } from './schemas.js';

/**
 * Markdown rendering of an architecture proposal, its latest critique, and, last,
 * the final solution and a prompt to implement it.
 */
export function formatArchitectureMarkdown(result: ArchitectResult): string {
  const lines = [
    ...proposalMarkdown(result.proposal),
    '',
    ...critiqueMarkdown(result),
    '',
    ...outcomeMarkdown(result),
  ];
  return `${lines.join('\n')}\n`;
}

function outcomeMarkdown(result: ArchitectResult): string[] {
  const outcome = architectOutcome(result);
  const lines = ['## Final solution', '', `**${outcome.headline}**`];
  if (outcome.requiredChanges.length > 0)
    lines.push('', '**Required changes:**', ...outcome.requiredChanges.map((c) => `- ${c}`));
  if (outcome.optionalChanges.length > 0)
    lines.push('', '**Worth considering:**', ...outcome.optionalChanges.map((c) => `- ${c}`));
  if (outcome.openQuestions.length > 0)
    lines.push(
      '',
      '**Decide before implementing:**',
      ...outcome.openQuestions.map((q) => `- ${q}`),
    );
  // A fence longer than any backtick run in the prompt.
  const longest = Math.max(
    2,
    ...(outcome.implementationPrompt.match(/`+/g) ?? []).map((m) => m.length),
  );
  const fence = '`'.repeat(longest + 1);
  lines.push(
    '',
    '## Suggested prompt for the implementation',
    '',
    'Use it for a feature task, for example `harness feature "<prompt>"` or New task in the dashboard.',
    '',
    `${fence}text`,
    outcome.implementationPrompt,
    fence,
  );
  return lines;
}

export function proposalMarkdown(p: ArchitectureProposal): string[] {
  const lines = [
    `# ${p.title}`,
    '',
    p.summary,
    '',
    '## Context',
    '',
    p.context,
    '',
    '## Decisions',
  ];
  for (const d of p.decisions) {
    lines.push('', `### ${d.id}: ${d.title}`, '', d.decision, '', `**Rationale:** ${d.rationale}`);
    if (d.alternatives.length > 0) {
      lines.push('', '**Alternatives considered:**', ...d.alternatives.map((a) => `- ${a}`));
    }
  }
  if (p.components.length > 0) {
    lines.push('', '## Components', '');
    for (const c of p.components) {
      const paths = c.paths.length > 0 ? ` (${c.paths.map((x) => `\`${x}\``).join(', ')})` : '';
      lines.push(`- **${c.name}**${paths}: ${c.responsibility}`);
    }
  }
  if (p.risks.length > 0) {
    lines.push('', '## Risks', '');
    for (const r of p.risks) {
      lines.push(
        `- **${r.severity}**: ${r.description}${r.mitigation ? ` Mitigation: ${r.mitigation}` : ''}`,
      );
    }
  }
  lines.push('', '## Implementation steps', '', ...p.steps.map((s, i) => `${String(i + 1)}. ${s}`));
  if (p.openQuestions.length > 0) {
    lines.push('', '## Open questions', '', ...p.openQuestions.map((q) => `- ${q}`));
  }
  return lines;
}

function critiqueMarkdown(result: ArchitectResult): string[] {
  const c: Critique = result.critique;
  const status = result.accepted
    ? `accepted after ${String(result.revisions)} revision(s)`
    : `not accepted: blocker/major concerns remain after ${String(result.revisions)} revision(s)`;
  const lines = [
    '## Independent critique of this proposal',
    '',
    `Status: ${status}`,
    '',
    c.summary,
  ];
  if (c.concerns.length > 0) {
    lines.push('');
    for (const x of c.concerns) {
      lines.push(
        `- **${x.severity}** ${x.topic}: ${x.description}${x.suggestion ? ` Suggestion: ${x.suggestion}` : ''}`,
      );
    }
  }
  return lines;
}
