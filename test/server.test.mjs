import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGatewayHandler } from '../src/server.mjs';
import { clearTokenCache } from '../src/vertex-auth.mjs';

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('vertex-openai-gateway end-to-end with mock Vertex & Metadata servers', async () => {
  const upstreamCalls = [];
  clearTokenCache();
  delete process.env.GCP_ACCESS_TOKEN;

  const mockMetadata = await startHttpServer((req, res) => {
    if (req.headers['metadata-flavor'] !== 'Google') {
      res.writeHead(403);
      res.end('missing Metadata-Flavor');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'mock-gcp-token', expires_in: 3600 }));
  });

  const mockVertex = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    upstreamCalls.push({
      url: req.url,
      auth: req.headers.authorization,
      body,
    });

    if (req.url.endsWith('/endpoints/openapi/chat/completions')) {
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"id":"1","choices":[{"delta":{"content":"hello "}}]}\n\n');
        res.write('data: {"id":"1","choices":[{"delta":{"content":"world"}}]}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'OK_GATEWAY_REPLY',
              },
            },
          ],
        }),
      );
      return;
    }

    if (req.url.includes(':predict')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          predictions: [{ mimeType: 'image/png', bytesBase64Encoded: 'iVBORw0KGgo=' }],
        }),
      );
      return;
    }

    if (req.url.includes(':generateContent')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgoAAA=' } }],
              },
            },
          ],
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });

  const gateway = await startHttpServer(
    createGatewayHandler({
      projectId: 'demo-proj',
      location: 'us-central1',
      gatewayApiKey: 'sk-test-secret',
      vertexBaseUrl: mockVertex.url,
      metadataUrl: `${mockMetadata.url}/token`,
    }),
  );

  try {
    // 1. /health is public
    const healthRes = await fetch(`${gateway.url}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.projectIdConfigured, true);

    // 2. Unauthorized requests blocked with 401
    const unauthRes = await fetch(`${gateway.url}/v1/models`);
    assert.equal(unauthRes.status, 401);
    const wrongKeyRes = await fetch(`${gateway.url}/v1/models`, {
      headers: { Authorization: 'Bearer wrong-key' },
    });
    assert.equal(wrongKeyRes.status, 401);

    // 3. /v1/models returns OpenAI-compatible list
    const modelsRes = await fetch(`${gateway.url}/v1/models`, {
      headers: { Authorization: 'Bearer sk-test-secret' },
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    assert.equal(modelsJson.object, 'list');
    assert.ok(modelsJson.data.some((m) => m.id === 'gemini-2.5-pro'));

    // 4. Non-streaming /v1/chat/completions normalizes google/ prefix and passes OAuth token
    const chatRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.equal(chatJson.choices[0].message.content, 'OK_GATEWAY_REPLY');
    assert.equal(upstreamCalls[0].auth, 'Bearer mock-gcp-token');
    assert.equal(upstreamCalls[0].body.model, 'google/gemini-2.5-pro');

    // 5. Streaming SSE /v1/chat/completions pipes chunks cleanly
    const streamRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'x-api-key': 'sk-test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-2.5-flash',
        stream: true,
        messages: [{ role: 'user', content: 'Stream hi' }],
      }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.match(sseText, /"content":"hello "/);
    assert.match(sseText, /\[DONE\]/);

    // 6. /v1/images/generate calls Vertex Imagen predict endpoint
    const imgRes = await fetch(`${gateway.url}/v1/images/generate`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: 'Minimal editorial paper texture',
        model: 'imagen-3.0-generate-002',
        aspectRatio: '16:9',
      }),
    });
    assert.equal(imgRes.status, 200);
    const imgJson = await imgRes.json();
    assert.equal(imgJson.images[0].base64, 'iVBORw0KGgo=');
  } finally {
    gateway.server.close();
    mockVertex.server.close();
    mockMetadata.server.close();
  }
});

test('aistudio mode forwards GEMINI_API_KEY and returns 501 for /v1/images/generate', async () => {
  const captured = [];
  const mockAiStudio = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    captured.push({
      url: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-aistudio',
        choices: [{ index: 0, message: { role: 'assistant', content: 'AISTUDIO_OK' } }],
      }),
    );
  });

  const gateway = await startHttpServer(
    createGatewayHandler({
      projectId: '',
      geminiApiKey: 'AIza-mock-test-key',
      gatewayApiKey: 'sk-local-dev',
      aistudioBaseUrl: mockAiStudio.url,
    }),
  );

  try {
    const healthRes = await fetch(`${gateway.url}/health`);
    const health = await healthRes.json();
    assert.equal(health.upstreamMode, 'aistudio');

    const chatRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-local-dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'google/gemini-2.5-flash',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.equal(chatJson.choices[0].message.content, 'AISTUDIO_OK');
    assert.equal(captured[0].url, '/v1beta/openai/chat/completions');
    assert.equal(captured[0].auth, 'Bearer AIza-mock-test-key');
    assert.equal(captured[0].body.model, 'gemini-2.5-flash');

    const imgRes = await fetch(`${gateway.url}/v1/images/generate`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-local-dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'test' }),
    });
    assert.equal(imgRes.status, 501);
  } finally {
    gateway.server.close();
    mockAiStudio.server.close();
  }
});

test('/v1/search/deals forwards Google Search Grounding and parses community feasibility metadata', async () => {
  const searchCalls = [];
  clearTokenCache();
  delete process.env.GCP_ACCESS_TOKEN;

  const mockMetadata = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'mock-gcp-token', expires_in: 3600 }));
  });

  const mockVertex = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    searchCalls.push({ url: req.url, body });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '```json\n{"items":[{"title":"Verified free API tier","url":"https://x.com/example/status/123","sourceName":"X","lang":"zh","summary":"Free daily calls without card","communityComments":["Confirmed working","Daily rate limit applies"],"feasibilityHint":"verified_working","feasibilityReason":"Multiple replies confirmed"},{"title":"Bad entry","url":"not-a-url"}]}\n```',
                },
              ],
            },
            groundingMetadata: {
              groundingChunks: [{ web: { uri: 'https://x.com/example/status/123' } }],
            },
          },
        ],
      }),
    );
  });

  const gateway = await startHttpServer(
    createGatewayHandler({
      projectId: 'demo-proj',
      location: 'global',
      defaultChatModel: 'gemini-2.5-flash',
      gatewayApiKey: 'sk-search-test',
      vertexBaseUrl: mockVertex.url,
      metadataUrl: `${mockMetadata.url}/token`,
    }),
  );

  try {
    const res = await fetch(`${gateway.url}/v1/search/deals`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-search-test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'zh', maxItems: 3 }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.lang, 'zh');
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].feasibilityHint, 'verified_working');
    assert.equal(data.items[0].communityComments.length, 2);
    assert.deepEqual(data.groundingUrls, ['https://x.com/example/status/123']);
    assert.deepEqual(searchCalls[0].body.tools, [{ googleSearch: {} }]);
    assert.ok(searchCalls[0].url.includes('/gemini-2.5-flash:generateContent'));
  } finally {
    gateway.server.close();
    mockVertex.server.close();
    mockMetadata.server.close();
  }
});
