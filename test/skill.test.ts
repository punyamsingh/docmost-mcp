import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { startHarness } from './helpers.ts';

// Words the skill puts in backticks that are not MCP names: Mermaid diagram types and keywords, and the page labels
// it recommends. A lowercase word that is not listed here has to be a field or a value the server serves.
const MERMAID_KEYWORDS = new Set([
  'sequenceDiagram',
  'erDiagram',
  'quadrantChart',
  'stateDiagram-v2',
  'xychart-beta',
  'mermaid',
  'flowchart',
  'gantt',
  'timeline',
  'pie',
]);
const LABELS = new Set(['decision', 'runbook', 'reference', 'draft', 'deprecated']);
// Fields of the header get_page prints above a diff. get_page returns text, so no schema lists them.
const DIFF_HEADER_FIELDS = new Set(['truncated']);

type Schema = { [key: string]: unknown };

const isSchema = (value: unknown): value is Schema => typeof value === 'object' && value !== null;

// Every property name and every enum or const value in a JSON schema, at any depth.
const schemaWords = (schema: unknown, names: Set<string>, values: Set<string>) => {
  if (Array.isArray(schema)) {
    schema.forEach((item) => schemaWords(item, names, values));
    return;
  }
  if (!isSchema(schema)) {
    return;
  }
  if (isSchema(schema.properties)) {
    Object.keys(schema.properties).forEach((name) => names.add(name));
  }
  for (const value of [...(Array.isArray(schema.enum) ? schema.enum : []), schema.const]) {
    if (typeof value === 'string') {
      values.add(value);
    }
  }
  Object.values(schema).forEach((child) => schemaWords(child, names, values));
};

type Served = { tools: Set<string>; fields: Set<string>; values: Set<string> };

// The names in backticks that the server does not serve, by the kind of name each one looks like.
const unservedNames = (skill: string, served: Served) => {
  const names = [...new Set([...skill.matchAll(/`([^`\s]+)`/g)].map((match) => match[1] ?? ''))].filter(
    (name) => !MERMAID_KEYWORDS.has(name) && !LABELS.has(name) && !DIFF_HEADER_FIELDS.has(name),
  );
  return {
    tools: names.filter((name) => /^[a-z]+(_[a-z]+)+$/.test(name) && !served.tools.has(name)),
    fields: names.filter((name) => /^[a-z]+[A-Z][A-Za-z]*$/.test(name) && !served.fields.has(name)),
    words: names.filter((name) => /^[a-z]+$/.test(name) && !served.fields.has(name) && !served.values.has(name)),
  };
};

const servedNames = async (t: TestContext): Promise<Served> => {
  const { server } = await startHarness(t, []);
  const { tools } = await server.client.listTools();
  const served: Served = { tools: new Set(tools.map((tool) => tool.name)), fields: new Set(), values: new Set() };
  schemaWords(
    tools.flatMap((tool) => [tool.inputSchema, tool.outputSchema]),
    served.fields,
    served.values,
  );
  return served;
};

// skills/docmost/SKILL.md names tools, fields and values; a rename in the server must update the skill.
test('every tool, field and value named in skills/docmost/SKILL.md exists in the server', async (t) => {
  const skill = await readFile(new URL('../skills/docmost/SKILL.md', import.meta.url), 'utf8');
  assert.deepEqual(unservedNames(skill, await servedNames(t)), { tools: [], fields: [], words: [] });
});

test('the skill check reports a misspelt tool, camelCase field, lowercase field and value', async (t) => {
  const served = await servedNames(t);
  const right = 'Use `update_page` with `heading` and `parentPageId`; `type` `direct`; label `draft`; `mermaid`.';
  const wrong = 'Use `update_pages` with `heding` and `parentPagId`; `type` `dirct`.';

  assert.deepEqual(unservedNames(right, served), { tools: [], fields: [], words: [] });
  assert.deepEqual(unservedNames(wrong, served), {
    tools: ['update_pages'],
    fields: ['parentPagId'],
    words: ['heding', 'dirct'],
  });
});
