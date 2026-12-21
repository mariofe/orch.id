import type { TaskDetail } from '../src/dashboard/types.js';

export function ArchitectureReport({
  report,
}: {
  report: NonNullable<TaskDetail['architecture']>;
}) {
  const { proposal, critique, accepted } = report;
  return (
    <article className="card content-card architecture-report" aria-label="Architecture proposal">
      <h2>{proposal.title}</h2>
      <p className="preserve">{proposal.summary}</p>
      <h3>Context</h3>
      <p className="preserve">{proposal.context}</p>
      <h3>Decisions</h3>
      {proposal.decisions.map((decision) => (
        <section key={decision.id}>
          <h4>
            {decision.id} · {decision.title}
          </h4>
          <p className="preserve">{decision.decision}</p>
          <p className="preserve">
            <strong>Rationale</strong> {decision.rationale}
          </p>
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
          <h3>Latest critique</h3>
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
    </article>
  );
}
