#!/usr/bin/env python3
"""Add proof export and independent response verification through a Go overlay."""

import hashlib
import argparse
import json
import pathlib

root = pathlib.Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--optimized", action="store_true")
args = parser.parse_args()
upstream = root / "upstream-recursive/recursive-verifier"
out = root / ("artifacts/wrapper-overlay-recovery" if args.optimized else "artifacts/wrapper-overlay")
out.mkdir(exist_ok=True)
replacements = {}
hashes = {}


def patch(name, old, new):
    path = upstream / name
    source = path.read_text()
    assert source.count(old) == 1, f"Unexpected upstream source: {name}"
    hashes[name] = hashlib.sha256(source.encode()).hexdigest()
    target = out / path.name
    target.write_text(source.replace(old, new))
    replacements[str(path)] = str(target)


original = (upstream / "app/circuit/circuit.go").read_text()
modified = original.replace("\treturn nil\n}\n\n// allocateZeroWhirMerkleData", "\treturn writeWrappedResponse(proof, publicInputsHashBI)\n}\n\n// allocateZeroWhirMerkleData")
modified = modified.replace("if pk == nil || vk == nil {", 'if (pk == nil || vk == nil) && os.Getenv("OXIDE_WRAPPER_CHECK_ONLY") != "1" {')
modified = modified.replace("\topts := []backend.ProverOption{", '''
    if os.Getenv("OXIDE_WRAPPER_CHECK_ONLY") == "1" {
        return ccs.IsSolved(witness, solver.WithHints(utilities.IndexOf))
    }
\topts := []backend.ProverOption{''')
if args.optimized:
    structures = (upstream / "app/whir/structs.go").read_text()
    import re
    pinned = re.sub(r"((?:StartingDomainBackingDomainGenerator|OmegaFull|Zeta)\s+frontend.Variable)", r'\1 `gnark:"-"`', structures)
    assert pinned.count('`gnark:"-"`') - structures.count('`gnark:"-"`') == 3
    pinned = pinned.replace("type WHIRParams struct {", "type WHIRParams struct {\nPowThresholds []uint64\nFinalPowThreshold uint64\n")
    patch("app/whir/structs.go", structures, pinned)
    factory = (upstream / "app/circuit/whir.go").read_text()
    bound_factory = factory.replace("func NewWhirParams(cfg WHIRConfig) WHIRParams {", '''func NewWhirParams(cfg WHIRConfig) WHIRParams {
    if len(cfg.PowThresholds) != cfg.NRounds || len(cfg.SumcheckPowThresholds) != cfg.NRounds { panic("invalid pinned PoW round count") }
    if cfg.InitialSumcheckPowThreshold != ^uint64(0) || cfg.InitialSkipPowThreshold != ^uint64(0) || cfg.FinalFoldingPowThreshold != ^uint64(0) { panic("unsupported nonzero sumcheck PoW configuration") }
    for _, threshold := range cfg.SumcheckPowThresholds { if threshold != ^uint64(0) { panic("unsupported nonzero sumcheck PoW configuration") } }
''')
    bound_factory = bound_factory.replace("return WHIRParams{", '''if startingDomainGen == nil || startingDomainGen.Cmp(omegaFull) != 0 { panic("wrong pinned WHIR domain generator") }
    return WHIRParams{
        PowThresholds: cfg.PowThresholds,
        FinalPowThreshold: cfg.FinalPowThreshold,''')
    patch("app/circuit/whir.go", factory, bound_factory)
    whir_source = (upstream / "app/whir/whir_verifier.go").read_text()
    bound_whir = whir_source.replace("RunPoW(api, sc, nimue, params.PowBits[r])", "RunPinnedPoW(api, sc, nimue, params.PowThresholds[r])").replace("RunPoW(api, sc, nimue, params.FinalPowBits)", "RunPinnedPoW(api, sc, nimue, params.FinalPowThreshold)")
    patch("app/whir/whir_verifier.go", whir_source, bound_whir)
    replacements[str(upstream / "app/whir/oxide_pow.go")] = str(root / "wrapper-pow.go")
    replacements[str(upstream / "app/circuit/oxide_binding_test.go")] = str(root / "wrapper-binding_test.go")
    modified = modified.replace('"github.com/consensys/gnark/frontend/cs/r1cs"', '')
    modified = modified.replace('frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &circuit)', 'compileWrapper(&circuit)')
    modified = modified.replace('\tccs, err := compileWrapper(&circuit)', '\tfinishCompile := BeginPhase("constraint_load_or_compile")\n\tccs, err := compileWrapper(&circuit)\n\tfinishCompile()')
    modified = modified.replace('\t\tunsafePk, unsafeVk, err := groth16.Setup(ccs)', '\t\tfinishSetup := BeginPhase("development_setup")\n\t\tunsafePk, unsafeVk, err := groth16.Setup(ccs)\n\t\tfinishSetup()')
    modified = modified.replace('\tproof, err := groth16.Prove(ccs, *pk, witness, opts...)', '\tfinishProve := BeginPhase("groth16_prove")\n\tproof, err := groth16.Prove(ccs, *pk, witness, opts...)\n\tfinishProve()')
    modified = modified.replace('\terr = groth16.Verify(proof, *vk, publicWitness)', '\tfinishVerify := BeginPhase("groth16_verify")\n\terr = groth16.Verify(proof, *vk, publicWitness)\n\tfinishVerify()')
    modified = modified.replace('\n\tif (pk == nil || vk == nil)', '\n\tif os.Getenv("OXIDE_WRAPPER_COMPILE_ONLY") == "1" { return nil }\n\tif (pk == nil || vk == nil)')
    matrix_source = (upstream / "app/circuit/matrix_evaluation.go").read_text()
    matrix_names = ["evaluateR1CSMatrixExtensionSplit", "evaluateFoldedR1CSMatrixExtensionSplit", "evaluateR1CSMatrixExtension", "evaluateFoldedR1CSMatrixExtension", "calculateEQOverBooleanHypercube"]
    import re
    renamed = re.sub(r"\b(" + "|".join(matrix_names) + r")\b", lambda m: "original_" + m[0], matrix_source)
    patch("app/circuit/matrix_evaluation.go", matrix_source, renamed)
    replacements[str(upstream / "app/circuit/oxide_matrix.go")] = str(root / "wrapper-matrix.go")
    replacements[str(upstream / "app/circuit/oxide_matrix_test.go")] = str(root / "wrapper-matrix_test.go")
patch("app/circuit/circuit.go", original, modified)
cli_original = (upstream / "cmd/cli/main.go").read_text()
cli_modified = cli_original.replace("func main() {", '''func main() {
    if len(os.Args) == 3 && os.Args[1] == "claim-commitment" {
        value, err := circuit.PublicClaimCommitment(os.Args[2])
        if err != nil { log.Fatal(err) }
        fmt.Println(value.String())
        return
    }
    if len(os.Args) > 1 && os.Args[1] == "verify-response" {
        if len(os.Args) != 5 { log.Fatal("Usage: verify-response VK RESPONSE CLAIM") }
        if err := circuit.VerifyWrappedResponse(os.Args[2], os.Args[3], os.Args[4]); err != nil { log.Fatal(err) }
        return
    }
''')
if args.optimized:
    cli_modified = cli_modified.replace('\t\t\tvar pk *groth16.ProvingKey', '\t\t\tfinishKeys := circuit.BeginPhase("key_loading")\n\t\t\tvar pk *groth16.ProvingKey')
    cli_modified = cli_modified.replace('\t\t\tif err = circuit.PrepareAndVerifyCircuit', '\t\t\tfinishKeys()\n\t\t\tif err = circuit.PrepareAndVerifyCircuit')
patch("cmd/cli/main.go", cli_original, cli_modified)
replacements[str(upstream / "app/circuit/oxide_extension.go")] = str(root / "wrapper-extension.go")
(out / "overlay.json").write_text(json.dumps({"Replace": replacements}, indent=2) + "\n")
(root / ("results/wrapper-overlay-recovery.json" if args.optimized else "results/wrapper-overlay.json")).write_text(json.dumps({"upstream_commit": "98cc5cf1a6ee42ce53c5373cbc1f166a8f4251b6", "upstream_source_sha256": hashes, "changes": "Proof export, claim commitments, response verification. Experimental compile-only and saved-constraint-system loading. Optimized mode factors matrix polynomials, caches immutable row bases, fixes domain parameters as constants, checks exact PoW thresholds, and rejects unsupported sumcheck-PoW configurations. Fresh wrapper keys are required.", "optimized": args.optimized, "overlay_source_sha256": {str(pathlib.Path(source).relative_to(upstream)): hashlib.sha256(pathlib.Path(target).read_bytes()).hexdigest() for source, target in replacements.items()}}, indent=2) + "\n")
print(out / "overlay.json")
