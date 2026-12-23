# Offline merge test on dumped lists. usage: mergesim.py <queries.jsonl> <dump.jsonl> <rows.jsonl>
import json,sys,collections
L=lambda p:[json.loads(l) for l in open(p,encoding='utf8') if l.strip()]
q=L(sys.argv[1]); D={x['query']:x['groups'] for x in L(sys.argv[2])}; got={x['qid']:x['ranks']['fused'] for x in L(sys.argv[3])}
def keys(h): return [k for k in (h.get('url'),h.get('id'),h.get('rec')) if k]
def fuse(groups,w,k=10):
    E=[];own={}
    for g in groups:
        ww=w(g); seen=set()
        if ww<=0: continue
        for pos,h in enumerate(g['rows']):
            ks=keys(h); e=next((own[x] for x in ks if x in own),None)
            if e is None: e={'s':0,'n':len(E),'h':h,'best':99}; E.append(e)
            for x in ks: own.setdefault(x,e)
            if e['n'] in seen: continue
            seen.add(e['n']); e['s']+=ww/(k+pos+1); e['best']=min(e['best'],pos+1)
    return sorted(E,key=lambda e:(-e['s'],e['n']))
def rank(x,E):
    g=set(x['gold'])
    return next((i+1 for i,e in enumerate(E) if g&{e['h'].get('id'),e['h'].get('rec'),e['h'].get('rev'),(e['h'].get('url') or '').split('/')[-1]}),0)
def base(g):
    if g['lane'].endswith('_any'): return 2
    return 1 if g['query']==0 else (1 if g.get('supplied') else .25/max(1,1))
V={'current':base}
V['function x2']=lambda g:4 if g['lane']=='function_any' else base(g)
V['function x1.5']=lambda g:3 if g['lane']=='function_any' else base(g)
V['no bm25/exact fragments']=lambda g:0 if g['query'] and not g.get('supplied') else base(g)
V['any 1']=lambda g:1 if g['lane'].endswith('_any') else base(g)
for n,w in V.items():
    for k in (5,10,30):
        R={x['qid']:rank(x,fuse(D[x['query']],w,k)) for x in q if x['query'] in D}
        print(f"{n:26} k={k:3} top10 {sum(0<r<=10 for r in R.values())} top20 {sum(0<r<=20 for r in R.values())} first {sum(r==1 for r in R.values())}")
        if n=='current' and k==10: C=R
print('actual top10',sum(0<r<=10 for r in got.values()),'first',sum(r==1 for r in got.values())); print({i:(r,got[i]) for i,r in C.items() if (0<r<=10)!=(0<got[i]<=10)})
