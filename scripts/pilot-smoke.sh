#!/usr/bin/env bash
# Opt-in, offline rehearsal. See docs/PILOT-SMOKE.md for evidence limits.
set -euo pipefail

usage() {
  cat <<'TXT'
Usage: bash scripts/pilot-smoke.sh --run
Runs the required Node suite and two-peer mock trade.
Optional local inputs (all in a group are required):
  PILOT_LLAMA_ARCHIVE, PILOT_LLAMA_MODEL
  PILOT_FOUNDRY_ARCHIVE, PILOT_SOLC, X402_EVM
Exit: 0 all four checks passed; 1 a check failed; 2 optional evidence missing;
      64 no explicit --run / invalid arguments. No downloads or external RPC.
TXT
}
if [[ ${1-} == --help && $# == 1 ]]; then usage; exit 0; fi
if [[ $# != 1 || ${1-} != --run ]]; then usage >&2; exit 64; fi

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd -- "$repo"
for tool in node openssl python3 timeout env mktemp awk cat rm mkdir chmod; do
  command -v "$tool" >/dev/null || { printf 'FAIL prerequisite: missing %s\n' "$tool" >&2; exit 1; }
done
node_bin=$(command -v node)
env -i PATH="$PATH" "$node_bin" -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<22 || (a===22 && b<13)) process.exit(1)' ||
  { printf '%s\n' 'FAIL prerequisite: Node >=22.13 required' >&2; exit 1; }
# No inherited Node preload, proxy, RPC, wallet, provider or Git configuration.
safe_path="$(dirname -- "$node_bin"):/usr/local/bin:/usr/bin:/bin:$(dirname -- "$(command -v python3)")"
temp=$(mktemp -d /tmp/silkbroad-pilot.XXXXXXXX)
chmod 700 "$temp"
mkdir -p "$temp/home" "$temp/tmp"
active=
cleanup() {
  if [[ -n "$active" ]]; then
    kill -TERM "$active" 2>/dev/null || :
    wait "$active" 2>/dev/null || :
  fi
  rm -rf -- "$temp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
clean=(env -i PATH="$safe_path" HOME="$temp/home" TMPDIR="$temp/tmp" LC_ALL=C
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
  GIT_ALLOW_PROTOCOL= GIT_NO_LAZY_FETCH=1)
node_status=NOT_RUN mock_status=NOT_RUN model_status=NOT_RUN anvil_status=NOT_RUN
failed=0
run_step() {
  local key=$1 seconds=$2; shift 2
  local rc
  printf '\nRUN %s\n' "$key"
  "${clean[@]}" timeout --kill-after=5s "${seconds}s" "$@" >"$temp/$key.log" 2>&1 &
  active=$!
  if wait "$active"; then rc=0; else rc=$?; fi
  active=
  cat "$temp/$key.log"
  if (( rc != 0 )); then
    printf 'FAIL %s (exit %s)\n' "$key" "$rc"
    return 1
  fi
}
hash_file() {
  "${clean[@]}" python3 - "$1" "$2" "${3:-}" <<'PY'
import hashlib, pathlib, sys
p = pathlib.Path(sys.argv[1])
if not p.is_absolute() or not p.is_file():
    sys.exit("expected an absolute path to an existing file")
h = hashlib.sha256()
with p.open("rb") as f:
    out = open(sys.argv[3], "xb") if sys.argv[3] else None
    try:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
            if out: out.write(chunk)
    finally:
        if out: out.close()
if h.hexdigest() != sys.argv[2]:
    sys.exit("SHA-256 mismatch: " + str(p))
print("Verified SHA-256: " + h.hexdigest())
PY
}

printf 'SilkBroad local pilot evidence\nNode: %s\n' "$("${clean[@]}" "$node_bin" --version)"
if command -v git >/dev/null && [[ -d .git || -f .git ]]; then
  printf 'Checkout: %s\n' "$("${clean[@]}" git rev-parse HEAD)"
  if [[ -n $("${clean[@]}" git status --porcelain) ]]; then printf '%s\n' 'Checkout has local changes; this run describes the working tree.'; fi
fi

if run_step node-suite 180 "$node_bin" --test --test-concurrency=1 --test-reporter=tap &&
  awk '/^# tests / {n=$3} /^# pass / {p=$3} /^# fail / {f=$3}
       /^# skipped / {s=$3} /^# todo / {t=$3}
       END {exit !(n>0 && p==n && f==0 && s==0 && t==0)}' "$temp/node-suite.log"; then
  node_status=PASS
else
  printf '%s\n' 'FAIL node-suite: nonzero exit, missing test totals, skipped tests or TODOs'
  node_status=FAIL; failed=1
fi

if run_step mock-trade 30 "$node_bin" scripts/demo.mjs &&
  "${clean[@]}" python3 - "$temp/mock-trade.log" <<'PY'
import json, pathlib, sys
rows = pathlib.Path(sys.argv[1]).read_text().splitlines()
def value(prefix):
    matches = [r[len(prefix):] for r in rows if r.startswith(prefix)]
    assert len(matches) == 1, prefix
    return matches[0]
assert value("Independent seller: ") != value("Independent buyer:  ")
assert "".join(json.loads(value("Verified streamed chunks: "))) == "mock: Hello SilkBroad"
assert value("Verified local simulation receipt: ") == "3 simulated credits; no funds moved"
PY
then
  mock_status=PASS
else
  mock_status=FAIL; failed=1
fi

model_inputs=0
for name in PILOT_LLAMA_ARCHIVE PILOT_LLAMA_MODEL; do
  if [[ -n ${!name:-} ]]; then ((model_inputs+=1)); fi
done
if (( model_inputs == 0 )); then
  model_status=SKIP
  printf '\nSKIP real-model: supply PILOT_LLAMA_ARCHIVE and PILOT_LLAMA_MODEL\n'
elif (( model_inputs != 2 )); then
  model_status=FAIL; failed=1
  printf '\nFAIL real-model: partial input group; both files are required\n'
else
  model_status=FAIL
  if hash_file "$PILOT_LLAMA_ARCHIVE" ea00e343f1c68645d38dd42198cecb8139bc48c4c37f4156205cb87ab468b9fb "$temp/llama.tar.gz" &&
    hash_file "$PILOT_LLAMA_MODEL" 66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739 "$temp/model.gguf" &&
    mkdir "$temp/llama" &&
    "${clean[@]}" tar -xzf "$temp/llama.tar.gz" -C "$temp/llama" &&
    run_step real-model 90 env LLAMA_BIN="$temp/llama/llama-b12994/llama-server" LLAMA_MODEL="$temp/model.gguf" \
      "$node_bin" scripts/llama-trade-smoke.mjs &&
    awk '/^PASS: independent peers streamed real CPU model output and verified a 3-credit simulated receipt$/ {n++}
         END {exit !(n==1)}' "$temp/real-model.log"; then
    model_status=PASS
  else
    printf '%s\n' 'FAIL real-model: input validation, runtime or evidence check failed'
    failed=1
  fi
fi

anvil_inputs=0
for name in PILOT_FOUNDRY_ARCHIVE PILOT_SOLC X402_EVM; do
  if [[ -n ${!name:-} ]]; then ((anvil_inputs+=1)); fi
done
# This preparation exports committed bytes, never caller build caches or config.
prepare_evm() (
  set -e
  for tool in git tar cp; do command -v "$tool" >/dev/null || exit 1; done
  [[ "$X402_EVM" == /* && -d "$X402_EVM" ]] || { printf '%s\n' 'expected absolute X402_EVM directory'; exit 1; }
  local root pin=a7aee5c8a514e940048e68bf084edaa8eb77f569
  root=$("${clean[@]}" git -C "$X402_EVM" rev-parse --show-toplevel) || exit 1
  [[ "$X402_EVM" == "$root/contracts/evm" && -d "$root/.git" ]] ||
    { printf '%s\n' 'X402_EVM must be contracts/evm in a full local Git clone'; exit 1; }
  [[ $("${clean[@]}" git -C "$root" rev-parse HEAD) == "$pin" ]] || exit 1
  mkdir -p "$temp/upstream" "$temp/foundry" || exit 1
  # Keep revision objects, not the caller's index/config/submodule installation state.
  "${clean[@]}" git init -q "$temp/upstream" || exit 1
  cp -a -- "$root/.git/objects/." "$temp/upstream/.git/objects/" || exit 1
  cp -a -- "$root/.git/refs/." "$temp/upstream/.git/refs/" || exit 1
  cp -- "$root/.git/HEAD" "$temp/upstream/.git/HEAD" || exit 1
  if [[ -f "$root/.git/packed-refs" ]]; then
    cp -- "$root/.git/packed-refs" "$temp/upstream/.git/packed-refs" || exit 1
  fi
  "${clean[@]}" git -C "$root" archive "$pin" contracts/evm | "${clean[@]}" tar -xf - -C "$temp/upstream" || exit 1
  local name sha
  while read -r name sha; do
    [[ $("${clean[@]}" git -C "$root" ls-tree "$pin" "contracts/evm/lib/$name") == "160000 commit $sha"$'\t'* ]] || exit 1
    mkdir -p "$temp/upstream/contracts/evm/lib/$name" || exit 1
    "${clean[@]}" git -C "$root/contracts/evm/lib/$name" archive "$sha" |
      "${clean[@]}" tar -xf - -C "$temp/upstream/contracts/evm/lib/$name" || exit 1
  done <<'PINS'
forge-std 1801b0541f4fda118a10798fd3486bb7051c5dd6
openzeppelin-contracts fcbae5394ae8ad52d8e580a3477db99814b9d565
permit2 cc56ad0f3439c502c246fc5cfcc3db92bb8b7219
PINS
  "${clean[@]}" tar -xzf "$temp/foundry.tar.gz" -C "$temp/foundry" || exit 1
  chmod 700 "$temp/solc" || exit 1
  mkdir "$temp/offline-bin" || exit 1
  "${clean[@]}" python3 - "$temp/offline-bin/git" "$(command -v git)" "$temp/git-network-attempt" <<'PYGUARD'
import pathlib, shlex, sys
dest, git, marker = sys.argv[1:]
q = shlex.quote
guard = "#!/bin/bash\nset -eu\n"
guard += "for arg in \"$@\"; do\n  case \"$arg\" in\n"
guard += "    clone|fetch|pull|push|ls-remote|update)\n"
guard += "      : > " + q(marker) + "\n"
guard += "      printf '%s\\n' 'Blocked Git network/dependency operation' >&2; exit 97;;\n"
guard += "  esac\ndone\n"
guard += "exec " + q(git) + " -c protocol.allow=never \"$@\"\n"
pathlib.Path(dest).write_text(guard)
pathlib.Path(dest).chmod(0o700)
PYGUARD
  [[ -x "$temp/offline-bin/git" ]] || exit 1
  printf '%s\n' 'Verified x402 revision and three EVM dependency gitlinks; using committed source in a temporary copy.'

)
if (( anvil_inputs == 0 )); then
  anvil_status=SKIP
  printf '\nSKIP isolated-anvil: supply PILOT_FOUNDRY_ARCHIVE, PILOT_SOLC and X402_EVM\n'
elif (( anvil_inputs != 3 )); then
  anvil_status=FAIL; failed=1
  printf '\nFAIL isolated-anvil: partial input group; all three inputs are required\n'
else
  anvil_status=FAIL
  if hash_file "$PILOT_FOUNDRY_ARCHIVE" 577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc "$temp/foundry.tar.gz" &&
    hash_file "$PILOT_SOLC" 9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25 "$temp/solc" &&
    prepare_evm &&
    run_step isolated-anvil 180 env PATH="$temp/offline-bin:$safe_path" X402_EVM="$temp/upstream/contracts/evm" \
      FORGE="$temp/foundry/forge" CAST="$temp/foundry/cast" ANVIL="$temp/foundry/anvil" SOLC="$temp/solc" \
      bash scripts/anvil-trade-smoke.sh &&
    [[ ! -e "$temp/git-network-attempt" ]] &&
    awk '/^PASS: loopback mock trade; seller received 3000 and buyer recovered 7000 without a facilitator$/ {n++}
         END {exit !(n==1)}' "$temp/isolated-anvil.log"; then
    anvil_status=PASS
  else
    printf '%s\n' 'FAIL isolated-anvil: input validation, runtime or evidence check failed'
    failed=1
  fi
fi

printf '\nRequired evidence:\n  Node suite: %s\n  Two-peer mock trade: %s\n' "$node_status" "$mock_status"
printf 'Optional evidence:\n  Pinned local real model: %s\n  Isolated Anvil: %s\n' "$model_status" "$anvil_status"
printf '%s\n' 'Scope: local fixtures, simulated credits and mock tokens only.'
if (( failed )); then printf '%s\n' 'RESULT: FAILED (exit 1)'; exit 1; fi
if [[ $model_status != PASS || $anvil_status != PASS ]]; then
  printf '%s\n' 'RESULT: INCOMPLETE - required evidence passed; optional evidence missing (exit 2)'
  exit 2
fi
printf '%s\n' 'RESULT: COMPLETE - all four local evidence checks passed (exit 0)'
