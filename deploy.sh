#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${GCP_REGION:-us-central1}"
SERVICE_NAME="${SERVICE_NAME:-vertex-openai-gateway}"
SA_NAME="vertex-openai-gw"

if [ -z "$PROJECT_ID" ] || [ "$PROJECT_ID" = "(unset)" ]; then
  echo "Error: GCP project is not selected. Run: gcloud config set project YOUR_PROJECT_ID"
  exit 1
fi

GATEWAY_API_KEY="${GATEWAY_API_KEY:-sk-vx-$(openssl rand -hex 20)}"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

echo "==> Project: $PROJECT_ID | Region: $REGION | Service: $SERVICE_NAME"
echo "==> Enabling required GCP APIs..."
gcloud services enable \
  aiplatform.googleapis.com \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  --project "$PROJECT_ID"

echo "==> Ensuring least-privilege Service Account ($SA_EMAIL)..."
if ! gcloud iam service-accounts describe "$SA_EMAIL" --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" \
    --display-name="Vertex OpenAI Gateway" \
    --project "$PROJECT_ID"
fi

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/aiplatform.user" \
  --quiet >/dev/null

echo "==> Deploying to Cloud Run (min-instances=0, zero idle compute cost)..."
gcloud run deploy "$SERVICE_NAME" \
  --source . \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --service-account "$SA_EMAIL" \
  --allow-unauthenticated \
  --min-instances=0 \
  --max-instances=3 \
  --cpu=1 \
  --memory=512Mi \
  --timeout=180 \
  --set-env-vars="GCP_PROJECT_ID=${PROJECT_ID},GCP_LOCATION=${REGION},GATEWAY_API_KEY=${GATEWAY_API_KEY},DEFAULT_CHAT_MODEL=gemini-2.5-pro,DEFAULT_IMAGEN_MODEL=imagen-3.0-generate-002"

SERVICE_URL="$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" --format='value(status.url)')"

echo ""
echo "=========================================================="
echo " Deployed: $SERVICE_URL"
echo " OpenAI Base URL: ${SERVICE_URL}/v1"
echo " API Key (save securely): $GATEWAY_API_KEY"
echo "=========================================================="
echo ""
echo "Smoke check:"
echo "  curl -sS ${SERVICE_URL}/health"
echo "  curl -sS ${SERVICE_URL}/v1/models -H \"Authorization: Bearer ${GATEWAY_API_KEY}\""
echo "  curl -sS ${SERVICE_URL}/v1/chat/completions -H \"Authorization: Bearer ${GATEWAY_API_KEY}\" -H \"Content-Type: application/json\" -d '{\"model\":\"gemini-2.5-pro\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with OK\"}]}'"
