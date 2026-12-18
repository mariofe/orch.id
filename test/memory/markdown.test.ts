import { describe, expect, it } from 'vitest';

import {
  MEMORY_DOCUMENT_NOTICE,
  parseDocument,
  renderDocument,
} from '../../src/memory/markdown.js';
import { emptyMemory, type MemoryEntry, type MemorySection } from '../../src/memory/model.js';

const entries = (patch: Partial<Record<MemorySection, MemoryEntry[]>>) => ({
  ...emptyMemory().entries,
  ...patch,
});

describe('memory documents', () => {
  it('round-trips entries with their metadata', () => {
    const doc = renderDocument(
      'project',
      entries({
        purpose: [
          {
            id: 'purpose-1',
            text: 'Drives coding agents as subprocesses.',
            paths: ['README.md'],
            verifiedAt: 'abc1234',
            recordedAt: '2026-12-18T00:00:00.000Z',
          },
        ],
        stack: [
          { id: 'stack-1', text: 'TypeScript on Node 22', paths: [] },
          // A reason containing "-->" must not end the marker comment.
          {
            id: 'stack-2',
            text: 'Vitest',
            paths: ['package.json'],
            stale: {
              reason: 'package.json changed --> check',
              detectedAt: '2026-12-18T00:00:00.000Z',
            },
          },
        ],
      }),
    );
    expect(doc).toContain(MEMORY_DOCUMENT_NOTICE);
    expect(doc).toContain('## Known limitations\n\n_None recorded._');
    expect(doc).not.toContain('check -->');
    const parsed = parseDocument('project', doc);
    expect(parsed.issues).toEqual([]);
    expect(parsed.entries.purpose).toEqual([
      {
        id: 'purpose-1',
        text: 'Drives coding agents as subprocesses.',
        paths: ['README.md'],
        verifiedAt: 'abc1234',
        recordedAt: '2026-12-18T00:00:00.000Z',
      },
    ]);
    expect(parsed.entries.stack?.[1]?.stale?.reason).toBe('package.json changed --> check');
    expect(renderDocument('project', entries(parsed.entries), parsed.extra)).toBe(doc);
  });

  it('reads hand-written Markdown: bullets, paragraphs, continuations, and keeps unknown sections', () => {
    const text = [
      '# Project',
      '',
      '## Purpose',
      '',
      'A tool that',
      'automates reviews.',
      '',
      '## Technology stack',
      '',
      '- Node 22',
      '- PostgreSQL 16, accessed',
      '  through the db package',
      '* Redis',
      '',
      '```ts',
      'const secret = 1;',
      '```',
      '',
      '## Team notes',
      '',
      'Ask Sam before touching billing.',
      '',
      '```sh',
      '## not a heading inside a fence',
      '```',
    ].join('\n');
    const parsed = parseDocument('project', text);
    expect(parsed.entries.purpose?.map((e) => e.text)).toEqual(['A tool that automates reviews.']);
    expect(parsed.entries.stack?.map((e) => e.text)).toEqual([
      'Node 22',
      'PostgreSQL 16, accessed through the db package',
      'Redis',
    ]);
    expect(parsed.entries.stack?.every((e) => /^stack-h[0-9a-f]{8}$/.test(e.id))).toBe(true);
    // Stable ids for hand-written entries.
    expect(parseDocument('project', text).entries.stack?.map((e) => e.id)).toEqual(
      parsed.entries.stack?.map((e) => e.id),
    );
    expect(parsed.issues).toEqual(['A code block under "Technology stack" was ignored']);
    expect(parsed.extra).toEqual([
      {
        heading: 'Team notes',
        body: '\nAsk Sam before touching billing.\n\n```sh\n## not a heading inside a fence\n```',
      },
    ]);
    expect(renderDocument('project', entries(parsed.entries), parsed.extra)).toContain(
      '## Team notes\n\nAsk Sam before touching billing.',
    );
  });

  it('keeps the text of entries with broken markers and reports them', () => {
    const parsed = parseDocument(
      'conventions',
      '## Coding conventions\n\n- Use named exports <!-- mem {"id": -->\n- Prefer x <!-- mem {"id":"BAD ID"} -->\n',
    );
    expect(parsed.entries.conventions?.map((e) => e.text)).toEqual([
      'Use named exports',
      'Prefer x',
    ]);
    expect(parsed.issues).toHaveLength(2);
  });
});
