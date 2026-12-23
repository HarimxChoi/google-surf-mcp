# Offline: effect of how many rows of each partial-match list enter the merge (weights as in the service).
import copy, os, sys
from importlib.machinery import SourceFileLoader
F = SourceFileLoader('fuse_search', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fuse_search.py')).load_module()
W = {'exact': 1, 'bm25': 1, 'vector': 1, 'graph': 1, 'chunk_any': 2, 'source_any': 2, 'graph_any': 2}
for k in (10, 20):
    for depth in (10, 20, 30, 50, 100):
        pool = [{**p, 'lanes': {l: h[:depth if l.endswith('_any') else 30] for l, h in p['lanes'].items()}} for p in F.S.pool]
        hits, mrr, by, n = F.score(F.rule(W, k), pool); miss = [p['qid'] for p in pool if not F.S.rank_of(p, F.rule(W, k)(p))]
        print(f'k {k} depth {depth}: {hits}/{n} MRR {mrr:.3f} {by} missed {miss}')
