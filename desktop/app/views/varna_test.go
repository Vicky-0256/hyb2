package views

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
)

// varnaRun is a VARNA run: its arguments, with the files in its
// directory named by base name, and those files.
type varnaRun struct {
	args  []string
	files map[string]string
}

// recorded is the run of args on the files in dir.
func recorded(args []string, dir string) varnaRun {
	run := varnaRun{args: slices.Clone(args), files: map[string]string{}}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		data, _ := os.ReadFile(filepath.Join(dir, e.Name()))
		run.files[e.Name()] = string(data)
	}
	for i, arg := range run.args {
		if filepath.Dir(arg) == filepath.Clean(dir) {
			run.args[i] = filepath.Base(arg)
		}
	}
	return run
}

// varnaFake is a runtime with VARNA.jar and a Java in JAVA_HOME whose VARNA
// is recorded instead of run: its starts (Open in VARNA), and the drawings
// it writes (the VARNA view), fakeVARNASVG and fakeVARNAPNG unless failWith
// makes them fail.
type varnaFake struct {
	java, jar     string
	starts, draws chan varnaRun
	mu            sync.Mutex
	fail          error
}

func (v *varnaFake) failWith(err error) {
	v.mu.Lock()
	v.fail = err
	v.mu.Unlock()
}

// fakeVARNASVG is a drawing whose bases' box (their circles) is 40 × 100:
// its PNG, 2400 px high, is 960 px wide, -resolution 2.400.
const fakeVARNASVG = `<svg width="100%" height="100%" version="1.1" xmlns="http://www.w3.org/2000/svg">
<line x1="10" y1="10" x2="40" y2="100" stroke="rgb(35%, 35%, 35%)" stroke-width="1.0" stroke-linecap="round" />
<circle cx="10" cy="10" r="5" stroke="rgb(35%, 35%, 35%)" stroke-width="1.0" fill="rgb(100%, 100%, 100%)"/>
<circle cx="40" cy="100" r="5" stroke="rgb(35%, 35%, 35%)" stroke-width="1.0" fill="rgb(71%, 27%, 27%)"/>
</svg>
`

// fakeVARNAPNG is a PNG 300 × 200, white but for a drawing at (100, 50) to
// (150, 120): trimmed with 24 px around it, 98 × 118.
func fakeVARNAPNG() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 300, 200))
	for y := 0; y < 200; y++ {
		for x := 0; x < 300; x++ {
			c := color.RGBA{255, 255, 255, 255}
			if x >= 100 && x < 150 && y >= 50 && y < 120 {
				c = color.RGBA{182, 71, 71, 255}
			}
			img.SetRGBA(x, y, c)
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		panic(err)
	}
	return b.Bytes()
}

// fakeVARNA gives openVARNA and drawVARNA a fake VARNA (varnaFake).
func fakeVARNA(t *testing.T, f *fakeBackend) *varnaFake {
	t.Helper()
	f.root = t.TempDir()
	v := &varnaFake{jar: filepath.Join(f.root, filepath.FromSlash(varnaJar)), starts: make(chan varnaRun, 4), draws: make(chan varnaRun, 16)}
	home := t.TempDir()
	v.java = filepath.Join(home, "bin", "java")
	if goos == "windows" {
		v.java = filepath.Join(home, "bin", "javaw.exe")
	}
	for _, file := range []string{v.jar, v.java} {
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, nil, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("JAVA_HOME", home)
	oldStart, oldWrite := varnaStart, varnaWrite
	t.Cleanup(func() { varnaStart, varnaWrite = oldStart, oldWrite })
	varnaStart = func(cmd *exec.Cmd, dir string) error {
		v.starts <- recorded(cmd.Args, dir)
		return os.RemoveAll(dir)
	}
	pngData := fakeVARNAPNG()
	varnaWrite = func(java string, args []string, out string) ([]byte, error) {
		select {
		case v.draws <- recorded(append([]string{java}, args...), filepath.Dir(out)):
		default:
		}
		v.mu.Lock()
		defer v.mu.Unlock()
		switch {
		case v.fail != nil:
			return nil, v.fail
		case filepath.Ext(out) == ".png":
			return pngData, nil
		}
		return []byte(fakeVARNASVG), nil
	}
	return v
}

// "Open in VARNA" is plot_VARNA -0 1 of the original Hyb2: VARNAcmd on the
// window's CT without -o, so VARNA opens its own window, each base coloured
// by log2(count + 1) on Lau's scale.
func TestStructureOpenInVARNA(t *testing.T) {
	a, f := openCS(t)
	v := fakeVARNA(t, f.fakeBackend)
	java, jar, runs := v.java, v.jar, v.starts
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	res := a.PageFor("structure").(*structurePage).cache[structA]
	_, ct := exportClick(t, a, tt, "Save .ct")
	if err := tt.Click("Open in VARNA"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 500 && !strings.HasPrefix(lastToast(a), "VARNA is open") && !strings.HasPrefix(lastToast(a), "Could not"); i++ {
		waitFlush(a)
		sleepMS(10)
	}
	// A CPLfold result without chimera counts: the structure alone.
	label := stRecordLabel(stGene(res), res.Records[0])
	run := <-runs
	want := []string{java, "-cp", jar, "fr.orsay.lri.varna.applications.VARNAcmd", "-i", "structure.ct", "-bpStyle", "simple",
		"-title", label, "-spaceBetweenBases", "0.6"}
	if lastToast(a) != "VARNA is open with “"+label+"”" || !slices.Equal(run.args, want) {
		t.Fatalf("%q: %q", lastToast(a), run.args)
	}
	// The window's CT as saved, numbered from its first position, 3170, as
	// plot_VARNA numbered its drawings.
	got, saved := strings.Split(run.files["structure.ct"], "\n"), strings.Split(ct, "\n")
	if len(got) != len(saved) || got[0] != saved[0] || !strings.HasPrefix(got[1], "3170\t") {
		t.Fatalf("CT %q, saved %q", got[:min(3, len(got))], saved[:min(3, len(saved))])
	}
	for i, line := range saved[1:] {
		fields := strings.Split(line, "\t")
		for k, field := range fields {
			if n, err := strconv.Atoi(field); err == nil && n > 0 {
				fields[k] = strconv.Itoa(n + 3169)
			}
		}
		if got[i+1] != strings.Join(fields, "\t") {
			t.Fatalf("CT line %d %q, saved %q", i+2, got[i+1], line)
		}
	}

	// COMRADES counts 5 and 0 at the two pairs: log2(6) and log2(1).
	var cm structureResult
	cm.Meta.Engine, cm.Meta.GeneID = "COMRADES(ViennaRNA)", "U2"
	r := structureRecord{WindowStart: 1, WindowEnd: 6, Sequence: "GGAACC", DBN: "((..))", Pairs: [][2]int{{1, 6}, {2, 5}},
		Bonus: []*float64{stFloat(5), stFloat(0)}}
	cm.Records = []structureRecord{r}
	src, err := stDrawingSource(&cm, r)
	if err != nil {
		t.Fatal(err)
	}
	if err := openVARNA(f, "ct", src); err != nil {
		t.Fatal(err)
	}
	run = <-runs
	want = []string{java, "-cp", jar, "fr.orsay.lri.varna.applications.VARNAcmd", "-i", "structure.ct", "-bpStyle", "simple",
		"-colorMap", "log2scores.txt", "-colorMapMin", "0", "-colorMapMax", "2.58",
		"-colorMapStyle", "0:#FFFFFF,0.52:#4747FF,1.42:#1CFF47,1.68:#FFFF47,2.32:#FF4747,2.58:#B64747",
		"-title", "U2:1-6", "-spaceBetweenBases", "0.6"}
	if !slices.Equal(run.args, want) || run.files["log2scores.txt"] != "2.58\n0\n0\n0\n0\n2.58\n" {
		t.Fatalf("%q\n%q", run.args, run.files["log2scores.txt"])
	}

	// No Java anywhere: a click from before the next search says so and
	// starts nothing; the next search, once javaTTL has passed, hides the
	// button.
	oldOS, oldPrefixes := goos, toolPrefixes
	t.Cleanup(func() { goos, toolPrefixes = oldOS, oldPrefixes })
	goos, toolPrefixes = "linux", nil
	t.Setenv("JAVA_HOME", "")
	t.Setenv("PATH", "")
	if err := openVARNA(f, "ct", src); err == nil || !strings.HasPrefix(err.Error(), "Java was not found") || len(runs) != 0 {
		t.Fatalf("without Java: %v", err)
	}
	p := a.PageFor("structure").(*structurePage)
	p.java.at = time.Now() // a search has just found the Java
	csSettle(a, tt)
	if _, ok := tt.Find("Open in VARNA"); !ok {
		t.Fatal("searched for Java again within javaTTL")
	}
	p.java.at = time.Time{} // the next search is due
	csSettle(a, tt)
	if _, ok := tt.Find("Open in VARNA"); ok || p.java.path != "" {
		t.Fatalf("Open in VARNA without a Java (%q)", p.java.path)
	}
}

// One strand opens in VARNA's drawing of its window, plot_VARNA's: an SVG
// titled with the window, its lines thinned as svg_mod_coord.sh thinned
// them, then an untitled PNG varnaPNGSide px on its longer side, which the
// page shows with VARNA's white margins trimmed. Export SVG… and Export
// PNG… save them; a failure says why, and Try again draws again.
func TestStructureVARNAView(t *testing.T) {
	a, f := openCS(t)
	v := fakeVARNA(t, f.fakeBackend)
	v.failWith(errors.New(`VARNA stopped: Exception in thread "main" java.lang.IllegalArgumentException: negative width`))
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	waitText := func(text string) {
		t.Helper()
		for i := 0; i < 500 && !tt.HasText(text); i++ {
			waitFlush(a)
			sleepMS(10)
			tt.Frame()
		}
		if !tt.HasText(text) {
			t.Fatalf("no %q in %q", text, tt.Texts())
		}
	}
	p := a.PageFor("structure").(*structurePage)
	if p.view != "VARNA" {
		t.Fatalf("one strand opens in the %q view, not VARNA's drawing", p.view)
	}
	waitText(`VARNA could not draw this window: VARNA stopped: Exception in thread "main" java.lang.IllegalArgumentException: negative width`)
	<-v.draws // the SVG it did not write
	v.failWith(nil)
	if err := tt.Click("Try again"); err != nil {
		t.Fatal(err)
	}
	waitText("Open in VARNA to edit it.")
	res := p.cache[structA]
	label := stRecordLabel(stGene(res), res.Records[0])
	svgRun, pngRun := <-v.draws, <-v.draws
	call := []string{v.java, "-Djava.awt.headless=true", "-cp", v.jar, "fr.orsay.lri.varna.applications.VARNAcmd",
		"-i", "structure.ct", "-bpStyle", "simple"}
	if want := append(slices.Clone(call), "-title", label, "-spaceBetweenBases", "0.6", "-o", "structure.svg"); !slices.Equal(svgRun.args, want) {
		t.Fatalf("SVG %q", svgRun.args)
	}
	if want := append(slices.Clone(call), "-spaceBetweenBases", "0.6", "-resolution", "2.400", "-o", "structure.png"); !slices.Equal(pngRun.args, want) {
		t.Fatalf("PNG %q", pngRun.args)
	}
	if lines := strings.Split(svgRun.files["structure.ct"], "\n"); len(lines) < 2 || !strings.HasPrefix(lines[1], "3170\t") {
		t.Fatalf("CT not numbered from the window's start: %q", lines[:min(2, len(lines))])
	}
	// shown in the trimmed PNG's shape (98 × 118), at most 720 DIPs high
	r, ok := tt.Find("VARNA drawing of " + label)
	if !ok || r.H > 720.5 || r.W > 640.5 || math.Abs(float64(r.W/r.H)-98.0/118) > 0.01 {
		t.Fatalf("drawing %v (%v)", r, ok)
	}
	snapshot(t, tt, "structure-varna")
	// larger, it opens at its middle, wherever the pane was left
	for _, zoom := range []string{"4×", "2×"} {
		p.varnaScroll.X, p.varnaScroll.Y = 0, 0
		p.varnaZoom = zoom
		tt.Frame()
		tt.Frame()
		if s := p.varnaScroll; s.MaxX <= 0 || s.MaxY <= 0 || math.Abs(float64(s.X-s.MaxX/2)) > 0.5 || math.Abs(float64(s.Y-s.MaxY/2)) > 0.5 {
			t.Fatalf("%s: at %v, %v of %v, %v", zoom, s.X, s.Y, s.MaxX, s.MaxY)
		}
	}
	p.varnaZoom = "Fit"
	tt.Frame()

	name, svg := exportClick(t, a, tt, "Export SVG…")
	if name != "rna-secondary-structure-varna.svg" || strings.Contains(svg, `stroke-width="1.0"`) || strings.Count(svg, `stroke-width="0.25"`) != 3 {
		t.Fatalf("%s: %s", name, svg)
	}
	name, data := exportClick(t, a, tt, "Export PNG…")
	img, err := png.Decode(strings.NewReader(data))
	if name != "rna-secondary-structure-varna.png" || err != nil || img.Bounds().Dx() != 98 || img.Bounds().Dy() != 118 {
		t.Fatalf("%s: %v %v", name, err, img.Bounds())
	}
	// the drawing is kept: back from the arcs, nothing is drawn again
	p.view = "Arc"
	csSettle(a, tt)
	p.view = "VARNA"
	csSettle(a, tt)
	if len(v.draws) != 0 || !tt.HasText("Open in VARNA to edit it.") {
		t.Fatalf("%d drawings again", len(v.draws))
	}
}

// The runtime's own Java (acquire-java.py) runs VARNA, before any Java
// installed on the computer.
func TestVARNAUsesTheRuntimesJava(t *testing.T) {
	f := newFake(t)
	v := fakeVARNA(t, f)
	if got := findJava(f.root); got != v.java {
		t.Fatalf("without the runtime's Java: %q, not JAVA_HOME's %q", got, v.java)
	}
	bundled := filepath.Join(f.root, varnaJava, "bin", filepath.Base(v.java))
	if err := os.MkdirAll(filepath.Dir(bundled), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bundled, nil, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := findJava(f.root); got != bundled {
		t.Fatalf("%q, not the runtime's %q", got, bundled)
	}
}

// VARNA itself draws a window with the Java this computer has (in a
// release, the runtime's): an SVG numbered in the window's coordinates,
// its paired bases in Lau's top colour, and a PNG no larger than
// varnaPNGSide on a side, coloured alike.
func TestVARNADrawsWithJava(t *testing.T) {
	if findJava("") == "" {
		t.Skip("no Java on this computer")
	}
	f := newFake(t)
	root, err := filepath.Abs(filepath.Join("..", "..", "..")) // the repository's third_party/varna
	if err != nil {
		t.Fatal(err)
	}
	f.root = root
	var cm structureResult
	cm.Meta.Engine, cm.Meta.GeneID = "COMRADES(ViennaRNA)", "U2"
	r := structureRecord{WindowStart: 101, WindowEnd: 112, Sequence: "GGGGAAAACCCC", DBN: "((((....))))",
		Pairs: [][2]int{{101, 112}, {102, 111}, {103, 110}, {104, 109}}, Bonus: []*float64{stFloat(5), stFloat(5), stFloat(5), stFloat(5)}}
	cm.Records = []structureRecord{r}
	src, err := stDrawingSource(&cm, r)
	if err != nil {
		t.Fatal(err)
	}
	svg, img, err := drawVARNA(f, varnaCT("U2", r), src)
	if err != nil {
		t.Fatal(err)
	}
	text := string(svg)
	for _, s := range []string{">101</text>", ">110</text>", ">112</text>", ">U2:101-112</text>", `stroke-width="0.25"`} {
		if !strings.Contains(text, s) {
			t.Fatalf("SVG lacks %s", s)
		}
	}
	if strings.Contains(text, ">1</text>") || strings.Contains(text, `stroke-width="1.0"`) || strings.Count(text, `fill="rgb(71%, 27%, 27%)"`) < 8 {
		t.Fatalf("SVG numbered from 1, not thinned, or without #B64747 bases:\n%s", text)
	}
	b := img.Bounds()
	if b.Dx() < 100 || b.Dx() > varnaPNGSide || b.Dy() > varnaPNGSide {
		t.Fatalf("PNG %v", b)
	}
	top := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if r, g, bl, _ := img.At(x, y).RGBA(); r>>8 == 0xB6 && g>>8 == 0x47 && bl>>8 == 0x47 {
				top++
			}
		}
	}
	if top < 100 {
		t.Fatalf("%d pixels of #B64747 in the PNG", top)
	}
}
