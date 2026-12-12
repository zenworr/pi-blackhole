#!/usr/bin/env bash
# Run in a disposable CI checkout after the pinned build. Do not change the release lockfile.
set -euo pipefail
case ${1-} in
  floor) version=0.85.1 ;;
  latest) version=latest ;;
  *) echo 'Usage: check-host.sh floor|latest' >&2; exit 2 ;;
esac

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cp -a dist "$scratch/"
# Test the actual shipped bundle in an empty Pi profile. The peer floor predates
# SystemMessage and AgentTurnDecision types, so it is a runtime test, not tsc.
npm install --prefix "$scratch" --no-save --no-audit --no-fund --ignore-scripts "@earendil-works/pi-coding-agent@$version"
(
  cd "$scratch"
  export HOME=$scratch PI_CODING_AGENT_DIR=$scratch/agent PI_OFFLINE=1
  node_modules/.bin/pi --no-session -ne -e "$scratch/dist/index.js" --mode rpc <<<'{"type":"get_commands"}' |
    jq -es 'any(.[]; .command == "get_commands" and .success and
      ([.data.commands[].name] | contains(["blackhole", "blackhole-recall", "blackhole-memory", "blackhole-export"])))'
)
if [[ $1 == latest ]]; then
  # Only the Pi family under test may be newer than the usual 48-hour window.
  version=$(node -p "require('$scratch/node_modules/@earendil-works/pi-coding-agent/package.json').version")
  for pkg in agent-core ai codemode coding-agent mcp schema telemetry tui; do
    printf '  - "@earendil-works/pi-%s@%s"\n' "$pkg" "$version"
  done > "$scratch/pi-packages"
  sed -i "/^minimumReleaseAgeExclude:/r $scratch/pi-packages" pnpm-workspace.yaml
  pnpm add --save-dev @earendil-works/pi-{agent-core,ai,coding-agent,tui}@"$version"
  pnpm typecheck
  pnpm test
fi
