#!/usr/bin/env bash
set -euo pipefail
# Requires a disposable pinned upstream clone plus the verified local binaries.
: "${X402_EVM:?set the pinned upstream contracts/evm path}"
: "${FORGE:?set the pinned Forge binary path}"
: "${CAST:?set the pinned Cast binary path}"
: "${ANVIL:?set the pinned Anvil binary path}"
: "${SOLC:?set the pinned Solidity binary path}"
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
[[ "$(git -C "$X402_EVM" rev-parse HEAD)" == a7aee5c8a514e940048e68bf084edaa8eb77f569 ]]
temp=$(mktemp -d)
pid=
trap 'if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi; rm -rf "$temp"' EXIT
# Explicit selection only. The default always generates its own mock receipt.
fixture_mode=${SILKBROAD_FIXTURE_MODE:-mock}
case "$fixture_mode" in
  mock)
    [[ -z ${SILKBROAD_SETTLEMENT_FIXTURE:-} ]] ||
      { printf '%s\n' 'fixture file requires explicit llama-cpu mode' >&2; exit 1; }
    ;;
  llama-cpu)
    [[ ${SILKBROAD_SETTLEMENT_FIXTURE:-} == /* ]] ||
      { printf '%s\n' 'llama-cpu mode requires an absolute private fixture file' >&2; exit 1; }
    node "$repo/scripts/llama-settlement-smoke.mjs" --verify-fixture \
      <"$SILKBROAD_SETTLEMENT_FIXTURE" >"$temp/selected-fixture.json"
    ;;
  *) printf '%s\n' 'unknown settlement fixture mode' >&2; exit 1;;
esac
export RAYON_NUM_THREADS=2
# All writes below go only to this new, unforked sandbox node; never take an RPC URL from the caller.
env -i PATH="$PATH" HOME="$temp" RAYON_NUM_THREADS=2 "$ANVIL" --host 127.0.0.1 --port 0 --chain-id 31337 --accounts 2 >"$temp/anvil.log" 2>&1 &
pid=$!
origin=
for _ in {1..100}; do
  addr=$(sed -n 's/^Listening on \(127\.0\.0\.1:[0-9][0-9]*\)$/\1/p' "$temp/anvil.log")
  if [[ -n "$addr" ]]; then origin="http://$addr"; break; fi
  kill -0 "$pid"; sleep .1
done
[[ -n "$origin" ]]
cast_local() { env -i PATH="$PATH" HOME="$temp" RAYON_NUM_THREADS=2 "$CAST" "$@"; }
rpc() { cast_local rpc --rpc-url "$origin" "$@"; }
[[ "$(rpc eth_chainId)" == '"0x7a69"' ]]
mapfile -t accounts < <(rpc eth_accounts | python3 -c 'import json,sys; print(*json.load(sys.stdin),sep="\n")')
[[ "${#accounts[@]}" == 2 ]]
buyer=${accounts[0]}; seller=${accounts[1]}
send() { local from=$1; shift; cast_local send --rpc-url "$origin" --unlocked --from "$from" "$@" >/dev/null; }
call() { cast_local call --rpc-url "$origin" "$@"; }
deploy() {
  local project=$1; shift
  (cd "$X402_EVM"; env -i PATH="$PATH" HOME="$temp" RAYON_NUM_THREADS=2 "$FORGE" create "$project" \
    --offline --use "$SOLC" --rpc-url "$origin" --broadcast --unlocked --from "$buyer" --json "$@") |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["deployedTo"].lower())'
}
contract=$(deploy 'src/x402BatchSettlement.sol:x402BatchSettlement')
token=$(deploy 'test/mocks/MockERC20.sol:MockERC20' --constructor-args 'Mock Unit' 'MOCK' 6)
collector=$(deploy 'test/mocks/MockBatchDepositCollectors.sol:MockDepositCollector')
zero=0x0000000000000000000000000000000000000000
# Fresh channel namespace even if Anvil's disposable default accounts repeat across runs.
salt=0x$(python3 -c 'import secrets; print(secrets.token_hex(32))')
delay=3600
type='(address,address,address,address,address,uint40,bytes32)'
channel="($buyer,$zero,$seller,$seller,$token,$delay,$salt)"
id=$(call "$contract" "getChannelId($type)(bytes32)" "$channel")
runtime_hash=$(cast_local code --rpc-url "$origin" "$contract" |
  python3 -c 'import hashlib,sys; print(hashlib.sha256(bytes.fromhex(sys.stdin.read().strip()[2:])).hexdigest())')
send "$buyer" "$token" 'mint(address,uint256)' "$buyer" 10000
send "$buyer" "$token" 'approve(address,uint256)' "$collector" 10000
send "$buyer" "$contract" "deposit($type,uint128,address,bytes)" "$channel" 10000 "$collector" 0x
python3 - "$origin" "$contract" "$id" "$runtime_hash" "$buyer" "$seller" "$token" "$delay" "$salt" "$zero" >"$temp/config.json" <<'PY'
import json,sys
origin,contract,cid,sha,buyer,seller,token,delay,salt,zero=sys.argv[1:]
print(json.dumps(dict(origin=origin,contract=contract,runtimeSha256=sha,channelId=cid[2:],
  config=dict(payer=buyer,payerAuthorizer=zero,receiver=seller,receiverAuthorizer=seller,
              token=token,withdrawDelay=int(delay),salt=salt[2:]))))
PY
snapshot() { node "$repo/scripts/anvil-snapshot.mjs" <"$temp/config.json" >"$temp/observed.json"; }
snapshot
if [[ "$fixture_mode" == llama-cpu ]]; then
  cp -- "$temp/selected-fixture.json" "$temp/receipt.json"
else
  node "$repo/scripts/settlement-fixture.mjs" >"$temp/receipt.json"
fi
python3 - "$temp" >"$temp/approve.json" <<'PY'
import json, sys, time
from pathlib import Path
d=Path(sys.argv[1])
v=json.loads((d/'observed.json').read_text())
r=json.loads((d/'receipt.json').read_text())
assert v['balance']=='10000' and v['totalClaimed']=='0'
print(json.dumps(dict(observed=v,now=int(time.time()),receipt=r['receipt'],quote=dict(channelId=v['channelId'],
  seller=r['seller'],requestHash=r['receipt']['body']['requestHash'],expectedCredits=3,amountAtoms=str(r['mockedPriceAtoms']),
  totalBudgetAtoms='3000'))))
PY
# This launcher just created the unforked chain, accounts, contract and channel.
# Freshness is a trusted lab assertion, not something totalClaimed == 0 proves.
python3 - "$temp/approve.json" >"$temp/binding.json" <<'PY_BIND'
import json,sys
p=json.load(open(sys.argv[1]))
print(json.dumps(dict(channelId=p['quote']['channelId'],totalBudgetAtoms=p['quote']['totalBudgetAtoms'],
  assertFreshChannel=True,observed=p['observed'],now=p['now'])))
PY_BIND
node "$repo/scripts/settlement-preview.mjs" bind-lab-channel --db "$temp/buyer.db" <"$temp/binding.json" >"$temp/bound.json"
python3 - "$temp/bound.json" <<'PY_BOUND'
import json,sys
v=json.load(open(sys.argv[1]))
assert v['binding']=='lab-assertion-only' and v['totalBudgetAtoms']=='3000'
PY_BOUND
node "$repo/scripts/settlement-preview.mjs" approve --db "$temp/buyer.db" <"$temp/approve.json" >"$temp/voucher.json"
ceiling=$(python3 - "$temp/voucher.json" "$temp/receipt.json" <<'PY'
import json,sys
r=json.load(open(sys.argv[1]))
fixture=json.load(open(sys.argv[2]))
# The journal must have approved the very same model (or default mock) receipt.
assert r['receiptId']==fixture['receiptId'][2:]
assert r['maxClaimableAmount']=='3000' and not r['replay']
print(r['maxClaimableAmount'])
PY
)
typed=$(python3 - "$buyer" "$contract" "$id" "$ceiling" <<'PY'
import json,sys
buyer,contract,cid,ceiling=sys.argv[1:]
def fields(items): return [dict(name=k,type=v) for k,v in items]
document=dict(types=dict(EIP712Domain=fields([('name','string'),('version','string'),('chainId','uint256'),
  ('verifyingContract','address')]),Voucher=fields([('channelId','bytes32'),('maxClaimableAmount','uint128')])),
  primaryType='Voucher',domain=dict(name='x402 Batch Settlement',version='1',chainId=31337,verifyingContract=contract),
  message=dict(channelId=cid,maxClaimableAmount=int(ceiling)))
print(json.dumps([buyer,document]))
PY
)
signature=$(rpc eth_signTypedData_v4 --raw "$typed" | python3 -c 'import json,sys; print(json.load(sys.stdin))')
[[ "$signature" =~ ^0x[0-9a-fA-F]{130}$ ]]
send "$buyer" "$contract" "initiateWithdraw($type,uint128)" "$channel" 10000
rpc evm_increaseTime 3550 >/dev/null
rpc evm_mine >/dev/null
snapshot
python3 - "$temp/observed.json" "$ceiling" >"$temp/claim.json" <<'PY'
import json,sys,time
v=json.load(open(sys.argv[1]))
print(json.dumps(dict(channelId=v['channelId'],voucherCeiling=sys.argv[2],now=int(time.time()),observed=v)))
PY
node "$repo/scripts/settlement-preview.mjs" claim-plan <"$temp/claim.json" |
  python3 -c 'import json,sys; assert json.load(sys.stdin)["action"]=="claim-critical"'
row="[(($channel,$ceiling),$signature,$ceiling)]"
send "$seller" "$contract" "claim((($type,uint128),bytes,uint128)[])" "$row"
send "$seller" "$contract" "claim((($type,uint128),bytes,uint128)[])" "$row"
send "$seller" "$contract" 'settle(address,address)' "$seller" "$token"
send "$seller" "$contract" 'settle(address,address)' "$seller" "$token"
rpc evm_increaseTime 60 >/dev/null
rpc evm_mine >/dev/null
send "$buyer" "$contract" "finalizeWithdraw($type)" "$channel"
buyer_balance=$(call "$token" 'balanceOf(address)(uint256)' "$buyer" | cut -d' ' -f1)
seller_balance=$(call "$token" 'balanceOf(address)(uint256)' "$seller" | cut -d' ' -f1)
contract_balance=$(call "$token" 'balanceOf(address)(uint256)' "$contract")
[[ "$buyer_balance" == 7000 && "$seller_balance" == 3000 && "$contract_balance" == 0 ]]
snapshot
python3 - "$temp/observed.json" <<'PY'
import json,sys
v=json.load(open(sys.argv[1]))
assert v['totalClaimed']=='3000' and v['withdrawInitiatedAt']==0
PY
if [[ "$fixture_mode" == llama-cpu ]]; then
  python3 - "$temp/receipt.json" "$temp/voucher.json" "$temp/observed.json" \
    "$buyer_balance" "$seller_balance" "$contract_balance" <<'PY_LINKED'
import json,sys
f,v,o=[json.load(open(path)) for path in sys.argv[1:4]]
m=f['modelEvidence']
assert v['receiptId']==f['receiptId'][2:]
print('LINKED_EVIDENCE '+json.dumps(dict(
  receiptId=f['receiptId'][2:], approvedReceiptId=v['receiptId'],
  requestHash=m['requestHash'], outputHash=m['outputHash'],
  service=m['service'], model=m['model'], credits=m['credits'],
  mockAtoms=str(f['mockedPriceAtoms']), voucherCeiling=v['maxClaimableAmount'],
  totalClaimed=o['totalClaimed'], buyerRecovered=sys.argv[4],
  sellerReceived=sys.argv[5], contractRemaining=sys.argv[6],
  chainId=31337, channelId=o['channelId'])))
PY_LINKED
  printf '%s\n' 'PASS: CPU-model receipt matched the approval and local mock-token settlement'
else
  printf '%s\n' 'PASS: loopback mock trade; seller received 3000 and buyer recovered 7000 without a facilitator'
fi
