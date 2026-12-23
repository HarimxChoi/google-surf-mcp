import json,sys
B='./test-data/'; q={x['qid']:x for x in map(json.loads,open(B+'q2.jsonl',encoding='utf8'))}
def load(p): return {x['qid']:x['ranks']['fused'] for x in map(json.loads,open(p,encoding='utf8'))}
arms={a.split('=')[0]:load(a.split('=')[1]) for a in sys.argv[1:]}; base=next(iter(arms.values()))
for g in sorted({(x['stratum'],x['project_id'][:22]) for x in q.values()})+[('code',''),('record','')]:
    ids=[i for i,x in q.items() if x['stratum']==g[0] and x['project_id'].startswith(g[1])]
    print(f"{g[0]:7}{g[1]:23}n={len(ids):3}", ' | '.join(f"{n}: top10 {sum(0<r.get(i,0)<=10 for i in ids)}, first {sum(r.get(i,0)==1 for i in ids)}, +{sum(0<r.get(i,0)<=10 and not 0<base.get(i,0)<=10 for i in ids)}/-{sum(0<base.get(i,0)<=10 and not 0<r.get(i,0)<=10 for i in ids)}" for n,r in arms.items()))
