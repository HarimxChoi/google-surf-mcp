# usage: sameall.sh <build> <tag>. Compares a build with the recorded answers.
S=./work/same; W=$(cygpath -m $S); bash scripts/exp/samefull.sh $1 $2
timeout 280 node scripts/exp/samesearch.mjs $1 ./test-data/live3 fast $W/$2-live.json 40 2>&1 | tail -3
for x in plain compacted fast; do node scripts/exp/samediff.mjs $W/b1-$x.json $W/$2-$x.json; done; node scripts/exp/samediff.mjs $W/base-fast1.json $W/$2-live.json
