.PHONY: setup build test test-scripts lint fmt deploy-testnet seed-market demo bindings clean interface-check error-ranges
.PHONY: budget budget-update doctor check-toolchain-sync monitor setup build test lint fmt deploy-plan deploy-verify deploy-testnet seed-market demo bindings docs-reference docs docs-serve clean interface-check error-ranges

# Verify local or CI tool versions match `toolchain.env` (#135).
doctor:
	./scripts/doctor.sh

# Fail if toolchain.env drifted from rust-toolchain.toml, Dockerfile, or flake.nix.
check-toolchain-sync:
	./scripts/check-toolchain-sync.sh

# Run the on-chain monitoring and alerting service (#131).
monitor:
	cd monitor && npm start

# Installs Node dependencies for the TypeScript packages. Rust toolchain,
# the `stellar` CLI, and Python 3 are expected to already be on PATH — see
# README.md's Prerequisites section.
# Bindings must be installed *and built* (dist/index.d.ts etc.) before
# agents/ and x402/ install, since both depend on them by local file: path
# and need real type declarations, not just a package.json, to typecheck.
setup:
	for pkg in market-core resolver treasury reasoning-registry timelock router test-oracle; do \
		(cd packages/bindings/$$pkg && npm install && npm run build) || exit 1; \
	done
	cd agents && npm install
	cd x402 && npm install
	cd scripts/governance && npm install

# Builds all four Soroban contracts to wasm via the Stellar CLI. The vendored
# cross-contract copies (resolver/treasury's market_core.wasm, resolver's
# reasoning_registry.wasm) are refreshed by scripts/sync-vendored-wasm.sh and
# then re-verified by each crate's build.rs against the committed `.sha256`
# pin (see docs/adr/0002-cross-contract-calls.md — a stale copy is a compile
# error, not a silent old interface).
build:
	cargo build --workspace
	./scripts/ci/build-and-sync-wasm.sh

.PHONY: build-local-short
build-local-short:
	stellar contract build --package market-core --features local-short-windows --out-dir target/local-short
	stellar contract build --package treasury --features local-short-windows --out-dir target/local-short
	stellar contract build --package timelock --features local-short-windows --out-dir target/local-short

# Proves the contract build is bit-for-bit reproducible and that the vendored
# wasm matches a clean build (issue #58). Slow: it compiles the workspace
# twice into separate target directories.
verify-wasm:
	./scripts/check-wasm-determinism.sh

# Same check, but only against the current target dir (no clean rebuild).
check-wasm:
	./scripts/ci/build-and-sync-wasm.sh
	./scripts/ci/assert-vendored-wasm-clean.sh

# --- CI stages (#352) -------------------------------------------------------
# .github/workflows/ci.yml calls exactly these targets, so `make ci-build
# ci-test ci-cross` reproduces CI locally. Order matters: ci-test and ci-cross
# assume ci-build has produced target/wasm32v1-none/release/*.wasm from this
# commit (budget-tests contractimport!s it by relative path).
FUZZ_TOOLCHAIN ?= nightly
FUZZ_TARGETS ?= $(shell sed -n 's/^name = "\(fuzz_[a-z_]*\)"/\1/p' fuzz/Cargo.toml)
FUZZ_RUNS ?= 20000
FUZZ_SECONDS ?= 60
# The system-model proptest is bounded and deterministic in CI.
export PROPTEST_CASES ?= 12

.PHONY: ci-build ci-test ci-cross ci-fuzz-smoke
ci-build:
	cargo fmt --check
	cargo fmt --manifest-path scripts/interface-manifest/Cargo.toml --check
	cargo clippy --locked --workspace --all-targets -- -D warnings
	CARGO_TARGET_DIR=target cargo clippy --locked --manifest-path scripts/interface-manifest/Cargo.toml --all-targets -- -D warnings
	./scripts/ci/build-and-sync-wasm.sh
	./scripts/ci/assert-vendored-wasm-clean.sh
	./scripts/ci/assert-stale-wasm-fails.sh

ci-test:
	cargo test --locked --workspace
	./scripts/check-no-mock-all-auths.sh
	cargo test --locked --manifest-path contracts/budget-tests/Cargo.toml -- --test-threads=1
	CARGO_TARGET_DIR=target cargo test --locked --manifest-path scripts/spec-hash/Cargo.toml
	CARGO_TARGET_DIR=target cargo test --locked --manifest-path scripts/interface-manifest/Cargo.toml

# Needs agents/node_modules (fpmm-diff runs ts-oracle.ts through tsx).
ci-cross:
	cargo build --release --locked --manifest-path scripts/fpmm-diff/oracle/Cargo.toml
	python3 scripts/fpmm-diff/diff.py --self-test
	python3 scripts/fpmm-diff/diff.py --seed 1 --count 20000 --no-build
	python3 model/fpmm_model.py
	python3 model/fpmm_bounds.py --quick
	python3 model/fpmm_bounds.py --self-test
	python3 model/system_model.py --selftest

# Fuzzes a copy of each committed corpus so the run never rewrites it.
ci-fuzz-smoke:
	@for t in $(FUZZ_TARGETS); do \
		echo "== $$t =="; \
		work=$$(mktemp -d); cp -r fuzz/corpus/$$t/. $$work/ 2>/dev/null || true; \
		(cd fuzz && cargo +$(FUZZ_TOOLCHAIN) fuzz run $$t $$work -- \
			-runs=$(FUZZ_RUNS) -max_total_time=$(FUZZ_SECONDS) -max_len=4096) || exit 1; \
		rm -rf $$work; \
	done

test: build ci-test ci-cross
	python3 scripts/coverage-tools.py --self-test
	python3 scripts/coverage-gate.py --self-test
	cd x402 && npm test
	cd agents && npm test
	cd scripts/governance && npm test
	$(MAKE) test-scripts

test-scripts:
	./scripts/test/bats/bin/bats scripts/test

lint:
	./scripts/check-no-mock-all-auths.sh
	cargo fmt --check
	cargo fmt --manifest-path scripts/interface-manifest/Cargo.toml --check
	cargo clippy --workspace --all-targets -- -D warnings
	CARGO_TARGET_DIR=target cargo clippy --locked --manifest-path scripts/interface-manifest/Cargo.toml --all-targets -- -D warnings

spec-check:
	python3 scripts/spec-trace.py

auth-matrix: build
	cargo test -p integration-tests --test auth_matrix
	./scripts/check-no-mock-all-auths.sh

kani:
	cargo kani -p market-core

# Resource-budget regression tests (incl. the treasury withdrawal-queue
# scenarios, #277). Needs the wasm from `make build`.
budget: build
	cargo test --manifest-path contracts/budget-tests/Cargo.toml -- --test-threads=1

budget-update: build
	BUDGET_UPDATE=1 cargo test --manifest-path contracts/budget-tests/Cargo.toml budget_baseline -- --test-threads=1

model-test:
	python3 model/system_model.py --selftest
	cargo test -p integration-tests --test system_model

e2e-local:
	./scripts/e2e-local.sh

fmt:
	cargo fmt
	cargo fmt --manifest-path scripts/interface-manifest/Cargo.toml

# Coverage: Rust (cargo llvm-cov, market-core wasm + native) and TypeScript (c8),
# merged into coverage/lcov.info with an HTML report. `make coverage-gate` then
# enforces coverage/thresholds.json. Needs `make setup` first; see coverage/README.md.
coverage:
	./scripts/coverage.sh

coverage-gate:
	python3 scripts/coverage-gate.py $(if $(BASE),--base $(BASE),)

# TLC model check of the resolution lifecycle (docs/formal/). Skips with exit 0
# when Java is not installed.
formal:
	./scripts/formal.sh

deploy-testnet: build
	./scripts/deploy-testnet.sh

seed-market:
	./scripts/seed-market.sh

demo:
	./scripts/demo.sh

bindings: build
	./scripts/gen-bindings.sh

clean:
	cargo clean
	rm -rf x402/node_modules agents/node_modules
	rm -rf packages/bindings/*/node_modules packages/bindings/*/dist

# Compare to the PR target, not the contributor fork's tracking branch.
INTERFACE_BASE_REF ?= upstream/develop
interface-check:
	@for pkg in market-core resolver treasury reasoning-registry timelock router test-oracle; do \
		CARGO_TARGET_DIR=target cargo run --quiet --locked --manifest-path scripts/interface-manifest/Cargo.toml -- \
		check --pkg-dir packages/bindings/$$pkg --base-ref "$(INTERFACE_BASE_REF)" || exit 1; \
	done

# ADR 0006 (#480): every contract's error codes must sit inside its reserved
# range and the configured ranges must be disjoint.
error-ranges: build
	CARGO_TARGET_DIR=target cargo run --quiet --locked --manifest-path scripts/interface-manifest/Cargo.toml -- \
		error-ranges --wasm-dir target/wasm32v1-none/release --config scripts/interface-manifest/error-ranges.toml
