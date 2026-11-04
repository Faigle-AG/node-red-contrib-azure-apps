# PROJECT.md — azure-apps Charter & Architecture

This document defines system boundaries, contracts, and quality measurements for `@faigle/node-red-contrib-azure-apps`.

## 1. Module Scope & Mission

`@faigle/node-red-contrib-azure-apps` provides Using Azure Graph API with DefaultAzureCredential to access Azure applications.
Runtime state, environment credentials, and client flows belong outside this repository.

## 2. Node Registration & Contracts

- **Node Types**: Registered via `package.json` under `"node-red": { "nodes": { ... } }`.
- **Runtime Dependencies**: Prefer standard library or well-vetted existing dependencies. Keep minimal.
- **Node-RED Target**: Node-RED 4.x / 5.x on Node.js 20 / 22 / 24.
- **Fail-Safe Processing**: Nodes must emit clear error messages via `node.error(msg, err)` and handle invalid input payloads without unhandled promise rejections.

## 3. Development Governance & Automation

- **Branch Protection**:
    - Direct commits to `main` are prohibited.
    - All changes arrive via Pull Requests from `<issue-number>-<slug>` branches.
    - Required check: GitHub Actions `quality`, which requires lint, formatting and both Node.js test jobs to succeed.
- **Measurements**:
    - Pre-commit: `npm test` -> `npx lint-staged` -> `npm run lint` -> `npm run format:check` -> version patch bump.
    - GitHub Actions: `.github/workflows/ci.yml` is the only CI workflow. `lint` runs lint and formatting once on Node.js 24; `build` runs `npm test` on Node.js 24.x and 26.x. Each installs with `npm ci --ignore-scripts`. The final `quality` gate fails for failed, cancelled or skipped prerequisites without rerunning tests.
    - Triggers: pushes to `main`/`master`, pull requests targeting those branches, and manual dispatch. Superseded runs for the same event/ref are cancelled.
    - Playwright remains a separate command pending reviewed CI screenshot baselines; CI never automatically updates snapshots.
- **Versioning**:
    - Semantic versioning. Patch version is bumped automatically on commits to issue branches.

## 4. Operator Commands

- **Install dependencies**: `npm ci`
- **Lint**: `npm run lint`
- **Format check**: `npm run format:check`
- **Format write**: `npm run format`
- **Unit tests**: `npm test`
