package views

// VARNA draws result A's window on the Structure page as the original
// Hyb2's bin/plot_VARNA (github.com/Jylau14/hyb2) did: VARNAcmd on the
// window's CT, each base coloured by log2(count + 1), count the chimeras
// supporting the pair it forms (hyb2_fold's scores), on Lau's colour scale,
// the bases numbered in the window's coordinates and the lines thinned as
// its svg_mod_coord.sh did. The VARNA view shows the drawing VARNA writes;
// "Open in VARNA" beside "Edit drawing" runs plot_VARNA -0 1, VARNAcmd
// without -o, which opens VARNA's own window. VARNA (third_party/varna,
// GPL-3) and a Java runtime for it (desktop/scripts/acquire-java.py) are
// staged with the runtime; without that Java, as in development, a Java
// installed on the computer runs VARNA.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
)

// varnaJar is VARNA 3.9 under the runtime root (stage-native.py).
const varnaJar = "third_party/varna/build/jar/VARNA.jar"

// varnaJava is the runtime's Java, under its root (acquire-java.py).
const varnaJava = "java"

// varnaGrace is how long a starting VARNA may fail before it counts as open.
const varnaGrace = 2 * time.Second

// varnaTimeout is how long VARNA may take to write a drawing; a
// 30,000-nt window takes about 2 s.
const varnaTimeout = 2 * time.Minute

// varnaStart runs VARNA (a variable for tests); dir holds its input files.
var varnaStart = startVARNA

// varnaWrite runs VARNA to write the file out and returns the file (a
// variable for tests).
var varnaWrite = runVARNA

// javaTTL is how long a Java search is reused before the next.
const javaTTL = 30 * time.Second

// javaSearch is the last search for a Java: the one found ("" for none),
// when, and whether a search is running.
type javaSearch struct {
	path    string
	at      time.Time
	running bool
}

// javaFound is the Java "Open in VARNA" runs, "" until a search finds one.
// findJava can start a process (macOS's java_home) or list Program Files,
// so it runs in the background, again once its answer is javaTTL old.
func (p *structurePage) javaFound() string {
	j := &p.java
	if !j.running && time.Since(j.at) >= javaTTL {
		j.running = true
		p.a.Go(func() func() {
			root, _ := p.a.B.RuntimeRoot()
			path := findJava(root)
			return func() { *j = javaSearch{path: path, at: time.Now()} }
		})
	}
	return j.path
}

// varnaButton is "Open in VARNA" for the one window of a shown, where a
// Java is found.
func (p *structurePage) varnaButton(c *ui.Context, a *structureResult) {
	if p.javaFound() == "" {
		return
	}
	records := stPickRecords(a.Records, p.record)
	tip := "Open this window in VARNA, coloured by chimera support as the original Hyb2"
	if len(records) != 1 {
		tip = "Choose one window above to open it in VARNA"
	}
	if !ui.Button(c.Key("st-open-varna"), "Open in VARNA").Disabled(len(records) != 1).Tooltip(tip).Clicked() || len(records) != 1 {
		return
	}
	src, err := stDrawingSource(a, records[0])
	if err != nil {
		p.a.ToastAs("varna", "Could not open VARNA: %v", err)
		return
	}
	ct := varnaCT(stGene(a), records[0])
	p.a.ToastAs("varna", "Starting VARNA…")
	p.a.Go(func() func() {
		err := openVARNA(p.a.B, ct, src)
		return func() {
			if err != nil {
				p.a.ToastAs("varna", "Could not open VARNA: %v", err)
				return
			}
			p.a.ToastAs("varna", "VARNA is open with “%s”", src.Label)
		}
	})
}

// varnaDrawing is VARNA's drawing of a window (drawVARNA): its SVG and its
// picture for the page, or why VARNA did not draw it; neither while VARNA
// draws.
type varnaDrawing struct {
	key    string
	svg    []byte
	img    image.Image
	bitmap *ui.Bitmap
	err    string
}

// varnaZooms are the VARNA view's sizes: fitted to the page, or larger in a
// pane that scrolls.
var varnaZooms = []string{"Fit", "2×", "4×"}

// varnaFor is VARNA's drawing of the one window of a shown, with the
// prediction it draws, started in the background unless it is the one
// drawn last; nil, with the reason, when a shows several windows or one
// VARNA does not draw here.
func (p *structurePage) varnaFor(a *structureResult) (*varnaDrawing, *drawingSource, string) {
	records := stPickRecords(a.Records, p.record)
	switch {
	case len(records) != 1:
		return nil, nil, "VARNA draws one window: choose it above."
	case len(records[0].Sequence) > stFoldedMax:
		return nil, nil, fmt.Sprintf("VARNA draws windows of at most %s nt here.", FormatNumber(stFoldedMax))
	}
	src, err := stDrawingSource(a, records[0])
	if err != nil {
		return nil, nil, err.Error()
	}
	key := stDrawingKey(p.viewA, src)
	if d := p.varna; d != nil && d.key == key {
		return d, src, ""
	}
	d := &varnaDrawing{key: key}
	p.varna = d
	ct := varnaCT(stGene(a), records[0])
	p.a.Go(func() func() {
		svg, img, err := drawVARNA(p.a.B, ct, src)
		var bitmap *ui.Bitmap
		if err == nil {
			bitmap = ui.NewBitmap(img)
		}
		return func() {
			if err != nil {
				d.err = err.Error()
				return
			}
			d.svg, d.img, d.bitmap = svg, img, bitmap
		}
	})
	return d, src, ""
}

// varnaView is the VARNA view of A: VARNA's drawing of its window, as the
// original Hyb2's plot_VARNA drew it.
func (p *structurePage) varnaView(c *ui.Context, a *structureResult) {
	t := c.Theme()
	p.syncArcs(a, nil) // the records shown, for the inspector
	ui.Text(c, "VARNA drawing").FontSize(FontBody).Bold()
	d, src, reason := p.varnaFor(a)
	switch {
	case d == nil:
		ui.Text(c, reason).TextColor(t.TextMuted)
		return
	case d.err != "":
		ui.Text(c, "VARNA could not draw this window: "+d.err).TextColor(t.Danger)
		ui.Row(c).Gap(Space2).Wrap().Children(func() {
			if ui.Button(c.Key("st-varna-retry"), "Try again").Clicked() {
				p.varna = nil
			}
			if slices.Contains(stViewChoices(a), "Folded") && ui.Button(c.Key("st-varna-folded"), "Show folded view").Clicked() {
				p.view = "Folded"
			}
		})
		return
	case d.bitmap == nil:
		ui.Text(c, "VARNA is drawing "+src.Label+"…").TextColor(t.TextMuted)
		return
	}
	ui.Row(c).Gap(Space2).AlignItems(ui.Center).Wrap().Children(func() {
		ui.Text(c, src.Label).FontSize(FontSmall).TextColor(t.TextMuted).Grow(1)
		ui.Text(c, "Zoom").FontSize(FontSmall).Bold().TextColor(t.TextMuted)
		ui.Select(c.Key("st-varna-zoom"), &p.varnaZoom, varnaZooms).Width(100).Label("Zoom")
	})
	// fitted: at most 640 DIPs wide, or 720 high for a tall drawing, and no
	// wider than the card
	w, h := d.bitmap.Size()
	fitW, fitH := float32(640), 640*float32(h)/float32(w)
	if fitH > 720 {
		fitW, fitH = fitW*720/fitH, 720
	}
	label := "VARNA drawing of " + src.Label
	if zoom := map[string]float32{"2×": 2, "4×": 4}[p.varnaZoom]; zoom > 1 {
		// A larger drawing opens at its middle, not its top left corner,
		// which VARNA's layout mostly leaves empty: the frame after the
		// pane is laid out at the new size, when it knows how far it
		// scrolls.
		s := &p.varnaScroll
		if at := d.key + p.varnaZoom; p.varnaZoomed != at {
			p.varnaZoomed, p.varnaCentre = at, true
			c.Invalidate()
		} else if p.varnaCentre {
			s.X, s.Y, p.varnaCentre = s.MaxX/2, s.MaxY/2, false
		}
		ui.ScrollBoth(c.Key("st-varna-pane")).TrackScroll(s).FillWidth().MaxWidth(640).Height(max(fitH, 360)).Children(func() {
			ui.Image(c, d.bitmap).Width(fitW * zoom).Height(fitH * zoom).Label(label)
		})
	} else {
		ui.Image(c, d.bitmap).FillWidth().MaxWidth(fitW).AspectRatio(float32(w) / float32(h)).Label(label)
	}
	note := "VARNA's drawing, as the original Hyb2's plot_VARNA; this result has no chimera counts to colour its bases."
	if scores, _, _ := varnaColorMap(src); scores != nil {
		note = "VARNA's drawing, as the original Hyb2's plot_VARNA: each base is coloured by log2(count + 1), count the chimeras supporting the pair it forms, on Lau's scale."
	}
	ui.Text(c, note+" Open in VARNA to edit it.").FontSize(11).TextColor(t.TextMuted)
}

// varnaWait is why VARNA's drawing of the window shown cannot be saved
// yet; "" once it can.
func (p *structurePage) varnaWait(a *structureResult) string {
	switch d, _, reason := p.varnaFor(a); {
	case d == nil:
		return reason
	case d.err != "":
		return "VARNA could not draw this window"
	case d.bitmap == nil:
		return "VARNA is still drawing this window"
	}
	return ""
}

// exportVARNA saves VARNA's drawing of the window shown: plot_VARNA's SVG,
// or the PNG the page shows.
func (p *structurePage) exportVARNA(a *structureResult, asPNG bool) {
	if wait := p.varnaWait(a); wait != "" {
		p.a.Toast("Could not export: %s", wait)
		return
	}
	d, _, _ := p.varnaFor(a)
	if asPNG {
		img := d.img
		saveExport(p.a, "Export the VARNA drawing", stViewFile("VARNA", ".png"), func() ([]byte, error) {
			var b bytes.Buffer
			err := png.Encode(&b, img)
			return b.Bytes(), err
		})
		return
	}
	svg := d.svg
	saveExport(p.a, "Export the VARNA drawing", stViewFile("VARNA", ".svg"), func() ([]byte, error) { return svg, nil })
}

// openVARNA is plot_VARNA -0 1 on src, given as the CT ct.
func openVARNA(b core.Backend, ct string, src *drawingSource) (err error) {
	dir, err := os.MkdirTemp("", "hyb2-varna-")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(dir)
		}
	}()
	java, args, err := varnaCall(b, dir, ct, src)
	if err != nil {
		return err
	}
	return varnaStart(exec.Command(java, append(args, "-title", src.Label, "-spaceBetweenBases", "0.6")...), dir)
}

// varnaCall writes ct, a window's CT, and plot_VARNA's colour map of src
// into dir, and returns the Java that runs VARNA and VARNAcmd's arguments
// on them, up to plot_VARNA's -title and -spaceBetweenBases.
func varnaCall(b core.Backend, dir, ct string, src *drawingSource) (java string, args []string, err error) {
	root, err := b.RuntimeRoot()
	if err != nil {
		return "", nil, err
	}
	if java = findJava(root); java == "" {
		return "", nil, errors.New("Java was not found: reinstall HYB2 Desktop, which includes it, or install Java 8 or later (on a Mac: brew install openjdk), then try again.")
	}
	jar := filepath.Join(root, filepath.FromSlash(varnaJar))
	if _, err := os.Stat(jar); err != nil {
		return "", nil, errors.New("VARNA is not in this HYB2 runtime: reinstall HYB2 Desktop.")
	}
	ctPath := filepath.Join(dir, "structure.ct")
	if err := os.WriteFile(ctPath, []byte(ct), 0o644); err != nil {
		return "", nil, err
	}
	args = []string{"-cp", jar, "fr.orsay.lri.varna.applications.VARNAcmd", "-i", ctPath, "-bpStyle", "simple"}
	if scores, top, style := varnaColorMap(src); scores != nil {
		path := filepath.Join(dir, "log2scores.txt")
		if err := os.WriteFile(path, []byte(strings.Join(scores, "\n")+"\n"), 0o644); err != nil {
			return "", nil, err
		}
		args = append(args, "-colorMap", path, "-colorMapMin", "0", "-colorMapMax", top, "-colorMapStyle", style)
	}
	return java, args, nil
}

// varnaCT is the CT VARNA draws r from: r's CT (stCTText), its positions
// counted from the window's first, since VARNA numbers the bases from the
// CT's first position, as plot_VARNA's svg_mod_coord.sh relabelled them.
// Two strands keep their A+B positions.
func varnaCT(gene string, r structureRecord) string {
	ct := stCTText(gene, []structureRecord{r})
	start, _ := r.span()
	if start <= 1 || r.Cutpoint > 0 {
		return ct
	}
	lines := strings.Split(ct, "\n")
	for i, line := range lines[1:] { // after the header
		fields := strings.Split(line, "\t")
		if len(fields) != 6 {
			continue
		}
		for _, k := range []int{0, 2, 3, 4, 5} { // all but the base; 0 is none
			if v, err := strconv.Atoi(fields[k]); err == nil && v > 0 {
				fields[k] = strconv.Itoa(v + start - 1)
			}
		}
		lines[i+1] = strings.Join(fields, "\t")
	}
	return strings.Join(lines, "\n")
}

// drawVARNA is plot_VARNA on src, given as the CT ct: VARNA's SVG, with
// the thin lines of svg_mod_coord.sh, and a PNG of the same drawing for the
// page, its white margins trimmed. The PNG has no title: VARNA takes the
// title's room from the drawing's, and a drawing far wider than high has
// none to spare.
func drawVARNA(b core.Backend, ct string, src *drawingSource) (svg []byte, img image.Image, err error) {
	dir, err := os.MkdirTemp("", "hyb2-varna-")
	if err != nil {
		return nil, nil, err
	}
	defer os.RemoveAll(dir)
	java, args, err := varnaCall(b, dir, ct, src)
	if err != nil {
		return nil, nil, err
	}
	args = append([]string{"-Djava.awt.headless=true"}, args...)
	out := filepath.Join(dir, "structure.svg")
	if svg, err = varnaWrite(java, append(slices.Clip(args), "-title", src.Label, "-spaceBetweenBases", "0.6", "-o", out), out); err != nil {
		return nil, nil, err
	}
	svg = bytes.ReplaceAll(svg, []byte(`stroke-width="1.0"`), []byte(`stroke-width="0.25"`))
	out = filepath.Join(dir, "structure.png")
	data, err := varnaWrite(java, append(args, "-spaceBetweenBases", "0.6", "-resolution", varnaResolution(svg), "-o", out), out)
	if err != nil {
		return nil, nil, err
	}
	if img, err = png.Decode(bytes.NewReader(data)); err != nil {
		return nil, nil, fmt.Errorf("VARNA's PNG: %w", err)
	}
	return svg, varnaTrim(img), nil
}

// varnaPNGSide is the longer side of the PNG of a drawing, in px: the page
// shows it up to 4× a fit 640 DIPs wide.
const varnaPNGSide = 2400

var varnaCircle = regexp.MustCompile(`<circle cx="(-?[0-9.]+(?:[eE][-+]?[0-9]+)?)" cy="(-?[0-9.]+(?:[eE][-+]?[0-9]+)?)" r="([0-9.]+(?:[eE][-+]?[0-9]+)?)"`)

// varnaResolution is VARNAcmd's -resolution for a PNG, varnaPNGSide px on
// its longer side, of the drawing VARNA wrote as svg. VARNAcmd makes the
// PNG 400 px × resolution wide and gives it the shape of the box of the
// bases (RNA.getBBox: their centres ± their radius), which their circles
// in svg have.
func varnaResolution(svg []byte) string {
	lo, hi := [2]float64{math.Inf(1), math.Inf(1)}, [2]float64{math.Inf(-1), math.Inf(-1)}
	for _, m := range varnaCircle.FindAllSubmatch(svg, -1) {
		x, errX := strconv.ParseFloat(string(m[1]), 64)
		y, errY := strconv.ParseFloat(string(m[2]), 64)
		r, errR := strconv.ParseFloat(string(m[3]), 64)
		if errX == nil && errY == nil && errR == nil {
			lo = [2]float64{min(lo[0], x-r), min(lo[1], y-r)}
			hi = [2]float64{max(hi[0], x+r), max(hi[1], y+r)}
		}
	}
	width := float64(varnaPNGSide)
	if w, h := hi[0]-lo[0], hi[1]-lo[1]; w > 0 && h > 0 {
		if h > w {
			width = varnaPNGSide * w / h
		}
		width = max(width, 16, 2*w/h) // at least 2 px high
	}
	return strconv.FormatFloat(width/400, 'f', 3, 64)
}

// varnaMargin is the white kept around a trimmed drawing, in px.
const varnaMargin = 24

// varnaTrim crops the white VARNA leaves around a drawing whose numbers
// and colour scale do not fit the box of its bases, which shapes the PNG,
// keeping varnaMargin px.
func varnaTrim(img image.Image) image.Image {
	rgba, ok := img.(*image.RGBA)
	if !ok {
		rgba = image.NewRGBA(img.Bounds())
		draw.Draw(rgba, rgba.Bounds(), img, img.Bounds().Min, draw.Src)
	}
	b := rgba.Bounds()
	minX, minY, maxX, maxY := b.Max.X, b.Max.Y, b.Min.X, b.Min.Y
	for y := b.Min.Y; y < b.Max.Y; y++ {
		row := rgba.Pix[rgba.PixOffset(b.Min.X, y):rgba.PixOffset(b.Max.X, y)]
		for i := 0; i < len(row); i += 4 {
			if row[i] < 0xf0 || row[i+1] < 0xf0 || row[i+2] < 0xf0 { // not white
				x := b.Min.X + i/4
				minX, maxX, minY, maxY = min(minX, x), max(maxX, x+1), min(minY, y), max(maxY, y+1)
			}
		}
	}
	if minX >= maxX {
		return rgba
	}
	return rgba.SubImage(image.Rect(minX, minY, maxX, maxY).Inset(-varnaMargin).Intersect(b))
}

// runVARNA runs java with args, VARNAcmd writing the file out, and returns
// the file. VARNA does not exit after an exception (its animation threads
// keep running), so its first uncaught exception ends it, or varnaTimeout.
func runVARNA(java string, args []string, out string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), varnaTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, java, args...)
	output := &varnaLog{cancel: cancel}
	cmd.Stdout, cmd.Stderr, cmd.WaitDelay = output, output, time.Second
	err := cmd.Run()
	if data, _ := os.ReadFile(out); err == nil && len(data) > 0 {
		return data, nil
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return nil, fmt.Errorf("VARNA did not finish in %v", varnaTimeout)
	}
	if err == nil {
		err = errors.New("it wrote no drawing")
	}
	return nil, varnaFailure(output.String(), err)
}

// varnaLog is VARNA's output; at its first uncaught exception it ends the
// run (cancel).
type varnaLog struct {
	bytes.Buffer
	cancel func()
}

func (l *varnaLog) Write(p []byte) (int, error) {
	l.Buffer.Write(p)
	if bytes.Contains(l.Bytes(), []byte("Exception in thread")) {
		l.cancel()
	}
	return len(p), nil
}

// varnaFailure is why VARNA stopped: the first line of its output that
// names an exception or an error, else err.
func varnaFailure(output string, err error) error {
	for _, line := range strings.Split(output, "\n") {
		if strings.Contains(line, "Exception") || strings.Contains(line, "Error") {
			return fmt.Errorf("VARNA stopped: %.300s", strings.TrimSpace(line))
		}
	}
	return fmt.Errorf("VARNA stopped: %v", err)
}

// varnaColorMap is plot_VARNA's colouring of src: the score at each base,
// log2(count + 1) as the editor colours it (hyb2_fold's
// VARNA_log2scores.txt), the top score and Lau's -colorMapStyle up to it.
// nil when no base has a count: VARNA's white bases, not a degenerate scale.
func varnaColorMap(src *drawingSource) (scores []string, top, style string) {
	e := src.evidence()
	if e == nil {
		return nil, "", ""
	}
	scores, most := make([]string, len(e.Values)), 0.0
	for i, v := range e.Values {
		scores[i], most = drNum(*v), max(most, *v)
	}
	if most == 0 {
		return nil, "", ""
	}
	stops := drawPalettes["lau"]
	stopText := make([]string, len(stops))
	for i, s := range stops {
		stopText[i] = drNum(s.at*most) + ":" + s.color
	}
	return scores, drNum(most), strings.Join(stopText, ",")
}

// startVARNA starts cmd and waits varnaGrace for it to fail (a Java too
// old, no display), with Java's error as the reason. dir is removed once
// VARNA exits, when its window is closed.
func startVARNA(cmd *exec.Cmd, dir string) error {
	logFile, err := os.Create(filepath.Join(dir, "varna.log"))
	if err != nil {
		return err
	}
	cmd.Stdout, cmd.Stderr = logFile, logFile
	if err := cmd.Start(); err != nil {
		logFile.Close()
		return err
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	select {
	case err = <-exited:
		logFile.Close()
		text, _ := os.ReadFile(logFile.Name())
		os.RemoveAll(dir)
		if err == nil {
			return nil
		}
		return varnaFailure(string(text), err)
	case <-time.After(varnaGrace):
		go func() {
			<-exited
			logFile.Close()
			os.RemoveAll(dir)
		}()
		return nil
	}
}

// findJava is the Java that runs VARNA: the one in the runtime under root
// ("" for no runtime), else JAVA_HOME's, else the JDK macOS registers
// (/usr/libexec/java_home), else PATH's, else Homebrew's or conda's
// openjdk, or one under Program Files; "" for none. An app started from
// the Finder has a short PATH, and macOS's /usr/bin/java only forwards to
// a registered JDK.
func findJava(root string) string {
	name := "java"
	if goos == "windows" {
		name = "javaw.exe" // no console window
	}
	var paths []string
	if root != "" {
		paths = append(paths, filepath.Join(root, varnaJava, "bin", name))
	}
	if home := os.Getenv("JAVA_HOME"); home != "" {
		paths = append(paths, filepath.Join(home, "bin", name))
	}
	if goos == "darwin" {
		if out, err := exec.Command("/usr/libexec/java_home").Output(); err == nil {
			paths = append(paths, filepath.Join(strings.TrimSpace(string(out)), "bin", name))
		}
	}
	if path, err := exec.LookPath(name); err == nil && (goos != "darwin" || path != "/usr/bin/java") {
		paths = append(paths, path)
	}
	for _, prefix := range toolPrefixes {
		root := expandHome(prefix)
		kegs, _ := filepath.Glob(filepath.Join(root, "opt", "openjdk*", "bin", name))
		envs, _ := filepath.Glob(filepath.Join(root, "envs", "*", "bin", name))
		paths = append(append(append(paths, filepath.Join(root, "bin", name)), kegs...), envs...)
	}
	if programs := os.Getenv("ProgramFiles"); goos == "windows" && programs != "" {
		found, _ := filepath.Glob(filepath.Join(programs, "*", "*", "bin", name))
		paths = append(paths, found...)
	}
	for _, path := range paths {
		if executableFile(path) {
			return path
		}
	}
	return ""
}
