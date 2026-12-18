# Vertex OpenAI Gateway

[English](README.md) | [简体中文](README.zh-CN.md)

零依赖 **Node.js 22** 轻量网关（专为 **Google Cloud Run** 设计，`--min-instances=0`，**闲置计算费用 \$0**），把 **GCP \$300 免费试用赠金（Vertex AI）** 一键转化为标准的 **OpenAI 兼容接口**（`Base URL` + `sk-...` 密钥），直接接入 **Cursor、Cline、Roo Code、Aider** 或任意 OpenAI SDK 应用。

[![Run on Google Cloud](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run/?git_repo=https://github.com/solarisipro/vertex-openai-gateway)

---

## 为什么需要它？

Google Cloud 新客赠送的 \$300 额度走的是 **Vertex AI**（底层使用 1 小时过期的 OAuth2 令牌，没有 Google AI Studio 那种直接生成的静态 Key）。本网关部署在 Cloud Run 上，通过最小权限服务账号（`roles/aiplatform.user`）自动刷新令牌，对外暴露标准 OpenAI 接口：

- `GET /health`：公开健康检查与运行模式查看
- `GET /v1/models`：OpenAI 兼容模型列表（需 `Authorization: Bearer <KEY>`）
- `POST /v1/chat/completions`：支持 SSE 流式与非流式对话转发
- `POST /v1/images/generate`：调用 Vertex Imagen 3 / Gemini Image 生图接口

---

## GCP Cloud Shell 60 秒一键部署

1. 打开已激活 **\$300 试用赠金**（或已绑卡结算）的 Google Cloud 控制台，点击右上角 **激活 Cloud Shell** 图标。
2. 粘贴运行以下 3 行命令：

```bash
git clone https://github.com/solarisipro/vertex-openai-gateway.git
cd vertex-openai-gateway
bash deploy.sh
```

3. 等待约 60 秒部署完成，终端会输出专属的 **OpenAI Base URL**（如 `https://vertex-openai-gateway-xxxx.a.run.app/v1`）和随机生成的 **API Key**（`sk-vx-...`）。

> **费用与安全提示**
> - 脚本默认配置 `--min-instances=0`，无人调用时实例自动缩容到 0，**闲置算力成本为 \$0**；
> - 强烈建议在 GCP 控制台 `Billing -> Budgets & alerts` 设置 **\$50 / \$150 / \$250** 预算邮件提醒；
> - 请妥善保存输出的那把 `sk-vx-...` 密钥，不要提交到公开代码仓库。

---

## 客户端接入示例

### Cursor / Cline / Roo Code / Cherry Studio
- **API Provider**：`OpenAI Compatible`
- **Base URL**：`https://<你的-cloud-run-url>/v1`
- **API Key**：部署输出的 `sk-vx-...`
- **Model ID**：`gemini-2.5-pro` 或 `gemini-2.5-flash`

### Node.js / Python (`openai` SDK)

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'https://<你的-cloud-run-url>/v1',
  apiKey: process.env.VERTEX_GATEWAY_API_KEY,
});

const res = await client.chat.completions.create({
  model: 'gemini-2.5-pro',
  messages: [{ role: 'user', content: '你好，Vertex AI!' }],
});
```

### Aider CLI

```bash
export OPENAI_API_BASE="https://<你的-cloud-run-url>/v1"
export OPENAI_API_KEY="sk-vx-..."
aider --model openai/gemini-2.5-pro
```

---

## 环境变量说明

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GCP_PROJECT_ID` | — | GCP 项目 ID（Vertex AI 模式必填） |
| `GCP_LOCATION` | `us-central1` | Vertex AI 区域（如 `us-central1`、`global`） |
| `GATEWAY_API_KEY` | — | 客户端鉴权密钥（`Authorization: Bearer ...`） |
| `DEFAULT_CHAT_MODEL` | `gemini-2.5-pro` | 调用方未传模型名时的默认模型 |
| `VERTEX_MODELS` | `gemini-2.5-pro,gemini-2.5-flash,gemini-2.0-flash` | `/v1/models` 返回的模型列表（逗号分隔） |
| `GEMINI_API_KEY` | — | 可选：本地未绑卡时自动切到 AI Studio 模式调试 |

---

## 本地测试与常见问题

```bash
npm test
```

- **未绑卡本地调试（AI Studio 模式）**：
  ```bash
  export GEMINI_API_KEY="<你的 AI Studio Key>"
  export GATEWAY_API_KEY="sk-local-dev"
  npm start
  ```
- **试用账号偶发 `403 PERMISSION_DENIED`**：部分新开 \$300 试用账号对预览版模型或特定区域会触发计费权限检查，建议保持 `GCP_LOCATION=us-central1` 并优先使用正式版模型（`gemini-2.5-flash`、`gemini-2.5-pro`）。
- 更多多通道 API 路由与免费额度教程：[Solaris Notes](https://solaris-sub.xyz)
