import { architectOutcome } from './outcome.js';
import type { ArchitectResult, ArchitectureProposal } from './schemas.js';

/** The report people read, with background and handoff text available on demand. */
export function formatArchitectureMarkdown(result: ArchitectResult): string {
  const { proposal } = result;
  const lines = [
    `# ${proposal.title}`,
    '',
    proposal.summary,
    '',
    ...critiqueMarkdown(result),
    '',
    ...recommendations(proposal, false),
    '',
    ...nextSteps(proposal),
    '',
    ...disclosure('Background and details', background(proposal)),
    '',
    ...implementationMarkdown(result),
  ];
  return `${lines.join('\n')}\n`;
}

/** Keep decision IDs and supporting facts in the material sent to the critic. */
export function proposalMarkdown(p: ArchitectureProposal): string[] {
  return [
    `# ${p.title}`,
    '',
    p.summary,
    '',
    ...recommendations(p, true),
    '',
    ...nextSteps(p),
    '',
    ...background(p),
  ];
}

function recommendations(p: ArchitectureProposal, withIds: boolean): string[] {
  const lines = ['## Recommendations'];
  for (const decision of p.decisions) {
    const title = withIds ? `${decision.id}: ${decision.title}` : decision.title;
    const reasons = [decision.rationale];
    if (decision.alternatives.length > 0) {
      reasons.push('', '**Other options**', '', ...decision.alternatives.map((a) => `- ${a}`));
    }
    lines.push('', `### ${title}`, '', decision.decision, '');
    if (withIds) lines.push('**Why**', '', ...reasons);
    else lines.push(...disclosure('Why this choice', reasons));
  }
  return lines;
}

function nextSteps(p: ArchitectureProposal): string[] {
  return ['## Next steps', '', ...p.steps.map((s, i) => `${i + 1}. ${s}`)];
}

function background(p: ArchitectureProposal): string[] {
  const lines = ['### Context', '', p.context];
  if (p.components.length > 0) {
    lines.push('', '### Parts of the project', '');
    for (const c of p.components) {
      const paths = c.paths.length > 0 ? ` (${c.paths.map((x) => `\`${x}\``).join(', ')})` : '';
      lines.push(`- **${c.name}**${paths}: ${c.responsibility}`);
    }
  }
  if (p.risks.length > 0) {
    lines.push('', '### Risks', '');
    for (const r of p.risks) {
      lines.push(
        `- **${r.severity}**: ${r.description}${r.mitigation ? ` How to reduce it: ${r.mitigation}` : ''}`,
      );
    }
  }
  if (p.openQuestions.length > 0) {
    lines.push('', '### Questions to decide', '', ...p.openQuestions.map((q) => `- ${q}`));
  }
  return lines;
}

function critiqueMarkdown(result: ArchitectResult): string[] {
  const critique = result.critique;
  const status = result.accepted
    ? `accepted after ${result.revisions} revision(s)`
    : `changes needed after ${result.revisions} revision(s)`;
  const findings = [critique.summary];
  if (critique.concerns.length > 0) {
    findings.push('');
    for (const x of critique.concerns) {
      findings.push(
        `- **${x.topic} (${x.severity})**: ${x.description}${x.suggestion ? ` Suggested fix: ${x.suggestion}` : ''}`,
      );
    }
  }
  return ['## Review', '', `Status: ${status}`, '', ...disclosure('Review findings', findings)];
}

function implementationMarkdown(result: ArchitectResult): string[] {
  const { implementationPrompt } = architectOutcome(result);
  // A fence longer than any backtick run in the prompt.
  const longest = Math.max(2, ...(implementationPrompt.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  return disclosure('Implementation prompt', [`${fence}text`, implementationPrompt, fence]);
}

function disclosure(label: string, lines: string[]): string[] {
  return ['<details>', `<summary>${label}</summary>`, '', ...lines, '', '</details>'];
}
