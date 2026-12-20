# Local pilot smoke evidence

This is an opt-in local rehearsal for draft PR #1, based on
`45d82517d7cff977b1de25f7a1fdbcd4bad8fbbd`. Run it from a disposable,
trusted cloud or developer workspace. It requires no package installation.

```sh
bash scripts/pilot-smoke.sh --run
```

Without `--run`, the command prints usage and exits 64 without starting tests.
`--help` exits 0 and is not smoke evidence. The harness runs the required
checks, reports each optional check separately, then prints one final result.
An invocation with no optional inputs **exits 2 (INCOMPLETE)** even when all
required evidence passes.

## Evidence contract

| Group | Check | Evidence required for PASS |
| --- | --- | --- |
| Required | Node suite | The Node suite with default test discovery, serially, through `node --test --test-concurrency=1`; nonzero TAP test count, every test passed, zero failures, skips and TODOs. Includes fake model-daemon and settlement-policy tests, not a real model or chain. |
| Required | Two-peer mock trade | `scripts/demo.mjs` completes; distinct seller and buyer identities, exact streamed `mock: Hello SilkBroad` output, and a verified terminal receipt for 3 simulated credits. |
| Optional | Pinned local real model | Verified llama.cpp archive and GGUF; `scripts/llama-trade-smoke.mjs` starts the CPU daemon on loopback, trades through independent CLI peers, verifies real streamed output and a signed 3-credit simulated receipt. Needs `@silkbroad/connector-llama` installed (#246). |
| Optional | Isolated Anvil | Verified Foundry and solc inputs plus pinned committed x402 source; `scripts/anvil-trade-smoke.sh` starts its own unforked chain 31337, checks claim/repeated claim/repeated settle and timed buyer withdrawal; seller ends with 3,000 mock atoms and buyer with 7,000. |

| Exit | Meaning |
| --- | --- |
| 0 | COMPLETE: all four local checks passed. |
| 1 | FAILED: a required check, supplied optional input group, runtime, or evidence assertion failed. |
| 2 | INCOMPLETE: required checks passed, but at least one optional group was absent. |
| 64 | Invocation refused: missing `--run` or unknown arguments. |

A partially supplied optional group is a failure, never a skip. An absent group
is printed as `SKIP`, never `PASS`. A hash mismatch prevents that group's
executable from running. Failures do not stop the other evidence checks.
Missing mandatory host tools fail before the suite starts. Interruptions and
unexpected shell failures can return other nonzero statuses; only the explicit
COMPLETE summary with exit 0 is complete local evidence.

## Supply already staged pinned files

The optional pins below target **Linux x86_64**. The harness does not download
anything, install dependencies, initialize submodules, or use caller-supplied
executables. Stage approved files separately before invoking it.

```sh
PILOT_LLAMA_ARCHIVE=/absolute/path/llama-b12994-bin-ubuntu-x64.tar.gz \
PILOT_LLAMA_MODEL=/absolute/path/stories15M-q4_0.gguf \
PILOT_FOUNDRY_ARCHIVE=/absolute/path/foundry_v1.10.1_linux_amd64.tar.gz \
PILOT_SOLC=/absolute/path/solc-0.8.28 \
X402_EVM=/absolute/path/x402/contracts/evm \
  bash scripts/pilot-smoke.sh --run
```

Either complete optional group may be supplied alone; the other is still
reported missing and the result remains INCOMPLETE. All file paths must be
absolute. `X402_EVM` must point exactly to `contracts/evm` in a full local
Git clone at the pinned HEAD, without a trailing slash. Its three top-level EVM
submodule repositories must already contain the pinned commits. Nested upstream
test submodules are not needed by this smoke.

| Input | Fixed SHA-256 / revision |
| --- | --- |
| llama.cpp b12994 Ubuntu x64 archive | `ea00e343f1c68645d38dd42198cecb8139bc48c4c37f4156205cb87ab468b9fb` |
| stories15M-q4_0.gguf | `66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739` |
| Foundry v1.10.1 Linux amd64 archive | `577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc` |
| solc 0.8.28+commit.7893614a Linux amd64 | `9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25` |
| x402 | `a7aee5c8a514e940048e68bf084edaa8eb77f569` |
| forge-std | `1801b0541f4fda118a10798fd3486bb7051c5dd6` |
| openzeppelin-contracts | `fcbae5394ae8ad52d8e580a3477db99814b9d565` |
| permit2 | `cc56ad0f3439c502c246fc5cfcc3db92bb8b7219` |

The harness checks archive/model/compiler hashes itself, stages their bytes in a
private temporary directory, and extracts the verified archives there. It
exports x402 and the three dependency commits into a temporary build tree,
ignoring working-tree edits and build caches. The build copy keeps revision
objects without the source Git index, caller configuration or submodule
installation state. Git transport protocols and lazy object fetching are disabled
during source preparation. A Git wrapper blocks clone/fetch/update operations and
disables all transport protocols; any attempted dependency operation fails
the Anvil evidence check, even if Forge subsequently exits successfully. The original assets and x402
working tree are read only.

## Local execution boundaries

Required host tools are Bash, Node >=22.13, OpenSSL, Python 3, GNU `timeout`
and ordinary Unix tools. Optional groups additionally use `tar`; the EVM group
uses `git` and `cp`. No `npm`, `npx`, package manager, CI, external RPC,
remote inference endpoint, fork URL, wallet file or private key is invoked or
accepted by the harness.

Child checks receive a cleared environment with a temporary HOME/TMPDIR and a
small tool PATH. Caller Node preloads, proxies, RPC URLs, credentials and global
Git configuration are not forwarded. Inherited legacy variables such as
`LLAMA_BIN`, `FORGE`, `CAST`, `ANVIL` and `SOLC` do not enable optional
evidence; use the named input groups above.

The existing peer helpers generate temporary test identities and bind loopback.
The Anvil helper creates an unforked loopback-only chain with two disposable
unlocked accounts, obtains the RPC address from its own process, and compiles
with Forge `--offline` and the verified local solc. The extra Git guard is
necessary because this Foundry version can try automatic submodule installation
even with `--offline`. No caller RPC URL reaches
it. Isolation here means a fresh process, chain and temporary build/state
directories; the harness does not create an OS network namespace.

Each executed check has a timeout: Node suite 180 seconds, mock trade 30,
real model 90 and Anvil 180, with a five-second kill grace. Input staging is
outside these runtime budgets. Temporary inputs, test keys, logs, databases,
model processes and the Anvil process are cleaned up on normal exit and
handled interrupts. SIGKILL or a host failure can bypass cleanup.

## Retain and interpret evidence

The command prints Node version, checkout revision when available, a dirty-tree
notice, input hashes, each check's output, separate required/optional summaries,
and the final status. Temporary logs are removed. To retain a run, capture
stdout and stderr outside the repository while preserving its exit code:

```sh
set -o pipefail
bash scripts/pilot-smoke.sh --run 2>&1 | tee /absolute/path/pilot-smoke.log
```

Supply the optional variables to the same command for a complete run.
Do not read a successful `tee` or a sub-script PASS line as the harness result.
Record the harness exit status and all four final statuses with the checkout
revision. Logs contain synthetic prompts/output and temporary public identities.

Even COMPLETE proves only these local checks. It does not prove production
settlement, real funds, USDC, a 3% fee, verifier payment, Internet discovery,
cross-host reachability, independent operator recovery, model quality or release
readiness. The Anvil smoke uses coordinated fixture execution and mock tokens;
the contract does not verify the inference receipt. These limits also apply
when every check passes.


## Harness verification record

On December 4, 2026, the task-owned cloud copy ran this command with Node
24.22.3 and all five staged optional input paths: 29/29 Node tests passed,
the mock trade passed, the actual pinned CPU-model trade passed, and the
fresh Anvil smoke passed. The final result was COMPLETE, exit 0, with no
dependency-install or Git-guard events in the final run log.

A real required-only run exited 2 with both optional groups marked SKIP.
Separate synthetic harness controls verified exit 1 for partial groups,
bad hashes, skipped/empty suites and a failing nested test; they also verified
that inherited Node preloads are ignored and Git clone is rejected before
Git runs. These controls are reporting checks, not additional model/chain proof.

The cloud host refused syscall tracing (`PTRACE_TRACEME: Operation not
permitted`), so there is no independent syscall-level network trace. The
runtime evidence is the local command log plus the enforced Git restrictions.
The supplied upstream working tree remained clean.
