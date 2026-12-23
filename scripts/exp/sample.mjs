// Samples items for the frozen query set (seeded), with gold identifier sets.
// usage: node sample.mjs <store-root> <out-dir>
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { keepAlive, openStore, q } from './db.mjs';

const [root, outDir] = process.argv.slice(2);
const db = await openStore(root);
await mkdir(outDir, { recursive: true });

function rng(seed) {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0) || 1;
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
}
function sample(rows, n, seed) {
  const rand = rng(seed);
  const copy = [...rows].sort((a, b) => a.key.localeCompare(b.key));
  for (let i = copy.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [copy[i], copy[j]] = [copy[j], copy[i]]; }
  return copy.slice(0, n);
}
const urlKey = v => v.trim().toLowerCase().replace(/^http:\/\//, 'https://').replace(/^https:\/\/www\./, 'https://').replace(/#.*$/, '').replace(/\/+$/, '');
const titleKey = v => (v ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const clip = (v, n) => (v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

async function bodies(hashes) {
  const out = new Map();
  const list = [...new Set(hashes.filter(Boolean))];
  for (let i = 0; i < list.length; i += 500) {
    const [rows] = await q(db, 'SELECT content_hash, text FROM source_body WHERE content_hash IN $h', { h: list.slice(i, i + 500) });
    for (const row of rows) out.set(row.content_hash, row.text);
  }
  return out;
}

const PLAN = [
  { project: 'project-a', doc: 70, record: 35, code: 15 },
  { project: 'project-c', doc: 25, record: 5, code: 5 },
  { project: 'project-b', doc: 15, record: 10, code: 20 },
];
const items = [];
for (const plan of PLAN) {
  const p = plan.project;
  // Documents with duplicate groups (same URL key or same title key in the project).
  const [members] = await q(db, 'SELECT document_id FROM project_document WHERE project_id = $p', { p });
  const ids = members.map(m => m.document_id);
  const docs = [];
  for (let i = 0; i < ids.length; i += 1000) {
    const [rows] = await q(db, 'SELECT document_id, title, canonical_url, content_hash, kind FROM document WHERE document_id IN $ids', { ids: ids.slice(i, i + 1000) });
    docs.push(...rows);
  }
  const byUrl = new Map(); const byTitle = new Map();
  for (const d of docs) {
    if (d.canonical_url) byUrl.set(urlKey(d.canonical_url), [...(byUrl.get(urlKey(d.canonical_url)) ?? []), d]);
    if (titleKey(d.title)) byTitle.set(titleKey(d.title), [...(byTitle.get(titleKey(d.title)) ?? []), d]);
  }
  const docPick = sample(docs.filter(d => d.title && d.content_hash).map(d => ({ ...d, key: d.document_id })), plan.doc, `${p}:doc`);
  const docText = await bodies(docPick.map(d => d.content_hash));
  for (const d of docPick) {
    const group = new Map([d, ...(byUrl.get(urlKey(d.canonical_url ?? '')) ?? []), ...(byTitle.get(titleKey(d.title)) ?? [])]
      .map(g => [g.document_id, g]));
    let text = docText.get(d.content_hash);
    if (!text) {
      const [chunks] = await q(db, 'SELECT chunk_index, text FROM chunk WHERE document_id = $d ORDER BY chunk_index LIMIT 4', { d: d.document_id });
      text = chunks.map(c => c.text).join(' ');
    }
    items.push({
      item_id: `doc:${d.document_id}`, project_id: p, stratum: 'document', title: d.title, url: d.canonical_url,
      excerpt: clip(text, 1400),
      gold: [...new Set([...group.values()].flatMap(g => [g.document_id, g.canonical_url].filter(Boolean)))],
      duplicate_group_size: group.size,
    });
  }
  // Catalog records: current revision of each asset; any revision of the asset counts.
  const [assets] = await q(db, 'SELECT asset_id, kind, current_revision_id FROM catalog_asset WHERE project_id = $p AND status != "deleted"', { p });
  const assetPick = sample(assets.filter(a => a.current_revision_id).map(a => ({ ...a, key: a.asset_id })), plan.record, `${p}:record`);
  for (const a of assetPick) {
    const [revs] = await q(db, 'SELECT revision_id, fields, body_blob_id FROM catalog_revision WHERE asset_id = $a AND project_id = $p', { a: a.asset_id, p });
    const current = revs.find(r => r.revision_id === a.current_revision_id) ?? revs.at(-1);
    let body = '';
    if (current?.body_blob_id) {
      const [blob] = await q(db, 'SELECT text FROM content_blob WHERE blob_id = $b LIMIT 1', { b: current.body_blob_id });
      body = blob[0]?.text ?? '';
    }
    const fields = current?.fields ?? {};
    items.push({
      item_id: `record:${a.asset_id}`, project_id: p, stratum: 'record', kind: a.kind,
      title: clip(String(fields.title ?? fields.name ?? a.asset_id), 200),
      excerpt: clip(`${JSON.stringify(fields)}\n${body}`, 1400),
      gold: [a.asset_id, ...revs.map(r => r.revision_id)],
    });
  }
  // Code symbols (functions, classes, methods) with their source file.
  const [symbols] = await q(db, `SELECT symbol_id, name, kind, source_entry_id, start_line, end_line FROM code_symbol
    WHERE project_id = $p AND kind IN ['function', 'class', 'method'] LIMIT 200000`, { p });
  const symPick = sample(symbols.filter(s => s.name && s.name.length > 3).map(s => ({ ...s, key: s.symbol_id })), plan.code * 3, `${p}:code`);
  const entryIds = [...new Set(symPick.map(s => s.source_entry_id))];
  const [entries] = entryIds.length ? await q(db, 'SELECT entry_id, path, root, content_hash FROM project_source_entry WHERE entry_id IN $e AND project_id = $p', { e: entryIds, p }) : [[]];
  const entryById = new Map(entries.map(e => [e.entry_id, e]));
  const codeText = await bodies(entries.map(e => e.content_hash));
  let taken = 0;
  for (const s of symPick) {
    if (taken >= plan.code) break;
    const entry = entryById.get(s.source_entry_id);
    const text = entry && codeText.get(entry.content_hash);
    if (!text) continue;
    const lines = text.split(/\r?\n/).slice(Math.max(0, (s.start_line ?? 1) - 1), Math.max((s.end_line ?? 1), (s.start_line ?? 1) + 40));
    const snippet = lines.join('\n').slice(0, 1400);
    if (snippet.length < 80) continue;
    items.push({
      item_id: `code:${s.symbol_id}`, project_id: p, stratum: 'code', title: `${entry.root}/${entry.path} :: ${s.name}`,
      excerpt: snippet, gold: [s.symbol_id, entry.entry_id, `source-${entry.content_hash.slice(0, 24)}`],
    });
    taken++;
  }
  console.error(`${p}: docs ${docs.length}, assets ${assets.length}, symbols ${symbols.length}, items so far ${items.length}`);
}
await writeFile(`${outDir}/items.jsonl`, items.map(i => JSON.stringify(i)).join('\n') + '\n');
const counts = items.reduce((m, i) => ({ ...m, [i.stratum]: (m[i.stratum] ?? 0) + 1 }), {});
console.log(JSON.stringify({ items: items.length, counts }));
await db.close();
clearInterval(keepAlive);
