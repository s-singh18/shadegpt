#!/bin/zsh
# The app's Perps page on a real shade_pool, on this machine only (README.md "The app on localnet").
#
#   scripts/perps-localnet.sh                  start everything; Ctrl-C stops what this started
#   scripts/perps-localnet.sh fund <address>   10 SOL and 5,000 test USDC
#   scripts/perps-localnet.sh price SOL -30%   hold a market at a price moved by that much
#   scripts/perps-localnet.sh price live       follow the live prices again
#   scripts/perps-localnet.sh pause | resume   stop or resume new positions
#   scripts/perps-localnet.sh cap BTC 0        announce a new limit per side, in USD; the keeper applies it
#
# PYTH=1 loads Pyth's own programs (copied from devnet) instead, and prices come only from the app posting
# them, as on devnet. It needs PYTH_API_KEY in the environment.
#
# SETUP=1 leaves perps off, for turning them on in the app as the pool's LP (a throwaway wallet it prints).
# LEGACY=1 does the same with a pool from before the hub, for moving it to the hub first.
#
# Needs a localnet build (README.md "Build and test (localnet)").
set -u
cd "${0:A:h}/.."
export ARCIUM_NO_UPDATE_CHECK=1 ARCIUM_CLUSTER_OFFSET=0
export PATH=/tmp/anchor-bin:$HOME/.local/share/solana/install/releases/4.4.2/solana-release/bin:$PATH
TSX=../../agent/node_modules/.bin/tsx
if [ $# -gt 0 ]; then exec $TSX scripts/perps-localnet.ts "$@"; fi

ID=9jq8yjLzeEJVsPUJZ3PQNoA9Ncz16F5JCu8w7K5fLcan
grep -q $ID target/idl/shade_pool.json 2>/dev/null || { echo "target/ holds no localnet build: see README.md"; exit 1; }
for port in 8899 3010; do
  if lsof -nP -tiTCP:$port -sTCP:LISTEN >/dev/null; then echo "Port $port is in use. Stop what runs there first."; exit 1; fi
done
RUNNING=$(docker ps --format '{{.Names}}') || { echo "Docker isn't running."; exit 1; }
if echo "$RUNNING" | grep -q arx; then echo "Arcium nodes are already running, so another localnet is up."; exit 1; fi

scripts/drop-stale-circuits.py || exit 1
RUN=target/perps-localnet; mkdir -p $RUN; rm -f $RUN/state.json $RUN/stdin
cp Anchor.toml $RUN/Anchor.toml # `arcium localnet` rewrites it
mkfifo $RUN/stdin; sleep 1000000 > $RUN/stdin & HOLD=$!
if [ "${PYTH:-}" = 1 ]; then
  [ -n "${PYTH_API_KEY:-}" ] || { echo "PYTH=1 needs PYTH_API_KEY"; kill $HOLD; exit 1; }
  $TSX scripts/pyth-localnet.ts > $RUN/pyth.toml || { kill $HOLD; exit 1; }
  { echo; cat $RUN/pyth.toml; } >> Anchor.toml
fi
arcium localnet --skip-build < $RUN/stdin > $RUN/localnet.log 2>&1 & NET=$!
stop() {
  trap - EXIT INT TERM
  echo "Stopping."
  # Ours: the port was free when we started.
  VALIDATOR=$(lsof -nP -tiTCP:8899 -sTCP:LISTEN)
  kill -INT $NET 2>/dev/null; sleep 4; kill $HOLD $NET 2>/dev/null
  [ -n "$VALIDATOR" ] && kill ${=VALIDATOR} 2>/dev/null
  docker compose -f artifacts/docker-compose-arx-env.yml down >/dev/null 2>&1
  cp $RUN/Anchor.toml Anchor.toml; rm -f $RUN/stdin $RUN/state.json
}
trap stop EXIT; trap 'exit 130' INT TERM
echo "Starting the localnet (about a minute; log: solana/pool/$RUN/localnet.log)"
until grep -q "Arx nodes are online" $RUN/localnet.log; do
  kill -0 $NET 2>/dev/null || { tail -20 $RUN/localnet.log; exit 1; }
  sleep 1
done
$TSX scripts/perps-localnet.ts
