# Found in the top 10, MRR and seconds per question for one or more result files (fused lane), by question group.
import collections, json, statistics, sys
S = {json.loads(l)['qid']: json.loads(l) for l in open(sys.argv[1], encoding='utf8') if l.strip()}
base = None
for path in sys.argv[2:]:
    rows = {r['qid']: r for r in map(json.loads, open(path, encoding='utf8'))}
    r = {q: x['ranks']['fused'] for q, x in rows.items()}; t = sorted(x['ms']['fused'] / 1000 for x in rows.values())
    by = collections.defaultdict(list)
    for q, x in r.items(): by[S[q].get('function') or S[q].get('stratum')].append(x > 0)
    print(path.split('/')[-1], f"found {sum(x > 0 for x in r.values())}/{len(r)} MRR {sum(1 / x for x in r.values() if x) / len(r):.3f}",
          {k: f'{sum(v)}/{len(v)}' for k, v in by.items()}, f"median {statistics.median(t):.1f}s p90 {t[int(len(t) * .9)]:.1f}s max {t[-1]:.1f}s")
    if base:
        print('  gained', [q for q in r if r[q] and not base.get(q)], 'lost', [q for q in r if not r[q] and base.get(q)])
    print('  missed', [q for q in r if not r[q]]); base = base or r
