p='vendor/transformers.node.min.mjs'; s=open(p,encoding='utf8',newline='').read()
a='this.trie=new rP,this.trie.extend(this.vocab),this.fuse_unk=!0}'; b='a=e.slice(s).join(""),i=this.trie.common_prefix_search(a)'
assert s.count(a)==1 and s.count(b)==1
s=s.replace(a,'this.trie=new rP,this.trie.extend(this.vocab),this.max_piece=this.vocab.reduce((n,o)=>Math.max(n,QI(o)),1),this.fuse_unk=!0}').replace(b,'a=e.slice(s,s+this.max_piece).join(""),i=this.trie.common_prefix_search(a)')
open(p,'w',encoding='utf8',newline='').write(s); print('patched')
