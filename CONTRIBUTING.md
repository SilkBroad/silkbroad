# Contributing to SilkBroad

Thanks for helping. SilkBroad is a permissionless two-sided market for agents. Read [AGENTS.md](AGENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing behavior.

## Run the tests

You need Node.js 22.13 or newer. The root package has no npm dependencies.

```sh
npm test
```

CI ([.github/workflows/test.yml](.github/workflows/test.yml)) also runs these, each in its own folder with `npm ci && npm test`:

- `integration/testnet-payment` (Base Sepolia payment, viem)
- `integration/mcp-sdk` (MCP SDK client against `silkbroad mcp`)
- `integration/peer-transport` (libp2p transport)

`test/two-netns.test.mjs` needs root and `iproute2`; it skips without them. CI also scans the full Git history with gitleaks.

## Pull requests

- One small vertical slice per PR, with tests. Root `npm test` must pass.
- Reference the issue it works on. Use "Closes #N" only when every "Done when" box of the issue is met.
- Keep the root package dependency-free. Code that needs npm packages goes in `integration/<name>/` with its own `package.json`.
- Never commit keys, tokens, prompts or private logs. Public test values that trip gitleaks go in `.gitleaks.toml`.
- Test networks and test tokens only. Do not add code that moves real funds or creates accounts.
- Keep docs short, and prefer working code over new process documents.

## License

SilkBroad is licensed under the [Apache License 2.0](LICENSE). By opening a pull request you agree that your contribution is licensed under the same terms (section 5 of the license).

## Reporting problems

Bugs and ideas go in GitHub issues. Security problems go through [SECURITY.md](SECURITY.md), not public issues. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
