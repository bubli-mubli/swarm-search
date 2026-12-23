// Контракт MCP-инструментов: схема из настоящего ответа tools/list сверяется с эталоном mcp-contract.schema.json.
// plugin-compat-711 хранит замороженный снимок старого клиента и не видит параметров, добавленных позже;
// здесь эталон текущий, и после намеренной правки схемы его обновляют вместе с ней:
//   node test/mcp-contract.test.mjs --print-schema > /tmp/schema.json && mv /tmp/schema.json test/mcp-contract.schema.json
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const CALL_TIMEOUT_MS = 10_000;

// Предзагрузка в дочерний процесс: только подставной провайдер, сеть закрыта.
// Источник на loopback сервер отклоняет сам, до DNS и соединения.
const OFFLINE_PROVIDER = `
import { PROVIDERS } from ${JSON.stringify(new URL('../src/providers/index.mjs', import.meta.url).href)};
globalThis.fetch = async () => { throw new Error('network is disabled in this test'); };
const url = 'http://127.0.0.1/stub';
for (const provider of PROVIDERS) {
  provider.detect = () => provider.id === 'claude-cli';
  provider.searchSerp = undefined;
  provider.complete = async ({ system }) => {
    if (provider.id !== 'claude-cli') throw new Error('unexpected provider ' + provider.id);
    if (system.startsWith('You split')) return { text: '["a"]' };
    if (system.startsWith('You audit')) return { text: '{"followups": []}' };
    if (system.startsWith('You are one worker')) return { text: '## Findings\\n- stub fact (' + url + ')', sources: [{ url, title: 'Stub' }] };
    return { text: 'STUB_ANSWER [1].\\n\\n## Sources\\n1. ' + url };
  };
}`;

function startServer() {
  const child = spawn(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(OFFLINE_PROVIDER)}`, join(root, 'bin/swarm-search.mjs'), 'mcp',
  ], { cwd: root, env: { PATH: dirname(process.execPath), HOME: join(root, '.scratch') }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 0;
  let stderr = '';
  let exited = null;
  const closed = new Promise((resolve) => child.once('close', (code, signal) => {
    exited = `server exited (code=${code}, signal=${signal}): ${stderr.slice(-500)}`;
    for (const { reject } of pending.values()) reject(new Error(exited));
    resolve({ code, signal });
  }));
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  child.stdin.on('error', () => {}); // причину сообщит close
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.resolve(message);
  });
  return {
    async request(method, params, label = method) {
      if (exited) throw new Error(`${label}: ${exited}`);
      const id = ++nextId;
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`no response in ${CALL_TIMEOUT_MS} ms`)), CALL_TIMEOUT_MS);
          pending.set(id, { resolve, reject });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
      } catch (error) {
        throw new Error(`${label}: ${error.message}`);
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
    finish() { child.stdin.end(); return closed; },
    async kill() { child.kill('SIGKILL'); await closed; },
  };
}

async function listTools() {
  const server = startServer();
  try {
    return (await server.request('tools/list', {})).result.tools;
  } finally {
    await server.kill();
  }
}

// Описания не входят в контракт: их меняют свободно.
const contractOf = (tools) => Object.fromEntries(tools.map(({ name, inputSchema }) => [name, {
  ...inputSchema,
  properties: Object.fromEntries(Object.entries(inputSchema.properties ?? {})
    .map(([param, { description, ...schema }]) => [param, schema])),
}]));

const show = (value) => JSON.stringify(value) ?? 'none';

// Несовместимо всё, из-за чего вызов, верный по эталону, перестаёт быть верным.
function schemaBreaks(path, saved, current) {
  const breaks = [];
  for (const key of new Set([...Object.keys(saved), ...Object.keys(current)])) {
    const [was, now] = [saved[key], current[key]];
    if (['properties', 'required', 'description'].includes(key) || show(was) === show(now)) continue;
    if (key === 'items' && was && now) breaks.push(...schemaBreaks(`${path}[]`, was, now));
    else if (key === 'enum' && now === undefined) continue;
    else if (key === 'enum' && was) {
      const lost = was.filter((value) => !now.includes(value));
      if (lost.length) breaks.push(`${path}: enum values removed: ${lost.join(', ')}`);
    } else if (key === 'minimum' && (now === undefined || now <= was)) continue;
    else if (key === 'maximum' && (now === undefined || now >= was)) continue;
    else breaks.push(`${path}: ${key} changed from ${show(was)} to ${show(now)}`);
  }
  return breaks;
}

function contractBreaks(saved, current) {
  const breaks = [];
  for (const [tool, was] of Object.entries(saved)) {
    const now = current[tool];
    if (!now) { breaks.push(`${tool}: tool removed`); continue; }
    breaks.push(...schemaBreaks(tool, was, now));
    for (const [param, schema] of Object.entries(was.properties)) {
      if (!now.properties[param]) breaks.push(`${tool}.${param}: parameter removed`);
      else breaks.push(...schemaBreaks(`${tool}.${param}`, schema, now.properties[param]));
    }
    for (const param of now.required ?? []) {
      if (!was.required?.includes(param)) breaks.push(`${tool}.${param}: parameter became required`);
    }
  }
  return breaks;
}

function additions(saved, current) {
  return Object.entries(current).flatMap(([tool, now]) => (saved[tool]
    ? Object.keys(now.properties).filter((param) => !saved[tool].properties[param]).map((param) => `${tool}.${param}`)
    : [tool]));
}

if (process.argv.includes('--print-schema')) {
  console.log(JSON.stringify(contractOf(await listTools()), null, 2));
  process.exit(0);
}

const saved = JSON.parse(await readFile(new URL('./mcp-contract.schema.json', import.meta.url), 'utf8'));

test('MCP contract: tools/list stays compatible with the saved schema', async (t) => {
  const current = contractOf(await listTools());
  const breaks = contractBreaks(saved, current);
  assert.equal(breaks.length, 0, `incompatible MCP schema change:\n${breaks.join('\n')}`);
  // Совместимая добавка не роняет проверку, но без обновления эталона её будущая пропажа останется незаметной.
  for (const name of additions(saved, current)) t.diagnostic(`${name} is new and not in mcp-contract.schema.json yet: update the saved schema`);
});

test('MCP contract: breaking edits are reported by parameter name, optional additions pass', async (t) => {
  // Примеры строятся от эталона, а не от живой схемы: совместимая правка src не должна менять их исход.
  const { properties } = saved.swarm_search;
  const breaksAfter = (edit) => {
    const copy = structuredClone(saved);
    edit(copy.swarm_search);
    return contractBreaks(saved, copy);
  };
  for (const [param, { type }] of Object.entries(properties)) {
    await t.test(`${param}: removal and type change`, () => {
      assert.deepEqual(breaksAfter((tool) => { delete tool.properties[param]; }), [`swarm_search.${param}: parameter removed`]);
      const otherType = type === 'boolean' ? 'string' : 'boolean';
      assert.deepEqual(breaksAfter((tool) => { tool.properties[param].type = otherType; }),
        [`swarm_search.${param}: type changed from "${type}" to "${otherType}"`]);
    });
  }
  await t.test('required parameters', () => {
    assert.deepEqual(breaksAfter((tool) => { tool.properties.added = { type: 'string' }; tool.required.push('added'); }),
      ['swarm_search.added: parameter became required']);
    assert.deepEqual(breaksAfter((tool) => { tool.required.push('mode'); }), ['swarm_search.mode: parameter became required']);
  });
  await t.test('narrowed values', () => {
    assert.deepEqual(breaksAfter((tool) => { tool.properties.mode.enum.pop(); }),
      [`swarm_search.mode: enum values removed: ${properties.mode.enum.at(-1)}`]);
    const { maximum } = properties.workers;
    assert.deepEqual(breaksAfter((tool) => { tool.properties.workers.maximum -= 1; }),
      [`swarm_search.workers: maximum changed from ${maximum} to ${maximum - 1}`]);
    assert.deepEqual(breaksAfter((tool) => { tool.properties.paths.items.type = 'object'; }),
      ['swarm_search.paths[]: type changed from "string" to "object"']);
    assert.deepEqual(breaksAfter((tool) => { tool.properties.query.enum = ['only']; }),
      ['swarm_search.query: enum changed from none to ["only"]']);
  });
  await t.test('compatible edits', () => {
    for (const type of ['boolean', 'string', 'number', 'array']) {
      assert.deepEqual(breaksAfter((tool) => { tool.properties.added = { type }; }), [], type);
    }
    assert.deepEqual(breaksAfter((tool) => { tool.properties.mode.enum.push('extra'); tool.properties.workers.maximum += 1; }), []);
  });
});

const LONG = 'x'.repeat(1_000_000);
const INTERNAL_ERROR = /is not a function|is not iterable|Cannot read propert|is not defined/;
// Сервер отвечает ошибкой, но её текст — внутренняя ошибка JS без объяснения, что не так с параметром.
const UNCLEAR_TYPE_ERRORS = ['paths', 'provider', 'synth_provider'];

// Ответ — либо обычный результат, либо ошибка с текстом; возвращает текст ошибки или null.
function errorText(response, label) {
  const text = response.error ? response.error.message : response.result?.content?.[0]?.text;
  assert.ok(typeof text === 'string' && text.trim(), `${label}: empty answer ${show(response).slice(0, 300)}`);
  return response.error || response.result.isError ? text : null;
}

function wrongTypes(schema) {
  return schema.type === 'string' ? [42, { a: 1 }, ['a']] : ['abc', { a: 1 }, true];
}

test('MCP tools/call: invalid input gets an answer and the server survives', { timeout: 120_000 }, async (t) => {
  const server = startServer();
  t.after(() => server.kill());
  const call = async (label, args, name = 'swarm_search') =>
    errorText(await server.request('tools/call', { name, arguments: args }, label), label);
  // Верный вызов доходит до синтеза: иначе проверки ниже видели бы только ранний отказ.
  const assertWorks = async (label, args) => {
    const response = await server.request('tools/call', { name: 'swarm_search', arguments: args }, label);
    assert.equal(errorText(response, label), null, label);
    assert.match(response.result.content[0].text, /STUB_ANSWER/, label);
  };
  await assertWorks('valid call', { query: 'q' });

  await t.test('missing or empty required parameter is named in the error', async () => {
    for (const args of [undefined, {}, { mode: 'web' }, { query: '' }, { query: '   ' }, { query: null }]) {
      assert.match(await call(`arguments=${show(args)}`, args) ?? 'no error', /query is required/);
    }
  });

  await t.test('unknown parameter and unknown tool', async () => {
    await assertWorks('unknown parameter', { query: 'q', no_such_parameter: 1 });
    assert.equal(await call('swarm_providers unknown parameter', { no_such_parameter: 1 }, 'swarm_providers'), null);
    assert.match(await call('unknown tool', {}, 'no_such_tool') ?? 'no error', /Unknown tool: no_such_tool/);
  });

  for (const [param, schema] of Object.entries(saved.swarm_search.properties)) {
    await t.test(`${param}: wrong type, empty string, very long string`, async () => {
      for (const value of wrongTypes(schema)) {
        const label = `${param}=${show(value)}`;
        const error = await call(label, { query: 'q', [param]: value });
        if (!UNCLEAR_TYPE_ERRORS.includes(param)) assert.doesNotMatch(error ?? '', INTERNAL_ERROR, label);
      }
      for (const [label, value] of [['empty string', ''], ['long string', LONG], ...(schema.type === 'array' ? [['long item', [LONG]]] : [])]) {
        const error = await call(`${param}: ${label}`, { query: 'q', [param]: value });
        if (!UNCLEAR_TYPE_ERRORS.includes(param)) assert.doesNotMatch(error ?? '', INTERNAL_ERROR, `${param}: ${label}`);
      }
    });
  }

  await t.test('wrong type errors do not leak internal JS messages', { todo: 'paths, provider, synth_provider need type checks in src' }, async () => {
    for (const param of UNCLEAR_TYPE_ERRORS) {
      for (const value of wrongTypes(saved.swarm_search.properties[param])) {
        assert.doesNotMatch(await call(param, { query: 'q', [param]: value }) ?? '', INTERNAL_ERROR, `${param}=${show(value)}`);
      }
    }
  });

  await assertWorks('valid call after invalid ones', { query: 'q' });
  assert.deepEqual(await server.finish(), { code: 0, signal: null });
});
