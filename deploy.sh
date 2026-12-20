#!/usr/bin/env bash
set -euo pipefail
umask 077

# Run on the Linux host with Docker Engine and the official verified NemoClaw
# v0.1.0 bundle installed. The provider credential is supplied externally.
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
state_dir="${1:?usage: deploy.sh <new-state-directory> [model-id]}"
provider="${PROOF_GAUNTLET_PROVIDER:-nvidia}"
provider="$(printf '%s' "$provider" | tr 'A-Z' 'a-z')"
case "$provider" in
  nvidia)
    credential="NVIDIA""_API_KEY"
    default_model=nvidia/nemotron-3.5-super-vl-120b-a12b
    ;;
  openai)
    credential=OPENAI_API_KEY
    default_model=openai/default
    ;;
  *)
    echo 'PROOF_GAUNTLET_PROVIDER must be nvidia or openai' >&2
    exit 1
    ;;
esac
model="${2:-$default_model}"
if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo 'This package pins Linux amd64. Use a matching Linux Docker host.' >&2
  exit 1
fi
nemoclaw --version
docker --host unix:///var/run/docker.sock version
credential_value="${!credential:-}"
if [[ -z "$credential_value" ]]; then
  echo "Supply the $credential credential via the host secret facility" >&2
  exit 1
fi
mkdir "$state_dir"
state_dir="$(cd "$state_dir" && pwd)"
node "$repo_dir/configure.mjs" "$state_dir/deployment.yaml" "$model" "$provider"
image="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).spec.sandboxes.find.image.ref)' "$state_dir/deployment.yaml")"
docker --host unix:///var/run/docker.sock pull "$image"
nemoclaw plan -o json --progress off --state-dir "$state_dir/runtime" "$state_dir/deployment.yaml" > "$state_dir/plan.json"
nemoclaw apply -o json --progress off --state-dir "$state_dir/runtime" "$state_dir/deployment.yaml" > "$state_dir/apply.json"
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));if(r.outcome!=="succeeded"||!["find","solve","act","verify"].every(round=>r.agents?.[round]?.runtimeId))process.exit(1)' "$state_dir/apply.json"
printf 'OpenClaw deployment ready: %s\n' "$state_dir"
