import type { EffortGuide } from '../src/dashboard/types.js';

type Effort = EffortGuide['levels'][number]['value'];

/** Levels every listed provider accepts: what's safe to offer when the agent isn't fixed yet. */
export function commonEfforts(lists: readonly (readonly Effort[])[]): Effort[] {
  const [first, ...rest] = lists;
  return (first ?? []).filter((effort) => rest.every((list) => list.includes(effort)));
}

/**
 * A reasoning effort dropdown: the default, then the levels the agent (or model)
 * accepts, with what the chosen level is good for and the phase's suggestion.
 */
export function EffortChoice({
  guide,
  efforts,
  value,
  onChange,
  recommended,
  reason,
  defaultLabel,
  label,
}: {
  guide: EffortGuide;
  /** Levels to offer, lowest first. */
  efforts: readonly Effort[];
  /** '' is the default. */
  value: string;
  onChange: (value: string) => void;
  recommended?: Effort | undefined;
  /** Why `recommended` suits this phase. */
  reason?: string | undefined;
  /** What the default means here, e.g. "Inherit" or "Model default (low)". */
  defaultLabel: string;
  label: string;
}) {
  const levels = guide.levels.filter((level) => efforts.includes(level.value));
  const chosen = guide.levels.find((level) => level.value === value);
  const suggestion = levels.find((level) => level.value === recommended);
  if (levels.length === 0) {
    return <small className="effort-hint">This agent has no reasoning setting.</small>;
  }
  return (
    <div className="effort-choice">
      <select
        aria-label={label}
        value={levels.some((level) => level.value === value) ? value : ''}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      >
        <option value="">{defaultLabel}</option>
        {levels.map((level) => (
          <option key={level.value} value={level.value}>
            {level.label}
            {level.value === recommended ? ' (recommended)' : ''}
          </option>
        ))}
      </select>
      <small className="effort-hint">
        {chosen
          ? chosen.hint
          : 'Higher effort thinks longer: better on hard problems, slower and more tokens.'}
        {suggestion && value !== suggestion.value && (
          <>
            {' '}
            <span className="effort-recommendation">
              Suggested: {suggestion.label}.{reason ? ` ${reason}` : ''}
            </span>
          </>
        )}
      </small>
    </div>
  );
}

/** All levels with their hints, for a short explanation next to the dropdowns. */
export function EffortLegend({
  guide,
  efforts,
  open = false,
}: {
  guide: EffortGuide;
  efforts: readonly Effort[];
  /** Shown as a plain list instead of a collapsed explanation. */
  open?: boolean;
}) {
  const body = (
    <>
      <dl>
        {guide.levels
          .filter((level) => efforts.includes(level.value))
          .map((level) => (
            <div key={level.value}>
              <dt>{level.label}</dt>
              <dd>{level.hint}</dd>
            </div>
          ))}
      </dl>
      <p className="muted">
        Suggested per phase:{' '}
        {Object.entries(guide.recommended)
          .map(
            ([role, effort]) =>
              `${role} ${guide.levels.find((l) => l.value === effort)?.label ?? effort}`,
          )
          .join(', ')}
        ; quick edits {guide.levels.find((l) => l.value === guide.quickEdit)?.label}. Start lower
        and raise it when a result falls short.
      </p>
    </>
  );
  if (open) return <div className="effort-legend open">{body}</div>;
  return (
    <details className="effort-legend">
      <summary>Which reasoning effort should I pick?</summary>
      {body}
    </details>
  );
}
