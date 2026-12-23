# Offline fusion tests on saved lane candidates (pool.ts). No database access.
# usage: python fuse_sim.py <queries.jsonl> <pool.jsonl> [-v]
import collections, json, re, sys

qs = {q['qid']: q for q in (json.loads(l) for l in open(sys.argv[1], encoding='utf8') if l.strip())}
pool = [p for p in (json.loads(l) for l in open(sys.argv[2], encoding='utf8') if l.strip()) if p['qid'] in qs]
RECORD = {'plan', 'experiment', 'attempt', 'task', 'method', 'decision', 'artifact', 'measurement', 'byte_ledger', 'arm', 'track', 'session'}


def uk(v):
    v = re.sub(r'^http://', 'https://', v.strip().lower())
    v = re.sub(r'^https://www\.', 'https://', v)
    return re.sub(r'/+$', '', re.sub(r'#.*$', '', v))


def norm(v): return re.sub(r'\s+', ' ', re.sub(r'[^\w]+', ' ', (v or '').lower())).strip()


def keys(h): return {k for k in (h.get('id'), h.get('rid'), h.get('rev'), uk(h['url']) if h.get('url') else None) if k}


def kind_of(h):
    i, k = str(h.get('id') or ''), h.get('kind')
    if h.get('fam') == 'code' or i.startswith('source-') or k in ('source', 'symbol'): return 'code'
    if i.startswith('catalog-') or k in RECORD: return 'record'
    if k in ('assertion', 'entity'): return 'fact'
    return 'doc'


def merged(p, weights, k=60):
    """Weighted reciprocal rank fusion; rows of different lanes join when they share the document id."""
    rows, owner = [], {}
    for lane, w in weights.items():
        seen = set()
        for rank, h in enumerate(p['lanes'].get(lane, []), 1):
            ids = keys(h) - {h.get('rev')} | ({h['id']} if h.get('id') else set())
            row = next((owner[i] for i in ids if i in owner), None)
            if row is None:
                row = {'score': 0.0, 'hits': [], 'kind': kind_of(h), 'n': len(rows)}
                rows.append(row)
            for i in ids: owner.setdefault(i, row)
            if row['n'] in seen: continue
            seen.add(row['n'])
            row['score'] += w / (k + rank)
            row['hits'].append(h)
    return sorted(rows, key=lambda r: -r['score'])


def exact_first(p, rows):
    q = norm(qs[p['qid']]['query']); u = uk(qs[p['qid']]['query'])
    hit = lambda r: any(norm(h.get('title')) == q or (h.get('url') and uk(h['url']) == u) for h in r['hits'])
    return [r for r in rows if hit(r)] + [r for r in rows if not hit(r)]


def quota(rows, slots, n=10):
    """Best rows of every kind up to its slots, then the best remaining rows; order stays by score."""
    taken, count = [], collections.Counter()
    for r in rows:
        if count[r['kind']] < slots.get(r['kind'], 0):
            taken.append(r); count[r['kind']] += 1
    taken = taken[:n] if len(taken) > n else taken
    for r in rows:
        if len(taken) >= n: break
        if r not in taken: taken.append(r)
    return taken


def rank_of(p, rows, n=10):
    gold = {uk(g) if g.startswith('http') else g for g in qs[p['qid']]['gold']}
    return next((i for i, r in enumerate(rows[:n], 1) if any(keys(h) & gold for h in r['hits'])), 0)


BASE = {'exact': 1, 'bm25': 1, 'vector': 1}
CONFIGS = {
    'base lanes only': lambda p: merged(p, BASE),
    'base + graph (current idea)': lambda p: merged(p, {**BASE, 'graph': 1}),
    '+ exact title first': lambda p: exact_first(p, merged(p, {**BASE, 'graph': 1})),
    '+ any-word lanes': lambda p: exact_first(p, merged(p, {**BASE, 'graph': 1, 'chunk_any': 1, 'source_any': 1, 'graph_any': 1})),
    '+ quotas 4/3/3': lambda p: exact_first(p, quota(exact_first(p, merged(p, {**BASE, 'graph': 1, 'chunk_any': 1, 'source_any': 1, 'graph_any': 1})), {'doc': 4, 'code': 3, 'record': 3})),
}


def report(name, fn):
    by = collections.defaultdict(list)
    for p in pool:
        f = qs[p['qid']].get('function') or qs[p['qid']].get('stratum')
        by[f].append(rank_of(p, fn(p)))
    ranks = [r for v in by.values() for r in v]
    print(f"{name:32} {sum(r > 0 for r in ranks)}/{len(ranks)} MRR {sum(1 / r for r in ranks if r) / len(ranks):.3f} | "
          + ' '.join(f"{f} {sum(r > 0 for r in v)}/{len(v)}" for f, v in by.items()))


if __name__ == '__main__':
    for name, fn in CONFIGS.items(): report(name, fn)
    if '-v' in sys.argv:
        fn = CONFIGS['+ quotas 4/3/3']
        for p in pool:
            if not rank_of(p, fn(p)):
                gold = {uk(g) if g.startswith('http') else g for g in qs[p['qid']]['gold']}
                where = {l: next((i for i, h in enumerate(v, 1) if keys(h) & gold), 0) for l, v in p['lanes'].items()}
                print('MISS', p['qid'], qs[p['qid']].get('function'), {k: v for k, v in where.items() if v}, qs[p['qid']]['query'][:80])
