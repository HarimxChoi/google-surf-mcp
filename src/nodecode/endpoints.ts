// Nodecode Cyber v1 endpoint resolution and key redaction.

import { createHash } from 'node:crypto';

export const DEFAULT_NODECODE_API_ORIGIN = 'https://api.nodecode.ai';
export const DEFAULT_NODECODE_BASE_URL = 'https://api.nodecode.ai/v1';
export const DEFAULT_NODECODE_MODEL = 'nodecode-cyber-v1';

/** Relay path suffix appended when a configured base URL omits `/v1`. */
export const API_V1_PATH = '/v1';

export interface NodecodeEndpoints {
  apiOrigin: string;
  baseUrl: string;
  chatCompletionsUrl: string;
  modelsUrl: string;
}

export type NodecodeEnv = Record<string, string | undefined>;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function normalizeBaseUrl(value: string, label: string): { apiOrigin: string; baseUrl: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute URL`);
  }
  if (url.protocol === 'http:') {
    if (!isLoopbackHost(url.hostname)) {
      throw new Error(`${label} must use HTTPS for non-loopback origins`);
    }
  } else if (url.protocol !== 'https:') {
    throw new Error(`${label} must use HTTP or HTTPS`);
  }
  if (url.username || url.password) throw new Error(`${label} must not contain userinfo`);
  if (url.search || url.hash) throw new Error(`${label} must not contain a query or fragment`);

  const trimmedPath = url.pathname.replace(/\/+$/, '');
  const hasV1Suffix = trimmedPath === API_V1_PATH || trimmedPath.endsWith(API_V1_PATH);
  const prefixPath = hasV1Suffix ? trimmedPath.slice(0, -API_V1_PATH.length) : trimmedPath;
  const apiOrigin = `${url.origin}${prefixPath}`;
  const baseUrl = `${apiOrigin}${API_V1_PATH}`;
  return { apiOrigin, baseUrl };
}

/**
 * Resolve Nodecode API endpoints. Defaults to `https://api.nodecode.ai/v1`.
 * Non-loopback overrides must use HTTPS.
 */
export function resolveNodecodeEndpoints(env: NodecodeEnv = process.env): NodecodeEndpoints {
  const raw = env.NODECODE_BASE_URL?.trim() || DEFAULT_NODECODE_BASE_URL;
  const { apiOrigin, baseUrl } = normalizeBaseUrl(raw, 'NODECODE_BASE_URL');
  return {
    apiOrigin,
    baseUrl,
    chatCompletionsUrl: `${baseUrl}/chat/completions`,
    modelsUrl: `${baseUrl}/models`,
  };
}

/**
 * Display form for a Nodecode API key. Carries only a one-way SHA-256
 * fingerprint and zero key material, safe for logs and `health` payloads.
 */
export function redactNodecodeKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '[redacted]';
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 16);
  return `nodecode-key#${digest}`;
}

/** Lightweight format check for `sk-nc-...` API keys. */
export function looksLikeNodecodeKey(value: string): boolean {
  return /^sk-nc-[A-Za-z0-9_-]{8,}$/.test(value.trim());
}
