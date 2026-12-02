set shell := ["bash", "-euo", "pipefail", "-c"]

# List available recipes
default:
    @just --list

# Export Rust protocol types to apps/web/src/generated/
typegen:
    cargo run -p harbor-protocol --bin export-ts

# Run the standalone Rust daemon
daemon:
    cargo run -p harbor-daemon

# Run the Web UI dev server (browser mode)
web:
    pnpm --filter @harbor/web dev

# Run the Electron desktop app in dev mode
desktop:
    pnpm --filter @harbor/desktop dev

# Run all Rust checks, tests, typegen, and frontend typecheck + build
check:
    cargo test
    cargo clippy --workspace --all-targets -- -D warnings
    just typegen
    pnpm --filter @harbor/web typecheck
    pnpm --filter @harbor/web build
    node --check apps/desktop/electron/main.mjs apps/desktop/electron/dev.mjs apps/desktop/electron/preload.cjs

# Alias for full workspace verification
check-all: check

# Run Playwright E2E tests (Web workbench)
test-e2e:
    pnpm test:e2e

# Run Docker Fake SSH E2E tests
test-e2e-remote:
    pnpm test:e2e:remote

# Run Docker fake-node E2E suite (Hub <-> remote harbor-daemon --mode node)
test-e2e-node:
    pnpm test:e2e:node

# Run Electron desktop shell smoke test
test-e2e-electron:
    pnpm test:e2e:electron

# Render all key UI states as PNG screenshots + HTML gallery
capture-ui:
    pnpm capture:ui

# Build release Rust binaries + web bundle
release-build:
    cargo build --release -p harbor-daemon -p harbor-cli
    pnpm --filter @harbor/web build
