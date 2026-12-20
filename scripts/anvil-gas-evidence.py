#!/usr/bin/env python3
"""Receipt gas units from the unchanged, pinned, local-only mock Anvil smoke."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

UPSTREAM = "a7aee5c8a514e940048e68bf084edaa8eb77f569"
DRAFT_BASE = "5ece55005f97db826229c8c4c4cbfb403b50f27e"
HARNESS_SHA256 = "d9c9a141eb60407f8d40e3d1b117f3ecc30bc34b8dfee9d7763a74caf8ed0fe5"
TOOLS = {
    "FORGE": "69cd4a23d3d04692d0b101df0b7a9a9d7bc29339bdf24f8fdcad9afd0e1656ac",
    "CAST": "4f8ed01a4917154f87096cf1544fc05c400e5808ce4107e0a1598f55bb157fc7",
    "ANVIL": "be552088ee93152e2d677bd3041218a3da3b966c6df0b9d77adc31e14b3996cf",
    "SOLC": "9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25",
}
PROBE = r"""
import json, re, subprocess, sys
args = sys.argv[1:]
assert args and args[0] in ('send', 'call', 'code', 'rpc'), 'unsupported lab Cast call'
assert '--rpc-url' in args, 'explicit local RPC required'
origin = args[args.index('--rpc-url') + 1]
assert re.fullmatch(r'http://127\.0\.0\.1:[1-9][0-9]{0,4}', origin), 'loopback RPC required'
assert 1 <= int(origin.rsplit(':', 1)[1]) <= 65535
if args[0] != 'send':
    sys.exit(subprocess.call([REAL_CAST, *args]))

def rpc(method, *params):
    r = subprocess.run([REAL_CAST, 'rpc', '--rpc-url', origin, method, *params],
                       capture_output=True, text=True, timeout=10)
    assert r.returncode == 0, 'local receipt verification failed'
    return json.loads(r.stdout)

assert rpc('eth_chainId') == '0x7a69', 'local Anvil chain required'
result = subprocess.run([REAL_CAST, *args, '--json'], capture_output=True, text=True, timeout=20)
assert result.returncode == 0, 'local test transaction failed'
receipt = json.loads(result.stdout)
assert receipt['status'] == '0x1', 'unsuccessful receipt'
gas_raw = receipt['gasUsed']
gas = int(gas_raw, 16) if isinstance(gas_raw, str) and gas_raw.startswith('0x') else int(gas_raw)
assert gas > 0
again = rpc('eth_getTransactionReceipt', receipt['transactionHash'])
assert again['gasUsed'] == receipt['gasUsed'] and again['blockHash'] == receipt['blockHash']
assert again['status'] == '0x1'
block = rpc('eth_getBlockByNumber', receipt['blockNumber'], 'false')
assert block['hash'] == receipt['blockHash'], 'receipt is no longer canonical'
methods = ('deposit', 'claim', 'settle', 'initiateWithdraw', 'finalizeWithdraw', 'mint', 'approve')
found = [name for name in methods if any(a.startswith(name + '(') for a in args)]
assert len(found) == 1, 'operation not individually identified; no gas estimate supplied'
row = dict(operation=found[0], gasUsed=gas, gasUsedRaw=gas_raw,
           transactionHash=receipt['transactionHash'], blockHash=receipt['blockHash'],
           blockNumber=receipt['blockNumber'], status=receipt['status'])
with open(EVIDENCE, 'a', encoding='utf-8') as out:
    out.write(json.dumps(row, sort_keys=True) + '\n')
sys.stdout.write(result.stdout)
"""

def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

def main():
    assert len(sys.argv) == 1, "no RPC, account, fee or runtime arguments are accepted"
    repo = Path(__file__).resolve().parents[1]
    harness = repo / "scripts/anvil-trade-smoke.sh"
    assert digest(harness) == HARNESS_SHA256, "main harness differs from the measured draft"
    paths = {key: os.environ.get(key, "") for key in ("X402_EVM", *TOOLS)}
    assert all(value and Path(value).is_absolute() for value in paths.values()), "set the five absolute pinned tool/source paths"
    for key, expected in TOOLS.items():
        assert digest(paths[key]) == expected, "unverified local binary: " + key
    env = {"PATH": os.environ.get("PATH", ""), "RAYON_NUM_THREADS": "2"}
    revision = subprocess.check_output(["git", "-C", paths["X402_EVM"], "rev-parse", "HEAD"], env=env, text=True).strip()
    assert revision == UPSTREAM, "wrong upstream revision"
    subprocess.run(["git", "-C", paths["X402_EVM"], "diff", "--quiet", "HEAD"], env=env, check=True)
    with tempfile.TemporaryDirectory(prefix="silkbroad-gas-probe-") as directory:
        root = Path(directory)
        evidence, probe = root / "receipts.jsonl", root / "cast-probe"
        probe.write_text("#!" + sys.executable + "\nREAL_CAST = " + repr(paths["CAST"]) +
                         "\nEVIDENCE = " + repr(str(evidence)) + "\n" + PROBE)
        probe.chmod(0o700)
        run_env = dict(env, **paths, SILKBROAD_FIXTURE_MODE="mock")
        run_env["CAST"] = str(probe)
        result = subprocess.run(["bash", str(harness)], cwd=repo, env=run_env,
                                capture_output=True, text=True, timeout=120)
        assert result.returncode == 0, "unchanged local mock smoke failed; no gas result inferred"
        success = "PASS: loopback mock trade; seller received 3000 and buyer recovered 7000 without a facilitator"
        assert success in result.stdout.splitlines(), "mock final-balance checks did not complete"
        rows = [json.loads(line) for line in evidence.read_text().splitlines()]
    assert digest(harness) == HARNESS_SHA256, "main harness changed during measurement"
    counts = {op: sum(r["operation"] == op for r in rows) for op in
              ("deposit", "claim", "settle", "initiateWithdraw", "finalizeWithdraw", "mint", "approve")}
    assert counts == dict(deposit=1, claim=2, settle=2, initiateWithdraw=1, finalizeWithdraw=1, mint=1, approve=1), \
        "missing or combined operations; no cycle total inferred"
    for index, row in enumerate(rows):
        row["ordinalForOperation"] = 1 + sum(r["operation"] == row["operation"] for r in rows[:index])
    selected = [next(r for r in rows if r["operation"] == op) for op in
                ("deposit", "claim", "settle", "initiateWithdraw", "finalizeWithdraw")]
    print(json.dumps(dict(
        scope="local-unforked-anvil-receipt-gas-used-only", chainId=31337,
        draftBase=DRAFT_BASE, upstream=UPSTREAM, harnessSha256=HARNESS_SHA256,
        binarySha256=TOOLS, fixture="default-mock", depositAtoms="10000", voucherCeiling="3000",
        buyerRecovered="7000", sellerReceived="3000", contractRemaining="0",
        standardCycleGasUsed=sum(r["gasUsed"] for r in selected),
        receipts=rows, missingOperations=[], combinedOperations=[],
        excluded=["L1 data fees", "fee prices", "native-token or fiat cost", "deployment gas",
                  "setup mint/approval and duplicate no-op gas from the five-operation total"],
        noLiveFeeClaim=True), sort_keys=True, indent=2))

if __name__ == "__main__":
    if not __debug__:
        print("Optimized Python is unsupported; safety checks must remain enabled.", file=sys.stderr)
        sys.exit(1)
    try:
        main()
    except Exception:
        print("Local-only receipt-gas evidence failed; no gas/fee estimate produced.", file=sys.stderr)
        sys.exit(1)
