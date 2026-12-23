# usage: samefull.sh <build> <tag>. Answers of one build on fresh copies of the small store: full search on an old and a compacted store, fast search.
S=./work/same; W=$(cygpath -m $S); export QUESTIONS=$W/q-full.tsv VARIANTS=$W/v-full.jsonl
for x in plain compacted fast; do d=$S/run-$2-$x; cp -r $S/seed2 $d; [ $x = compacted ] && echo '{"version":1,"completed_at":"2026-12-22T00:00:00.000Z"}' > $d/surreal/compact.json
m=full; [ $x = fast ] && m=fast; echo -n "$x "; timeout 180 node scripts/exp/samesearch.mjs $1 $W/run-$2-$x $m $W/$2-$x.json 2>&1 | tail -4; done
