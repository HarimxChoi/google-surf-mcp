# Which lists can be left out? usage: ablate.py <name=queries,dump> ...
import sys; sys.argv,args=[sys.argv[0]]+['']*3,sys.argv[1:]
import json,importlib.util,io,contextlib
src=open('scripts/exp/mergesim.py',encoding='utf8').read().split("q=L(sys.argv[1])")[0]+"\n"+"def keys"+open('scripts/exp/mergesim.py',encoding='utf8').read().split("def keys",1)[1].split("V={'current'")[0]
exec(src)
drops={'none':[],'bm25':['bm25'],'bm25+exact':['bm25','exact'],'code_any':['code_any'],'graph_any':['graph_any'],'doc_any':['doc_any'],'vector':['vector'],'graph':['graph'],'function_any':['function_any'],'bm25,code_any':['bm25','code_any'],'bm25,graph':['bm25','graph'],'bm25,code_any,graph':['bm25','code_any','graph'],'bm25,code_any,graph,graph_any':['bm25','code_any','graph','graph_any']}
for n,d in drops.items():
    out=[]
    for a in args:
        name,rest=a.split('=');qp,dp=rest.split(',');q=L(qp);D={x['query']:x['groups'] for x in L(dp)}
        for fw in (1,2):
            w=lambda g:0 if g['lane'] in d else base(g)*(fw if g['lane']=='function_any' else 1)
            R=[rank(x,fuse(D[x['query']],w)) for x in q if x['query'] in D]; out.append(f"{name} f{fw}: {sum(0<r<=10 for r in R)}/{len(R)} first {sum(r==1 for r in R)}")
    print(f"without {n:32}",' | '.join(out))
