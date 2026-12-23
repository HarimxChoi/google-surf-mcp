import json,sys
L=lambda p:[json.loads(l) for l in open(p,encoding='utf8')]
q={x['qid']:x for f in('q2','q3') for x in L(f'./test-data/{f}.jsonl')}
for a in sys.argv[1:]:
    d=L(a)
    for lane in d[0]['ranks']:
        g={}
        for x in d:
            for k in(('set2' if x['qid'][0]!='n' else 'set3')+' '+q[x['qid']]['stratum'],q[x['qid']]['lang'],'all'): g.setdefault(k,[]).append(x['ranks'][lane])
        print(a.split('/')[-1][:28],lane,{k:f"{sum(0<z<=10 for z in r)}/{len(r)} first {sum(z==1 for z in r)}" for k,r in sorted(g.items())})
        print('    missed',[x['qid'] for x in d if not 0<x['ranks'][lane]<=10])
    ms=sorted(x['ms'][list(d[0]['ranks'])[0]] for x in d); print('    ms median',ms[len(ms)//2],'p90',ms[int(len(ms)*.9)],'max',ms[-1])
