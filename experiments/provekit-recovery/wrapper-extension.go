package circuit

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"os"
	"time"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend/groth16"
	"github.com/consensys/gnark/frontend"
)

type wrappedResponse struct {
	Proof       string `json:"proof"`
	PublicInput string `json:"public_input"`
}

func BeginPhase(name string) func() {
	start := time.Now()
	return func() { fmt.Printf("OXIDE_PHASE %s %d\n", name, time.Since(start).Milliseconds()) }
}

func writeWrappedResponse(proof groth16.Proof, commitment *big.Int) error {
	path := os.Getenv("OXIDE_WRAPPER_OUTPUT")
	if path == "" {
		return nil
	}
	var buffer bytes.Buffer
	if _, err := proof.WriteTo(&buffer); err != nil {
		return err
	}
	response := wrappedResponse{base64.StdEncoding.EncodeToString(buffer.Bytes()), commitment.String()}
	data, err := json.Marshal(response)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}

func PublicClaimCommitment(claimPath string) (*big.Int, error) {
	claimData, err := os.ReadFile(claimPath)
	if err != nil {
		return nil, err
	}
	var claim []string
	if err = json.Unmarshal(claimData, &claim); err != nil {
		return nil, err
	}
	values := make([]*big.Int, len(claim))
	for i, raw := range claim {
		value, ok := new(big.Int).SetString(raw, 10)
		if !ok || value.Sign() < 0 || value.Cmp(ecc.BN254.ScalarField()) >= 0 || value.String() != raw {
			return nil, fmt.Errorf("noncanonical public input")
		}
		values[i] = value
	}
	hash := nativePublicInputsHashBytes(values)
	return leBytesToNativeBigInt(hash[:]), nil
}

func VerifyWrappedResponse(keyPath, responsePath, claimPath string) error {
	commitment, err := PublicClaimCommitment(claimPath)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(responsePath)
	if err != nil {
		return err
	}
	var response wrappedResponse
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&response); err != nil {
		return err
	}
	if err = decoder.Decode(new(any)); err != io.EOF {
		return fmt.Errorf("trailing response data")
	}
	if response.PublicInput != commitment.String() {
		return fmt.Errorf("claim commitment mismatch")
	}
	proofData, err := base64.StdEncoding.Strict().DecodeString(response.Proof)
	if err != nil {
		return err
	}
	proof := groth16.NewProof(ecc.BN254)
	reader := bytes.NewReader(proofData)
	if _, err = proof.ReadFrom(reader); err != nil {
		return err
	}
	if reader.Len() != 0 {
		return fmt.Errorf("trailing proof data")
	}
	keyData, err := os.ReadFile(keyPath)
	if err != nil {
		return err
	}
	key := groth16.NewVerifyingKey(ecc.BN254)
	reader = bytes.NewReader(keyData)
	if _, err = key.ReadFrom(reader); err != nil {
		return err
	}
	if reader.Len() != 0 {
		return fmt.Errorf("trailing key data")
	}
	assignment := Circuit{PublicInputsHash: commitment}
	witness, err := frontend.NewWitness(&assignment, ecc.BN254.ScalarField(), frontend.PublicOnly())
	if err != nil {
		return err
	}
	return groth16.Verify(proof, key, witness)
}
