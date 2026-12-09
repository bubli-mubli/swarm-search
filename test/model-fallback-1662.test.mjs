import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { swarmSearch } from '../src/swarm.mjs';
import { mockAvailable, setEnv } from './helpers.mjs';

const path = 'src/providers/openai-api.mjs';
const answer = `Fixture finding [1].\n## Sources\n1. ${path}:35`;

async function responsesServer(t, unavailable) {
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, instructions } = JSON.parse(Buffer.concat(chunks));
    const synth = instructions.startsWith('You are the synthesizer');
    const entry = { stage: synth ? 'synthesis' : 'worker', model };
    requests.push(entry);
    const status = unavailable(entry, requests) ? 503 : 200;
    const section = instructions.includes('code/document') ? 'Not found' : 'Uncertain';
    const text = synth ? answer : `## Findings\n- Fixture finding (${path}:35)\n## ${section}\n- none`;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(status === 503 ? { error: { message: 'нет доступных каналов' } } : { output_text: text }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  mockAvailable(t, ['openai']);
  setEnv(t, { OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, OPENAI_API_KEY: 'fixture' });
  return requests;
}

const options = {
  query: 'What is in the fixture?', workers: 1, rounds: 1, rank: 'off', timeoutMs: 5000,
  provider: 'openai:worker', angles: ['Find the fixture fact'],
};

test('#1662: 503 switches to the next explicitly listed model', async t => {
  for (const mode of ['files', 'web']) {
    await t.test(`${mode}: synthesis switches models within one provider`, async t => {
      const requests = await responsesServer(t, ({ model }) => model === 'primary');
      const { report, markdown } = await swarmSearch({
        ...options, mode, paths: mode === 'files' ? [path] : [], synthProvider: 'openai:primary,openai:backup',
      });
      assert.deepEqual(requests.slice(0, 2), [
        { stage: 'worker', model: 'worker' }, { stage: 'synthesis', model: 'primary' },
      ]);
      assert.equal(report.synthesisFailure, undefined, 'primary synthesis 503 should not prevent a synthesized answer');
      assert.deepEqual(requests.slice(2), [{ stage: 'synthesis', model: 'backup' }]);
      assert.deepEqual(report.synthesis, { provider: 'openai', model: 'backup' });
      assert.match(markdown, /Fixture finding \[1\]/);
      assert.match(markdown, /synthesis: openai:backup/);
    });
  }

  await t.test('files: a worker can switch models and synthesis honors a repeated pair', async t => {
    const requests = await responsesServer(t, ({ stage, model }, seen) =>
      stage === 'worker' ? model === 'primary' : seen.filter(entry => entry.stage === stage).length === 1);
    const { report } = await swarmSearch({
      ...options, paths: [path], provider: 'openai:primary,openai:backup', synthProvider: 'openai:primary,openai:primary',
    });
    assert.equal(report.workers[0].ok, true);
    assert.equal(report.workers[0].model, 'backup');
    assert.equal(report.synthesisFailure, undefined);
    assert.deepEqual(report.synthesis, { provider: 'openai', model: 'primary' });
    assert.deepEqual(requests, [
      { stage: 'worker', model: 'primary' }, { stage: 'worker', model: 'backup' },
      { stage: 'synthesis', model: 'primary' }, { stage: 'synthesis', model: 'primary' },
    ]);
  });
});
