package core

import "math"

// CPLfold memory model, the same as desktop/runtime/detector.py
// (cplfold_memory_estimate): base + c * n^2 bytes, c per structure mode.
const (
	cplfoldBaseBytes        = 192 * 1024 * 1024
	cplfoldBytesPerNt2Free  = 152.0
	cplfoldBytesPerNt2Knots = 204.0
)

// CPLfoldMemoryMB is the estimated peak memory of one fold of length nt,
// rounded up to MiB.
func CPLfoldMemoryMB(length int, allowPseudoknot bool) uint64 {
	c := cplfoldBytesPerNt2Free
	if allowPseudoknot {
		c = cplfoldBytesPerNt2Knots
	}
	bytes := cplfoldBaseBytes + c*float64(length)*float64(length)
	return uint64(math.Ceil(bytes / (1024 * 1024)))
}

// StructureClaimMB is the memory a structure task should claim: the
// estimate for its longest window times the folds that can run at once
// (workers, at most one per window).
func StructureClaimMB(longest int, allowPseudoknot bool, parallel int) uint64 {
	return CPLfoldMemoryMB(longest, allowPseudoknot) * uint64(max(parallel, 1))
}

// StructureMaxNT is the longest fold whose StructureClaimMB fits budgetMB
// with parallel folds at once: detector.py _max_length_for of each fold's
// share. 0 when no fold fits.
func StructureMaxNT(budgetMB uint64, allowPseudoknot bool, parallel int) int {
	room := float64(budgetMB/uint64(max(parallel, 1)))*1024*1024 - cplfoldBaseBytes
	if room < 0 {
		return 0
	}
	c := cplfoldBytesPerNt2Free
	if allowPseudoknot {
		c = cplfoldBytesPerNt2Knots
	}
	return int(math.Sqrt(room / c))
}
