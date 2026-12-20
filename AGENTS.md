# Working on SilkBroad

- Read the architecture notes in docs/ARCHITECTURE.md before changing behavior. Record substantive decision changes with the evidence and tradeoffs.
- Ship small, tested vertical slices. Verify through the same documented command or CLI entry point a user runs. Distinguish fixtures, simulations, testnet and production in reports.
- Preserve the two-sided, agent-first, service-agnostic protocol. Avoid mandatory central services and add no token, global reputation score or mandatory verifier. Prefer a standard component at a replaceable boundary over custom infrastructure.
- The protocol is specified in SilkBroad/spec. A protocol change (envelope kind, body member, validity rule, billing unit, delivery mode, payment scheme) lands there first with test vectors; then this repo implements it, updates SPEC_VERSION and re-vendors test/spec-vectors/. Contracts live in SilkBroad/contracts.
- Treat peer input as untrusted. Bound payload and resource use. Keep keys, credentials, prompts and private evidence out of Git, public logs and signed advertisements.
- Do not activate production deployments, move funds, incur charges, create credentials, or expose a repository or service publicly without explicit authorization. Temporary local test keys are for deterministic fixtures or local sandbox use only.
- Do not code new production financial contracts or silently accept irreversible architecture changes. Escalate substantive tradeoffs and safety issues. Do not assume a passing simulation establishes enforceable payment.
