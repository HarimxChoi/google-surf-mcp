"""Answers in the top 10 per run. usage: tally2.py <label=run.json>..."""
import json, statistics, sys
for arg in sys.argv[1:]:
    label, path = arg.split('=', 1); rows = [json.loads(l) for l in open(path, encoding='utf-8') if l.strip()] if path.endswith('.jsonl') else json.load(open(path, encoding='utf-8'))['results']
    for lane in rows[0]['ranks']:
        ms = sorted(r['ms'][lane] for r in rows)
        print(f"{label:28} {lane:6} n={len(rows):3} top10={sum(1 for r in rows if r['ranks'][lane]):3} first={sum(1 for r in rows if r['ranks'][lane] == 1):3} median={statistics.median(ms):.0f} ms p95={ms[int(len(ms) * .95) - 1]} max={ms[-1]}")
