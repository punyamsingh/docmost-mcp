import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { startHarness } from './helpers.ts';

// Mermaid diagram types the skill recommends; they are not MCP fields.
const MERMAID_KEYWORDS = new Set(['sequenceDiagram', 'erDiagram', 'quadrantChart', 'stateDiagram-v2', 'xychart-beta']);

// skills/docmost/SKILL.md names tools and fields; a rename in the server must update the skill.
test('every tool and field named in skills/docmost/SKILL.md exists in the server', async (t) => {
  const { server } = await startHarness(t, []);
  const { tools } = await server.client.listTools();
  const toolNames = new Set(tools.map((tool) => tool.name));
  const fields = new Set(
    tools.flatMap((tool) => [
      ...Object.keys(tool.inputSchema.properties ?? {}),
      ...Object.keys(tool.outputSchema?.properties ?? {}),
    ]),
  );
  const skill = await readFile(new URL('../skills/docmost/SKILL.md', import.meta.url), 'utf8');
  const names = [...skill.matchAll(/`([^`\s]+)`/g)]
    .map((match) => match[1] ?? '')
    .filter((name) => !MERMAID_KEYWORDS.has(name));

  const missingTools = names.filter((name) => /^[a-z]+(_[a-z]+)+$/.test(name) && !toolNames.has(name));
  const missingFields = names.filter((name) => /^[a-z]+[A-Z][A-Za-z]*$/.test(name) && !fields.has(name));
  assert.deepEqual(missingTools, [], 'tools named in the skill but not served');
  assert.deepEqual(missingFields, [], 'fields named in the skill but in no tool schema');
});
