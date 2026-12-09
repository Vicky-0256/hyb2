package views

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/model"
)

// The top bar's RNA picker over a reference of 50,000 RNAs: typing any part
// of a name narrows the list, those starting with it first, the popup lists
// at most rnaPickerShown of them, and choosing selects the RNA and saves the
// choice; Escape puts the choice back in the field.
func TestRNAPickerSearchesLongReference(t *testing.T) {
	a, f := openFixture(t)
	names := make([]model.Sequence, 50000)
	for i := range names {
		names[i] = model.Sequence{Name: fmt.Sprintf("RNA_%05d", i), Length: 1000}
	}
	names[len(names)-1].Name = "1234_last"
	ref := a.Project.Reference(a.Selected.ReferenceID)
	ref.Sequences, ref.RNASequences = names, nil
	a.Selected.Gene = "RNA_00000"
	a.RegisterPage("report", &showCounter{})
	a.Navigate("report", nil)
	// narrow enough that the top bar drops its labels: "RNA" is the field
	tt := ui.NewTester(a.View, 1100, 720)
	tt.Frame()
	tt.Frame()
	listed := func() []string {
		var out []string
		for _, s := range tt.Texts() {
			if strings.HasPrefix(s, "RNA_") || strings.HasPrefix(s, "1234_") {
				out = append(out, s)
			}
		}
		return out
	}

	mustClick(t, tt, "RNA")
	if got := listed(); len(got) != rnaPickerShown || got[0] != "RNA_00000" || !tt.HasText("49,800 more. Type part of a name to find it.") {
		t.Fatalf("a click lists %d names from %q: %q", len(got), got[0], tt.Texts())
	}
	tt.Type("1")
	if got := listed(); len(got) != rnaPickerShown || got[0] != "1234_last" || !tt.HasText("23,557 more match. Type more of the name.") {
		t.Fatalf("1 lists %d names: %q", len(got), tt.Texts())
	}
	tt.Type("234")
	want := []string{"1234_last", "RNA_01234", "RNA_11234", "RNA_12340", "RNA_12341", "RNA_12342", "RNA_12343", "RNA_12344",
		"RNA_12345", "RNA_12346", "RNA_12347", "RNA_12348", "RNA_12349", "RNA_21234", "RNA_31234", "RNA_41234"}
	if got := listed(); !slices.Equal(got, want) || tt.HasText("more match") {
		t.Fatalf("1234 lists %q", got)
	}
	snapshot(t, tt, "rna-picker-filtered")
	a.theme = "dark"
	tt.Frame()
	snapshot(t, tt, "rna-picker-filtered-dark")
	a.theme = "light"
	tt.Frame()

	// Down moves to the second match, and Enter chooses it.
	tt.Key(0, ui.KeyDown)
	tt.Key(0, ui.KeyEnter)
	waitFlush(a)
	tt.Frame()
	if a.Selected.Gene != "RNA_01234" || len(listed()) != 0 {
		t.Fatalf("Enter chose %q; listed %q", a.Selected.Gene, listed())
	}
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		f.mu.Lock()
		desktop, _ := f.uiState["desktop"].(map[string]any)
		f.mu.Unlock()
		if desktop["gene"] == "RNA_01234" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("saved %v", desktop)
		}
	}

	// Nothing matches zzz; Escape puts the choice back.
	tt.Type("zzz")
	if got := listed(); len(got) != 0 {
		t.Fatalf("zzz lists %q", got)
	}
	tt.Key(0, ui.KeyEscape)
	tt.Key(ui.Cmd, ui.KeyA)
	tt.Key(ui.Cmd, ui.KeyC)
	if got := tt.Clipboard(); got != "RNA_01234" || a.Selected.Gene != "RNA_01234" {
		t.Fatalf("after Escape the field holds %q, the choice %q", got, a.Selected.Gene)
	}
}
