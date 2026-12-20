#!/usr/bin/env bash
set -euo pipefail
umask 077
# Lab-only: creates its own unforked chain. No RPC, keys or scenario arguments.
[[ $# == 0 ]]
: "${X402_EVM:?set the disposable pinned upstream contracts/evm path}"
: "${FORGE:?set the verified Forge path}"
: "${CAST:?set the verified Cast path}"
: "${ANVIL:?set the verified Anvil path}"
: "${SOLC:?set the verified Solidity path}"
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
worker="$repo/test/settlement/recovery.test.mjs"
[[ "$(git -C "$X402_EVM" rev-parse HEAD)" == a7aee5c8a514e940048e68bf084edaa8eb77f569 ]]
git -C "$X402_EVM" diff --quiet
run_root=$(mktemp -d)
chain_pid=
stop_chain() {
  if [[ -n "$chain_pid" ]]; then
    kill "$chain_pid" 2>/dev/null || :
    wait "$chain_pid" 2>/dev/null || :
    chain_pid=
  fi
}
trap 'stop_chain; rm -rf "$run_root"' EXIT
cast_local() { env -i PATH="$PATH" RAYON_NUM_THREADS=2 "$CAST" "$@"; }
rpc() { cast_local rpc --rpc-url "$origin" "$@"; }
call() { cast_local call --rpc-url "$origin" "$@"; }
# Cast waits for one receipt; check status and its canonical local block explicitly.
send() {
  local from=$1; shift
  cast_local send --rpc-url "$origin" --unlocked --from "$from" --confirmations 1 --json "$@" >"$run_dir/send.json"
  mapfile -t mined < <(python3 - "$run_dir/send.json" <<'PY'
import json,sys
r=json.load(open(sys.argv[1]))
assert r['status']=='0x1'
print(r['blockNumber']); print(r['blockHash'])
PY
)
  [[ ${#mined[@]} == 2 ]]
  rpc eth_getBlockByNumber "${mined[0]}" false |
    python3 -c 'import json,sys; assert json.load(sys.stdin)["hash"]==sys.argv[1]' "${mined[1]}"
}
deploy() {
  local project=$1; shift
  (cd "$X402_EVM"; env -i PATH="$PATH" RAYON_NUM_THREADS=2 "$FORGE" create "$project" \
    --offline --use "$SOLC" --rpc-url "$origin" --broadcast --unlocked --from "$buyer" --json "$@") |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["deployedTo"].lower())'
}
seller_run() {
  env -i PATH="$PATH" CAST="$CAST" node "$worker" --lab-worker "$@"
}
for scenario in claim-first withdrawal-first; do
  run_dir="$run_root/$scenario"
  mkdir "$run_dir"
  env -i PATH="$PATH" RAYON_NUM_THREADS=2 "$ANVIL" --host 127.0.0.1 --port 0 \
    --chain-id 31337 --accounts 2 >"$run_dir/anvil.log" 2>&1 &
  chain_pid=$!
  origin=
  for _ in {1..100}; do
    addr=$(sed -n 's/^Listening on \(127\.0\.0\.1:[0-9][0-9]*\)$/\1/p' "$run_dir/anvil.log")
    if [[ -n "$addr" ]]; then origin="http://$addr"; break; fi
    kill -0 "$chain_pid"; sleep .1
  done
  [[ -n "$origin" && "$(rpc eth_chainId)" == '"0x7a69"' ]]
  mapfile -t accounts < <(rpc eth_accounts | python3 -c 'import json,sys; print(*json.load(sys.stdin),sep="\n")')
  [[ ${#accounts[@]} == 2 ]]
  buyer=${accounts[0]}; seller=${accounts[1]}
  contract=$(deploy 'src/x402BatchSettlement.sol:x402BatchSettlement')
  token=$(deploy 'test/mocks/MockERC20.sol:MockERC20' --constructor-args 'Mock Unit' 'MOCK' 6)
  collector=$(deploy 'test/mocks/MockBatchDepositCollectors.sol:MockDepositCollector')
  zero=0x0000000000000000000000000000000000000000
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
  python3 - "$origin" "$contract" "$id" "$runtime_hash" "$buyer" "$seller" "$token" "$delay" "$salt" "$zero" >"$run_dir/config.json" <<'PY'
import json,sys
origin,contract,cid,sha,buyer,seller,token,delay,salt,zero=sys.argv[1:]
print(json.dumps(dict(origin=origin,contract=contract,runtimeSha256=sha,channelId=cid[2:],
  config=dict(payer=buyer,payerAuthorizer=zero,receiver=seller,receiverAuthorizer=seller,
              token=token,withdrawDelay=int(delay),salt=salt[2:]))))
PY
  node "$repo/scripts/anvil-snapshot.mjs" <"$run_dir/config.json" >"$run_dir/observed.json"
  node "$repo/scripts/settlement-fixture.mjs" >"$run_dir/receipt.json"
  python3 - "$run_dir" <<'PY'
import json,time,sys
from pathlib import Path
d=Path(sys.argv[1]); observed=json.loads((d/'observed.json').read_text()); r=json.loads((d/'receipt.json').read_text())
assert observed['balance']=='10000' and observed['totalClaimed']=='0' and r['mockedPriceAtoms']==3000
quote=dict(channelId=observed['channelId'],seller=r['seller'],requestHash=r['receipt']['body']['requestHash'],
           expectedCredits=3,amountAtoms='3000',totalBudgetAtoms='3000')
now=int(time.time())
(d/'binding.json').write_text(json.dumps(dict(channelId=observed['channelId'],totalBudgetAtoms='3000',
  assertFreshChannel=True,observed=observed,now=now)))
(d/'purchase.json').write_text(json.dumps(dict(quote=quote,receipt=r['receipt'],observed=observed,now=now)))
PY
  # One explicit fresh lab binding, one approval and one test signature, all before the outage.
  node "$repo/scripts/settlement-preview.mjs" bind-lab-channel --db "$run_dir/buyer.db" <"$run_dir/binding.json" >"$run_dir/bound.json"
  node "$repo/scripts/settlement-preview.mjs" approve --db "$run_dir/buyer.db" <"$run_dir/purchase.json" >"$run_dir/approval.json"
  typed=$(python3 - "$buyer" "$contract" "$id" "$run_dir/approval.json" <<'PY'
import json,sys
buyer,contract,cid,path=sys.argv[1:]; a=json.load(open(path))
assert a['maxClaimableAmount']=='3000' and a['replay'] is False
def fields(items): return [dict(name=k,type=v) for k,v in items]
doc=dict(types=dict(EIP712Domain=fields([('name','string'),('version','string'),('chainId','uint256'),('verifyingContract','address')]),
  Voucher=fields([('channelId','bytes32'),('maxClaimableAmount','uint128')])),primaryType='Voucher',
  domain=dict(name='x402 Batch Settlement',version='1',chainId=31337,verifyingContract=contract),
  message=dict(channelId=cid,maxClaimableAmount=3000))
print(json.dumps([buyer,doc]))
PY
)
  rpc eth_signTypedData_v4 --raw "$typed" >"$run_dir/signature.json"
  python3 - "$run_dir" >"$run_dir/offered-voucher.json" <<'PY'
import json,sys
from pathlib import Path
d=Path(sys.argv[1])
print(json.dumps(dict(version=1,snapshot=json.loads((d/'config.json').read_text()),
  approval=json.loads((d/'approval.json').read_text()),signature=json.loads((d/'signature.json').read_text())),
  sort_keys=True,separators=(',',':')),end='')
PY
  # Read-only simulation proves the retained signature and ceiling are claimable now.
  # eth_call changes no chain state and issues no further authorization.
  signature=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])))' "$run_dir/signature.json")
  row="[(($channel,3000),$signature,3000)]"
  call --from "$seller" "$contract" "claim((($type,uint128),bytes,uint128)[])" "$row" >/dev/null
  unset signature row
  # The first seller durably retains the bundle, then exits. Recovery gets only this file.
  seller_run retain "$run_dir/offered-voucher.json" "$run_dir/retained.json" >"$run_dir/retainer.json"
  chmod 400 "$run_dir/retained.json"
  retained_hash=$(sha256sum "$run_dir/retained.json" | cut -d' ' -f1)
  journal_hash=$(sha256sum "$run_dir/buyer.db" | cut -d' ' -f1)
  unset typed
  send "$buyer" "$contract" "initiateWithdraw($type,uint128)" "$channel" 10000
  if [[ "$scenario" == claim-first ]]; then
    rpc evm_increaseTime 3550 >/dev/null; rpc evm_mine >/dev/null
  else
    rpc evm_increaseTime 3601 >/dev/null; rpc evm_mine >/dev/null
    send "$buyer" "$contract" "finalizeWithdraw($type)" "$channel"
  fi
  recovered_status=0
  seller_run recover "$run_dir/retained.json" >"$run_dir/recovered.json" || recovered_status=$?
  if [[ "$scenario" == claim-first ]]; then
    [[ "$recovered_status" == 0 ]]
    rpc evm_increaseTime 60 >/dev/null; rpc evm_mine >/dev/null
    send "$buyer" "$contract" "finalizeWithdraw($type)" "$channel"
  else
    [[ "$recovered_status" == 2 ]] # Expected explicit loss of backing, never a success receipt.
  fi
  seller_run state "$run_dir/retained.json" >"$run_dir/final.json"
  repeated_status=0
  seller_run recover "$run_dir/retained.json" >"$run_dir/repeated.json" || repeated_status=$?
  [[ "$repeated_status" == "$recovered_status" ]]
  [[ "$(sha256sum "$run_dir/retained.json" | cut -d' ' -f1)" == "$retained_hash" ]]
  [[ "$(sha256sum "$run_dir/buyer.db" | cut -d' ' -f1)" == "$journal_hash" ]]
  # A read-only check confirms recovery did not create another buyer authorization.
  node --input-type=module - "$run_dir/buyer.db" <<'JS'
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get().n, 1);
  assert.equal(db.prepare('SELECT cumulative FROM channel_limits').get().cumulative, '3000');
} finally { db.close(); }
JS
  python3 - "$scenario" "$run_dir" <<'PY'
import json,sys
from pathlib import Path
scenario=sys.argv[1]; d=Path(sys.argv[2])
retainer=json.loads((d/'retainer.json').read_text()); r=json.loads((d/'recovered.json').read_text())
repeat=json.loads((d/'repeated.json').read_text()); final=json.loads((d/'final.json').read_text())['state']
assert len({retainer['pid'],r['pid'],repeat['pid']})==3, 'recovery must use fresh seller processes'
expected=dict(buyerBalance='7000',sellerBalance='3000',escrowBalance='0',channelBalance='3000',
  totalClaimed='3000',receiverClaimed='3000',receiverSettled='3000',pendingWithdrawal='0',withdrawInitiatedAt='0')
if scenario=='claim-first':
  assert r['outcome']=='claimed-and-settled' and r['action']=='claim-critical'
  assert [t['operation'] for t in r['submitted']]==['claim','settle']
  assert repeat['outcome']=='already-claimed-and-settled'
  assert [t['operation'] for t in repeat['submitted']]==['settle']
else:
  expected.update(buyerBalance='10000',sellerBalance='0',channelBalance='0',totalClaimed='0',receiverClaimed='0',receiverSettled='0')
  assert r['outcome']==repeat['outcome']=='lost-backing'
  assert r['action']==repeat['action']=='insufficient-backing'
  assert r['submitted']==repeat['submitted']==[]
for key,value in expected.items():
  assert final[key]==repeat['state'][key]==value, (key,final[key],repeat['state'][key],value)
assert final['blockHash'].startswith('0x') and final['blockNumber'].startswith('0x')
print(json.dumps(dict(scenario=scenario,outcome=r['outcome'],buyer=final['buyerBalance'],seller=final['sellerBalance'],
  escrow=final['escrowBalance'],claimed=final['totalClaimed'],settled=final['receiverSettled'],
  pendingWithdrawal=final['pendingWithdrawal'],blockHash=final['blockHash'],blockNumber=final['blockNumber'],
  approvals=1,retainedVoucherUnchanged=True,journalUnchanged=True)))
PY
  stop_chain
done
printf '%s\n' 'PASS: fresh seller processes recovered retained mock vouchers; both orderings and repeated reconciliation verified'
