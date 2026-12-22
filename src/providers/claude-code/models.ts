import type { ModelOption } from '../shared/model-options.js';

/**
 * Names `claude --model` accepts: aliases for the latest model of a family
 * (from `claude --help`), and full model names. Static: the CLI has no list command.
 */
export const CLAUDE_MODEL_OPTIONS: readonly ModelOption[] = [
  { value: 'haiku', label: 'Haiku', description: 'Latest Haiku: fastest and cheapest' },
  {
    value: 'sonnet',
    label: 'Sonnet',
    description: 'Latest Sonnet: everyday coding, moderate cost',
  },
  { value: 'opus', label: 'Opus', description: 'Latest Opus: most capable Opus, higher cost' },
  { value: 'fable', label: 'Fable', description: 'Latest Fable: most capable, most expensive' },
  { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', description: 'Pinned version' },
  { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', description: 'Pinned version' },
  { value: 'claude-opus-5-5', label: 'Claude Opus 5.5', description: 'Pinned version' },
  { value: 'claude-fable-5-2', label: 'Claude Fable 5.2', description: 'Pinned version' },
];
