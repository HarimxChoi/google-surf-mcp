#!/bin/bash
# Test copies only: runs the product's own compact command on a store. usage: run_compact.sh <store-root> <label> [backup-dir]
case "$1" in *google-surf-mcp?research*) echo "refusing the live store"; exit 1;; esac
G=./work/gs2; cd "$(git rev-parse --show-toplevel)"

SURF_RESEARCH_ROOT=$1 node --max-old-space-size=8192 build/cli.js memory compact --json > $G/res/compact-$2.json 2> $G/res/compact-$2.log; echo "exit $?" >> $G/res/compact-$2.log
