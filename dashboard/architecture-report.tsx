import { useState } from 'react';

import type { TaskDetail } from '../src/dashboard/types.js';
import { ReportText } from './readable-output.js';
import { Icon } from './ui.js';

export function ArchitectureReport({
  report,
  implement,
}: {
  report: NonNullable<TaskDetail['architecture']>;
  /** Starts a feature task with the suggested prompt (the person reviews it first). */
  implement?: (prompt: string) => void;
}) {
  const { proposal, critique, accepted, outcome } = report;
  return (
    <article className="card content-card architecture-report" aria-label="Architecture proposal">
      <h2>{proposal.title}</h2>
      <ReportText text={proposal.summary} />
      <h3>Context</h3>
      <ReportText text={proposal.context} />
      <h3>Decisions</h3>
      {proposal.decisions.map((decision) => (
        <section key={decision.id}>
          <h4>
            {decision.id} · {decision.title}
          </h4>
          <ReportText text={decision.decision} />
          <ReportText text={`**Rationale** ${decision.rationale}`} />
          {decision.alternatives.length > 0 && (
            <>
              <h5>Alternatives considered</h5>
              <ul>
                {decision.alternatives.map((alternative, index) => (
                  <li key={index}>{alternative}</li>
                ))}
              </ul>
            </>
          )}
        </section>
      ))}
      {proposal.components.length > 0 && (
        <>
          <h3>Components</h3>
          <ul>
            {proposal.components.map(({ name, responsibility, paths }, index) => (
              <li key={index}>
                <strong>{name}</strong> · {responsibility}
                {paths.length > 0 && (
                  <ul>
                    {paths.map((path, pathIndex) => (
                      <li key={pathIndex}>
                        <code>{path}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {proposal.risks.length > 0 && (
        <>
          <h3>Risks</h3>
          <ul>
            {proposal.risks.map(({ severity, description, mitigation }, index) => (
              <li key={index}>
                <strong>{severity}</strong> · {description}
                {mitigation && ` Mitigation: ${mitigation}`}
              </li>
            ))}
          </ul>
        </>
      )}
      <h3>Implementation steps</h3>
      <ol>
        {proposal.steps.map((step, index) => (
          <li key={index}>{step}</li>
        ))}
      </ol>
      {proposal.openQuestions.length > 0 && (
        <>
          <h3>Open questions</h3>
          <ul>
            {proposal.openQuestions.map((question, index) => (
              <li key={index}>{question}</li>
            ))}
          </ul>
        </>
      )}
      {critique && (
        <>
          <h3>Independent critique of this proposal</h3>
          <p className="preserve">
            {accepted !== null && <strong>{accepted ? 'Accepted. ' : 'Concerns remain. '}</strong>}
            {critique.summary}
          </p>
          {critique.concerns.length > 0 && (
            <ul>
              {critique.concerns.map(({ severity, topic, description, suggestion }, index) => (
                <li key={index}>
                  <strong>
                    {topic} ({severity})
                  </strong>{' '}
                  · {description}
                  {suggestion && ` Suggestion: ${suggestion}`}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {outcome && <FinalSolution outcome={outcome} implement={implement} />}
    </article>
  );
}

/** Last on the page: which solution is final, and a prompt to implement it. */
function FinalSolution({
  outcome,
  implement,
}: {
  outcome: NonNullable<NonNullable<TaskDetail['architecture']>['outcome']>;
  implement: ((prompt: string) => void) | undefined;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <section className="final-solution" aria-label="Final solution">
      <h3>Final solution</h3>
      <p className={`final-headline ${outcome.status}`}>
        <Icon name={outcome.status === 'accepted' ? 'check' : 'alert'} size={16} />
        <strong>{outcome.headline}</strong>
      </p>
      {outcome.requiredChanges.length > 0 && (
        <>
          <h4>Required changes</h4>
          <ul>
            {outcome.requiredChanges.map((change, index) => (
              <li key={index}>{change}</li>
            ))}
          </ul>
        </>
      )}
      {outcome.optionalChanges.length > 0 && (
        <>
          <h4>Worth considering</h4>
          <ul>
            {outcome.optionalChanges.map((change, index) => (
              <li key={index}>{change}</li>
            ))}
          </ul>
        </>
      )}
      {outcome.openQuestions.length > 0 && (
        <>
          <h4>Decide before implementing</h4>
          <ul>
            {outcome.openQuestions.map((question, index) => (
              <li key={index}>{question}</li>
            ))}
          </ul>
        </>
      )}
      <h4>Suggested prompt for the implementation</h4>
      <pre className="suggested-prompt">{outcome.implementationPrompt}</pre>
      <div className="final-actions">
        <button
          type="button"
          className="button"
          onClick={() => {
            void navigator.clipboard.writeText(outcome.implementationPrompt).then(
              () => {
                setCopied(true);
                setTimeout(() => {
                  setCopied(false);
                }, 1500);
              },
              () => {
                setCopied(false);
              },
            );
          }}
        >
          <Icon name="copy" size={14} /> {copied ? 'Copied' : 'Copy prompt'}
        </button>
        {implement && (
          <button
            type="button"
            className="button primary"
            onClick={() => {
              implement(outcome.implementationPrompt);
            }}
          >
            <Icon name="play" size={14} /> Start feature task with it
          </button>
        )}
      </div>
    </section>
  );
}
