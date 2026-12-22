// Key of the work a page shows, from its address alone: the same paper under its abstract, PDF and HTML pages gets one key.
// Only certain identifiers count; equal titles never do.
const TRACKING = /^(?:utm_\w+|gclid|fbclid|msclkid|mc_cid|mc_eid|igshid|ref_src)$/i;

export function identityKey(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (url.startsWith('surf:')) return url;
  let parsed: URL;
  try { parsed = new URL(url.trim()); } catch { return undefined; }
  if (!/^https?:$/.test(parsed.protocol)) return undefined;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, ''), path = parsed.pathname;
  const arxiv = /^(?:export\.)?arxiv\.org$|^ar5iv\.(?:labs\.arxiv\.)?org$/.test(host)
    && /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?\/?$/i.exec(path);
  if (arxiv) return `arxiv:${arxiv[1].toLowerCase()}`;
  if (/^(?:dx\.)?doi\.org$/.test(host) && path.startsWith('/10.')) return `doi:${decodeURIComponent(path.slice(1)).toLowerCase()}`;
  const forum = host === 'openreview.net' && /^\/(?:forum|pdf)$/.test(path) && parsed.searchParams.get('id');
  if (forum) return `openreview:${forum}`;
  const query = [...parsed.searchParams].filter(([name]) => !TRACKING.test(name))
    .sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : 1).map(([name, value]) => `${name}=${value}`).join('&');
  // Some sites choose the page in the fragment.
  const fragment = /^#[!/]/.test(parsed.hash) ? parsed.hash : '';
  return `${host}${parsed.port ? `:${parsed.port}` : ''}${path.replace(/\/+$/, '')}${query ? `?${query}` : ''}${fragment}`;
}
