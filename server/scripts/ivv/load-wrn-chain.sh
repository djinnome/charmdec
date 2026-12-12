#!/usr/bin/env bash
# IV&V Test 1B prerequisite: load Hans-Martin Will's WRN encoding (Chan et al.
# 2019) into a running Eigenius stack, on its own branch, so CharmDec can import
# it and run the reference check (`npm run ivv:wrn-ref`).
#
# This wraps eigenius/demo/wrn-helicase/run.sh without modifying it:
#   1. It builds the R worker image with `docker build` from the Dockerfile that
#      `eigenius env build --language r` generates. That command expects
#      `buildah`; on macOS with Docker Desktop, Docker is the practical builder.
#      The image ID is the `sha256:` digest the substrate resolves.
#   2. It creates the branch from main's head if it does not exist.
#   3. It runs a copy of run.sh whose `eig` passes `--branch` to every
#      subcommand, so nothing lands on main.
#
# Prerequisites:
#   - the Eigenius stack (`docker compose up -d` in the Eigenius repo)
#   - `experiments/publications/wrn-helicase/data/fetch.sh` run in that repo,
#     including large/DepMap_18Q4_data.rds
#   - a Linux build of libeigenius_r_worker.so for the container architecture
#   - about 10 GB of free disk (the R image is about 6 GB)
#
# Usage:
#   EIGENIUS_DIR=~/Projects/Proposals/ARPA-H/eigenius \
#   R_WORKER_SO=/tmp/wrn-rworker/libeigenius_r_worker.so \
#     server/scripts/ivv/load-wrn-chain.sh [branch=wrn-helicase]

set -euo pipefail

EIGENIUS_DIR="${EIGENIUS_DIR:-$HOME/Projects/Proposals/ARPA-H/eigenius}"
BRANCH="${1:-wrn-helicase}"
ENDPOINT="${EIGENIUS_ENDPOINT:-http://localhost:50051}"
R_WORKER_SO="${R_WORKER_SO:-$EIGENIUS_DIR/target/release/libeigenius_r_worker.so}"
WORK="$(mktemp -d -t wrn-chain-XXXXXX)"

cd "$EIGENIUS_DIR"
cargo build -q -p eigenius-cli
EIG="$EIGENIUS_DIR/target/debug/eigenius"

if [ -z "${R_IMAGE_DIGEST:-}" ]; then
  echo "Generating the R image build context..." >&2
  # env build writes the deterministic context, then fails without buildah.
  "$EIG" --endpoint "$ENDPOINT" env build --language r --bioc-version 3.18 \
      --r-package limma --r-package fgsea --r-package lme4 --r-package emmeans \
      --r-driver crates/eigenius-r-worker/r/EigeniusRWorker.R \
      --r-cdylib "$R_WORKER_SO" --depot "$WORK" >/dev/null 2>&1 || true
  [ -f "$WORK/build-context-r/Dockerfile" ] || { echo "ERROR: no R build context generated" >&2; exit 1; }
  docker build -q -t eigenius-r-worker:wrn-3.18 "$WORK/build-context-r" >&2
  R_IMAGE_DIGEST="$(docker image inspect eigenius-r-worker:wrn-3.18 --format '{{.Id}}')"
fi
echo "R image: $R_IMAGE_DIGEST" >&2

if ! "$EIG" --endpoint "$ENDPOINT" branch show "$BRANCH" >/dev/null 2>&1; then
  MAIN_HEAD="$("$EIG" --endpoint "$ENDPOINT" branch list 2>/dev/null | awk '$1=="main"{print $2}')"
  "$EIG" --endpoint "$ENDPOINT" branch create --from "$MAIN_HEAD" "$BRANCH"
fi

# Branch-aware copy of the demo: same steps, every eig subcommand gets --branch.
python3 - "$EIGENIUS_DIR" "$WORK/run-branch.sh" <<'EOF'
import sys
repo, dst = sys.argv[1], sys.argv[2]
s = open(f"{repo}/demo/wrn-helicase/run.sh").read()
head = 'SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"\nREPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"'
eig = 'eig() { "$EIGENIUS" --endpoint "$ENDPOINT" "$@"; }'
assert head in s and eig in s, "run.sh layout changed; update load-wrn-chain.sh"
s = s.replace(head, f'REPO_DIR="{repo}"').replace(
    eig, 'eig() { local sub="$1"; shift; "$EIGENIUS" --endpoint "$ENDPOINT" "$sub" --branch "$EIG_BRANCH" "$@"; }')
open(dst, "w").write(s)
EOF
chmod +x "$WORK/run-branch.sh"

R_IMAGE_DIGEST="$R_IMAGE_DIGEST" EIG_BRANCH="$BRANCH" "$WORK/run-branch.sh" "$ENDPOINT" | tee "$WORK/run.log" >&2
HOLDS="$(grep -c 'row:verdict": "Holds"' "$WORK/run.log" || true)"
OTHER="$(grep 'row:verdict": "' "$WORK/run.log" | grep -vc '"Holds"' || true)"
echo "Branch $BRANCH: $HOLDS Holds verdicts, $OTHER other verdicts (log: $WORK/run.log)"
