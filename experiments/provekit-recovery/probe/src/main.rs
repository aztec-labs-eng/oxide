use provekit_common::NoirProofScheme;
use provekit_r1cs_compiler::NoirProofSchemeBuilder;

fn main() -> anyhow::Result<()> {
    let artifact = std::env::args()
        .nth(1)
        .expect("compiled Noir artifact path");
    let scheme = NoirProofScheme::from_file(artifact)?;
    println!(
        "constraints={} witnesses={}",
        scheme.size().0,
        scheme.size().1
    );
    Ok(())
}
