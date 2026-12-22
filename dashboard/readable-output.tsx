import Markdown from 'react-markdown';

import { pretty } from './ui.js';

export function ReportText({ text }: { text: string }) {
  return (
    <div className="report-text">
      <Markdown skipHtml disallowedElements={['img']} unwrapDisallowed>
        {text}
      </Markdown>
    </div>
  );
}

function OutputValue({ value, field }: { value: unknown; field?: string }) {
  if (typeof value === 'string') {
    if (!value.trim()) return <span className="muted">No output</span>;
    if (field === 'output' || field === 'diff') return <pre tabIndex={0}>{value}</pre>;
    return <ReportText text={value} />;
  }
  if (typeof value === 'number') return <span>{value}</span>;
  if (typeof value === 'boolean') return <span>{value ? 'Yes' : 'No'}</span>;
  if (Array.isArray(value))
    return value.length > 0 ? (
      <ul className="output-list">
        {value.map((item: unknown, index) => (
          <li key={index}>
            <OutputValue value={item} />
          </li>
        ))}
      </ul>
    ) : (
      <span className="muted">None</span>
    );
  if (typeof value !== 'object' || value === null) return <span className="muted">—</span>;
  const entries: [string, unknown][] = Object.entries(value);
  return entries.length > 0 ? (
    <dl className="output-fields">
      {entries.map(([key, item]) => (
        <div key={key}>
          <dt>{key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]/g, ' ')}</dt>
          <dd>
            <OutputValue value={item} field={key} />
          </dd>
        </div>
      ))}
    </dl>
  ) : (
    <span className="muted">None</span>
  );
}

export function ReadableOutput({ value }: { value: unknown }) {
  return (
    <>
      <OutputValue value={value} />
      {typeof value === 'object' && value !== null && (
        <details className="record raw-output">
          <summary>Raw JSON</summary>
          <pre tabIndex={0}>{pretty(value)}</pre>
        </details>
      )}
    </>
  );
}
