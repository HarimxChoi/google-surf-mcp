// Turns the redirect addresses of a results page into the addresses of the pages themselves.
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function externalHttpUrl(value: string, base?: string): string | undefined {
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.hostname === 'www.google.com' || url.hostname === 'accounts.google.com') return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

interface RedirectResolution {
  url?: string;
  reason?: string;
}

function googleRedirect(value: string, base?: string): URL | undefined {
  try {
    const url = new URL(value, base);
    return url.origin === 'https://www.google.com' && !url.username && !url.password
      && (url.pathname === '/goto' || url.pathname === '/url') ? url : undefined;
  } catch { return undefined; }
}

function delayedRedirect(html: string): { delay: number; target: string } | undefined {
  // Parse only Google's declarative refresh; never execute redirect-page scripts.
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attributes = new Map([...tag.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
      .map((match) => [match[1].toLowerCase(), match[2] ?? match[3]]));
    if (attributes.get('http-equiv')?.toLowerCase() !== 'refresh') continue;
    const refresh = attributes.get('content')?.match(/^\s*(\d+(?:\.\d+)?)\s*;\s*url\s*=\s*(.+?)\s*$/i);
    if (refresh) return { delay: Number(refresh[1]) * 1000, target: refresh[2].replace(/&amp;/g, '&') };
  }
  return undefined;
}

export async function resolveGoogleResult(
  value: string,
  fetchFn: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<RedirectResolution> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { reason: 'invalid_url' };
  }
  if (url.hostname !== 'www.google.com') return { url: externalHttpUrl(value) };
  if (!googleRedirect(value)) return { reason: 'unsupported_google_url' };
  const visited = new Set<string>();
  const deadline = Date.now() + 15_000;
  for (let hop = 0; hop < 3; hop++) {
    if (visited.has(url.href)) return { reason: 'redirect_loop' };
    visited.add(url.href);
    const direct = url.searchParams.get('q') || url.searchParams.get('url');
    const directUrl = direct ? externalHttpUrl(direct) : undefined;
    if (directUrl) return { url: directUrl };
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { reason: 'redirect_deadline' };
      const response = await fetchFn(url, {
        redirect: 'manual', signal: AbortSignal.timeout(Math.min(3_000, remaining)),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) return { reason: 'missing_location' };
        const external = externalHttpUrl(location, url.href);
        if (external) return { url: external };
        const next = googleRedirect(location, url.href);
        if (!next) return { reason: 'unsupported_google_redirect' };
        url = next;
        continue;
      }
      if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')) {
        await response.body?.cancel();
        return { reason: `redirect_http_${response.status}` };
      }
      const reader = response.body?.getReader();
      let html = '';
      if (reader) {
        const decoder = new TextDecoder();
        try {
          while (html.length < 32_768 && !/<\/head>/i.test(html)) {
            const part = await reader.read();
            if (part.done) break;
            html += decoder.decode(part.value, { stream: true });
          }
        } finally { await reader.cancel(); }
      }
      const refresh = delayedRedirect(html.slice(0, 32_768));
      const next = refresh && googleRedirect(refresh.target, url.href);
      if (!refresh || !next) return { reason: 'verification_required' };
      if (refresh.delay > 8_000 || Date.now() + refresh.delay >= deadline || hop === 2) {
        return { reason: 'verification_pending' };
      }
      await wait(refresh.delay);
      url = next;
    } catch {
      return { reason: 'redirect_request_failed' };
    }
  }
  return { reason: 'redirect_hop_limit' };
}

// The links of one results page, one after the other. Google answers the first few and then asks to verify the visitor. That check is
// for people, so from then on the remaining links stay as they are: they open in a browser.
export class GoogleLinks {
  constructor(private closed = false, private readonly resolve: (value: string) => Promise<RedirectResolution> = resolveGoogleResult) {}

  async address(value: string): Promise<{ url?: string; hidden?: true; reason?: string }> {
    if (this.closed && isGoogleLink(value)) return { url: value, hidden: true };
    const found = await this.resolve(value);
    if (found.url || !isGoogleLink(value) || found.reason === 'unsupported_google_redirect') return found;
    this.closed = true;
    return { url: value, hidden: true, reason: found.reason };
  }
}

export const isGoogleLink = (value: string): boolean => Boolean(googleRedirect(value));

export async function resolveGoogleResultUrl(value: string, fetchFn: typeof fetch = fetch): Promise<string | undefined> {
  return (await resolveGoogleResult(value, fetchFn)).url;
}
