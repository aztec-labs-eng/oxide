package circuit

import (
	"math/big"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
)

type oxideMatrixCircuit struct {
	Row      [3]frontend.Variable
	OtherRow [3]frontend.Variable
	Col      [4]frontend.Variable
	Expected [33]frontend.Variable `gnark:",public"`
}

func oxideCells() *Circuit {
	// Include unsorted rows, repeated coordinates, negative coefficients,
	// zero coefficients, an empty matrix, and both sides of an unequal split.
	a := []MatrixCell{{0, 0, big.NewInt(7)}, {0, 4, big.NewInt(-3)}, {1, 5, big.NewInt(11)}, {1, 6, big.NewInt(0)}, {7, 15, big.NewInt(19)}, {1, 5, big.NewInt(23)}}
	b := []MatrixCell{{7, 4, big.NewInt(-5)}, {0, 5, big.NewInt(2)}, {3, 9, big.NewInt(41)}}
	return &Circuit{MatrixA: a, MatrixB: b}
}

func (c *oxideMatrixCircuit) Define(api frontend.API) error {
	m := oxideCells()
	var got, reference []frontend.Variable
	add := func(a, b []frontend.Variable) { got = append(got, a...); reference = append(reference, b...) }
	add(evaluateR1CSMatrixExtension(api, m, c.Row[:], c.Col[:]), original_evaluateR1CSMatrixExtension(api, m, c.Row[:], c.Col[:]))
	add(evaluateFoldedR1CSMatrixExtension(api, m, c.Row[:], c.Col[:2], 4), original_evaluateFoldedR1CSMatrixExtension(api, m, c.Row[:], c.Col[:2], 4))
	a, b := evaluateR1CSMatrixExtensionSplit(api, m, c.Row[:], c.Col[:3], c.Col[:], 5)
	x, y := original_evaluateR1CSMatrixExtensionSplit(api, m, c.Row[:], c.Col[:3], c.Col[:], 5)
	add(a, x)
	add(b, y)
	a, b = evaluateFoldedR1CSMatrixExtensionSplit(api, m, c.Row[:], c.Col[:2], c.Col[2:], 4, 5)
	x, y = original_evaluateFoldedR1CSMatrixExtensionSplit(api, m, c.Row[:], c.Col[:2], c.Col[2:], 4, 5)
	add(a, x)
	add(b, y)
	a, b = evaluateR1CSMatrixExtensionSplit(api, m, c.Row[:], nil, c.Col[:], 5)
	x, y = original_evaluateR1CSMatrixExtensionSplit(api, m, c.Row[:], nil, c.Col[:], 5)
	add(a, x)
	add(b, y)
	a, b = evaluateFoldedR1CSMatrixExtensionSplit(api, m, c.Row[:], c.Col[:2], nil, 4, 5)
	x, y = original_evaluateFoldedR1CSMatrixExtensionSplit(api, m, c.Row[:], c.Col[:2], nil, 4, 5)
	add(a, x)
	add(b, y)
	add(evaluateR1CSMatrixExtension(api, m, c.OtherRow[:], c.Col[:]), original_evaluateR1CSMatrixExtension(api, m, c.OtherRow[:], c.Col[:]))
	for i := range got {
		api.AssertIsEqual(got[i], reference[i])
		api.AssertIsEqual(got[i], c.Expected[i])
	}
	return nil
}

func oxideBasis(point []int64, index int) *big.Int {
	value := big.NewInt(1)
	for i, x := range point {
		if index>>(len(point)-1-i)&1 == 0 {
			x = 1 - x
		}
		value.Mul(value, big.NewInt(x))
	}
	return value
}

func oxideNative(m *Circuit, row, col []int64, start, end, mask int) []*big.Int {
	values := make([]*big.Int, 3)
	for i, cells := range [][]MatrixCell{m.MatrixA, m.MatrixB, m.MatrixC} {
		values[i] = new(big.Int)
		for _, cell := range cells {
			if col == nil || cell.column < start || (end >= 0 && cell.column >= end) {
				continue
			}
			column := cell.column - start
			if mask > 0 {
				column %= mask
			}
			term := new(big.Int).Mul(cell.value, oxideBasis(row, cell.row))
			term.Mul(term, oxideBasis(col, column))
			values[i].Add(values[i], term)
		}
		values[i].Mod(values[i], ecc.BN254.ScalarField())
	}
	return values
}

func TestOxideMatrixDifferential(t *testing.T) {
	for compilation := 0; compilation < 2; compilation++ {
		ccs, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &oxideMatrixCircuit{}, frontend.WithCompressThreshold(64))
		if err != nil {
			t.Fatal(err)
		}
		for seed := int64(0); seed < 6; seed++ {
			row := []int64{seed, seed + 1, seed + 3}
			other := []int64{seed + 11, seed - 2, seed + 13}
			col := []int64{seed + 2, seed - 1, seed + 5, seed + 7}
			m := oxideCells()
			expected := oxideNative(m, row, col, 0, -1, 0)
			expected = append(expected, oxideNative(m, row, col[:2], 0, -1, 4)...)
			expected = append(expected, oxideNative(m, row, col[:3], 0, 5, 0)...)
			expected = append(expected, oxideNative(m, row, col, 5, -1, 0)...)
			expected = append(expected, oxideNative(m, row, col[:2], 0, 5, 4)...)
			expected = append(expected, oxideNative(m, row, col[2:], 5, -1, 4)...)
			expected = append(expected, oxideNative(m, row, nil, 0, 5, 0)...)
			expected = append(expected, oxideNative(m, row, col, 5, -1, 0)...)
			expected = append(expected, oxideNative(m, row, col[:2], 0, 5, 4)...)
			expected = append(expected, oxideNative(m, row, nil, 5, -1, 4)...)
			expected = append(expected, oxideNative(m, other, col, 0, -1, 0)...)
			assignment := oxideMatrixCircuit{}
			for i := range row {
				assignment.Row[i] = row[i]
				assignment.OtherRow[i] = other[i]
			}
			for i := range col {
				assignment.Col[i] = col[i]
			}
			for i := range expected {
				assignment.Expected[i] = expected[i]
			}
			w, err := frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
			if err != nil {
				t.Fatal(err)
			}
			if err = ccs.IsSolved(w); err != nil {
				t.Fatal(err)
			}
			for i := range expected {
				assignment.Expected[i] = new(big.Int).Add(expected[i], big.NewInt(1))
				w, err = frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
				if err != nil {
					t.Fatal(err)
				}
				if err = ccs.IsSolved(w); err == nil {
					t.Fatalf("accepted altered output %d", i)
				}
				assignment.Expected[i] = expected[i]
			}
		}
	}
}
