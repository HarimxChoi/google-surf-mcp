"""Scores run-variant outputs: Recall@10, MRR@10, nDCG@10 per lane and stratum, paired bootstrap against a base run."""
import json
import math
import random
import sys


def metrics(rank):
    return {
        'recall': 1.0 if rank else 0.0,
        'mrr': 1.0 / rank if rank else 0.0,
        'ndcg': 1.0 / math.log2(rank + 1) if rank else 0.0,
    }


def load(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def summary(run, lane, stratum=None):
    rows = [r for r in run['results'] if stratum is None or r['stratum'] == stratum]
    out = {k: 0.0 for k in ('recall', 'mrr', 'ndcg')}
    for r in rows:
        for k, v in metrics(r['ranks'].get(lane, 0)).items():
            out[k] += v
    return {k: v / len(rows) for k, v in out.items()} | {'n': len(rows)}


def paired(base, run, lane, metric, reps=10000, seed=20261219):
    a = {r['qid']: metrics(r['ranks'].get(lane, 0))[metric] for r in base['results']}
    b = {r['qid']: metrics(r['ranks'].get(lane, 0))[metric] for r in run['results']}
    qids = sorted(set(a) & set(b))
    diffs = [b[q] - a[q] for q in qids]
    rng = random.Random(seed)
    n = len(diffs)
    boots = sorted(sum(diffs[rng.randrange(n)] for _ in range(n)) / n for _ in range(reps))
    top_changed = sum(1 for r1, r2 in zip(sorted(base['results'], key=lambda r: r['qid']),
                                          sorted(run['results'], key=lambda r: r['qid']))
                      if r1['top'].get(lane) != r2['top'].get(lane))
    return {
        'diff': sum(diffs) / n, 'lo': boots[int(0.025 * reps)], 'hi': boots[int(0.975 * reps) - 1],
        'wins': sum(d > 0 for d in diffs), 'losses': sum(d < 0 for d in diffs), 'top10_changed': top_changed,
    }


def main():
    base = load(sys.argv[1])
    runs = []
    for p in sys.argv[2:]:
        run = load(p)
        run['variant'] = run['variant'] | {'label': p.rsplit('/', 1)[-1]}
        runs.append(run)
        if run.get('rebuilt'):
            runs.append(run | {'variant': run['variant'] | {'label': run['variant']['label'] + ':rebuilt'},
                               'results': run['rebuilt']['results']})
    lanes = list(base['results'][0]['ranks'])
    strata = sorted({r['stratum'] for r in base['results']})
    report = []
    for run in [base, *runs]:
        entry = {'variant': run['variant'], 'root': run['root'],
                 'bytes_after': run['bytes_after'], 'graph_files': run.get('graph_files'),
                 'graph_rows': run.get('graph_rows'), 'open_ms': run.get('open_ms'),
                 'publishes': run.get('publishes', []), 'lanes': {}}
        for lane in lanes:
            entry['lanes'][lane] = {'all': summary(run, lane)} | {s: summary(run, lane, s) for s in strata}
            if run is not base:
                entry['lanes'][lane]['vs_base'] = {m: paired(base, run, lane, m) for m in ('recall', 'mrr', 'ndcg')}
            ms = sorted(r['ms'][lane] for r in run['results'])
            entry['lanes'][lane]['ms_p50'] = ms[len(ms) // 2]
            entry['lanes'][lane]['ms_p95'] = ms[int(len(ms) * 0.95)]
        report.append(entry)
    json.dump(report, sys.stdout, indent=1)


if __name__ == '__main__':
    main()
