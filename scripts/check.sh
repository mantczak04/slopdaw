#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Rust format check"
cargo fmt --all -- --check

echo "==> Rust clippy (native)"
cargo clippy --workspace --all-targets -- -D warnings

echo "==> Rust clippy (wasm32 +simd128)"
cargo clippy -p engine-wasm --target wasm32-unknown-unknown -- -D warnings

echo "==> Rust tests"
cargo test --workspace

echo "==> Build WASM engine"
cargo build -p engine-wasm --target wasm32-unknown-unknown --release
mkdir -p web/public/wasm
cp target/wasm32-unknown-unknown/release/engine_wasm.wasm web/public/wasm/engine_wasm.wasm

echo "==> Web typecheck"
npm --prefix web run typecheck

echo "==> Web build"
npm --prefix web run build

echo "==> All checks passed"
