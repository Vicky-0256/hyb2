package views

// "Open in VARNA" beside "Edit drawing" on the Structure page runs
// plot_VARNA -0 1 of the original Hyb2 (bin/plot_VARNA in
// github.com/Jylau14/hyb2): VARNAcmd without -o opens VARNA's own window,
// with the structure first in its list, each base coloured by
// log2(count + 1), count the chimeras supporting the pair it forms
// (hyb2_fold's scores). VARNA (third_party/varna, GPL-3) is staged with the
// runtime; Java is not.

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
)

// varnaJar is VARNA 3.9 under the runtime root (stage-native.py).
const varnaJar = "third_party/varna/build/jar/VARNA.jar"

// varnaGrace is how long a starting VARNA may fail before it counts as open.
const varnaGrace = 2 * time.Second

// varnaStart runs VARNA (a variable for tests); dir holds its input files.
var varnaStart = startVARNA

// varnaButton is "Open in VARNA" for the one window of a shown.
func (p *structurePage) varnaButton(c *ui.Context, a *structureResult) {
	records := stPickRecords(a.Records, p.record)
	tip := "Open this window in VARNA, coloured by chimera support as the original Hyb2 (needs Java)"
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
	ct := stCTText(stGene(a), records)
	p.a.ToastAs("varna", "Starting VARNA…")
	p.a.Go(func() func() {
		err := openVARNA(p.a.B, ct, src)
		return func() {
			if err != nil {
				p.a.ToastAs("varna", "Could not open VARNA: %v", err)
				return
			}
			// VARNAGUI keeps its demo selected and lists src first
			p.a.ToastAs("varna", "VARNA is open: choose “%s” in its Structure Manager", src.Label)
		}
	})
}

// openVARNA is plot_VARNA -0 1 on src, given as the CT ct.
func openVARNA(b core.Backend, ct string, src *drawingSource) (err error) {
	java := findJava()
	if java == "" {
		return errors.New("Java was not found. VARNA runs in Java 8 or later: install it (on a Mac: brew install openjdk), then try again.")
	}
	root, err := b.RuntimeRoot()
	if err != nil {
		return err
	}
	jar := filepath.Join(root, filepath.FromSlash(varnaJar))
	if _, err := os.Stat(jar); err != nil {
		return errors.New("VARNA is not in this HYB2 runtime: reinstall HYB2 Desktop, or save a “VARNA command…”.")
	}
	dir, err := os.MkdirTemp("", "hyb2-varna-")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(dir)
		}
	}()
	ctPath := filepath.Join(dir, "structure.ct")
	if err = os.WriteFile(ctPath, []byte(ct), 0o644); err != nil {
		return err
	}
	args := []string{"-cp", jar, "fr.orsay.lri.varna.applications.VARNAcmd", "-i", ctPath, "-bpStyle", "simple"}
	if scores, top, style := varnaColorMap(src); scores != nil {
		path := filepath.Join(dir, "log2scores.txt")
		if err = os.WriteFile(path, []byte(strings.Join(scores, "\n")+"\n"), 0o644); err != nil {
			return err
		}
		args = append(args, "-colorMap", path, "-colorMapMin", "0", "-colorMapMax", top, "-colorMapStyle", style)
	}
	args = append(args, "-title", src.Label, "-spaceBetweenBases", "0.6")
	return varnaStart(exec.Command(java, args...), dir)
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
		for _, line := range strings.Split(string(text), "\n") {
			if strings.Contains(line, "Exception") || strings.Contains(line, "Error") {
				return fmt.Errorf("VARNA stopped: %.300s", strings.TrimSpace(line))
			}
		}
		return fmt.Errorf("VARNA stopped: %v", err)
	case <-time.After(varnaGrace):
		go func() {
			<-exited
			logFile.Close()
			os.RemoveAll(dir)
		}()
		return nil
	}
}

// findJava is the Java that runs VARNA: JAVA_HOME's, else the JDK macOS
// registers (/usr/libexec/java_home), else PATH's, else Homebrew's or
// conda's openjdk, or one under Program Files; "" for none. An app started
// from the Finder has a short PATH, and macOS's /usr/bin/java only forwards
// to a registered JDK.
func findJava() string {
	name := "java"
	if goos == "windows" {
		name = "javaw.exe" // no console window
	}
	var paths []string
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
