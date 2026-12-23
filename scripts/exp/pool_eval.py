# Offline check: which lane holds each gold item, and recall at several depths.
import json, sys, re, collections
qs = {json.loads(l)['qid']: json.loads(l) for l in open(sys.argv[1], encoding='utf8') if l.strip()}
pool = [json.loads(l) for l in open(sys.argv[2], encoding='utf8') if l.strip()]
def uk(v):
    v = re.sub(r'^http://', 'https://', v.strip().lower()); v = re.sub(r'^https://www\.', 'https://', v)
    return re.sub(r'/+$', '', re.sub(r'#.*$', '', v))
def keys(h): return {k for k in (h.get('id'), h.get('rid'), h.get('rev'), uk(h['url']) if h.get('url') else None) if k}
lanes = list(pool[0]['lanes'])
tab = collections.defaultdict(lambda: collections.defaultdict(list))
for p in pool:
    q = qs[p['qid']]; gold = {uk(g) if g.startswith('http') else g for g in q['gold']}; f = q.get('function') or q['stratum']
    best = {}
    for l in lanes:
        best[l] = next((i + 1 for i, h in enumerate(p['lanes'][l]) if keys(h) & gold), 0)
        tab[f][l].append(best[l]); tab['ALL'][l].append(best[l])
    any_ = min([v for v in best.values() if v] or [0]); tab[f]['ANY'].append(any_); tab['ALL']['ANY'].append(any_)
    if '-v' in sys.argv: print(p['qid'], f, {k: v for k, v in best.items() if v}, q['query'][:70])
for f, d in tab.items():
    print(f, len(d['ANY']), ' | '.join(f"{l} @10 {sum(0 < r <= 10 for r in v)} @30 {sum(0 < r <= 30 for r in v)} @100 {sum(0 < r <= 100 for r in v)}" for l, v in d.items()))
ms = collections.defaultdict(list)
for p in pool:
    for k, v in p['ms'].items(): ms[k].append(v)
print({k: (sorted(v)[len(v)//2], max(v)) for k, v in ms.items()})
