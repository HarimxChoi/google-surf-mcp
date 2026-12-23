# Are the merge weights overfitted? Pick them on a random half, score the unseen half, 400 times; compare with fixed settings.
import itertools, os, random, sys
from importlib.machinery import SourceFileLoader
sys.argv = [sys.argv[0], f'{sys.argv[1]}/queriesdev.jsonl', f'{sys.argv[1]}/res/W-dev.dump.jsonl']
F = SourceFileLoader('fuse_dump', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fuse_dump.py')).load_module()
grid = [dict(exact=1, bm25=1, vector=v, graph=g, doc_any=d, code_any=c, graph_any=a, fragment=.25, k=k)
        for d, c, a, v, g, k in itertools.product((1, 2, 3), (1, 2, 3, 4), (1, 2, 3), (1, 2), (.5, 1), (10, 20, 60))]
R = [F.score(w, F.Q)[2] for w in grid]; qs = list(R[0]); ok = [{q: 0 < r[q] <= 10 for q in qs} for r in R]
find = lambda **x: next(i for i, w in enumerate(grid) if all(w[a] == b for a, b in x.items()))
used = find(doc_any=2, code_any=4, graph_any=3, vector=1, graph=1, k=10); flat = find(doc_any=1, code_any=1, graph_any=1, vector=1, graph=1, k=60)
rng = random.Random(0); a = b = c = d = 0; T = 400
for _ in range(T):
    s = rng.sample(qs, len(qs) // 2); t = [q for q in qs if q not in set(s)]
    best = max(range(len(grid)), key=lambda i: (sum(ok[i][q] for q in s), sum(1 / R[i][q] for q in s if ok[i][q])))
    a += sum(ok[best][q] for q in s) / len(s); b += sum(ok[best][q] for q in t) / len(t); c += sum(ok[used][q] for q in t) / len(t); d += sum(ok[flat][q] for q in t) / len(t)
print(f'{len(qs)} questions, {len(grid)} weight settings')
print(f'chosen on one half: {a / T:.1%} there, {b / T:.1%} on the unseen half, gap {(a - b) / T:.1%}')
print(f'same unseen halves: weights in use {c / T:.1%}, all weights equal {d / T:.1%}')
print('range over all settings', min(sum(o.values()) for o in ok), 'to', max(sum(o.values()) for o in ok), 'of', len(qs), '; in use', sum(ok[used].values()), '; equal', sum(ok[flat].values()))
