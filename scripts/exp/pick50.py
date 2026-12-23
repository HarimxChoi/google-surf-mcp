"""Picks the fixed 50-question test set from the 227 frozen queries, by search function and baseline (B0) outcome.

Function quotas: title lookup 10, document search 18, record search 10, code search 12.
Outcome buckets inside each function come from B0 ranks:
  guard      both lanes rank 1 (basic regression check)
  boundary   both lanes find it, at least one below rank 1
  fused_only fused finds, graph misses (lexical/vector side of hybrid matters)
  graph_only graph finds, fused misses (fusion drops a graph hit)
  miss       neither lane finds it in the top 10
Inside a bucket: gold lists of at most 6 ids only, then round-robin over projects, then sha256(qid) order.
"""
import collections, hashlib, json, sys

QUOTA = {
    'title':    {'graph_only': 6, 'boundary': 2, 'guard': 2},
    'document': {'fused_only': 4, 'graph_only': 4, 'boundary': 4, 'guard': 1, 'miss': 5},
    'record':   {'fused_only': 1, 'guard': 3, 'miss': 6},
    'code':     {'fused_only': 6, 'guard': 2, 'miss': 4},
}

def bucket(f, g):
    if f == 1 and g == 1: return 'guard'
    if f and g: return 'boundary'
    if f: return 'fused_only'
    if g: return 'graph_only'
    return 'miss'

def main(queries_path, b0_path, out_path):
    queries = [json.loads(l) for l in open(queries_path, encoding='utf-8')]
    ranks = {r['qid']: r['ranks'] for r in json.load(open(b0_path, encoding='utf-8'))['results']}
    pools = collections.defaultdict(list)
    for q in queries:
        if len(q['gold']) > 6: continue
        r = ranks[q['qid']]
        pools[(q['stratum'], bucket(r['fused'], r['graph']))].append(q)
    picked = []
    for stratum, quota in QUOTA.items():
        for name, n in quota.items():
            by_project = collections.defaultdict(list)
            for q in sorted(pools[(stratum, name)], key=lambda q: hashlib.sha256(q['qid'].encode()).hexdigest()):
                by_project[q['project_id']].append(q)
            chosen = []
            while len(chosen) < n and any(by_project.values()):
                for p in sorted(by_project):
                    if by_project[p] and len(chosen) < n: chosen.append(by_project[p].pop(0))
            if len(chosen) < n: sys.exit(f'{stratum}/{name}: only {len(chosen)} of {n}')
            for q in chosen: picked.append(q | {'function': stratum, 'b0_bucket': name, 'b0_ranks': ranks[q['qid']]})
    picked.sort(key=lambda q: q['qid'])
    with open(out_path, 'w', encoding='utf-8', newline='\n') as f:
        for q in picked: f.write(json.dumps(q, ensure_ascii=False) + '\n')
    print(len(picked), collections.Counter((q['function'], q['b0_bucket']) for q in picked))
    print(collections.Counter(q['project_id'][:30] for q in picked))

if __name__ == '__main__':
    main(*sys.argv[1:4])
