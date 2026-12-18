# Vertex OpenAI Gateway

[English](README.md) | [简体中文](README.zh-CN.md)

Zero-dependency **Node.js 22** gateway designed for **Google Cloud Run** (`--min-instances=0`, **$0 idle cost**). It turns your **GCP \$300 free trial credits (Vertex AI)** into a standard **OpenAI-compatible API** (`Base URL` + `sk-...` Bearer Key) for **Cursor, Cline, Roo Code, Aider**, or any OpenAI SDK app.

[![Run on Google Cloud](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run/?git_repo=https://github.com/solarisipro/vertex-openai-gateway)

---

## Why This Exists

Google Cloud's \$300 free trial unlocks **Vertex AI**, which authenticates via short-lived OAuth2 tokens (1-hour expiry) rather than a static `sk-...` API key. This lightweight proxy runs on Cloud Run using its least-privilege Metadata Server service account (`roles/aiplatform.user`) and exposes:

- `GET /health` — public health and mode check
- `GET /v1/models` — OpenAI-compatible model list (`Authorization: Bearer <KEY>`)
- `POST /v1/chat/completions` — streaming SSE & non-streaming chat proxy
- `POST /v1/images/generate` — Vertex Imagen 3 / Gemini Image endpoint

---

## 60-Second Deployment in GCP Cloud Shell

1. Open your Google Cloud project that has active **\$300 trial credits** (or billing enabled), then click the **Activate Cloud Shell** icon in the top-right corner of the console.
2. Run:

```bash
git clone https://github.com/solarisipro/vertex-openai-gateway.git
cd vertex-openai-gateway
bash deploy.sh
```

3. When finished, the terminal prints your **OpenAI Base URL** (`https://vertex-openai-gateway-xxxx.a.run.app/v1`) and a randomly generated **API Key** (`sk-vx-...`).

> **Cost & Security Tips**
> - Cloud Run scales to zero (`--min-instances=0`), so idle compute cost is **\$0**.
> - Set **Billing -> Budgets & alerts** thresholds (e.g. **\$50 / \$150 / \$250**) so you never overrun trial credits unexpectedly.
> - Save the generated `sk-vx-...` key securely; anyone with that key can call your gateway.

---

## Client Configuration Examples

### Cursor / Cline / Roo Code / Cherry Studio
- **API Provider**: `OpenAI Compatible`
- **Base URL**: `https://<your-cloud-run-url>/v1`
- **API Key**: `sk-vx-...`
- **Model ID**: `gemini-2.5-pro` or `gemini-2.5-flash`

### Node.js / Python (`openai` SDK)

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'https://<your-cloud-run-url>/v1',
  apiKey: process.env.VERTEX_GATEWAY_API_KEY,
});

const res = await client.chat.completions.create({
  model: 'gemini-2.5-pro',
  messages: [{ role: 'user', content: 'Hello from Vertex AI!' }],
});
```

### Aider CLI

```bash
export OPENAI_API_BASE="https://<your-cloud-run-url>/v1"
export OPENAI_API_KEY="sk-vx-..."
aider --model openai/gemini-2.5-pro
```

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GCP_PROJECT_ID` | — | GCP Project ID (required for Vertex AI mode) |
| `GCP_LOCATION` | `us-central1` | Vertex AI region (`us-central1`, `global`, etc.) |
| `GATEWAY_API_KEY` | — | Bearer key required by clients (`Authorization: Bearer ...`) |
| `DEFAULT_CHAT_MODEL` | `gemini-2.5-pro` | Fallback chat model when omitted by caller |
| `VERTEX_MODELS` | `gemini-2.5-pro,gemini-2.5-flash,gemini-2.0-flash` | Comma-separated models returned by `/v1/models` |
| `GEMINI_API_KEY` | — | Optional AI Studio key for local dev without GCP billing |

---

## Local Development & Troubleshooting

```bash
npm test
```

- **Local AI Studio mode (no GCP project required)**:
  ```bash
  export GEMINI_API_KEY="<your-ai-studio-key>"
  export GATEWAY_API_KEY="sk-local-dev"
  npm start
  ```
- **Intermittent `403 PERMISSION_DENIED` on trial accounts**: Some GCP trial billing accounts enforce regional or eligible-account checks on newer preview models. Try switching `GCP_LOCATION=us-central1` and sticking to GA models (`gemini-2.5-flash`, `gemini-2.5-pro`).
- Further reading & multi-provider failover guides: [Solaris Notes](https://solaris-sub.xyz)
