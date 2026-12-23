#!/bin/bash
# usage: replay.sh <root> <limit MB> <kills> [requeue statuses]. Restarts the worker until no job is left; the first <kills> lives are killed.
case "$1" in *google-surf-mcp?research*) echo "refusing the live store"; exit 1;; esac
cd "$(git rev-parse --show-toplevel)"; Q=$4
for life in $(seq 1 40); do echo "life $life $(date +%H:%M:%S)"
  if [ $life -le $3 ]; then timeout -s KILL $((60 + 25 * life)) node scripts/exp/replay-worker.mjs "$1" $2 $Q; echo "  killed"; c=10; else node scripts/exp/replay-worker.mjs "$1" $2 $Q; c=$?; fi
  Q=; [ $c -eq 0 ] && { echo "all jobs settled"; break; }; [ $c -ne 10 ] && { echo "worker failed with $c"; [ $((++bad)) -ge 3 ] && break; }
done
