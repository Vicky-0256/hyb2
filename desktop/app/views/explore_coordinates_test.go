package views

import "testing"

func TestExploreLongCoordinateTooltip(t *testing.T) {
	a, _, p, tt := openExplore(t)
	if err := tt.Click("Interactions"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	p.ix.rows[0].Start2, p.ix.rows[0].End2 = 12345678, 12345890
	tt.Frame()
	cell, ok := tt.Find("12,345,678–12,345,890")
	if !ok {
		t.Fatal("missing second arm span")
	}
	tt.Move(cell.X+cell.W/2, cell.Y+cell.H/2)
	sleepMS(700) // tooltip delay is 0.6 s
	tt.Frame()
	if !tt.HasText("12,345,678–12,345,890 nt") {
		t.Fatal("missing full span and units on hover")
	}
	snapshot(t, tt, "explore-long-coordinate")
}
