package circuit

import (
	"fmt"
	"os"
	"runtime/debug"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend/groth16"
	"github.com/consensys/gnark/constraint"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
)

func compileWrapper(circuit *Circuit) (constraint.ConstraintSystem, error) {
	if path := os.Getenv("OXIDE_WRAPPER_CCS"); path != "" {
		file, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		ccs := groth16.NewCS(ecc.BN254)
		_, err = ccs.ReadFrom(file)
		fmt.Printf("Loaded pinned constraint system: %d constraints\n", ccs.GetNbConstraints())
		return ccs, err
	}
	ccs, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, circuit, frontend.WithCompressThreshold(64))
	debug.FreeOSMemory()
	return ccs, err
}

type matrixStore interface {
	GetKeyValue(any) any
	SetKeyValue(any, any)
}
type matrixRowKey struct {
	first  *frontend.Variable
	length int
}

// Alpha is immutable within Circuit.Define. Cache it only in this compiler instance.
func matrixRows(api frontend.API, alpha []frontend.Variable) []frontend.Variable {
	store, ok := api.Compiler().(matrixStore)
	if !ok || len(alpha) == 0 {
		return calculateEQOverBooleanHypercube(api, alpha)
	}
	key := matrixRowKey{&alpha[0], len(alpha)}
	if value := store.GetKeyValue(key); value != nil {
		return value.([]frontend.Variable)
	}
	value := calculateEQOverBooleanHypercube(api, alpha)
	store.SetKeyValue(key, value)
	return value
}

func calculateEQOverBooleanHypercube(api frontend.API, r []frontend.Variable) []frontend.Variable {
	ans := []frontend.Variable{1}
	for i := len(r) - 1; i >= 0; i-- {
		out := make([]frontend.Variable, 2*len(ans))
		for j, value := range ans {
			right := api.Mul(value, r[i])
			out[j], out[j+len(ans)] = api.Sub(value, right), right
		}
		ans = out
	}
	return ans
}

// Distribute the common row basis over the sum of constant-weighted column bases.
// This is the same field polynomial as the original per-cell product formula.
func groupedMatrix(api frontend.API, cells []MatrixCell, rows, columns []frontend.Variable, start, end, mask int) frontend.Variable {
	if columns == nil {
		return frontend.Variable(0)
	}
	answer, rowSum := frontend.Variable(0), frontend.Variable(0)
	row := -1
	flush := func() {
		if row >= 0 {
			answer = api.Add(answer, api.Mul(rows[row], rowSum))
		}
	}
	for _, cell := range cells {
		if cell.column < start || (end >= 0 && cell.column >= end) {
			continue
		}
		if cell.row != row {
			flush()
			row, rowSum = cell.row, frontend.Variable(0)
		}
		column := cell.column - start
		if mask > 0 {
			column %= mask
		}
		rowSum = api.Add(rowSum, api.Mul(cell.value, columns[column]))
	}
	flush()
	return answer
}

func evaluateR1CSMatrixExtension(api frontend.API, circuit *Circuit, rowRand, colRand []frontend.Variable) []frontend.Variable {
	rows, cols := matrixRows(api, rowRand), calculateEQOverBooleanHypercube(api, colRand)
	return []frontend.Variable{groupedMatrix(api, circuit.MatrixA, rows, cols, 0, -1, 0), groupedMatrix(api, circuit.MatrixB, rows, cols, 0, -1, 0), groupedMatrix(api, circuit.MatrixC, rows, cols, 0, -1, 0)}
}

func evaluateFoldedR1CSMatrixExtension(api frontend.API, circuit *Circuit, rowRand, point []frontend.Variable, mask int) []frontend.Variable {
	rows, cols := matrixRows(api, rowRand), calculateEQOverBooleanHypercube(api, point)
	return []frontend.Variable{groupedMatrix(api, circuit.MatrixA, rows, cols, 0, -1, mask), groupedMatrix(api, circuit.MatrixB, rows, cols, 0, -1, mask), groupedMatrix(api, circuit.MatrixC, rows, cols, 0, -1, mask)}
}

func splitMatrices(api frontend.API, circuit *Circuit, rowRand, point1, point2 []frontend.Variable, mask, split int) ([]frontend.Variable, []frontend.Variable) {
	rows := matrixRows(api, rowRand)
	var cols1, cols2 []frontend.Variable
	if point1 != nil {
		cols1 = calculateEQOverBooleanHypercube(api, point1)
	}
	if point2 != nil {
		cols2 = calculateEQOverBooleanHypercube(api, point2)
	}
	ans1, ans2 := make([]frontend.Variable, 3), make([]frontend.Variable, 3)
	for i, cells := range [][]MatrixCell{circuit.MatrixA, circuit.MatrixB, circuit.MatrixC} {
		ans1[i] = groupedMatrix(api, cells, rows, cols1, 0, split, mask)
		ans2[i] = groupedMatrix(api, cells, rows, cols2, split, -1, mask)
	}
	return ans1, ans2
}

func evaluateR1CSMatrixExtensionSplit(api frontend.API, circuit *Circuit, rowRand, point1, point2 []frontend.Variable, split int) ([]frontend.Variable, []frontend.Variable) {
	return splitMatrices(api, circuit, rowRand, point1, point2, 0, split)
}

func evaluateFoldedR1CSMatrixExtensionSplit(api frontend.API, circuit *Circuit, rowRand, point1, point2 []frontend.Variable, mask, split int) ([]frontend.Variable, []frontend.Variable) {
	return splitMatrices(api, circuit, rowRand, point1, point2, mask, split)
}
