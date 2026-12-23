# Offline comparison of merging rules on saved candidates. Tune on the 50; the 177 are scored only with --holdout.
import collections, itertools, sys
sys.argv = [sys.argv[0], *sys.argv[1:]]
from importlib.machinery import SourceFileLoader
import os
S = SourceFileLoader('fuse_sim', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fuse_sim.py')).load_module()
ALL = ['exact', 'bm25', 'vector', 'graph', 'chunk_any', 'source_any', 'graph_any']


def score(fn, pool=None):
    by = collections.defaultdict(list)
    for p in pool or S.pool:
        q = S.qs[p['qid']]
        by[q.get('function') or q.get('stratum')].append(S.rank_of(p, fn(p)))
    r = [x for v in by.values() for x in v]
    return sum(x > 0 for x in r), sum(1 / x for x in r if x) / len(r), {f: f"{sum(x > 0 for x in v)}/{len(v)}" for f, v in by.items()}, len(r)


def lane_floor(rows, p, lanes, per, n=10):
    """Keeps each lane's best `per` items inside the final list, then fills by fused score."""
    must = []
    for lane in lanes:
        for h in p['lanes'].get(lane, [])[:per]:
            r = next((r for r in rows if h in r['hits']), None)
            if r is not None and not any(r is m for m in must): must.append(r)
    must = sorted(must, key=lambda r: -r['score'])[:n]
    rest = [r for r in rows if not any(r is m for m in must)]
    return sorted(must + rest[:n - len(must)], key=lambda r: -r['score'])


def rule(w, k=60, floor=0, floor_lanes=('chunk_any', 'source_any', 'graph_any', 'vector', 'graph')):
    def fn(p):
        rows = S.exact_first(p, S.merged(p, w, k))
        return S.exact_first(p, lane_floor(rows, p, floor_lanes, floor)) if floor else rows
    return fn


if __name__ == '__main__':
    out = []
    for c, s, ga, v, g, k, fl in itertools.product((1, 2, 3), (1, 2, 3), (1, 2), (1, 2), (0.5, 1), (10, 60), (0, 1, 2)):
        w = {'exact': 1, 'bm25': 1, 'vector': v, 'graph': g, 'chunk_any': c, 'source_any': s, 'graph_any': ga}
        hits, mrr, by, n = score(rule(w, k, fl))
        out.append((hits, round(mrr, 3), f"chunk_any {c} source_any {s} graph_any {ga} vector {v} graph {g} k {k} floor {fl}", by))
    out.sort(key=lambda r: (-r[0], -r[1]))
    for r in out[:12]: print(f"{r[0]}/{len(S.pool)} MRR {r[1]} {r[2]} {r[3]}")
    print('median rule', sorted(r[0] for r in out)[len(out) // 2])
