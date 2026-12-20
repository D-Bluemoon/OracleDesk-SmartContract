//! ADR 0006 error-range checker (#480).

use interface_manifest::{
    check_error_ranges, check_manifest, Definition, Manifest, RangeViolation, ViolationKind,
};
use serde_json::json;
use std::collections::BTreeMap;

fn error_enum(cases: &[(&str, u32)]) -> Definition {
    Definition {
        kind: "udt_error_enum_v0".into(),
        spec: json!({
            "name": "Error",
            "cases": cases
                .iter()
                .map(|(name, value)| json!({"name": name, "value": value}))
                .collect::<Vec<_>>(),
        }),
    }
}

fn manifest_with_error(cases: &[(&str, u32)]) -> Manifest {
    let mut m = Manifest::empty("test");
    m.errors.insert("Error".into(), error_enum(cases));
    m
}

fn ranges(pairs: &[(&str, u32, u32)]) -> BTreeMap<String, (u32, u32)> {
    pairs
        .iter()
        .map(|(c, lo, hi)| (c.to_string(), (*lo, *hi)))
        .collect()
}

#[test]
fn disjoint_config_and_in_range_codes_produce_no_violations() {
    // Config-level check runs before any wasm is read, so an empty wasm map
    // only adds MissingWasm entries — use check_manifest for the code path.
    let m = manifest_with_error(&[("NotInitialized", 1001), ("BountyNotFinal", 1049)]);
    assert!(check_manifest("resolver", &m, 1001, 1999).is_empty());
}

#[test]
fn overlapping_config_ranges_are_reported() {
    let wasms = BTreeMap::new();
    let r = ranges(&[("a", 1, 100), ("b", 50, 200)]);
    let violations = check_error_ranges(&wasms, &r).unwrap();
    assert!(violations.iter().any(|v| matches!(
        v.kind,
        ViolationKind::Overlap { .. }
    )));
    // The overlap is reported even though no wasm exists for either contract.
    assert!(violations.iter().any(|v| v.kind == ViolationKind::MissingWasm));
}

#[test]
fn case_outside_its_range_is_reported() {
    let m = manifest_with_error(&[("Ok", 7), ("Bad", 4001)]);
    let v = check_manifest("router", &m, 4001, 4999);
    assert_eq!(v.len(), 1);
    assert_eq!(v[0].case, "Ok");
    assert_eq!(v[0].value, 7);
    assert_eq!(
        v[0].kind,
        ViolationKind::OutOfRange {
            lo: 4001,
            hi: 4999
        }
    );
}

#[test]
fn imported_error_enum_is_attributed_to_its_origin() {
    // "Outcome" is in router's imports.toml (from market-core): an error enum
    // under that name inside router's spec belongs to market-core and must
    // not be checked against router's range.
    let mut m = manifest_with_error(&[("Whatever", 1)]);
    m.errors.insert("Outcome".into(), error_enum(&[("X", 1)]));
    let v = check_manifest("router", &m, 4001, 4999);
    assert_eq!(v.len(), 1);
    assert_eq!(v[0].enum_name, "Error");
}

#[test]
fn missing_wasm_is_a_violation_not_a_skip() {
    let wasms = BTreeMap::new();
    let r = ranges(&[("signer-stake", 6001, 6999)]);
    let violations = check_error_ranges(&wasms, &r).unwrap();
    assert_eq!(violations.len(), 1);
    assert_eq!(violations[0].contract, "signer-stake");
    assert_eq!(violations[0].kind, ViolationKind::MissingWasm);
}

#[test]
fn two_contracts_sharing_a_code_is_caught() {
    // The develop-state collision: router and market-core both used small
    // codes. With disjoint config ranges the router-side code falls outside
    // router's range and is reported.
    let router = manifest_with_error(&[("InvalidTradeResult", 7)]);
    let market_core = manifest_with_error(&[("MarketNotFound", 7)]);
    let v_router = check_manifest("router", &router, 4001, 4999);
    let v_mc = check_manifest("market-core", &market_core, 1, 999);
    assert_eq!(v_router.len(), 1);
    assert!(v_mc.is_empty());
}

#[test]
fn committed_error_ranges_config_is_disjoint() {
    // The checked-in config must itself be pairwise disjoint.
    let config = include_str!("../error-ranges.toml");
    #[derive(serde::Deserialize)]
    struct Config {
        ranges: BTreeMap<String, (u32, u32)>,
    }
    let cfg: Config = toml::from_str(config).unwrap();
    let violations = check_error_ranges(&BTreeMap::new(), &cfg.ranges).unwrap();
    assert!(
        violations
            .iter()
            .all(|v| v.kind == ViolationKind::MissingWasm),
        "config ranges overlap: {violations:?}"
    );
}

#[test]
fn vendored_resolver_wasm_is_reported_against_market_core_range() {
    // Regression fixture for the develop-state collision the issue describes:
    // the vendored resolver wasm predates #480, so its own codes (1..=56)
    // fall outside the resolver range and its mapped block straddles it.
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../contracts");
    let wasm = std::fs::read(root.join("router/resolver.wasm")).unwrap();
    let m = interface_manifest::extract(&wasm, "resolver").unwrap();
    let violations = check_manifest("resolver", &m, 1001, 1999);
    assert!(!violations.is_empty(), "old resolver codes must be flagged");
    assert!(violations
        .iter()
        .any(|v| v.case == "NotInitialized" && v.value == 1));
}
