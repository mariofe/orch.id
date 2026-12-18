import type { ArchitectResult, ArchitectureProposal, Critique } from './schemas.js';

/** Markdown rendering of an architecture proposal (and its latest critique). */
export function formatArchitectureMarkdown(result: ArchitectResult): string {
  const lines = [...proposalMarkdown(result.proposal), '', ...critiqueMarkdown(result)];
  return `${lines.join('\n')}\n`;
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
  const lines = ['## Independent critique', '', `Status: ${status}`, '', c.summary];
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
