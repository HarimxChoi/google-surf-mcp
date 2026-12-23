import json,itertools,re
src=open('scripts/exp/mergesim.py',encoding='utf8').read(); exec("import json,sys,collections\nL=lambda p:[json.loads(l) for l in open(p,encoding='utf8') if l.strip()]\n"+"def keys"+src.split("def keys",1)[1].split("def base")[0])
R='./test-results/res/';B='./test-data/'
sets={k:[(x,D[x['query']]['groups']) for D in [{d['query']:d for d in L(R+f'dump10-{k}-var.jsonl')}] for x in L(B+f'q2-{k}-var.jsonl')] for k in('code','record')}
ko=lambda x:bool(re.search('[가-힣]',x['query']))
def W(x,g,fw,vw,gw,dw,vec,frag):
    main=g['query']==0 or (ko(x) and g['query']==1); lane=g['lane']
    if lane.endswith('_any'): return (2 if main else vw)*{'function_any':fw,'graph_any':gw,'doc_any':dw}.get(lane,1)
    if lane=='vector': return vec if main else (vec*frag if g.get('supplied') else vec*frag/4)
    return 1 if main else (1/3 if g.get('supplied') else .08)
