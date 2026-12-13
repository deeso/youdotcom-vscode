import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { formatSources, listModels, SseParser, streamChat, ToolCallAccumulator, YouComError } from '../src/client';
import { toChatMessages, toChatTools } from '../src/convert';

// ---------- SSE parsing ----------

test('SseParser handles split chunks, named events, CRLF and comments', () => {
  const p = new SseParser();
  const events = [
    ...p.push(': keep-alive\n\nevent: web_search\ndata: {"status":"start","query":"py'),
    ...p.push('thon"}\n\ndata: {"a":1}\r\n\r\ndata: [DONE]'),
    ...p.end(),
  ];
  assert.deepEqual(events, [
    { event: 'web_search', data: '{"status":"start","query":"python"}' },
    { event: undefined, data: '{"a":1}' },
    { event: undefined, data: '[DONE]' },
  ]);
});

test('ToolCallAccumulator merges deltas by index and tolerates bad JSON', () => {
  const acc = new ToolCallAccumulator();
  acc.add([{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }]);
  acc.add([{ index: 1, id: 'c2', function: { name: 'broken', arguments: '{oops' } }]);
  acc.add([{ index: 0, function: { arguments: 'th":"a.ts"}' } }]);
  const calls = acc.finish();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { id: 'c1', name: 'read_file', input: { path: 'a.ts' } });
  assert.equal(calls[1].name, 'broken');
  assert.ok(calls[1].parseError);
});

// ---------- HTTP round trips against a mock router ----------

function mockRouter(handler: (req: http.IncomingMessage, body: any, res: http.ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => handler(req, raw ? JSON.parse(raw) : undefined, res));
  });
  return new Promise<{ url: string; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/`, close: () => server.close() });
    }),
  );
}

test('listModels sends bearer auth and returns data[]', async () => {
  let auth: string | undefined;
  const srv = await mockRouter((req, _b, res) => {
    auth = req.headers.authorization;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'kimi-k3', display_name: 'Kimi K3', max_tokens: 32000 }] }));
  });
  try {
    const models = await listModels(srv.url, 'sk-test');
    assert.equal(auth, 'Bearer sk-test');
    assert.equal(models[0].id, 'kimi-k3');
  } finally {
    srv.close();
  }
});

test('streamChat streams text, web events, web_results and tool calls', async () => {
  let received: any;
  const srv = await mockRouter((req, body, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    received = body;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (s: string) => res.write(s);
    send('event: web_search\ndata: {"status":"done","round":1,"query":"python 3.15","result_count":5}\n\n');
    send('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Python "}}]}\n\n');
    send('data: {"choices":[{"index":0,"delta":{"content":"3.15 is out [1]."}}]}\n\n');
    send('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"run","arguments":"{\\"cmd\\":"}}]}}]}\n\n');
    send('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ls\\"}"}}]}}]}\n\n');
    send('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"web_results":{"searches":[{"query":"python 3.15","results":[{"citation":1,"title":"What\'s new","url":"https://docs.python.org/3.15/whatsnew"}]}]}}\n\n');
    send('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n');
    send('data: [DONE]\n\n');
    res.end();
  });

  const text: string[] = [];
  const named: string[] = [];
  let calls: any[] = [];
  let web: any;
  let usage: any;
  try {
    await streamChat(srv.url, 'k', { model: 'kimi-k3', messages: [] }, {
      onText: (t) => text.push(t),
      onToolCalls: (c) => (calls = c),
      onWebResults: (w) => (web = w),
      onNamedEvent: (e) => named.push(e),
      onUsage: (u) => (usage = u),
    });
  } finally {
    srv.close();
  }

  assert.equal(received.stream, true);
  assert.deepEqual(received.stream_options, { include_usage: true });
  assert.equal(text.join(''), 'Python 3.15 is out [1].');
  assert.deepEqual(named, ['web_search']);
  assert.deepEqual(calls, [{ id: 'call_9', name: 'run', input: { cmd: 'ls' } }]);
  assert.equal(usage.total_tokens, 15);
  assert.match(formatSources(web), /1\. \[What's new\]\(https:\/\/docs\.python\.org\/3\.15\/whatsnew\)/);
});

test('streamChat maps HTTP errors to friendly YouComError', async () => {
  const srv = await mockRouter((_r, _b, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad key', code: 'invalid_api_key' } }));
  });
  try {
    await assert.rejects(
      streamChat(srv.url, 'k', { model: 'x', messages: [] }, { onText() {}, onToolCalls() {} }),
      (e: unknown) => e instanceof YouComError && e.status === 401 && /API key/.test(e.message) && /bad key/.test(e.message),
    );
  } finally {
    srv.close();
  }
});

// ---------- message conversion ----------

test('toChatMessages converts system, user, assistant tool calls and tool results', () => {
  const msgs = toChatMessages(
    [
      { role: 3, content: [{ value: 'Be brief.' }] },
      { role: 1, content: [{ value: 'List files' }] },
      { role: 2, content: [{ value: 'Sure.' }, { callId: 'c1', name: 'run', input: { cmd: 'ls' } }] },
      { role: 1, content: [{ callId: 'c1', content: [{ value: 'a.ts\nb.ts' }] }] },
      { role: 1, content: [{ value: 'Thanks' }, { mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) }] },
    ],
    true,
  );
  assert.deepEqual(msgs[0], { role: 'system', content: 'Be brief.' });
  assert.deepEqual(msgs[1], { role: 'user', content: 'List files' });
  assert.deepEqual(msgs[2], {
    role: 'assistant',
    content: 'Sure.',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{"cmd":"ls"}' } }],
  });
  assert.deepEqual(msgs[3], { role: 'tool', tool_call_id: 'c1', content: 'a.ts\nb.ts' });
  assert.equal(msgs[4].role, 'user');
  assert.ok(Array.isArray(msgs[4].content));
  assert.equal((msgs[4].content as any[])[1].image_url.url, 'data:image/png;base64,AQID');
});

test('toChatMessages drops images for models without image input', () => {
  const msgs = toChatMessages([{ role: 1, content: [{ value: 'hi' }, { mimeType: 'image/png', data: new Uint8Array([1]) }] }], false);
  assert.deepEqual(msgs, [{ role: 'user', content: 'hi' }]);
});

test('toChatTools fills an empty schema when the tool has none', () => {
  assert.deepEqual(toChatTools([{ name: 'now', description: 'time' }]), [
    { type: 'function', function: { name: 'now', description: 'time', parameters: { type: 'object', properties: {} } } },
  ]);
});
