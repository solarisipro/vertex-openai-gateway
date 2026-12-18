/**
 * Zero-dependency GCP access token provider for Cloud Run Metadata Server
 * and local development overrides (GCP_ACCESS_TOKEN).
 */

const DEFAULT_METADATA_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

let cachedToken = '';
let cachedExpiresAtMs = 0;

export function clearTokenCache() {
  cachedToken = '';
  cachedExpiresAtMs = 0;
}

/**
 * Retrieve a valid Google Cloud OAuth access token.
 * Caches Metadata Server tokens until 5 minutes before expiry.
 */
export async function getAccessToken({ metadataUrl = DEFAULT_METADATA_URL } = {}) {
  const staticToken = String(process.env.GCP_ACCESS_TOKEN || '').trim();
  if (staticToken) {
    return staticToken;
  }

  const now = Date.now();
  if (cachedToken && now < cachedExpiresAtMs - 5 * 60 * 1000) {
    return cachedToken;
  }

  const res = await fetch(metadataUrl, {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Metadata server token request failed (HTTP ${res.status})`);
  }

  const data = await res.json();
  if (!data?.access_token) {
    throw new Error('Metadata server returned no access_token');
  }

  const expiresInSec = Number(data.expires_in || 3600);
  cachedToken = String(data.access_token);
  cachedExpiresAtMs = now + expiresInSec * 1000;
  return cachedToken;
}
