import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NODECODE_API_ORIGIN,
  DEFAULT_NODECODE_BASE_URL,
  DEFAULT_NODECODE_MODEL,
  looksLikeNodecodeKey,
  redactNodecodeKey,
  resolveNodecodeEndpoints,
} from '../src/nodecode/endpoints.js';

describe('nodecode endpoints', () => {
  it('defaults to https://api.nodecode.ai/v1 and nodecode-cyber-v1', () => {
    const endpoints = resolveNodecodeEndpoints({});
    expect(endpoints.apiOrigin).toBe(DEFAULT_NODECODE_API_ORIGIN);
    expect(endpoints.baseUrl).toBe(DEFAULT_NODECODE_BASE_URL);
    expect(endpoints.chatCompletionsUrl).toBe('https://api.nodecode.ai/v1/chat/completions');
    expect(endpoints.modelsUrl).toBe('https://api.nodecode.ai/v1/models');
    expect(DEFAULT_NODECODE_MODEL).toBe('nodecode-cyber-v1');
  });

  it('accepts custom HTTPS origins with or without a /v1 suffix', () => {
    const withV1 = resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'https://proxy.example.com/custom/v1/' });
    expect(withV1.apiOrigin).toBe('https://proxy.example.com/custom');
    expect(withV1.baseUrl).toBe('https://proxy.example.com/custom/v1');
    expect(withV1.chatCompletionsUrl).toBe('https://proxy.example.com/custom/v1/chat/completions');

    const withoutV1 = resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'https://proxy.example.com/' });
    expect(withoutV1.apiOrigin).toBe('https://proxy.example.com');
    expect(withoutV1.baseUrl).toBe('https://proxy.example.com/v1');
    expect(withoutV1.modelsUrl).toBe('https://proxy.example.com/v1/models');
  });

  it('allows plain HTTP only for loopback hosts', () => {
    for (const host of ['http://127.0.0.1:8080/v1', 'http://localhost:8080', 'http://[::1]:8080/v1']) {
      const endpoints = resolveNodecodeEndpoints({ NODECODE_BASE_URL: host });
      expect(endpoints.chatCompletionsUrl).toMatch(/\/v1\/chat\/completions$/);
    }
    expect(() => resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'http://api.nodecode.ai/v1' }))
      .toThrow(/must use HTTPS for non-loopback origins/);
  });

  it('rejects malformed URLs, non-HTTP schemes, userinfo, query strings, and fragments', () => {
    expect(() => resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'not-a-url' }))
      .toThrow(/must be an absolute URL/);
    expect(() => resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'ftp://api.nodecode.ai/v1' }))
      .toThrow(/must use HTTP or HTTPS/);
    expect(() => resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'https://user:pass@api.nodecode.ai/v1' }))
      .toThrow(/must not contain userinfo/);
    expect(() => resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'https://api.nodecode.ai/v1?x=1' }))
      .toThrow(/must not contain a query or fragment/);
    expect(() => resolveNodecodeEndpoints({ NODECODE_BASE_URL: 'https://api.nodecode.ai/v1#frag' }))
      .toThrow(/must not contain a query or fragment/);
  });

  it('redacts API keys to a one-way fingerprint without leaking key material', () => {
    const sample = 'sk-nc-secret-token-1234567890';
    const redacted = redactNodecodeKey(sample);
    expect(redacted).toMatch(/^nodecode-key#[0-9a-f]{16}$/);
    expect(redacted).not.toContain('sk-nc-');
    expect(redacted).not.toContain('secret');
    expect(redactNodecodeKey('   ')).toBe('[redacted]');
    expect(looksLikeNodecodeKey(sample)).toBe(true);
    expect(looksLikeNodecodeKey('sk-other-12345678')).toBe(false);
  });
});
