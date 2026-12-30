#!/bin/zsh
# Fails when a function of shade_pool needs more stack than Solana's 4,096 bytes a frame. The compiler only
# prints this and still builds, and the program then runs with its memory overwritten: an opt-level "s" build
# (0.6 SOL cheaper to deploy) reported success from the perps order callback and saved nothing.
# Dependencies' macro code is printed too, but it never runs on chain.
#
#   anchor build --ignore-keys 2>&1 | tee build.log; scripts/check-stack.sh build.log
[ -r "${1:-}" ] || { echo "usage: check-stack.sh <build log>"; exit 2; }
# Nothing was compiled, so there is nothing to judge.
grep -q "Compiling shade_pool" "$1" || { echo "shade_pool wasn't rebuilt in this log: touch programs/shade_pool/src/lib.rs and build again"; exit 2; }
BAD=$(grep "maximum allowed frame space" "$1" | grep -oE "Function [A-Za-z0-9_$.]*shade_pool[A-Za-z0-9_$.]*" | sort -u)
if [ -n "$BAD" ]; then echo "Too much stack. Don't deploy this build:"; echo "$BAD"; exit 1; fi
echo "Stack frames are within the limit."
