# Same untouched questions, older against newer version, by type, with a sign test on the changed ones.
import collections, json, math, sys
L = lambda f: [json.loads(l) for l in open(f, encoding='utf8') if l.strip()]
G = sys.argv[1]; S = {c['qid']: c.get('function') or c['stratum'] for c in L(G + '/queriescheck.jsonl')}
o, n = ({r['qid']: r['ranks']['fused'] for r in L(f'{G}/res/{f}')} for f in ('V4-177.json.rows.jsonl', 'X-check.json.rows.jsonl'))
by = collections.defaultdict(lambda: [0, 0, 0]); qs = [q for q in S if q in o and q in n]
for q in qs:
    for t in (S[q], 'all'): by[t][0] += 1; by[t][1] += o[q] > 0; by[t][2] += n[q] > 0
for t, (c, a, b) in by.items():
    p = b / c; z = 1.96; m = (p + z * z / 2 / c) / (1 + z * z / c); h = z * math.sqrt(p * (1 - p) / c + z * z / 4 / c / c) / (1 + z * z / c)
    print(f'{t:9} {c:3} older {a} ({a / c:.0%}) newer {b} ({p:.0%}, likely range {m - h:.0%} to {m + h:.0%})')
g, l = [q for q in qs if n[q] and not o[q]], [q for q in qs if o[q] and not n[q]]; k = len(g) + len(l)
print('gained', g, 'lost', l, f'sign test p {min(1, 2 * sum(math.comb(k, i) for i in range(min(len(g), len(l)) + 1)) / 2 ** k):.2f}' if k else '')
