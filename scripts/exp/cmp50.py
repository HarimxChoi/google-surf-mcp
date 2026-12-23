"""Compares runs on the 50-question set against B0 and V0b: R@10 and MRR per lane and function, top-10 changes, bytes."""
import json, sys

def load_rows(path):
    if path.endswith('.jsonl'):
        return [json.loads(l) for l in open(path, encoding='utf-8')], None
    d = json.load(open(path, encoding='utf-8'))
    return d['results'], d.get('bytes_after')

def main():
    qset = {json.loads(l)['qid']: json.loads(l) for l in open(sys.argv[1], encoding='utf-8')}
    base = {r['qid']: r for r in load_rows(sys.argv[2])[0] if r['qid'] in qset}
    for path in sys.argv[3:]:
        rows, size = load_rows(path)
        rows = [r for r in rows if r['qid'] in qset]
        n = len(rows)
        out = [f"{path.rsplit('/', 1)[-1]:<34} n={n:<3} bytes={size['total'] / 1e9:.3f}GB" if size else f"{path.rsplit('/', 1)[-1]:<34} n={n:<3}"]
        for lane in ('fused', 'graph'):
            rk = [r['ranks'][lane] for r in rows]
            changed = sum(1 for r in rows if r['top'][lane] != base[r['qid']]['top'][lane])
            per = {}
            for f in ('title', 'document', 'record', 'code'):
                sub = [r['ranks'][lane] for r in rows if qset[r['qid']]['function'] == f]
                if sub: per[f[:3]] = f"{sum(1 for x in sub if x) / len(sub):.2f}"
            out.append(f"{lane}: R@10 {sum(1 for x in rk if x) / n:.3f} MRR {sum(1 / x for x in rk if x) / n:.3f} top10 changed {changed} {per}")
        print(' | '.join(out))

if __name__ == '__main__':
    main()
