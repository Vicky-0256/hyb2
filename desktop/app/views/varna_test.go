package views

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
)

// varnaRun is a VARNA start: its arguments, with the files in its
// directory named by base name, and those files.
type varnaRun struct {
	args  []string
	files map[string]string
}

// fakeVARNA gives openVARNA a runtime with VARNA.jar and a Java in
// JAVA_HOME, and records the starts instead of running Java.
func fakeVARNA(t *testing.T, f *fakeBackend) (string, string, chan varnaRun) {
	t.Helper()
	f.root = t.TempDir()
	jar := filepath.Join(f.root, filepath.FromSlash(varnaJar))
	home := t.TempDir()
	java := filepath.Join(home, "bin", "java")
	if goos == "windows" {
		java = filepath.Join(home, "bin", "javaw.exe")
	}
	for _, file := range []string{jar, java} {
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, nil, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("JAVA_HOME", home)
	runs := make(chan varnaRun, 4)
	old := varnaStart
	t.Cleanup(func() { varnaStart = old })
	varnaStart = func(cmd *exec.Cmd, dir string) error {
		run := varnaRun{args: slices.Clone(cmd.Args), files: map[string]string{}}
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
		runs <- run
		return os.RemoveAll(dir)
	}
	return java, jar, runs
}

// "Open in VARNA" is plot_VARNA -0 1 of the original Hyb2: VARNAcmd on the
// window's CT without -o, so VARNA opens its own window, each base coloured
// by log2(count + 1) on Lau's scale.
func TestStructureOpenInVARNA(t *testing.T) {
	a, f := openCS(t)
	java, jar, runs := fakeVARNA(t, f.fakeBackend)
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
	if lastToast(a) != "VARNA is open: choose “"+label+"” in its Structure Manager" || !slices.Equal(run.args, want) || run.files["structure.ct"] != ct {
		t.Fatalf("%q: %q, CT as saved %v", lastToast(a), run.args, run.files["structure.ct"] == ct)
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

	// No Java anywhere: say so, start nothing.
	oldOS, oldPrefixes := goos, toolPrefixes
	t.Cleanup(func() { goos, toolPrefixes = oldOS, oldPrefixes })
	goos, toolPrefixes = "linux", nil
	t.Setenv("JAVA_HOME", "")
	t.Setenv("PATH", "")
	if err := openVARNA(f, "ct", src); err == nil || !strings.HasPrefix(err.Error(), "Java was not found") || len(runs) != 0 {
		t.Fatalf("without Java: %v", err)
	}
}
