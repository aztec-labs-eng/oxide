package circuit

import (
	"math"
	"math/big"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend/groth16"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	skyscraper "github.com/reilabs/gnark-skyscraper"
	"reilabs/whir-verifier-circuit/app/whir"
)

type oxideDomainCircuit struct {
	Params   WHIRParams
	Expected [3]frontend.Variable `gnark:",public"`
}

func (c *oxideDomainCircuit) Define(api frontend.API) error {
	api.AssertIsEqual(c.Expected[0], c.Params.StartingDomainBackingDomainGenerator)
	api.AssertIsEqual(c.Expected[1], c.Params.OmegaFull)
	api.AssertIsEqual(c.Expected[2], c.Params.Zeta)
	return nil
}
func TestOxideDomainParametersAreConstants(t *testing.T) {
	params := WHIRParams{StartingDomainBackingDomainGenerator: 7, OmegaFull: 11, Zeta: 13}
	ccs, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &oxideDomainCircuit{Params: params})
	if err != nil {
		t.Fatal(err)
	}
	if ccs.GetNbSecretVariables() != 0 {
		t.Fatal("domain parameters are witness variables")
	}
	assignment := oxideDomainCircuit{Params: WHIRParams{StartingDomainBackingDomainGenerator: 0, OmegaFull: 0, Zeta: 0}, Expected: [3]frontend.Variable{7, 11, 13}}
	w, err := frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
	if err != nil {
		t.Fatal(err)
	}
	if err = ccs.IsSolved(w); err != nil {
		t.Fatal(err)
	}
	for i, constant := range []int{7, 11, 13} {
		assignment.Expected[i] = 0
		w, err = frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
		if err != nil {
			t.Fatal(err)
		}
		if err = ccs.IsSolved(w); err == nil {
			t.Fatal("accepted substituted domain parameter", i)
		}
		assignment.Expected[i] = constant
	}
}

func oxideConfig() WHIRConfig {
	return WHIRConfig{NRounds: 1, NVars: 4, Rate: 2, FoldingFactor: []int{2, 2}, PowThresholds: []uint64{37}, SumcheckPowThresholds: []uint64{math.MaxUint64}, InitialSumcheckPowThreshold: math.MaxUint64, InitialSkipPowThreshold: math.MaxUint64, FinalFoldingPowThreshold: math.MaxUint64, FinalPowThreshold: 17, DomainGenerator: computeNTTGenerator(64).String()}
}
func TestOxideProtocolParametersFailClosed(t *testing.T) {
	p := NewWhirParams(oxideConfig())
	if p.PowThresholds[0] != 37 || p.FinalPowThreshold != 17 {
		t.Fatal("exact thresholds were not copied")
	}
	for i := 0; i < 6; i++ {
		cfg := oxideConfig()
		switch i {
		case 0:
			cfg.DomainGenerator = "1"
		case 1:
			cfg.InitialSumcheckPowThreshold = 1
		case 2:
			cfg.InitialSkipPowThreshold = 1
		case 3:
			cfg.FinalFoldingPowThreshold = 1
		case 4:
			cfg.SumcheckPowThresholds[0] = 1
		case 5:
			cfg.PowThresholds = nil
		}
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("accepted unsupported configuration %d", i)
				}
			}()
			NewWhirParams(cfg)
		}()
	}
}

type oxideThresholdCircuit struct {
	Hash, Nonce frontend.Variable
	Threshold   uint64
}

func (c *oxideThresholdCircuit) Define(api frontend.API) error {
	whir.AssertPinnedPoW(api, c.Hash, c.Nonce, c.Threshold)
	return nil
}
func TestOxideExactPoWThreshold(t *testing.T) {
	for _, threshold := range []uint64{0, 1, 18786624067678312, 254057177368005792, math.MaxUint64} {
		ccs, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &oxideThresholdCircuit{Threshold: threshold})
		if err != nil {
			t.Fatal(err)
		}
		for _, delta := range []int64{-1, 0, 1} {
			limb := new(big.Int).Add(new(big.Int).SetUint64(threshold), big.NewInt(delta))
			if limb.Sign() < 0 || limb.BitLen() > 64 {
				continue
			}
			hash := new(big.Int).Lsh(big.NewInt(123), 64)
			hash.Add(hash, limb)
			assignment := oxideThresholdCircuit{Hash: hash, Nonce: uint64(7)}
			w, err := frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
			if err != nil {
				t.Fatal(err)
			}
			err = ccs.IsSolved(w)
			if (err == nil) != (delta <= 0) {
				t.Fatal("threshold boundary", threshold, delta, err)
			}
		}
		w, err := frontend.NewWitness(&oxideThresholdCircuit{Hash: 0, Nonce: new(big.Int).Lsh(big.NewInt(1), 64)}, ecc.BN254.ScalarField())
		if err != nil {
			t.Fatal(err)
		}
		if ccs.IsSolved(w) == nil {
			t.Fatal("accepted out-of-range nonce")
		}
	}
}

type oxidePoWHashCircuit struct {
	Challenge, Nonce frontend.Variable
	Hash             frontend.Variable `gnark:",public"`
	Threshold        uint64
}

func (c *oxidePoWHashCircuit) Define(api frontend.API) error {
	h := skyscraper.NewSkyscraper(api, 2).CompressV2(c.Challenge, c.Nonce)
	api.AssertIsEqual(h, c.Hash)
	whir.AssertPinnedPoW(api, h, c.Nonce, c.Threshold)
	return nil
}
func oxideLimbs(a [4]uint64) *big.Int {
	x := new(big.Int)
	for i := 3; i >= 0; i-- {
		x.Lsh(x, 64)
		x.Add(x, new(big.Int).SetUint64(a[i]))
	}
	return x
}
func TestOxidePoWHashMatchesNative(t *testing.T) {
	challenge := [4]uint64{42, 17, 3, 0}
	nonce := [4]uint64{7, 0, 0, 0}
	hash := SkyscraperCompress(challenge, nonce)
	ccs, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &oxidePoWHashCircuit{Threshold: hash[0]})
	if err != nil {
		t.Fatal(err)
	}
	pk, vk, err := groth16.Setup(ccs)
	if err != nil {
		t.Fatal(err)
	}
	assignment := oxidePoWHashCircuit{Challenge: oxideLimbs(challenge), Nonce: 7, Hash: oxideLimbs(hash)}
	w, err := frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
	if err != nil {
		t.Fatal(err)
	}
	proof, err := groth16.Prove(ccs, pk, w)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := w.Public()
	if err != nil {
		t.Fatal(err)
	}
	if err = groth16.Verify(proof, vk, pub); err != nil {
		t.Fatal(err)
	}
	assignment.Hash = new(big.Int).Add(oxideLimbs(hash), big.NewInt(1))
	w, err = frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = groth16.Prove(ccs, pk, w); err == nil {
		t.Fatal("accepted altered native hash")
	}
}
