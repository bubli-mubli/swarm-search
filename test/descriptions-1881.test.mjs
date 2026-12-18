import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleMessage } from '../src/mcp.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function skillDescription() {
  const skill = readFileSync(new URL('../skills/swarm-search/SKILL.md', import.meta.url), 'utf8');
  const line = skill.split('\n').find(entry => entry.startsWith('description:'));
  assert.ok(line, 'SKILL.md must keep a description field');
  return line.slice('description:'.length).trim().replace(/^"|"$/g, '');
}

async function toolDescription(name) {
  const response = await handleMessage({ jsonrpc: '2.0', id: 1881, method: 'tools/list' });
  const tool = response.result.tools.find(entry => entry.name === name);
  assert.ok(tool, `${name} must be advertised to MCP clients`);
  return tool.description;
}

function cliHelp() {
  return execFileSync(process.execPath, ['bin/swarm-search.mjs', '--help'], { cwd: root, encoding: 'utf8' });
}

const PARTS = [
  ['what it does', /\bDoes:\s+\S/i],
  ['what it does not do', /\bDoes not:\s+\S/i],
  ['when to choose another mode or tool', /\bChoose another mode or tool:\s+\S/i],
  ['what to call next', /\bNext:\s+\S/i],
];

test('FAILS_ON_OLD 1881: every swarm-search description covers scope, exclusions, alternatives, and next call', async () => {
  const descriptions = [
    ['skill', skillDescription()],
    ['MCP swarm_search', await toolDescription('swarm_search')],
    ['MCP swarm_providers', await toolDescription('swarm_providers')],
    ['CLI help', cliHelp()],
  ];

  for (const [name, description] of descriptions) {
    for (const [part, pattern] of PARTS) {
      assert.match(description, pattern, `${name} must describe ${part}`);
    }
    assert.match(description, /\bfiles\b/i, `${name} must distinguish files mode/search`);
    assert.match(description, /\bweb\b/i, `${name} must distinguish web mode/search`);
    assert.match(description, /\bcouncil\b/i, `${name} must point model second opinions to council`);
  }
});
