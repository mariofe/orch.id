import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { toPortableJsonSchema } from '../../../src/core/agent/execute.js';

const portable = (schema: z.ZodType) =>
  toPortableJsonSchema(z.toJSONSchema(schema, { io: 'input' }));

describe('toPortableJsonSchema', () => {
  it('drops $schema (rejected by Claude Code)', () => {
    expect(portable(z.object({ a: z.string() }))).not.toHaveProperty('$schema');
  });

  it('closes every object, including nested, array and union members (required by Codex)', () => {
    const schema = portable(
      z.object({
        nested: z.object({ b: z.number() }),
        list: z.array(z.object({ c: z.boolean() })),
        either: z.union([z.object({ d: z.string() }), z.string()]),
      }),
    ) as {
      additionalProperties: unknown;
      properties: {
        nested: { additionalProperties: unknown };
        list: { items: { additionalProperties: unknown } };
        either: { anyOf: { additionalProperties?: unknown }[] };
      };
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.nested.additionalProperties).toBe(false);
    expect(schema.properties.list.items.additionalProperties).toBe(false);
    expect(schema.properties.either.anyOf[0]?.additionalProperties).toBe(false);
    expect(schema.properties.either.anyOf[1]).not.toHaveProperty('additionalProperties');
  });

  it('respects explicitly open objects', () => {
    const schema = portable(z.looseObject({ a: z.string() }));
    expect(schema['additionalProperties']).toEqual({});
  });

  it('closes objects inside $defs', () => {
    const Node = z.object({ name: z.string() });
    const schema = toPortableJsonSchema({
      $defs: { Node: z.toJSONSchema(Node) },
      type: 'object',
      properties: { root: { $ref: '#/$defs/Node' } },
    });
    expect(schema).toMatchObject({
      additionalProperties: false,
      $defs: { Node: { additionalProperties: false } },
    });
  });
});
