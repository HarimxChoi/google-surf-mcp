# Offline merge rules over the exact lists the service merged (SURF_EXP_DUMP). Lists: exact bm25 vector graph doc_any code_any graph_any.
import collections, itertools, json, re, sys
L = lambda f: [json.loads(l) for l in open(f, encoding='utf8') if l.strip()]
norm = lambda u: re.sub(r'/+$', '', re.sub(r'^https?://(www\.)?', '', u.strip().lower()))
Q = {c['query']: c for f in sys.argv[1].split(',') for c in L(f)}
D = {}
for d in L(sys.argv[2]): D[d['query']] = d
BASE = dict(exact=1, bm25=1, vector=1, graph=1, doc_any=2, code_any=4, graph_any=3, fragment=.25, k=20)
def fuse(d, w):
    n = max(1, len({g['query'] for g in d['groups']}) - 1); rows, owner = [], {}
    for g in d['groups']:
        gw = w[g['lane']] * (1 if g['query'] == 0 else (1 if g.get('supplied') else w['fragment']) / n); seen = set()
        for r, h in enumerate(g['rows']):
            keys = [x for x in (h.get('url'), h['id'], h.get('rec')) if x]
            e = next((owner[x] for x in keys if x in owner), None)
            if e is None: e = {'n': len(rows), 's': 0, 'h': [], 'l': []}; rows.append(e)
            for x in keys: owner.setdefault(x, e)
            e['h'].append(h)
            if e['n'] in seen: continue
            seen.add(e['n']); role = h.get('role')
            e['s'] += gw * (.75 if role == 'inventory' else 1.1 if role in ('method', 'result') else 1) / (w['k'] + r + 1)
            if g['query'] == 0: e['l'].append(f"{g['lane']}:{r + 1}")
    rows.sort(key=lambda e: (-e['s'], e['n']))
    q = re.sub(r'\W+', ' ', d['query'].lower()).strip()
    hit = lambda e: any(re.sub(r'\W+', ' ', (h.get('title') or '').lower()).strip() == q or (h.get('url') and norm(h['url']) == norm(d['query'])) for h in e['h'])
    return [e for e in rows if hit(e)] + [e for e in rows if not hit(e)]
def rank(c, rows):
    gold = {norm(g) if g.startswith('http') else g for g in c['gold']}
    return next((i for i, e in enumerate(rows, 1) if any(x in gold or (x.startswith('http') and norm(x) in gold) for h in e['h'] for x in (h['id'], h.get('rec'), h.get('rev'), h.get('url')) if x)), 0)
def score(w, qs):
    r = {c['qid']: rank(c, fuse(D[q], w)) for q, c in qs.items() if q in D}
    return sum(0 < x <= 10 for x in r.values()), sum(1 / x for x in r.values() if 0 < x <= 10) / len(r), r
if __name__ == '__main__':
    h, m, r = score(BASE, Q); print(f'as in the service {h}/{len(r)} MRR {m:.3f}', {q: x for q, x in r.items() if not 0 < x <= 10})
    for q, c in Q.items():
        if q in D and not 0 < r[c['qid']] <= 10:
            rows = fuse(D[q], BASE); print('##', c['qid'], q[:90])
            if r[c['qid']]: print('   expected at', r[c['qid']], f"{rows[r[c['qid']] - 1]['s']:.3f}", rows[r[c['qid']] - 1]['l'])
            for i in (0, 4, 8, 9): print('  ', i + 1, f"{rows[i]['s']:.3f}", (rows[i]['h'][0].get('title') or '')[:60], rows[i]['l'])
    out = []
    for doc, code, ga, v, g, f, k in itertools.product((1, 2, 3), (2, 3, 4), (1, 2, 3), (1, 2), (.5, 1), (0, .25), (5, 10, 20)):
        w = dict(exact=1, bm25=1, vector=v, graph=g, doc_any=doc, code_any=code, graph_any=ga, fragment=f, k=k); h, m, r = score(w, Q); out.append((h, m, w, r))
    out.sort(key=lambda x: (-x[0], -x[1]))
    for h, m, w, r in out[:8]: print(h, f'{m:.3f}', {a: b for a, b in w.items() if BASE[a] != b}, 'missed', [q for q, x in r.items() if not 0 < x <= 10])
    print('spread', collections.Counter(x[0] for x in out))
