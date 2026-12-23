#!/bin/bash
# Test copies only: runs the product's own compact command and records its peak memory. usage: run_compact2.sh <store-root> <label>
case "$1" in *google-surf-mcp?research*) echo "refusing the live store"; exit 1;; esac
R=./test-results/res; cd "$(git rev-parse --show-toplevel)"
SURF_RESEARCH_ROOT=$1 node --max-old-space-size=8192 build/cli.js memory compact --json > $R/compact-$2.json 2> $R/compact-$2.log; echo "exit $?" >> $R/compact-$2.log
