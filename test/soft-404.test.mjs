import { test } from 'node:test';
import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import { promises as dns } from 'node:dns';
import { verifyWorkerSources } from '../src/web-verification.mjs';

const publicAddress = { address: '93.184.216.34', family: 4 };
const placeholder = '<html><head><title>404 Not Found</title></head>' +
  '<body><h1>Page not found</h1><p>This article does not exist.</p><p>Exact quote</p></body></html>';

async function server(t, handler) {
  const requests = [];
  const fixture = createServer((req, res) => {
    requests.push(req.url);
    handler(req, res);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    fixture.close(resolve);
    fixture.closeAllConnections();
  }));
  const addresses = [publicAddress];
  t.mock.method(dns, 'lookup', async () => addresses);
  const realRequest = http.request;
  // Keep the production SSRF guard enabled; resolve a public fixture hostname to the local server.
  t.mock.method(http, 'request', (url, options) => {
    const target = new URL(url);
    target.hostname = '127.0.0.1';
    return realRequest(target, { ...options, lookup: undefined });
  });
  return { base: `http://sources.example:${fixture.address().port}`, requests };
}

const finding = (url) => `- Exact quote (${url}) — Quote: "Exact quote" VERIFIED=yes`;

test('FAILS_ON_OLD: identical HTTP 200 placeholders are rejected as soft_404', async (t) => {
  const { base, requests } = await server(t, (req, res) => res.end(placeholder));
  const checked = await verifyWorkerSources(finding(`${base}/article`));

  assert.equal(checked.sourceVerification[0].verified, 'unverified');
  assert.equal(checked.sourceVerification[0].source_status, 'unavailable');
  assert.equal(checked.sourceVerification[0].reason, 'soft_404');
  assert.equal(checked.facts[0].status, 'unavailable');
  assert.equal(checked.facts[0].reason, 'soft_404');
  assert.doesNotMatch(checked.text, /VERIFIED=yes/);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], '/article');
  assert.notEqual(requests[1], '/article');
  assert.equal(checked.sourceVerification[0].status, 200);
});

test('a real article is accepted when the missing-page response is different', async (t) => {
  const { base, requests } = await server(t, (req, res) => {
    if (req.url === '/article') {
      res.writeHead(302, { location: '/reports/13-november' }).end();
      return;
    }
    if (req.url === '/reports/13-november') {
      res.end('<html><head><title>Published date</title></head><body>' +
        '<p>The event happened on 13 November and the detailed report is available.</p>' +
        '<p>Exact quote</p></body></html>');
      return;
    }
    res.end(placeholder);
  });
  const checked = await verifyWorkerSources(finding(`${base}/article`));

  assert.deepEqual(requests.slice(0, 2), ['/article', '/reports/13-november']);
  assert.equal(requests.length, 3);
  assert.equal(checked.sourceVerification[0].verified, 'yes');
  assert.equal(checked.sourceVerification[0].source_status, 'ok');
  assert.equal(checked.sourceVerification[0].reason, undefined);
  assert.match(checked.text, /VERIFIED=yes/);
});

test('a complete article does not request a missing-page baseline', async (t) => {
  const { base, requests } = await server(t, (req, res) => {
    if (req.url === '/article') {
      res.end('<html><head><title>Published report</title></head><body><article>' +
        `<p>${'The detailed report explains the events and their consequences. '.repeat(40)}</p>` +
        '<p>Exact quote</p></article></body></html>');
      return;
    }
    res.end(placeholder);
  });
  const checked = await verifyWorkerSources(finding(`${base}/article`));

  assert.deepEqual(requests, ['/article']);
  assert.equal(checked.sourceVerification[0].verified, 'yes');
  assert.equal(checked.sourceVerification[0].source_status, 'ok');
  assert.equal(checked.sourceVerification[0].reason, undefined);
  assert.match(checked.text, /VERIFIED=yes/);
});

test('one missing-page probe is cached per origin for the whole verification run', async (t) => {
  const { base, requests } = await server(t, (req, res) => res.end(placeholder));
  const checked = await verifyWorkerSources([
    finding(`${base}/one`),
    finding(`${base}/two`),
    finding(`${base}/three`),
  ].join('\n'));

  assert.equal(requests.length, 4);
  assert.equal(requests.filter((path) => ['/one', '/two', '/three'].includes(path)).length, 3);
  assert.ok(checked.sourceVerification.every((e) => e.reason === 'soft_404'));
});

test('the run cache is shared by separate worker verification calls', async (t) => {
  const { base, requests } = await server(t, (req, res) => res.end(placeholder));
  const soft404Cache = new Map();
  await verifyWorkerSources(finding(`${base}/one`), { soft404Cache });
  await verifyWorkerSources(finding(`${base}/two`), { soft404Cache });

  assert.equal(requests.length, 3);
  assert.equal(requests.filter((path) => ['/one', '/two'].includes(path)).length, 2);
});

test('concurrent workers share one in-flight missing-page probe per origin', async (t) => {
  const { base, requests } = await server(t, (req, res) => res.end(placeholder));
  const soft404Cache = new Map();
  await Promise.all([
    verifyWorkerSources(finding(`${base}/one`), { soft404Cache }),
    verifyWorkerSources(finding(`${base}/two`), { soft404Cache }),
  ]);

  assert.equal(requests.length, 3);
  assert.equal(requests.filter((path) => ['/one', '/two'].includes(path)).length, 2);
});

test('a 5xx response from the missing-page probe does not invent a soft_404', async (t) => {
  const { base, requests } = await server(t, (req, res) => {
    if (req.url === '/article') {
      res.end('<html><head><title>Article</title></head><body><p>Exact quote</p></body></html>');
      return;
    }
    res.statusCode = 503;
    res.end('temporarily unavailable');
  });
  const checked = await verifyWorkerSources(finding(`${base}/article`));

  assert.equal(requests.length, 2);
  assert.equal(checked.sourceVerification[0].verified, 'yes');
  assert.notEqual(checked.sourceVerification[0].reason, 'soft_404');
});

test('a timeout from the missing-page probe does not invent a soft_404', async (t) => {
  t.mock.method(dns, 'lookup', async () => [publicAddress]);
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    fetches += 1;
    if (fetches === 1) return new Response('<html><head><title>Article</title></head><body><p>Exact quote</p></body></html>');
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  const checked = await verifyWorkerSources(finding('https://sources.example/article'), { timeoutMs: 25 });

  assert.equal(fetches, 2);
  assert.equal(checked.sourceVerification[0].verified, 'yes');
  assert.notEqual(checked.sourceVerification[0].reason, 'soft_404');
});

test('an HTTP 5xx article response stays a temporary fetch failure, not soft_404', async (t) => {
  const { base, requests } = await server(t, (req, res) => {
    res.statusCode = 503;
    res.end(placeholder);
  });
  const checked = await verifyWorkerSources(finding(`${base}/article`));

  assert.equal(requests.length, 1);
  assert.equal(checked.sourceVerification[0].status, 503);
  assert.equal(checked.sourceVerification[0].reason, 'http_503');
  assert.notEqual(checked.sourceVerification[0].reason, 'soft_404');
});
