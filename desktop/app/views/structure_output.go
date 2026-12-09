package views

// ⑤ Structure: the output of the structures shown, as the web's result
// gives it — each window's sequence and dot-bracket under a header with
// its ΔG, Cij sum and COMRADES score, copied in one go, and its base pairs
// with their Cij, copied or saved as TSV. A pair's Cij is the chimeras
// supporting it (HYB rows whose arms pair i with j): the raw count a
// CPLfold candidate's COMRADES score sums, or a COMRADES fold's evidence.

import (
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// stPairCijFile is the pair list's file name, as the web's download.
const stPairCijFile = "rna-secondary-structure-pair-cij.tsv"

// stCijRecorded: record r holds each pair's Cij, the counts its COMRADES
// score sums: a CPLfold or CPLcofold candidate's pair counts, or a COMRADES
// fold's evidence counts (its pairs' Bonus).
func stCijRecorded(r structureRecord, comrades bool) bool {
	return r.rawPairCounts() != nil || (comrades && len(r.Bonus) == len(r.Pairs))
}

// stPairCij is pair pr's Cij in a record that holds them, 0 for a pair no
// chimera supports.
func stPairCij(pr stPairInfo, comrades bool) int {
	if pr.Count != nil {
		return *pr.Count
	}
	if comrades {
		return int(math.Round(pr.Bonus))
	}
	return 0
}

// stSortedPairs are pairs by window, then by i.
func stSortedPairs(pairs []stPairInfo) []stPairInfo {
	out := slices.Clone(pairs)
	sort.SliceStable(out, func(x, y int) bool {
		if out[x].record != out[y].record {
			return out[x].record < out[y].record
		}
		return out[x].I < out[y].I
	})
	return out
}

// stOutputHeader is record r's header line: its region as the .dbn names
// it (stDBNText), its ΔG, then, when it holds Cij, the Cij of its pairs
// added up and the COMRADES score the result records for it.
func stOutputHeader(a *structureResult, r structureRecord) string {
	label := fmt.Sprintf("%s:%d-%d", nameOr(stGene(a), "RNA"), r.WindowStart, r.WindowEnd)
	if c := r.Cutpoint; c > 0 && c < len(r.Sequence) && len(r.DBN) == len(r.Sequence) {
		label = stRegionsLabel(r.Segments)
	}
	header := ">" + label
	if energy := stEnergyText(r.Energy, ""); energy != "" {
		header += "  dG " + energy + " kcal/mol"
	}
	comrades := stComradesResult(a)
	if !stCijRecorded(r, comrades) {
		return header
	}
	sum := 0
	for _, pr := range stShownPairs([]structureRecord{r}, nil) {
		sum += stPairCij(pr, comrades)
	}
	header += "  Cij sum " + FormatNumber(int64(sum))
	if c := r.scoredCandidate(); c != nil {
		header += "  COMRADES score " + FormatNumber(int64(*c.ComradesScore))
	} else if k := stMetaIndex(a, r); k >= 0 && a.Meta.Records[k].Comrades != nil {
		header += "  COMRADES score " + FormatNumber(int64(math.Round(a.Meta.Records[k].Comrades.Evidence.Score)))
	}
	return header
}

// stOutputText is what "Copy sequence and dot-bracket" copies: each
// record's header, sequence and dot-bracket, "&" at a two-strand break.
func stOutputText(a *structureResult, records []structureRecord) string {
	var b strings.Builder
	for _, r := range records {
		fmt.Fprintf(&b, "%s\n%s\n%s\n", stOutputHeader(a, r), stWithBreak(r.Sequence, r.Cutpoint), stWithBreak(r.DBN, r.Cutpoint))
	}
	return b.String()
}

// stPairCijRows are the pair list as TSV rows: each base pair's i and j as
// the list shows them, by window and i, and its Cij when recorded (0 for a
// pair no chimera supports), led by the window when several are shown.
func stPairCijRows(a *structureResult, records []structureRecord) [][]string {
	comrades := stComradesResult(a)
	cij := make([]bool, len(records))
	for i, r := range records {
		cij[i] = stCijRecorded(r, comrades)
	}
	withCij, several := slices.Contains(cij, true), len(records) > 1
	header := []string{"i", "j"}
	if withCij {
		header = append(header, "Cij")
	}
	if several {
		header = append([]string{"window"}, header...)
	}
	rows := [][]string{header}
	for _, pr := range stSortedPairs(stShownPairs(records, nil)) {
		row := []string{strconv.Itoa(pr.I), strconv.Itoa(pr.J)}
		if withCij {
			value := ""
			if cij[pr.record] {
				value = strconv.Itoa(stPairCij(pr, comrades))
			}
			row = append(row, value)
		}
		if several {
			r := records[pr.record]
			row = append([]string{fmt.Sprintf("%d-%d", r.WindowStart, r.WindowEnd)}, row...)
		}
		rows = append(rows, row)
	}
	return rows
}

// stCijNote says what the output's Cij numbers are, or why there are none.
func stCijNote(a *structureResult, records []structureRecord) string {
	comrades := stComradesResult(a)
	for _, r := range records {
		if stCijRecorded(r, comrades) {
			return "Cij is the number of chimeras supporting a base pair. Cij sum adds it once per pair; " +
				"the COMRADES score adds it at both ends of each pair, up to 1,000,000 per end."
		}
	}
	switch {
	case stEngine(a) == "IRIS":
		return "No Cij: IRIS does not record chimeras per base pair."
	case stGuided(a):
		return "Cij was not recorded for this prediction. Run it again to see each pair's Cij."
	}
	return "No Cij: this structure was folded from the sequence alone."
}
