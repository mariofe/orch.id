import type { AgentMetrics } from '../src/dashboard/types.js';
import { number, shortDate } from './ui.js';

export function ContextLeft({ context }: { context: AgentMetrics['context'] }) {
  const { windowTokens, remainingTokens, measuredAt } = context;
  if (remainingTokens === null || windowTokens === null) {
    return (
      <span className="muted context-unavailable">
        {measuredAt === null ? 'Awaiting usage' : 'Window unavailable'}
      </span>
    );
  }
  return (
    <span className="context-left">
      <strong>≈{number.format(remainingTokens)}</strong>
      <meter
        aria-label="Estimated context remaining"
        min={0}
        max={windowTokens}
        value={remainingTokens}
        low={windowTokens * 0.15}
        optimum={windowTokens}
      />
      <small title={measuredAt ? `Recorded ${shortDate(measuredAt)}` : undefined}>
        of {number.format(windowTokens)} tokens
      </small>
    </span>
  );
}
