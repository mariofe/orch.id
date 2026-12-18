import { createHash } from 'node:crypto';

import {
  DOCUMENT_TITLES,
  MEMORY_SECTIONS,
  MemoryEntrySchema,
  SECTION_DOCUMENT,
  SECTION_ID_PREFIX,
  SECTION_TITLES,
  type ExtraSection,
  type MemoryDocumentName,
  type MemoryEntry,
  type MemorySection,
} from './model.js';

/**
 * Memory documents are plain Markdown, readable and editable by people:
 *
 *     ## Technology stack
 *
 *     - TypeScript on Node 22 <!-- mem {"id":"stack-1","paths":["package.json"],...} -->
 *
 * The trailing `mem` comment carries the entry's id and metadata. Bullets
 * without one (hand-written) get a content-derived id. Sections the harness
 * does not manage are kept verbatim.
 */
export const MEMORY_DOCUMENT_NOTICE =
  '<!-- Project memory for coding agents, maintained with codexclaude-harness. Change it through reviewed memory updates; hand edits are fine but must be approved again before agents treat them as reviewed. Keep the trailing "mem" markers. AGENTS.md and CLAUDE.md take precedence over this file; do not repeat them here. -->';

const MARKER = /\s*<!--\s*mem\b(.*?)-->\s*$/;
const EMPTY = '_None recorded._';

export function sectionsOf(document: MemoryDocumentName): MemorySection[] {
  return MEMORY_SECTIONS.filter((s) => SECTION_DOCUMENT[s] === document);
}

export function renderDocument(
  document: MemoryDocumentName,
  entries: Readonly<Record<MemorySection, readonly MemoryEntry[]>>,
  extra: readonly ExtraSection[] = [],
): string {
  const parts = [`# ${DOCUMENT_TITLES[document]}`, MEMORY_DOCUMENT_NOTICE];
  for (const section of sectionsOf(document)) {
    const list = entries[section];
    parts.push(
      `## ${SECTION_TITLES[section]}`,
      list.length === 0 ? EMPTY : list.map((e) => renderEntry(e)).join('\n'),
    );
  }
  for (const section of extra) {
    parts.push(
      section.body.trim() === ''
        ? `## ${section.heading}`
        : `## ${section.heading}\n\n${section.body.trim()}`,
    );
  }
  return `${parts.join('\n\n')}\n`;
}

function renderEntry(entry: MemoryEntry): string {
  const meta: Marker = {
    id: entry.id,
    ...(entry.paths.length > 0 && { paths: entry.paths }),
    ...(entry.verifiedAt !== undefined && { verified: entry.verifiedAt }),
    ...(entry.recordedAt !== undefined && { recorded: entry.recordedAt }),
    ...(entry.stale !== undefined && { stale: entry.stale }),
  };
  // `>` is escaped so the JSON can never close the HTML comment.
  const json = JSON.stringify(meta).replace(/>/g, '\\u003e');
  return `- ${oneLine(entry.text)} <!-- mem ${json} -->`;
}

/** The JSON in a `mem` marker. Read values are unknown until validated. */
interface Marker {
  readonly id?: unknown;
  readonly paths?: unknown;
  readonly verified?: unknown;
  readonly recorded?: unknown;
  readonly stale?: unknown;
}

export interface ParsedDocument {
  readonly entries: Partial<Record<MemorySection, MemoryEntry[]>>;
  readonly extra: ExtraSection[];
  /** Problems that did not stop parsing (bad markers, oversized entries). */
  readonly issues: string[];
}

export function parseDocument(document: MemoryDocumentName, text: string): ParsedDocument {
  const byTitle = new Map(sectionsOf(document).map((s) => [SECTION_TITLES[s].toLowerCase(), s]));
  const entries: Partial<Record<MemorySection, MemoryEntry[]>> = {};
  const extra: ExtraSection[] = [];
  const issues: string[] = [];
  const usedIds = new Set<string>();

  let section: MemorySection | undefined;
  let extraHeading: string | undefined;
  let extraBody: string[] = [];
  let pending: string[] | undefined; // the raw lines of the current bullet/paragraph
  let inFence = false;

  const flushItem = () => {
    if (pending && section) {
      const entry = toEntry(section, pending.join(' '), usedIds, issues);
      if (entry) (entries[section] ??= []).push(entry);
    }
    pending = undefined;
  };
  const flushExtra = () => {
    if (extraHeading !== undefined)
      extra.push({ heading: extraHeading, body: extraBody.join('\n') });
    extraHeading = undefined;
    extraBody = [];
  };

  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = inFence ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading?.[1] !== undefined) {
      flushItem();
      flushExtra();
      const known = byTitle.get(heading[1].toLowerCase());
      section = known;
      if (!known) extraHeading = heading[1];
      continue;
    }
    if (extraHeading !== undefined) {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      extraBody.push(line);
      continue;
    }
    if (!section) continue; // title, notice, anything before the first section
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      // Code does not belong in memory: skip fenced blocks in managed sections.
      flushItem();
      inFence = !inFence;
      if (inFence) issues.push(`A code block under "${SECTION_TITLES[section]}" was ignored`);
      continue;
    }
    if (inFence) continue;
    if (trimmed === '') {
      flushItem();
      continue;
    }
    if (trimmed === EMPTY || /^<!--.*-->$/.test(trimmed)) continue;
    const bullet = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (bullet?.[1] !== undefined) {
      flushItem();
      pending = [bullet[1]];
    } else if (pending && /^\s/.test(line)) {
      pending.push(trimmed); // continuation of a bullet
    } else if (pending && !/^[-*+]\s/.test(pending[0] ?? '')) {
      pending.push(trimmed); // paragraph continuation
    } else {
      flushItem();
      pending = [trimmed];
    }
  }
  flushItem();
  flushExtra();
  return { entries, extra, issues };
}

function toEntry(
  section: MemorySection,
  raw: string,
  usedIds: Set<string>,
  issues: string[],
): MemoryEntry | undefined {
  let text = raw;
  let meta: Marker = {};
  const marker = MARKER.exec(raw);
  if (marker?.[1] !== undefined) {
    text = raw.slice(0, marker.index);
    try {
      const parsed: unknown = JSON.parse(marker[1].trim());
      if (parsed !== null && typeof parsed === 'object') meta = parsed;
    } catch {
      issues.push(`Unreadable memory marker in "${SECTION_TITLES[section]}"; metadata ignored`);
    }
  }
  text = oneLine(text);
  if (text === '') return undefined;
  if (text.length > 2000) {
    issues.push(
      `An entry under "${SECTION_TITLES[section]}" is longer than 2000 characters and was cut`,
    );
    text = `${text.slice(0, 1990)} …`;
  }
  let id = typeof meta.id === 'string' ? meta.id : derivedId(section, text);
  if (usedIds.has(id)) id = `${id}-${String(usedIds.size + 1)}`;
  const candidate = {
    id,
    text,
    ...(Array.isArray(meta.paths) && { paths: meta.paths }),
    ...(typeof meta.verified === 'string' && { verifiedAt: meta.verified }),
    ...(typeof meta.recorded === 'string' && { recordedAt: meta.recorded }),
    ...(meta.stale !== undefined && { stale: meta.stale }),
  };
  const parsed = MemoryEntrySchema.safeParse(candidate);
  if (parsed.success) {
    usedIds.add(parsed.data.id);
    return parsed.data;
  }
  issues.push(
    `Invalid metadata for entry "${id}" in "${SECTION_TITLES[section]}"; kept its text only`,
  );
  const fallback = MemoryEntrySchema.parse({ id: derivedId(section, text), text });
  usedIds.add(fallback.id);
  return fallback;
}

function derivedId(section: MemorySection, text: string): string {
  const hash = createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 8);
  return `${SECTION_ID_PREFIX[section]}-h${hash}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
