package widgets

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

// Input is handled after Show returns, so a click's change is reported by
// the next Show, once.
func TestContactMapReportsChangesOnTheNextShow(t *testing.T) {
	m := NewContactMap()
	var cells []Cell
	for x := 0; x < 100; x += 10 {
		for y := 0; y < 100; y += 10 {
			cells = append(cells, Cell{X: float64(x), Y: float64(y), W: 10, H: 10, Color: ui.RGB(200, 0, 0)})
		}
	}
	m.SetCells(cells, 10, BinView{XStart: 0, XEnd: 90, YStart: 0, YEnd: 90})
	var events []ContactEvent
	tt := ui.NewTester(func(c *ui.Context) { events = append(events, m.Show(c, 400, 400, "map")) }, 400, 400)
	tt.Frame()
	if events[len(events)-1].Changed {
		t.Fatal("changed before any input")
	}
	g := m.Geometry(400, 400)
	tt.ClickAt(g.Left+g.PlotWidth/2, g.Top+g.PlotHeight/2)
	tt.Frame()
	if m.Selection == nil {
		t.Fatal("the click selected nothing")
	}
	changed := 0
	for _, ev := range events {
		if ev.Changed {
			changed++
		}
	}
	if changed != 1 {
		t.Fatalf("%d frames reported the change", changed)
	}
	tt.Frame()
	if events[len(events)-1].Changed {
		t.Fatal("the change was reported again")
	}
}

// A click selects the cell under it and keeps the whole map in view: the
// map zooms only for the wheel or a drag (to the bins it covers), and a
// double click returns to the full extent.
func TestContactMapZoomsOnlyWhenAsked(t *testing.T) {
	m := NewContactMap()
	var cells []Cell
	for x := 0; x < 100; x += 10 {
		for y := 0; y < 100; y += 10 {
			cells = append(cells, Cell{X: float64(x), Y: float64(y), W: 10, H: 10, Color: ui.RGB(200, 0, 0)})
		}
	}
	m.SetCells(cells, 10, BinView{XStart: 0, XEnd: 90, YStart: 0, YEnd: 90})
	tt := ui.NewTester(func(c *ui.Context) { m.Show(c, 400, 400, "map") }, 400, 400)
	tt.Frame()
	g := m.Geometry(400, 400)
	at := func(x, y int) (float32, float32) {
		return g.Left + (float32(x)/10+0.5)*g.Cell, g.Top + (float32(90-y)/10+0.5)*g.Cell
	}
	tt.ClickAt(at(30, 60))
	tt.Frame()
	if s := m.Selection; s == nil || *s != [2]int{30, 60} || m.Zoomed() {
		t.Fatalf("a click selected %v, zoomed %v", s, m.Zoomed())
	}
	x, y := at(30, 60)
	tt.Scroll(x, y, 0, -1)
	tt.Frame()
	if !m.Zoomed() {
		t.Fatal("the wheel did not zoom")
	}
	// a double click away from the first click
	x, y = g.Left+g.PlotWidth*0.75, g.Top+g.PlotHeight*0.75
	tt.ClickAt(x, y)
	tt.ClickAt(x, y)
	tt.Frame()
	if m.Zoomed() || m.Selection != nil {
		t.Fatalf("a double click left %+v, selection %v", m.View(), m.Selection)
	}
	x0, y0 := at(10, 80)
	x1, y1 := at(40, 50)
	tt.Press(x0, y0)
	tt.Move(x1, y1)
	tt.Release(x1, y1)
	tt.Frame()
	region := BinView{XStart: 10, XEnd: 40, YStart: 50, YEnd: 80}
	if v := m.View(); v != region || m.Region == nil || *m.Region != region || m.Selection != nil {
		t.Fatalf("a drag showed %+v, selected region %v and cell %v", v, m.Region, m.Selection)
	}
	// a click in the region selects that cell instead
	tt.ClickAt(g.Left+g.PlotWidth/2, g.Top+g.PlotHeight/2)
	tt.Frame()
	if m.Region != nil || m.Selection == nil || !m.Zoomed() {
		t.Fatalf("after a click: region %v, cell %v, zoomed %v", m.Region, m.Selection, m.Zoomed())
	}
}
