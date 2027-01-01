import { useState } from 'react';

import type { TaskDetail } from '../src/dashboard/types.js';
import { ReportText } from './readable-output.js';
import { Icon } from './ui.js';

export function ArchitectureReport({
  report,
  implement,
}: {
  report: NonNullable<TaskDetail['architecture']>;
  /** Opens the feature task form with the reviewed prompt. */
  implement?: (prompt: string) => void;
}) {
  const { proposal, critique, accepted, outcome } = report;
  return (
    <article className="card content-card architecture-report" aria-label="Architecture proposal">
      <h2>{proposal.title}</h2>
      <ReportExcerpt text={proposal.summary} limit={460} label="Read the full summary" />
      {critique && <ReviewNotes critique={critique} accepted={accepted} />}
      <h3>Recommendations</h3>
      <ul className="plain-list architecture-decisions">
        {proposal.decisions.map((decision) => (
          <li key={decision.id}>
            <h4>{decision.title}</h4>
            <ReportExcerpt
              text={decision.decision}
              limit={220}
              label="Read the full recommendation"
            />
            <details className="record">
              <summary>Why this choice</summary>
              <ReportText text={decision.rationale} />
              {decision.alternatives.length > 0 && (
                <>
                  <h5>Other options</h5>
                  <ul>
                    {decision.alternatives.map((alternative, index) => (
                      <li key={index}>{alternative}</li>
                    ))}
                  </ul>
                </>
              )}
            </details>
          </li>
        ))}
      </ul>
      <h3>Next steps</h3>
      <ol>
        {proposal.steps.slice(0, 4).map((step, index) => (
          <li key={index}>{step}</li>
        ))}
      </ol>
      {proposal.steps.length > 4 && (
        <details className="record">
          <summary>More steps ({proposal.steps.length - 4})</summary>
          <ol start={5}>
            {proposal.steps.slice(4).map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </details>
      )}
      {proposal.openQuestions.length > 0 && (
        <details className="record">
          <summary>Questions to decide ({proposal.openQuestions.length})</summary>
          <ul>
            {proposal.openQuestions.map((question, index) => (
              <li key={index}>{question}</li>
            ))}
          </ul>
        </details>
      )}
      <details className="record">
        <summary>Background and details</summary>
        <ReportText text={proposal.context} />
        {proposal.components.length > 0 && (
          <>
            <h4>Parts of the project</h4>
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
            <h4>Risks</h4>
            <ul>
              {proposal.risks.map(({ severity, description, mitigation }, index) => (
                <li key={index}>
                  <strong>{severity}</strong> · {description}
                  {mitigation && ` How to reduce it: ${mitigation}`}
                </li>
              ))}
            </ul>
          </>
        )}
      </details>
      {outcome && (
        <ImplementationHandoff
          key={outcome.implementationPrompt}
          prompt={outcome.implementationPrompt}
          implement={implement}
        />
      )}
    </article>
  );
}

function ReportExcerpt({ text, limit, label }: { text: string; limit: number; label: string }) {
  if (text.length <= limit) return <ReportText text={text} />;
  const window = text.slice(0, limit + 1);
  const boundary = window.search(/\s+\S*$/u);
  const excerpt = window.slice(0, boundary > 0 ? boundary : limit).trimEnd();
  return (
    <>
      <ReportText text={`${excerpt}…`} />
      <details className="record">
        <summary>{label}</summary>
        <ReportText text={text} />
      </details>
    </>
  );
}

function ReviewNotes({
  critique,
  accepted,
}: {
  critique: NonNullable<NonNullable<TaskDetail['architecture']>['critique']>;
  accepted: boolean | null;
}) {
  const required = critique.concerns.filter(({ severity }) => severity !== 'minor').length;
  return (
    <section className="architecture-review" aria-label="Review">
      {accepted !== null && (
        <p className={`final-headline ${accepted ? 'accepted' : 'accepted-with-changes'}`}>
          <Icon name={accepted ? 'check' : 'alert'} size={16} />
          <strong>
            {accepted
              ? 'Proposal accepted'
              : `${required} ${required === 1 ? 'change' : 'changes'} needed`}
          </strong>
        </p>
      )}
      <details className="record">
        <summary>Review findings ({critique.concerns.length})</summary>
        <ReportText text={critique.summary} />
        {critique.concerns.length > 0 && (
          <ul>
            {critique.concerns.map(({ severity, topic, description, suggestion }, index) => (
              <li key={index}>
                <strong>
                  {topic} ({severity})
                </strong>
                <ReportText text={description} />
                {suggestion && <ReportText text={`**Suggested fix** ${suggestion}`} />}
              </li>
            ))}
          </ul>
        )}
      </details>
    </section>
  );
}

function ImplementationHandoff({
  prompt,
  implement,
}: {
  prompt: string;
  implement: ((prompt: string) => void) | undefined;
}) {
  const [draft, setDraft] = useState(prompt);
  const [copied, setCopied] = useState(false);
  return (
    <section className="final-solution" aria-label="Implementation">
      <details className="record">
        <summary>Edit implementation prompt</summary>
        <textarea
          className="suggested-prompt"
          aria-label="Implementation prompt"
          rows={12}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setCopied(false);
          }}
        />
      </details>
      <div className="final-actions">
        <button
          type="button"
          className="button"
          onClick={() => {
            void navigator.clipboard.writeText(draft).then(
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
            disabled={!draft.trim()}
            onClick={() => {
              implement(draft);
            }}
          >
            Review feature task <Icon name="chevron" size={14} />
          </button>
        )}
      </div>
    </section>
  );
}
