package views

import (
	"fmt"
	"slices"

	"github.com/egoist/mygo/ui"
)

type cmpRNA struct {
	X string `json:"gene_id"`
	Y string `json:"gene2"`
}

// A condition's selectors use HYB names shared by all its references. A
// FASTA header may differ from the name used in the interaction index.
func (p *comparePage) rnaOptions(ids []string) (names []string, target string) {
	seen := map[string]bool{}
	for i, id := range ids {
		s := p.a.Project.Sample(id)
		if s == nil {
			return nil, ""
		}
		if i == 0 {
			target = s.GeneID
		} else if s.GeneID != target {
			target = ""
		}
		if seen[s.ReferenceID] {
			continue
		}
		seen[s.ReferenceID] = true
		r := p.a.Project.Reference(s.ReferenceID)
		if r == nil {
			return nil, ""
		}
		if i == 0 {
			for _, seq := range r.RNAs() {
				names = append(names, seq.Name)
			}
		} else {
			available := map[string]bool{}
			for _, seq := range r.RNAs() {
				available[seq.Name] = true
			}
			names = slices.DeleteFunc(names, func(name string) bool { return !available[name] })
		}
	}
	if len(names) == 1 {
		target = names[0]
	} else if !slices.Contains(names, target) {
		target = ""
	}
	return names, target
}

func (p *comparePage) rnaFields(c *ui.Context, side, key string, x, y *string) {
	names, target := p.rnaOptions(p.a.SelectionIDs(key))
	field := func(axis, fallback string, selected *string) {
		label := "Condition " + side + " · RNA " + axis
		value := nameOr(*selected, fallback)
		Field(c, label, func() {
			rnaPicker(c.Key(axis), &value, append([]string{fallback}, names...), label, func() {
				*selected = value
				if value == fallback {
					*selected = ""
				}
				p.runMsg = ""
			}).FillWidth()
		})
	}
	defaultX := "Ambiguous · choose RNA"
	if len(names) == 0 {
		defaultX = "No shared RNA"
	} else if target != "" {
		defaultX = "Default · " + target
	}
	field("X", defaultX, x)
	field("Y", cmpSameAsX, y)
}

func (p *comparePage) rnaPlan(idsA, idsB []string) (map[string]cmpRNA, string) {
	plan := make(map[string]cmpRNA, len(idsA)+len(idsB))
	for i, ids := range [][]string{idsA, idsB} {
		names, target := p.rnaOptions(ids)
		x, y := p.geneX, p.geneY
		if i == 1 {
			x, y = p.geneBX, p.geneBY
		}
		x = nameOr(x, target)
		y = nameOr(y, x)
		if !slices.Contains(names, x) || !slices.Contains(names, y) {
			return nil, fmt.Sprintf("Condition %c has a missing or ambiguous target. Choose RNAs shared by its samples.", 'A'+i)
		}
		for _, id := range ids {
			if _, found := plan[id]; found {
				return nil, "A and B share samples. Choose two different groups."
			}
			plan[id] = cmpRNA{x, y}
		}
	}
	return plan, ""
}

func (ctx *cmpContext) mappedRNA(a, b cmpRNA) {
	ctx.GeneA, ctx.GeneB = a.X, b.X
	ctx.Partner, ctx.PartnerB = "", ""
	if a.Y != a.X {
		ctx.Partner = a.Y
	}
	if b.Y != b.X {
		ctx.PartnerB = b.Y
	}
}

func (ctx cmpContext) rnaLabel() string {
	a, b := ctx.GeneA, ctx.GeneB
	if ctx.Partner != "" {
		a += " × " + ctx.Partner
	}
	if ctx.PartnerB != "" {
		b += " × " + ctx.PartnerB
	}
	if a == b {
		return a
	}
	return a + " vs " + b
}
