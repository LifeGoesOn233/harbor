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
    node scripts/check-versions.mjs
    cargo test
    cargo clippy --workspace --all-targets -- -D warnings
    just typegen
    pnpm test:unit
    pnpm test:desktop
    pnpm check:e2e
    pnpm --filter @harbor/web build
    node scripts/check-web-bundle.mjs
    node --check apps/desktop/electron/main.mjs apps/desktop/electron/dev.mjs apps/desktop/electron/preload.cjs apps/desktop/electron/daemonBootstrap.mjs apps/desktop/electron/permissions.mjs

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
    node scripts/check-web-bundle.mjs

# Install Linux desktop entry (~/.local/share/applications/harbor.desktop)
install-desktop:
    bash scripts/install-desktop-linux.sh

# Remove Linux desktop entry
uninstall-desktop:
    bash scripts/install-desktop-linux.sh --uninstall

# Start persistent SSH + Harbor Node Docker test container
dev-remote-up:
    docker compose -f docker/dev-remote/compose.yml up -d --build

# Stop persistent SSH + Harbor Node Docker test container
dev-remote-down:
    docker compose -f docker/dev-remote/compose.yml down
