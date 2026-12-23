// Word and vector indexes of one project, held in memory. They replace searches that scan every project in the embedded database.
import { join } from 'node:path';
import { RecordId, type Surreal } from 'surrealdb';
import type { GraphNodeRecord } from './contracts.js';
import { mapLimited, WordIndex, type WordIndexState } from './anyWords.js';
import { distinctCards, type FunctionCard } from './functionCards.js';
import { cleanSearchCache, SearchCache } from './searchCache.js';

type Row = { id: string; document_id: string; chunk_index: number };
interface DocumentWords {
  version: number;
  // Text version of every document in `words`, and the version searched now.
  members: Map<string, string>;
  current: Map<string, string>;
  rows: Row[];
  words: WordIndex;
  added?: { rows: Row[]; words: WordIndex };
}
interface DocumentVectors { version: string; model: string; ids: string[]; hashes: string[]; sources: string[]; values: Float32Array }
type Card = Omit<FunctionCard, 'text'>;
interface FunctionWords { snapshot: string; cards: Card[]; words: WordIndex }
export interface GraphWords { id: string; nodes: GraphNodeRecord[]; words: WordIndex; fresh?: { marker: string; nodes: GraphNodeRecord[]; withdrawn: Set<string | undefined>; words: WordIndex } }

const DIMENSIONS = 384, MB = 1024 * 1024;
export const graphNodeText = (node: GraphNodeRecord): string => `${node.label}\n${node.text ?? ''}`;

export class SearchIndexes {
  private readonly documents: SearchCache<DocumentWords>;
  private readonly vectors: SearchCache<DocumentVectors>;
  private readonly functions: SearchCache<FunctionWords>;
  readonly graphs: SearchCache<GraphWords>;
  // Raised by every write that changes which text of a document is searched. This process is the only writer of an embedded store.
  private readonly textVersions = new Map<string, number>();

  constructor(private readonly open: () => Promise<Surreal>, root?: string) {
    const dir = root ? join(root, 'search-cache') : undefined;
    if (dir) void cleanSearchCache(dir);
    type SavedWords = Omit<DocumentWords, 'words' | 'version' | 'current' | 'added'> & { words: WordIndexState };
    this.documents = new SearchCache<DocumentWords>({ kind: 'documents', dir, maxBytes: 256 * MB,
      bytes: value => value.words.bytes + value.rows.length * 200,
      save: ({ members, rows, words }) => ({ members, rows, words: words.state }) satisfies SavedWords,
      restore: saved => { const { members, rows, words } = saved as SavedWords; return { version: -1, members, current: members, rows, words: WordIndex.restore(words) }; } });
    this.vectors = new SearchCache<DocumentVectors>({ kind: 'vectors', dir, maxBytes: 128 * MB,
      bytes: value => value.values.byteLength + value.ids.length * 200, save: value => value, restore: saved => saved as DocumentVectors });
    this.functions = new SearchCache<FunctionWords>({ kind: 'functions', dir, maxBytes: 256 * MB,
      bytes: value => value.words.bytes + value.cards.length * 400, save: value => ({ ...value, words: value.words.state }),
      restore: saved => { const value = saved as Omit<FunctionWords, 'words'> & { words: WordIndexState }; return { ...value, words: WordIndex.restore(value.words) }; } });
    this.graphs = new SearchCache<GraphWords>({ kind: 'graphs', dir, maxBytes: 256 * MB,
      bytes: value => value.words.bytes + value.nodes.length * 1_500, save: ({ id, nodes, words }) => ({ id, nodes, words: words.state }),
      restore: saved => { const value = saved as Omit<GraphWords, 'words'> & { words: WordIndexState }; return { ...value, words: WordIndex.restore(value.words) }; } });
  }

  get bytes(): number { return this.documents.bytes + this.vectors.bytes + this.functions.bytes + this.graphs.bytes; }

  documentTextChanged(projectId: string): void { this.textVersions.set(projectId, (this.textVersions.get(projectId) ?? 0) + 1); }

  async forget(projectId: string): Promise<void> {
    for (const cache of [this.documents, this.vectors, this.functions, this.graphs]) await cache.drop(projectId);
  }

  private async loadTexts(members: Array<[document: string, set: string]>): Promise<{ rows: Row[]; texts: string[] }> {
    const db = await this.open(), rows: Row[] = [], texts: string[] = [], starts = Array.from({ length: Math.ceil(members.length / 200) }, (_, page) => page * 200);
    const pages = await mapLimited(starts, 4, async start => {
      // One statement per document uses the index; a list of documents scans the whole table.
      const bindings: Record<string, string> = {}, statements = members.slice(start, start + 200).map(([document, set], n) => {
        bindings[`d${n}`] = document;
        if (set) bindings[`s${n}`] = set;
        return `SELECT VALUE [id, document_id, chunk_index, text] FROM chunk WHERE document_id = $d${n} AND chunk_set_id = ${set ? `$s${n}` : 'NONE'}`;
      });
      return (await db.query<Array<Array<[RecordId, string, number, string]>>>(statements.join(';'), bindings).collect()).flat();
    });
    for (const [id, document_id, chunk_index, text] of pages.flat()) { rows.push({ document_id, chunk_index, id: String(id.id) }); texts.push(text); }
    return { rows, texts };
  }

  // Later changes go into a small second index until they reach a tenth of the first.
  private async documentWords(projectId: string): Promise<DocumentWords> {
    return (await this.documents.get(projectId, async held => {
      const version = this.textVersions.get(projectId) ?? 0;
      if (held?.version === version) return { value: held };
      const [list] = await (await this.open()).query<[Array<{ document_id: string; active_chunk_set_id?: string }>]>(
        "SELECT document_id, active_chunk_set_id FROM project_document WHERE project_id = $project_id AND state = 'lexical_active'",
        { project_id: projectId },
      ).collect();
      const current = new Map(list.map(row => [row.document_id, row.active_chunk_set_id ?? '']));
      const changed = held ? [...current].filter(([document, set]) => held.members.get(document) !== set) : [];
      if (held && changed.length <= Math.max(200, held.members.size / 10)) {
        const { rows, texts } = await this.loadTexts(changed);
        return { value: { ...held, version, current, added: rows.length ? { rows, words: new WordIndex(rows.length, row => texts[row]) } : undefined } };
      }
      const { rows, texts } = await this.loadTexts([...current]);
      return { value: { version, members: current, current, rows, words: new WordIndex(rows.length, row => texts[row]) }, save: true };
    }))!;
  }

  // The best passage of every matching document.
  async searchDocuments(projectId: string, words: string[][], limit: number, allowed?: Set<string>): Promise<Array<Row & { score: number }>> {
    const index = await this.documentWords(projectId), { rows, members, current, added } = index;
    const found = index.words.search(words, limit * 20, row => {
      const document = rows[row].document_id;
      return current.has(document) && current.get(document) === members.get(document) && (!allowed || allowed.has(document));
    }).map(({ row, score }) => ({ ...rows[row], score }));
    if (added) found.push(...added.words.search(words, limit * 20, row => !allowed || allowed.has(added.rows[row].document_id), index.words)
      .map(({ row, score }) => ({ ...added.rows[row], score })));
    const seen = new Set<string>();
    return found.sort((left, right) => right.score - left.score)
      .filter(({ document_id: document }) => !seen.has(document) && seen.add(document)).slice(0, limit);
  }

  private async documentVectors(projectId: string, model: string, version: string): Promise<DocumentVectors> {
    return (await this.vectors.get(projectId, async held => {
      if (held?.version === version && held.model === model) return { value: held };
      const db = await this.open(), same = held?.model === model ? held : undefined;
      const [listed] = await db.query<[Array<[RecordId, string, string]>]>(
        "SELECT VALUE [id, source_id, content_hash] FROM retrieval_vector WHERE project_id = $project_id AND embedding_model = $model AND source_family = 'document'",
        { project_id: projectId, model },
      ).collect();
      const known = new Map(same?.ids.map((id, row) => [`${id}\0${same.hashes[row]}`, row]));
      const loaded: DocumentVectors = { version, model, ids: [], hashes: [], sources: [], values: new Float32Array(listed.length * DIMENSIONS) };
      const add = (id: string, hash: string, source: string, values: ArrayLike<number>) => {
        loaded.values.set(values, loaded.ids.length * DIMENSIONS);
        loaded.ids.push(id); loaded.hashes.push(hash); loaded.sources.push(source);
      };
      // Only new and changed vectors are read from the database.
      const missing: RecordId[] = [];
      for (const [id, source, hash] of listed) {
        const row = known.get(`${String(id.id)}\0${hash}`);
        if (row === undefined) missing.push(id);
        else add(String(id.id), hash, source, same!.values.subarray(row * DIMENSIONS, (row + 1) * DIMENSIONS));
      }
      for (let index = 0; index < missing.length; index += 1_000) {
        const [rows] = await db.query<[Array<[RecordId, string, string, number[]]>]>(
          'SELECT VALUE [id, content_hash, source_id, embedding] FROM $ids WHERE id != NONE', { ids: missing.slice(index, index + 1_000) },
        ).collect();
        for (const [id, hash, source, values] of rows) add(String(id.id), hash, source, values);
      }
      return { value: loaded, save: missing.length > listed.length / 20 };
    }))!;
  }

  // Exact cosine ranking of all document vectors, one row per document. Undefined when the project has no vector of this model.
  async searchVectors(projectId: string, model: string, version: string, embedding: number[], limit: number, allowed?: Set<string>): Promise<Array<{ id: string; score: number }> | undefined> {
    const { ids, sources, values } = await this.documentVectors(projectId, model, version);
    if (!ids.length) return undefined;
    const query = Float32Array.from(embedding), best = new Map<string, { id: string; score: number }>();
    for (let row = 0; row < ids.length; row++) {
      if (allowed && !allowed.has(sources[row])) continue;
      let score = 0;
      for (let i = 0, at = row * DIMENSIONS; i < DIMENSIONS; i++) score += values[at + i] * query[i];
      if (score > (best.get(sources[row])?.score ?? -Infinity)) best.set(sources[row], { id: ids[row], score });
    }
    return [...best.values()].sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1)).slice(0, limit);
  }

  // Word matches over whole functions and file parts, copies collapsed, one hit per file.
  async searchFunctions(projectId: string, snapshot: string, words: string[][], limit: number, load: () => Promise<FunctionCard[]>, allowed?: Set<string>): Promise<Array<Card & { score: number }>> {
    const index = await this.functions.get(projectId, async held => {
      if (held?.snapshot === snapshot) return { value: held };
      const cards = distinctCards(await load());
      return { value: { snapshot, words: new WordIndex(cards.length, row => cards[row].text),
        cards: cards.map(({ text: _text, ...card }) => card) }, save: true };
    });
    const files = new Set<string>(), hits: Array<Card & { score: number }> = [];
    for (const { row, score } of index!.words.search(words, limit * 20, allowed ? row => allowed.has(index!.cards[row].entry_id) : undefined)) {
      const card = index!.cards[row];
      if (files.has(card.entry_id)) continue;
      files.add(card.entry_id);
      hits.push({ ...card, score });
      if (hits.length >= limit) break;
    }
    return hits;
  }
}
