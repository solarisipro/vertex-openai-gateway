import crypto from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { getAccessToken } from './vertex-auth.mjs';

const DEFAULT_VERTEX_MODELS = [
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
];
const DEFAULT_AISTUDIO_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
];
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function isAuthorized(req, expectedKey) {
  if (!expectedKey) return false;
  const authHeader = String(req.headers.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const apiKeyHeader = String(req.headers['x-api-key'] || '').trim();
  const candidate = bearerToken || apiKeyHeader;
  if (!candidate) return false;

  const a = Buffer.from(candidate);
  const b = Buffer.from(expectedKey);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizeModelName(rawModel, defaultModel, upstreamMode) {
  const name = String(rawModel || defaultModel || 'gemini-2.5-flash').trim();
  if (upstreamMode === 'aistudio') {
    return name.replace(/^google\//, '');
  }
  return name.includes('/') ? name : `google/${name}`;
}

function stripJsonCodeFence(text) {
  const raw = String(text || '').trim();
  const match = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = match ? match[1].trim() : raw;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return candidate.slice(firstBrace, lastBrace + 1);
  }
  return candidate;
}

/**
 * Create the Node HTTP request handler for Vertex AI or AI Studio upstream.
 */
export function createGatewayHandler(overrides = {}) {
  const projectId = overrides.projectId ?? process.env.GCP_PROJECT_ID ?? '';
  const geminiApiKey = overrides.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '';
  const explicitMode = overrides.upstreamMode ?? process.env.UPSTREAM_MODE ?? '';

  const upstreamMode =
    explicitMode === 'aistudio' || explicitMode === 'vertex'
      ? explicitMode
      : !projectId && geminiApiKey
        ? 'aistudio'
        : 'vertex';

  const location = overrides.location ?? process.env.GCP_LOCATION ?? 'us-central1';
  const imagenLocation =
    overrides.imagenLocation ??
    process.env.IMAGEN_LOCATION ??
    (location === 'global' ? 'us-central1' : location);

  const cfg = {
    upstreamMode,
    projectId,
    geminiApiKey,
    location,
    imagenLocation,
    gatewayApiKey: overrides.gatewayApiKey ?? process.env.GATEWAY_API_KEY ?? '',
    defaultChatModel:
      overrides.defaultChatModel ??
      process.env.DEFAULT_CHAT_MODEL ??
      (upstreamMode === 'aistudio' ? 'gemini-2.5-flash' : 'gemini-2.5-pro'),
    defaultImagenModel:
      overrides.defaultImagenModel ?? process.env.DEFAULT_IMAGEN_MODEL ?? 'imagen-3.0-generate-002',
    defaultImageModel:
      overrides.defaultImageModel ?? process.env.DEFAULT_IMAGE_MODEL ?? 'gemini-2.5-flash-image',
    models:
      overrides.models ??
      (process.env.VERTEX_MODELS
        ? process.env.VERTEX_MODELS.split(',').map((s) => s.trim()).filter(Boolean)
        : upstreamMode === 'aistudio'
          ? DEFAULT_AISTUDIO_MODELS
          : DEFAULT_VERTEX_MODELS),
    vertexBaseUrl: overrides.vertexBaseUrl ?? process.env.VERTEX_BASE_URL ?? '',
    aistudioBaseUrl:
      overrides.aistudioBaseUrl ??
      process.env.AISTUDIO_BASE_URL ??
      'https://generativelanguage.googleapis.com',
    metadataUrl: overrides.metadataUrl ?? process.env.METADATA_URL,
  };

  function resolveVertexBaseUrl(loc = cfg.location) {
    if (cfg.vertexBaseUrl) return cfg.vertexBaseUrl.replace(/\/+$/, '');
    const targetLoc = loc || 'us-central1';
    return targetLoc === 'global'
      ? 'https://aiplatform.googleapis.com'
      : `https://${targetLoc}-aiplatform.googleapis.com`;
  }

  async function callVertexImagen({ promptUsed, sampleCount, aspectRatio, model }) {
    const accessToken = await getAccessToken({ metadataUrl: cfg.metadataUrl });
    const base = resolveVertexBaseUrl(cfg.imagenLocation);
    const modelsToTry =
      model && model !== 'imagen-3.0-fast-generate-001'
        ? [model, 'imagen-3.0-fast-generate-001']
        : [model || 'imagen-3.0-generate-002'];

    let lastStatus = 502;
    let lastErrorText = '';
    for (let i = 0; i < modelsToTry.length; i += 1) {
      const targetModel = modelsToTry[i];
      const endpoint = `${base}/v1/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(cfg.imagenLocation)}/publishers/google/models/${encodeURIComponent(targetModel)}:predict`;
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          instances: [{ prompt: promptUsed }],
          parameters: {
            sampleCount,
            aspectRatio,
            enhancePrompt: false,
          },
        }),
        signal: AbortSignal.timeout(90000),
      });

      const rawText = await upstream.text();
      if (upstream.ok) {
        const parsed = JSON.parse(rawText);
        const images = (parsed.predictions || [])
          .filter((p) => p?.bytesBase64Encoded)
          .map((p) => ({
            mimeType: p.mimeType || 'image/png',
            base64: p.bytesBase64Encoded,
          }));
        return { ok: true, model: targetModel, images };
      }
      lastStatus = upstream.status;
      lastErrorText = rawText.slice(0, 500);
      if (upstream.status !== 404) break;
    }

    return { ok: false, status: lastStatus, errorText: lastErrorText };
  }

  async function callVertexGeminiImage({ promptUsed, aspectRatio, model }) {
    const accessToken = await getAccessToken({ metadataUrl: cfg.metadataUrl });
    const base = resolveVertexBaseUrl(cfg.location);
    const targetModel = model || cfg.defaultImageModel;
    const endpoint = `${base}/v1/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(cfg.location)}/publishers/google/models/${encodeURIComponent(targetModel)}:generateContent`;

    const attempts = aspectRatio
      ? [
          { responseModalities: ['IMAGE'], imageConfig: { aspectRatio } },
          { responseModalities: ['IMAGE'] },
        ]
      : [{ responseModalities: ['IMAGE'] }];

    let lastStatus = 502;
    let lastErrorText = '';
    for (let i = 0; i < attempts.length; i += 1) {
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: promptUsed }] }],
          generationConfig: attempts[i],
        }),
        signal: AbortSignal.timeout(90000),
      });

      const rawText = await upstream.text();
      if (upstream.ok) {
        const parsed = JSON.parse(rawText);
        const parts = parsed?.candidates?.[0]?.content?.parts || [];
        const images = [];
        for (const part of parts) {
          const inline = part?.inlineData || part?.inline_data;
          if (inline?.data) {
            images.push({
              mimeType: inline.mimeType || inline.mime_type || 'image/png',
              base64: inline.data,
            });
          }
        }
        return { ok: true, model: targetModel, images };
      }
      lastStatus = upstream.status;
      lastErrorText = rawText.slice(0, 500);
      if (upstream.status !== 400) break;
    }

    return { ok: false, status: lastStatus, errorText: lastErrorText };
  }

  async function callVertexGroundedSearch({ prompt, model }) {
    const accessToken = await getAccessToken({ metadataUrl: cfg.metadataUrl });
    const base = resolveVertexBaseUrl(cfg.location);
    const targetModel = model || cfg.defaultChatModel || 'gemini-2.5-flash';
    const endpoint = `${base}/v1/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(cfg.location)}/publishers/google/models/${encodeURIComponent(targetModel)}:generateContent`;

    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        tools: [{ googleSearch: {} }],
        generationConfig: { temperature: 0.2 },
      }),
      signal: AbortSignal.timeout(90000),
    });

    const rawText = await upstream.text();
    if (!upstream.ok) {
      return { ok: false, status: upstream.status, errorText: rawText.slice(0, 500) };
    }

    const parsed = JSON.parse(rawText);
    const candidate = parsed?.candidates?.[0] || {};
    const parts = candidate?.content?.parts || [];
    const text = parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('\n')
      .trim();
    const groundingChunks = candidate?.groundingMetadata?.groundingChunks || [];
    const groundingUrls = groundingChunks
      .map((chunk) => chunk?.web?.uri)
      .filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));

    return { ok: true, model: targetModel, text, groundingUrls: Array.from(new Set(groundingUrls)) };
  }

  async function callOpenAiUpstream(body) {
    const modelName = normalizeModelName(body.model, cfg.defaultChatModel, cfg.upstreamMode);
    const forwardBody = { ...body, model: modelName };

    if (cfg.upstreamMode === 'aistudio') {
      if (!cfg.geminiApiKey) throw new Error('GEMINI_API_KEY is not configured');
      const base = cfg.aistudioBaseUrl.replace(/\/+$/, '');
      return fetch(`${base}/v1beta/openai/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.geminiApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(forwardBody),
        signal: AbortSignal.timeout(120000),
      });
    }

    if (!cfg.projectId) throw new Error('GCP_PROJECT_ID is not configured');
    const accessToken = await getAccessToken({ metadataUrl: cfg.metadataUrl });
    const base = resolveVertexBaseUrl();
    const endpoint = `${base}/v1beta1/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(cfg.location)}/endpoints/openapi/chat/completions`;
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(forwardBody),
      signal: AbortSignal.timeout(120000),
    });
  }

  return async function handleRequest(req, res) {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        upstreamMode: cfg.upstreamMode,
        projectIdConfigured: Boolean(cfg.projectId),
        geminiKeyConfigured: Boolean(cfg.geminiApiKey),
        location: cfg.location,
        imagenLocation: cfg.imagenLocation,
        defaultChatModel: cfg.defaultChatModel,
        defaultImagenModel: cfg.defaultImagenModel,
        defaultImageModel: cfg.defaultImageModel,
      });
    }

    if (!isAuthorized(req, cfg.gatewayApiKey)) {
      return sendJson(res, 401, {
        error: { message: 'Unauthorized: invalid or missing API key', type: 'auth_error' },
      });
    }

    if (req.method === 'GET' && pathname === '/v1/models') {
      const nowSec = Math.floor(Date.now() / 1000);
      return sendJson(res, 200, {
        object: 'list',
        data: cfg.models.map((id) => ({
          id,
          object: 'model',
          created: nowSec,
          owned_by: cfg.upstreamMode === 'aistudio' ? 'google-aistudio' : 'google-vertex',
        })),
      });
    }

    let body;
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: { message: err.message, type: 'invalid_request_error' } });
      }
    }

    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      try {
        const upstream = await callOpenAiUpstream(body);
        const contentType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
        res.writeHead(upstream.status, {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
        });
        if (upstream.body) {
          Readable.fromWeb(upstream.body).pipe(res);
        } else {
          res.end();
        }
      } catch (err) {
        sendJson(res, 502, { error: { message: err.message, type: 'upstream_error' } });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/images/generate') {
      if (cfg.upstreamMode === 'aistudio') {
        return sendJson(res, 501, {
          error: {
            message: 'Imagen generation requires GCP Vertex AI mode (deploy to Cloud Run with GCP_PROJECT_ID).',
            type: 'not_implemented_in_aistudio',
          },
        });
      }

      const prompt = String(body?.prompt || '').trim();
      if (!prompt) {
        return sendJson(res, 400, { error: { message: 'prompt is required', type: 'invalid_request_error' } });
      }
      if (!cfg.projectId) {
        return sendJson(res, 500, { error: { message: 'GCP_PROJECT_ID is not configured', type: 'config_error' } });
      }

      const sampleCount = Math.min(Math.max(Number.parseInt(body?.sampleCount || '1', 10) || 1, 1), 4);
      const aspectRatio = String(body?.aspectRatio || '16:9');
      const requestedModel = String(body?.model || cfg.defaultImageModel);

      try {
        const result = requestedModel.startsWith('imagen-')
          ? await callVertexImagen({
              promptUsed: prompt,
              sampleCount,
              aspectRatio,
              model: requestedModel,
            })
          : await callVertexGeminiImage({
              promptUsed: prompt,
              aspectRatio,
              model: requestedModel,
            });
        if (!result.ok) {
          return sendJson(res, result.status, {
            error: { message: result.errorText, type: 'vertex_image_error' },
          });
        }
        return sendJson(res, 200, {
          model: result.model,
          aspectRatio,
          promptUsed: prompt,
          images: result.images,
        });
      } catch (err) {
        return sendJson(res, 502, { error: { message: err.message, type: 'upstream_error' } });
      }
    }

    if (req.method === 'POST' && pathname === '/v1/search/deals') {
      if (cfg.upstreamMode === 'aistudio') {
        return sendJson(res, 501, {
          error: {
            message: 'Grounded search requires GCP Vertex AI mode (deploy to Cloud Run with GCP_PROJECT_ID).',
            type: 'not_implemented_in_aistudio',
          },
        });
      }
      if (!cfg.projectId) {
        return sendJson(res, 500, { error: { message: 'GCP_PROJECT_ID is not configured', type: 'config_error' } });
      }

      const lang = body?.lang === 'en' ? 'en' : 'zh';
      const topicHint = String(body?.topicHint || '').trim().slice(0, 600);
      const maxItems = Math.min(Math.max(Number.parseInt(body?.maxItems || '4', 10) || 4, 1), 8);
      const targetModel = String(body?.model || cfg.defaultChatModel);

      const searchPrompt = topicHint
        ? [
            `Use Google Search to check real user replies, comments, and verification reports (both Chinese & English) for this AI/dev free-tier offer or post:`,
            `Topic/Post: ${topicHint}`,
            `Check whether users report it is still working, conditional (region/card/rate limit), or expired/patched/fake.`,
            `Return ONLY valid raw JSON (no markdown commentary) with schema:`,
            `{"items":[{"title":"...","url":"https://...","sourceName":"X / Reddit / Linux.do / ...","lang":"${lang}","summary":"...","communityComments":["..."],"feasibilityHint":"verified_working|conditional|expired_or_broken|unverified","feasibilityReason":"..."}]}`,
          ].join('\n')
        : lang === 'zh'
          ? [
              `请使用 Google Search 搜索最近 7 天内 x.com、linux.do、v2ex.com、github.com 及中文技术社区上关于「免费 AI API 额度、免费 Gemini / Claude / DeepSeek / OpenRouter、学生教育优惠、免费云资源/VPS、开源免费平替」的真实中文热门讨论或教程（最多 ${maxItems} 条）。`,
              `必须核查帖子底部评论区或网友回复（如：亲测有效、已失效、锁区、需绑卡、限速、避坑反馈），严禁收录破解版、盗版或假学籍内容。`,
              `仅输出合法原始 JSON（不要加多余解释），格式严格如下：`,
              `{"items":[{"title":"标题","url":"https://...","sourceName":"X / Linux.do / V2EX / GitHub","lang":"zh","summary":"一句话说明免费额度与门槛","communityComments":["网友实测评论1","网友实测评论2"],"feasibilityHint":"verified_working|conditional|expired_or_broken|unverified","feasibilityReason":"结合评论区说明是否仍可行及限制"}]}`,
            ].join('\n')
          : [
              `Use Google Search to find up to ${maxItems} recent (last 7 days) English discussions, threads, or announcements on x.com, reddit.com, news.ycombinator.com, github.com, or official AI/cloud blogs about FREE AI API tiers, student developer perks, always-free cloud credits, or open-source cost-saving alternatives.`,
              `Explicitly inspect bottom comments and user replies to verify whether readers confirm it works, requires a card/region/student status, or report it as expired/patched/broken. Never include piracy, cracked software, or fake ID methods.`,
              `Return ONLY valid raw JSON (no extra commentary) using this exact schema:`,
              `{"items":[{"title":"...","url":"https://...","sourceName":"X / Reddit / HN / Official Blog","lang":"en","summary":"...","communityComments":["reply 1","reply 2"],"feasibilityHint":"verified_working|conditional|expired_or_broken|unverified","feasibilityReason":"..."}]}`,
            ].join('\n');

      try {
        const result = await callVertexGroundedSearch({ prompt: searchPrompt, model: targetModel });
        if (!result.ok) {
          return sendJson(res, result.status, {
            error: { message: result.errorText, type: 'vertex_search_error' },
          });
        }
        let parsedJson = { items: [] };
        try {
          parsedJson = JSON.parse(stripJsonCodeFence(result.text));
        } catch {
          parsedJson = { items: [] };
        }
        const items = Array.isArray(parsedJson?.items)
          ? parsedJson.items
              .filter((it) => it && typeof it.url === 'string' && /^https?:\/\//i.test(it.url.trim()))
              .slice(0, maxItems)
          : [];

        return sendJson(res, 200, {
          model: result.model,
          lang,
          items,
          groundingUrls: result.groundingUrls,
        });
      } catch (err) {
        return sendJson(res, 502, { error: { message: err.message, type: 'upstream_error' } });
      }
    }

    return sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
  };
}

export function startServer() {
  const port = Number.parseInt(process.env.PORT || '8080', 10);
  const server = http.createServer(createGatewayHandler());
  server.listen(port, () => {
    console.log(`vertex-openai-gateway listening on :${port}`);
  });
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startServer();
}
