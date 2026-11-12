use provekit_common::{HashConfig, WitnessCommitmentMode};
use provekit_r1cs_compiler::NoirCompiler;

fn main() -> anyhow::Result<()> {
    let artifact = std::env::args()
        .nth(1)
        .expect("compiled Noir artifact path");
    let scheme = NoirCompiler::from_file(
        artifact,
        HashConfig::Skyscraper,
        WitnessCommitmentMode::ZeroKnowledge,
    )?;
    println!(
        "constraints={} witnesses={}",
        scheme.size().0,
        scheme.size().1
    );
    Ok(())
}
