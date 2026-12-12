package whir

import (
	"math"

	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/math/uints"
	gnarkNimue "github.com/reilabs/gnark-nimue"
	skyscraper "github.com/reilabs/gnark-skyscraper"
)

// Check the exact threshold exported by the pinned Rust protocol, including
// fractional difficulty. Integer difficulty bits do not determine this value.
func AssertPinnedPoW(api frontend.API, hash, nonce frontend.Variable, threshold uint64) {
	api.ToBinary(nonce, 64)
	hashBits := api.ToBinary(hash, 254)
	api.AssertIsLessOrEqual(api.FromBinary(hashBits[:64]...), threshold)
}

func RunPinnedPoW(api frontend.API, sc *skyscraper.Skyscraper, nimue gnarkNimue.Nimue, threshold uint64) error {
	if threshold == math.MaxUint64 {
		return nil
	}
	challenge, nonce := make([]uints.U8, 32), make([]uints.U8, 8)
	if err := nimue.FillChallengeBytes(challenge); err != nil {
		return err
	}
	if err := nimue.FillNextBytes(nonce); err != nil {
		return err
	}
	nonceField := LittleEndianFromUints(api, nonce)
	hash := sc.CompressV2(LittleEndianFromUints(api, challenge), nonceField)
	AssertPinnedPoW(api, hash, nonceField, threshold)
	return nil
}
