# All 227 questions: compare weight settings, with 5-fold cross-validation repeated 20 times (folds balanced by type).
import itertools, os, random, re, sys
import numpy as np
from importlib.machinery import SourceFileLoader
G = sys.argv[1]; sys.argv = ['x', f'{G}/queries50.jsonl,{G}/queries177.jsonl', f'{G}/res/all.dump.jsonl']
F = SourceFileLoader('fuse_dump', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fuse_dump.py')).load_module()
Q = {q: c for q, c in F.Q.items() if q in F.D}; T = {c['qid']: c.get('function') or c['stratum'] for c in Q.values()}; S50 = {c['qid'] for c in F.L(f'{G}/queries50.jsonl')}
# Rough signal, from the wording alone, that the question is about source code.
CODE = re.compile(r'\b(function|class|kernel|wrapper|template|enum|test|tests|script|module|method|header|struct|tensor|cuda|pytorch|tensorflow|python|c\+\+|extern|forward pass|returns?|instantiat\w+|decorator|config|import)\b|[a-z]_[a-z]|[a-z][A-Z]', re.I if False else 0)
code_like = lambda q: len(set(m.group(0).lower() for m in CODE.finditer(q))) >= 1
W = [dict(exact=1, bm25=1, vector=v, graph=g, doc_any=2, code_any=c, code_if=ci, graph_any=a, fragment=f, k=k)
     for c, ci, a, v, g, f, k in itertools.product((1, 1.5, 2, 3), (0, 1, 2), (1.5, 2, 3), (1, 2), (.5, 1), (0, .25), (10, 20))]
LANES = ['exact', 'bm25', 'vector', 'graph', 'doc_any', 'code_any', 'graph_any']
def table(q, f, k):
    """One row per merged item, one column per list; a row's score is the row times the weights."""
    d, cols, order = F.D[q], [], None
    for lane in LANES:
        e = F.fuse(d, {**{l: float(l == lane) for l in LANES}, 'fragment': f, 'k': k}); e_sorted = sorted(e, key=lambda x: x['n']); cols.append([x['s'] for x in e_sorted])
    first = {x['n']: i for i, x in enumerate(e)}; X = np.array(cols).T
    rows = [sorted_row for sorted_row in e_sorted]; gold = np.array([F.rank(Q[q], [x]) > 0 for x in rows])
    t = re.sub(r'\W+', ' ', q.lower()).strip(); exact = np.array([any(re.sub(r'\W+', ' ', (h.get('title') or '').lower()).strip() == t or (h.get('url') and F.norm(h['url']) == F.norm(q)) for h in x['h']) for x in rows])
    return X, gold, exact
def rank(tab, w):
    X, gold, exact = tab
    if not gold.any(): return 0
    s = np.round(X @ w, 12) + 1000 * exact; o = np.lexsort((np.arange(len(s)), -s)); return int(np.argmax(gold[o])) + 1
TAB = {(f, k): {q: table(q, f, k) for q in Q} for f in (0, .25) for k in (10, 20)}
LIKE = {q: code_like(q) for q in Q}
def run(w): return {c['qid']: rank(TAB[w['fragment'], w['k']][q], np.array([w[l] + (w.get('code_if', 0) if l == 'code_any' and LIKE[q] else 0) for l in LANES])) for q, c in Q.items()}
if __name__ == '__main__':
    R = [run(w) for w in W]
    ok = lambda r, q: 0 < r[q] <= 10
    def show(name, r):
        by = {t: f"{sum(ok(r, q) for q in T if T[q] == t)}/{sum(x == t for x in T.values())}" for t in ('document', 'record', 'code', 'title')}
        print(f"{name:26} all {sum(ok(r, q) for q in T)}/{len(T)} the 50 {sum(ok(r, q) for q in S50)} rest {sum(ok(r, q) for q in T if q not in S50)}", by, f"MRR {sum(1 / r[q] for q in T if ok(r, q)) / len(T):.3f}")
    at = lambda **x: next(i for i, w in enumerate(W) if all(w[a] == b for a, b in x.items()))
    show('weights 2/2/2', R[at(code_any=2, code_if=0, graph_any=2, vector=1, graph=1, fragment=.25, k=10)])
    show('weights 2/4/3 (reverted)', run(dict(exact=1, bm25=1, vector=1, graph=1, doc_any=2, code_any=4, graph_any=3, fragment=.25, k=10)))
    order = sorted(range(len(W)), key=lambda i: (-sum(ok(R[i], q) for q in T), -sum(1 / R[i][q] for q in T if ok(R[i], q))))
    for i in order[:5]: show('best', R[i]); print('     ', {a: b for a, b in W[i].items() if a not in ('exact', 'bm25', 'doc_any')})
    print('code-like wording:', {t: f"{sum(code_like(q) for q, c in Q.items() if T[c['qid']] == t)}/{sum(x == t for x in T.values())}" for t in ('document', 'record', 'code', 'title')})
    for name, keep in (('any setting', range(len(W))), ('no wording rule', [i for i, w in enumerate(W) if not w['code_if']])):
        rng = random.Random(0); tot = 0; picks = {}
        for _ in range(20):
            qs = sorted(T, key=lambda q: (T[q], rng.random())); fold = {q: n % 5 for n, q in enumerate(qs)}
            for k in range(5):
                tr = [q for q in qs if fold[q] != k]; b = max(keep, key=lambda i: (sum(ok(R[i], q) for q in tr), sum(1 / R[i][q] for q in tr if ok(R[i], q))))
                picks[b] = picks.get(b, 0) + 1; tot += sum(ok(R[b], q) for q in qs if fold[q] == k)
        print(f'cross-validated, {name}: {tot / 20:.1f} of {len(T)} ({tot / 20 / len(T):.1%}) on unseen folds;', len(picks), 'different picks')
