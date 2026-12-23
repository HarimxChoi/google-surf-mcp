exec(open('scripts/exp/tune.py',encoding='utf8').read())
P=dict(fw=2,vw=1,gw=1,dw=1,vec=2,frag=.33)
is_code=lambda e:'/files/' in (e['h'].get('url') or '')
for name,p,k in(('merged',P,5),('merged k10',P,10),('vw .5',{**P,'vw':.5},5)):
    for n,s in sets.items():
        mixed=[];own=[]
        for x,G in s:
            E=fuse(G,lambda g:W(x,g,**p),k); mixed.append(rank(x,E)); own.append(rank(x,[e for e in E if is_code(e)==(n=='code')]))
        f=lambda z:f"top5 {sum(0<a<=5 for a in z)} top10 {sum(0<a<=10 for a in z)} top15 {sum(0<a<=15 for a in z)} top20 {sum(0<a<=20 for a in z)} first {sum(a==1 for a in z)}"
        print(name,n,len(s),'| one list:',f(mixed),'| separate lists:',f(own))
        if name=='merged': print('   not in own top10',[x['qid'] for (x,_),a in zip(s,own) if not 0<a<=10])
