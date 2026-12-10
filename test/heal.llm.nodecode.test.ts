import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repairWithLLM } from '../src/heal/llm.js';

const input = {
  compressedHtml: '<html><body><div data-ved="x"><h3>r</h3></div></body></html>',
  brokenSelectors: { block: 'div.MjjYud', snippet: '.VwiC3b' },
  candidates: [
    { blockSelector: '[data-ved]', source: 'data-ved', rationale: 'stable attr' },
  ],
};

function repairResponse(asObject = false): Response {
  const args = {
    decision: 'approve_candidate',
    selector: '[data-ved]',
    rationale: 'stable attribute selector',
    confidence: 'high',
    expected_min_blocks: 8,
  };
  return new Response(JSON.stringify({
    choices: [{
      message: {
        tool_calls: [{
          function: {
            name: 'submit_selector_repair',
            arguments: asObject ? args : JSON.stringify(args),
          },
        }],
      },
    }],
  }), { status: 200 });
}

describe('repairWithLLM Nodecode provider', () => {
  const original = { ...process.env };

  beforeEach(() => {
    delete process.env.SURF_LLM_HEAL;
    delete process.env.SURF_LLM_PROVIDER;
    delete process.env.SURF_LLM_MODEL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ORCAROUTER_API_KEY;
    delete process.env.ORCA_KEY;
    delete process.env.NODECODE_API_KEY;
    delete process.env.NODECODE_BASE_URL;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...original };
  });

  it('stays off when SURF_LLM_HEAL is unset even with NODECODE_API_KEY present', async () => {
    process.env.SURF_LLM_PROVIDER = 'nodecode';
    process.env.NODECODE_API_KEY = 'sk-nc-test-key-1234';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const out = await repairWithLLM(input);
    expect(out.rationale).toMatch(/SURF_LLM_HEAL not enabled/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to mock repair when opted in without NODECODE_API_KEY', async () => {
    process.env.SURF_LLM_HEAL = 'true';
    process.env.SURF_LLM_PROVIDER = 'nodecode';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const out = await repairWithLLM(input);
    expect(out.rationale).toMatch(/no API key/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('calls Nodecode chat completions with nodecode-cyber-v1 by default and parses tool call', async () => {
    process.env.SURF_LLM_HEAL = 'true';
    process.env.SURF_LLM_PROVIDER = 'nodecode';
    process.env.NODECODE_API_KEY = 'sk-nc-test-key-1234';
    const fetchMock = vi.fn(async () => repairResponse());
    vi.stubGlobal('fetch', fetchMock);

    const out = await repairWithLLM(input);

    expect(out).toEqual({
      decision: 'approve_candidate',
      selector: '[data-ved]',
      rationale: 'stable attribute selector',
      confidence: 'high',
      expected_min_blocks: 8,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.nodecode.ai/v1/chat/completions');
    expect((options.headers as Record<string, string>).authorization).toBe('Bearer sk-nc-test-key-1234');
    const body = JSON.parse(String(options.body));
    expect(body.model).toBe('nodecode-cyber-v1');
    expect(body.max_tokens).toBe(4096);
    expect(body.tools[0].function.name).toBe('submit_selector_repair');
    expect(body.tool_choice).toEqual({
      type: 'function',
      function: { name: 'submit_selector_repair' },
    });
  });

  it('supports SURF_LLM_MODEL, NODECODE_BASE_URL override, and object tool arguments', async () => {
    process.env.SURF_LLM_HEAL = 'true';
    process.env.SURF_LLM_PROVIDER = 'nodecode';
    process.env.NODECODE_API_KEY = 'sk-nc-override-9999';
    process.env.SURF_LLM_MODEL = 'nodecode-custom-model';
    process.env.NODECODE_BASE_URL = 'http://127.0.0.1:8787';
    const fetchMock = vi.fn(async () => repairResponse(true));
    vi.stubGlobal('fetch', fetchMock);

    const out = await repairWithLLM(input);
    expect(out.selector).toBe('[data-ved]');
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8787/v1/chat/completions');
    expect(JSON.parse(String(options.body)).model).toBe('nodecode-custom-model');
  });

  it('rejects a response without the submit_selector_repair tool call', async () => {
    process.env.SURF_LLM_HEAL = 'true';
    process.env.SURF_LLM_PROVIDER = 'nodecode';
    process.env.NODECODE_API_KEY = 'sk-nc-no-tool-1234';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'plain text reply' } }],
    }), { status: 200 })));

    await expect(repairWithLLM(input)).rejects.toThrow(/expected Nodecode tool call response/);
  });

  it('redacts the API key on 401 and non-401 upstream errors', async () => {
    const secret = 'sk-nc-super-secret-value-987654';
    process.env.SURF_LLM_HEAL = 'true';
    process.env.SURF_LLM_PROVIDER = 'nodecode';
    process.env.NODECODE_API_KEY = secret;

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { message: `invalid key ${secret}` } }),
      { status: 401 },
    )));
    try {
      await repairWithLLM(input);
      throw new Error('expected 401 rejection');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).toContain('Nodecode credential was rejected (401)');
      expect(msg).toContain('[redacted]');
      expect(msg).not.toContain(secret);
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `upstream failure echoing ${secret}`,
      { status: 503 },
    )));
    try {
      await repairWithLLM(input);
      throw new Error('expected 503 rejection');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).toContain('Nodecode request failed (503)');
      expect(msg).toContain('[redacted]');
      expect(msg).not.toContain(secret);
    }
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { healthTool, type Deps } from '../src/agent.js';
import { UnifiedCache } from '../src/cache.js';
import { createCascadeState } from '../src/cascade.js';
import { loadConfig } from '../src/config.js';
import { RateLimiter } from '../src/limiter.js';
import { StrategyHealing } from '../src/strategyHealing.js';
import { Telemetry } from '../src/telemetry.js';

function makeHealthDeps(root: string): Deps {
  const config = loadConfig({ SURF_PROFILE_ROOT: root, SURF_RESEARCH: 'false' });
  return {
    config,
    cache: new UnifiedCache(config.cacheRoot),
    cascade: createCascadeState(),
    limiter: new RateLimiter(config.rateLimitPerMin),
    tel: new Telemetry(config.telemetryRoot, false),
    healing: new StrategyHealing(config.selfHealingFile, false, []),
    acquireSeqCtx: vi.fn(async () => { throw new Error('browser unavailable'); }),
    acquirePool: vi.fn(async () => { throw new Error('pool unavailable'); }),
    closeSeq: vi.fn(async () => {}),
    resetPool: vi.fn(async () => {}),
    recoverHuman: vi.fn(async () => {}),
    getPoolHealth: () => ({ warmFailures: 0, fallback: false }),
  };
}

describe('healthTool nodecode status', () => {
  const original = { ...process.env };
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'surf-nodecode-health-'));
    delete process.env.NODECODE_API_KEY;
    delete process.env.NODECODE_BASE_URL;
  });

  afterEach(() => {
    process.env = { ...original };
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('reports unconfigured, redacted configured, and invalid base URL states without echoing secrets', async () => {
    const deps = makeHealthDeps(root);

    const res1 = await healthTool(deps);
    const body1 = JSON.parse((res1.content[0] as { text: string }).text);
    expect(body1.nodecode).toEqual({
      configured: false,
      key: null,
      apiOrigin: 'https://api.nodecode.ai',
      defaultModel: 'nodecode-cyber-v1',
    });

    const secret = 'sk-nc-health-secret-0123456789';
    process.env.NODECODE_API_KEY = secret;
    const res2 = await healthTool(deps);
    const raw2 = (res2.content[0] as { text: string }).text;
    const body2 = JSON.parse(raw2);
    expect(raw2).not.toContain(secret);
    expect(body2.nodecode.configured).toBe(true);
    expect(body2.nodecode.key).toMatch(/^nodecode-key#[0-9a-f]{16}$/);
    expect(body2.nodecode.apiOrigin).toBe('https://api.nodecode.ai');
    expect(body2.nodecode.defaultModel).toBe('nodecode-cyber-v1');

    process.env.NODECODE_BASE_URL = 'http://api.nodecode.ai/v1';
    const res3 = await healthTool(deps);
    const body3 = JSON.parse((res3.content[0] as { text: string }).text);
    expect(body3.nodecode.error).toMatch(/must use HTTPS/);
  });
});
