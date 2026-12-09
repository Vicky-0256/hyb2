// Package seqmap holds the map of one RNA sequence's positions onto a related
// one (another strain's reference, or the sequence an annotation was made
// on). The runtime computes it by a banded global alignment (bridge
// operation seqmap_align, desktop/runtime/seqmap.py), whose reply decodes
// into Map.
package seqmap

// Map is the alignment of From onto To.
type Map struct {
	// To[i] is the 1-based position in To aligned to position i+1 of From,
	// 0 when it faces a gap.
	To []int32 `json:"to"`
	// Identity is the fraction of aligned columns with the same base.
	Identity float64 `json:"identity"`
	// Matches, Mismatches and Gaps count the alignment columns.
	Matches    int `json:"matches"`
	Mismatches int `json:"mismatches"`
	Gaps       int `json:"gaps"`
	// Same is true when the sequences are identical (To is the identity).
	Same bool `json:"same"`
}

// Pos maps a 1-based position of From; 0 when it is unaligned or out of range.
func (m *Map) Pos(i int) int {
	if m == nil || i < 1 || i > len(m.To) {
		return 0
	}
	return int(m.To[i-1])
}

// Nearest maps a position to the closest aligned one within reach nt (for
// window ends that fall in a gap); 0 when none.
func (m *Map) Nearest(i, reach int) int {
	for d := 0; d <= reach; d++ {
		if p := m.Pos(i - d); p > 0 {
			return p + d
		}
		if p := m.Pos(i + d); p > 0 {
			return max(1, p-d)
		}
	}
	return 0
}
