#!/bin/sh
# Runs the measurements against a localnet that is already up (see README.md).
cd "$(dirname "$0")"
ANCHOR_WALLET=~/.config/solana/id.json ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ARCIUM_CLUSTER_OFFSET=0 exec caffeinate -i ../../agent/node_modules/.bin/tsx tests/bench.ts
