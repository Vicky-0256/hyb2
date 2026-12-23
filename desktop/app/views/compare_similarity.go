package views

import (
	"math"
	"sort"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/widgets"
)

// cmpTeal is the unified HYB2 similarity heatmap high colour (#00A087),
// matching spec/similarity_scale.json, Web Lite, and CLI.
var cmpTeal = ui.RGB(0, 160, 135)

func cmpSRGBToLab(c ui.Color) (float64, float64, float64) {
	lin := func(ch uint8) float64 {
		v := float64(ch) / 255.0
		if v <= 0.04045 {
			return v / 12.92
		}
		return math.Pow((v+0.055)/1.055, 2.4)
	}
	r, g, b := lin(c.R), lin(c.G), lin(c.B)
	x := (0.4124564*r + 0.3575761*g + 0.1804375*b) / 0.95047
	y := (0.2126729*r + 0.7151522*g + 0.0721750*b) / 1.00000
	z := (0.0193339*r + 0.1191920*g + 0.9503041*b) / 1.08883
	f := func(t float64) float64 {
		if t > 216.0/24389.0 {
			return math.Cbrt(t)
		}
		return (24389.0/27.0*t + 16.0) / 116.0
	}
	fx, fy, fz := f(x), f(y), f(z)
	return 116.0*fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)
}

func cmpLabToSRGB(L, a, b float64) ui.Color {
	fy := (L + 16.0) / 116.0
	fx := fy + a/500.0
	fz := fy - b/200.0
	finv := func(t float64) float64 {
		if t > 6.0/29.0 {
			return t * t * t
		}
		return 3.0 * (6.0 / 29.0) * (6.0 / 29.0) * (t - 4.0/29.0)
	}
	x := 0.95047 * finv(fx)
	y := 1.00000 * finv(fy)
	z := 1.08883 * finv(fz)
	encode := func(c float64) uint8 {
		c = math.Max(0, math.Min(1, c))
		var v float64
		if c <= 0.0031308 {
			v = 12.92 * c
		} else {
			v = 1.055*math.Pow(c, 1.0/2.4) - 0.055
		}
		return uint8(math.Max(0, math.Min(255, math.Round(v*255.0))))
	}
	return ui.RGB(
		encode(3.2404542*x-1.5371385*y-0.4985314*z),
		encode(-0.9692660*x+1.8760108*y+0.0415560*z),
		encode(0.0556434*x-0.2040259*y+1.0572252*z),
	)
}

func cmpSimilarityColor(ratio float64) ui.Color {
	t := math.Max(0, math.Min(1, ratio))
	l0, a0, b0 := cmpSRGBToLab(ui.RGB(255, 255, 255))
	l1, a1, b1 := cmpSRGBToLab(cmpTeal)
	return cmpLabToSRGB(l0+(l1-l0)*t, a0+(a1-a0)*t, b0+(b1-b0)*t)
}

func cmpSimMin(e *comparisonEntry) float64 {
	if e != nil && e.Parameters.SimMin != nil && *e.Parameters.SimMin >= 1 {
		return *e.Parameters.SimMin
	}
	return 1.0
}

// cmpSimilarityCells colours the similar cells white to teal (#00A087) in
// D65 CIELAB over [floor, cap] (matching spec/similarity_scale.json, Web Lite,
// and CLI); weakest first so strong cells stay on top. Uses
// summary.similarity_floor when recorded so truncated top-N views (Compare /
// Report) keep the full-data colour scale instead of turning strong cells
// white or flat mid-teal.
func cmpSimilarityCells(result *comparisonResult, simMin float64) []widgets.Cell {
	sim := result.Similarity
	if sim == nil {
		return nil
	}
	n := min(len(sim.X), min(len(sim.Y), len(sim.Count)))
	if n == 0 {
		return nil
	}
	limit := math.Max(1, result.Summary.SimilarityCap)
	var rawFloor float64
	switch {
	case result.Summary.SimilarityFloor > 0:
		rawFloor = result.Summary.SimilarityFloor
	case result.Summary.SimilarityCells > int64(n):
		// Legacy truncated result saved before similarity_floor existed:
		// avoid using the truncated slice minimum, which is near/above cap.
		rawFloor = math.Max(1, simMin)
	default:
		rawFloor = float64(sim.Count[0])
		for i := 1; i < n; i++ {
			if v := float64(sim.Count[i]); v < rawFloor {
				rawFloor = v
			}
		}
	}
	floor := math.Min(limit, rawFloor)
	type simItem struct {
		cell  widgets.Cell
		ratio float64
	}
	items := make([]simItem, 0, n)
	for i := n - 1; i >= 0; i-- {
		var ratio float64
		if !(limit > floor) {
			ratio = 0.5
		} else {
			ratio = math.Max(0, math.Min(1, (math.Min(float64(sim.Count[i]), limit)-floor)/(limit-floor)))
		}
		items = append(items, simItem{
			cell:  widgets.Cell{X: float64(sim.X[i]), Y: float64(sim.Y[i]), W: 10, H: 10, Color: cmpSimilarityColor(ratio)},
			ratio: ratio,
		})
	}
	sort.SliceStable(items, func(i, j int) bool { return items[i].ratio < items[j].ratio })
	out := make([]widgets.Cell, len(items))
	for i, item := range items {
		out[i] = item.cell
	}
	return out
}
