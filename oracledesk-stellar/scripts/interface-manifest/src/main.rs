use clap::{Parser, Subcommand, ValueEnum};
use std::path::PathBuf;
#[derive(Parser)]
struct Cli {
    #[command(subcommand)]
    command: Action,
}
#[derive(Clone, ValueEnum)]
enum Format {
    Json,
    Text,
}
#[derive(Subcommand)]
enum Action {
    Extract {
        #[arg(long)]
        wasm: PathBuf,
        #[arg(long)]
        contract: String,
    },
    Diff {
        #[arg(long)]
        old: PathBuf,
        #[arg(long)]
        new: PathBuf,
        #[arg(long, value_enum, default_value = "text")]
        format: Format,
    },
    Check {
        #[arg(long)]
        pkg_dir: PathBuf,
        #[arg(long)]
        base_ref: String,
    },
    /// ADR 0006 (#480): every error-enum case must sit inside its contract's
    /// configured range; ranges must be pairwise disjoint.
    ErrorRanges {
        /// Directory holding the built `<contract>.wasm` files
        /// (target/wasm32v1-none/release).
        #[arg(long)]
        wasm_dir: PathBuf,
        /// TOML with a `[ranges]` table: contract = [lo, hi].
        #[arg(long)]
        config: PathBuf,
    },
}
fn run() -> Result<(), Box<dyn std::error::Error>> {
    match Cli::parse().command {
        Action::Extract { wasm, contract } => print!(
            "{}",
            interface_manifest::canonical(&interface_manifest::extract(
                &std::fs::read(wasm)?,
                &contract
            )?)?
        ),
        Action::Diff { old, new, format } => {
            let a = serde_json::from_slice(&std::fs::read(old)?)?;
            let b = serde_json::from_slice(&std::fs::read(new)?)?;
            let r = interface_manifest::diff::diff(&a, &b);
            match format {
                Format::Text => print!("{}", r.text()),
                Format::Json => println!("{}", serde_json::to_string_pretty(&r)?),
            }
        }
        Action::Check { pkg_dir, base_ref } => println!(
            "{}",
            interface_manifest::policy::check(&pkg_dir, &base_ref)?
        ),
        Action::ErrorRanges { wasm_dir, config } => {
            #[derive(serde::Deserialize)]
            struct Config {
                ranges: std::collections::BTreeMap<String, (u32, u32)>,
            }
            let cfg: Config = toml::from_str(&std::fs::read_to_string(config)?)?;
            let mut wasms = std::collections::BTreeMap::new();
            for contract in cfg.ranges.keys() {
                let file = contract.replace('-', "_");
                let path = wasm_dir.join(format!("{file}.wasm"));
                // A missing file is reported as MissingWasm by the checker,
                // not as an IO error here.
                if let Ok(bytes) = std::fs::read(&path) {
                    wasms.insert(contract.clone(), bytes);
                }
            }
            let violations =
                interface_manifest::check_error_ranges(&wasms, &cfg.ranges)?;
            if violations.is_empty() {
                println!("error ranges OK: {} contracts", cfg.ranges.len());
            } else {
                for v in &violations {
                    let kind = match &v.kind {
                        interface_manifest::ViolationKind::OutOfRange { lo, hi } => {
                            format!("out of range {lo}..={hi}")
                        }
                        interface_manifest::ViolationKind::Overlap { other } => {
                            format!("overlaps {other}")
                        }
                        interface_manifest::ViolationKind::MissingWasm => {
                            "missing wasm".to_string()
                        }
                    };
                    eprintln!(
                        "{}::{}::{} = {} ({kind})",
                        v.contract, v.enum_name, v.case, v.value
                    );
                }
                return Err(format!("{} error-range violation(s)", violations.len()).into());
            }
        }
    }
    Ok(())
}
fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
