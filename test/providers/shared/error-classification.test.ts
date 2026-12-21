import { describe, expect, it } from 'vitest';

import { classifyErrorMessage } from '../../../src/providers/shared/error-classification.js';

describe('classifyErrorMessage', () => {
  it.each([
    ['Not logged in · Please run /login', 'AUTHENTICATION_FAILED'],
    ['Login expired · Please run /login', 'AUTHENTICATION_FAILED'],
    ['Invalid API key · Fix external API key', 'AUTHENTICATION_FAILED'],
    ['API Error: 401 Invalid authentication credentials', 'AUTHENTICATION_FAILED'],
    ["You've hit your session limit · resets 5pm", 'RATE_LIMITED'],
    ["You've hit your weekly limit", 'RATE_LIMITED'],
    ['Request rejected (429)', 'RATE_LIMITED'],
    ["You've hit your usage limit. Try again later.", 'RATE_LIMITED'],
    ['Server is temporarily limiting requests', 'RATE_LIMITED'],
    ['Credit balance is too low', 'RATE_LIMITED'],
    ['API Error: 400 Your credit balance is too low to access the Anthropic API.', 'RATE_LIMITED'],
    [
      'You exceeded your current quota, please check your plan and billing details.',
      'RATE_LIMITED',
    ],
    ['insufficient_quota', 'RATE_LIMITED'],
    ['Your credits have been used up. Purchase more credits to continue.', 'RATE_LIMITED'],
    ['You have reached your monthly spending limit', 'RATE_LIMITED'],
    ["You've hit your Opus limit · resets Mon 9am", 'RATE_LIMITED'],
    ["There's an issue with the selected model (x).", 'MODEL_UNAVAILABLE'],
    ['Model claude-x not found', 'MODEL_UNAVAILABLE'],
    [
      "The 'x' model is not supported when using Codex with a ChatGPT account.",
      'MODEL_UNAVAILABLE',
    ],
    ['No conversation found with session ID: abc', 'SESSION_UNAVAILABLE'],
    ['thread/resume failed: no rollout found for thread id x', 'SESSION_UNAVAILABLE'],
    ['API Error: Repeated 529 Overloaded errors', 'PROVIDER_FAILURE'],
    ['Error: --json-schema is not a valid JSON Schema: no schema with key', 'INVALID_REQUEST'],
    [
      "Invalid schema for response_format 'codex_output_schema' (invalid_json_schema)",
      'INVALID_REQUEST',
    ],
    ['something odd happened', 'PROVIDER_FAILURE'],
  ])('%s → %s', (message, code) => {
    expect(classifyErrorMessage(message).code).toBe(code);
  });

  it('marks rate limits and transient server errors retryable', () => {
    expect(classifyErrorMessage('Request rejected (429)').retryable).toBe(true);
    expect(classifyErrorMessage('Overloaded').retryable).toBe(true);
    expect(classifyErrorMessage('something odd').retryable).toBe(false);
  });

  it.each([
    [401, 'AUTHENTICATION_FAILED'],
    [403, 'AUTHENTICATION_FAILED'],
    [404, 'MODEL_UNAVAILABLE'],
    [429, 'RATE_LIMITED'],
    [529, 'PROVIDER_FAILURE'],
    [500, 'PROVIDER_FAILURE'],
  ])('prefers HTTP status %i → %s', (status, code) => {
    expect(classifyErrorMessage('irrelevant', status).code).toBe(code);
  });

  it('falls back to the message for unmapped statuses', () => {
    expect(classifyErrorMessage('Not logged in', 400).code).toBe('AUTHENTICATION_FAILED');
  });
});
