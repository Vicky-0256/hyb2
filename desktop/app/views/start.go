package views

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
)

type startState struct {
	openPath    string
	pasteOpen   bool // the "paste a path" section of Open is expanded
	exampleOpen bool // "What the example contains" is expanded
	focusName   bool // the project name takes the focus in the next frame
	newParent   string
	newName     string
	dataFolder  string // optional raw data folder to import after creating
	status      string
	creating    bool
	runtimeErr  string
	runtime     string
	// preparing: the bundled runtime is being unpacked (first launch);
	// creating or opening a project waits for it.
	preparing bool
}

// ProjectSuffix ends every project folder the start page creates.
const ProjectSuffix = ".hyb2proj"

// Dialogs are native and block, so they run on a goroutine; tests replace them.
var (
	PickFolder = func(title string) string {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{Title: title, Directory: true})
		if err != nil || len(paths) == 0 {
			return ""
		}
		return paths[0]
	}
	PickFiles = func(title string, multiple bool) []string {
		paths, _ := mygo.Dialog.Open(mygo.OpenDialogOptions{Title: title, Multiple: multiple})
		return paths
	}
	// PickSave completes a name typed without an extension with the default
	// name's: Windows' dialog adds none. It asks again when that file
	// exists, so that the dialog asks before replacing it.
	PickSave = func(title, defaultPath string) string {
		ext := filepath.Ext(defaultPath)
		for {
			path, _ := saveDialog(mygo.SaveDialogOptions{Title: title, DefaultPath: defaultPath})
			if path == "" || ext == "" || filepath.Ext(path) != "" {
				return path
			}
			path += ext
			if _, err := os.Stat(path); err != nil {
				return path
			}
			defaultPath = path
		}
	}
	// saveDialog is PickSave's native dialog; tests replace it.
	saveDialog = mygo.Dialog.Save
)

// SetRuntimeStatus shows the bundled runtime's state on the start page
// once it is resolved (or failed).
func (a *App) SetRuntimeStatus(summary, err string) {
	a.start.runtime, a.start.runtimeErr, a.start.preparing = summary, err, false
}

// SetRuntimePreparing says the bundled runtime is being unpacked.
func (a *App) SetRuntimePreparing() {
	a.start.runtime, a.start.runtimeErr, a.start.preparing = "", "", true
}

// defaultProjectParent is where new projects go unless the user picks
// another folder: ~/Documents, else the home folder.
func defaultProjectParent() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	if info, err := os.Stat(filepath.Join(home, "Documents")); err == nil && info.IsDir() {
		return filepath.Join(home, "Documents")
	}
	return home
}

// ProjectFolderName turns a project name into a folder name:
// "ZIKV virion RNA" -> "ZIKV virion RNA.hyb2proj".
func ProjectFolderName(name string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.TrimSpace(name) {
		ok := r == ' ' || r == '-' || r == '_' || r == '.' ||
			(r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r > 127
		if ok {
			b.WriteRune(r)
			dash = false
		} else if !dash {
			b.WriteRune('-')
			dash = true
		}
	}
	base := strings.Trim(b.String(), " .-")
	if base == "" {
		base = "project"
	}
	return base + ProjectSuffix
}

// newProjectPath is the folder Create makes for name under parent; an
// existing non-empty folder gets " 2", " 3", ... appended.
func newProjectPath(parent, name string) string {
	folder := ProjectFolderName(name)
	path := filepath.Join(parent, folder)
	for i := 2; i < 1000; i++ {
		entries, err := os.ReadDir(path)
		if err != nil || len(entries) == 0 {
			return path
		}
		path = filepath.Join(parent, strings.TrimSuffix(folder, ProjectSuffix)+fmt.Sprintf(" %d", i)+ProjectSuffix)
	}
	return path
}

// openError explains the common reasons a folder does not open.
func openError(err error) string {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "project.json is missing"):
		return "This folder is not a HYB2 project (it has no project.json). Choose a folder created by HYB2 Desktop — its name usually ends in " +
			ProjectSuffix + " — or start a new project."
	case strings.Contains(msg, "no such file") || strings.Contains(msg, "does not exist"):
		return "The folder does not exist (moved or renamed?): " + msg
	}
	return "Could not open the project: " + msg
}

// startStep is one numbered step of the "how it works" strip.
func startStep(c *ui.Context, n, title, body string) {
	t := c.Theme()
	ui.Row(c).Gap(Space3).AlignItems(ui.Start).Grow(1).Basis(200).Children(func() {
		ui.Text(c, n).FontSize(13).Bold().TextColor(t.Accent).Width(18)
		ui.Column(c).Gap(2).Grow(1).Shrink(1).MinWidth(0).Children(func() {
			ui.Text(c, title).Bold()
			ui.Text(c, body).FontSize(FontSmall).TextColor(t.TextMuted)
		})
	})
}

func (a *App) startView(c *ui.Context) {
	t := c.Theme()
	s := &a.start
	if s.newParent == "" {
		s.newParent = defaultProjectParent()
	}
	ui.Scroll(c).Fill().Children(func() {
		ui.Column(c).Padding(32).Gap(Space4).MaxWidth(980).Children(func() {
			ui.Column(c).Gap(6).Children(func() {
				ui.Row(c).Gap(Space3).AlignItems(ui.End).Children(func() {
					Logo(c, 44)
					ui.Text(c, "Desktop").FontSize(22).TextColor(t.TextMuted).Padding(0, 0, 4, 0)
					ui.Spacer(c)
					a.localChip(c) // the web's landing header
				})
				ui.Text(c, "From raw chimeric reads (FASTQ) to hybrids, interactions and RNA structure — all on this computer.").TextColor(t.TextMuted)
			})
			if s.runtimeErr != "" {
				ui.Text(c, "Runtime unavailable: "+s.runtimeErr).TextColor(t.Danger)
			}
			if s.preparing {
				ui.Row(c).Gap(Space3).AlignItems(ui.Center).Padding(10, 14).Radius(RadiusSmall).Background(t.Accent.Alpha(0.08)).Children(func() {
					ui.Spinner(c)
					ui.Column(c).Gap(2).Grow(1).Shrink(1).MinWidth(0).Children(func() {
						ui.Text(c, "Preparing the analysis runtime (first launch only, usually under a minute)…").Bold()
						ui.Text(c, "You can fill in a new project meanwhile; creating or opening one is possible as soon as it is ready.").
							FontSize(12).TextColor(t.TextMuted)
					})
				})
			}
			card(c, "How it works", func() {
				ui.Row(c).Gap(Space4).AlignItems(ui.Start).Wrap().Children(func() {
					startStep(c, "1", "Create a project", "A folder on your disk that keeps the sample list, pipeline outputs and results.")
					startStep(c, "2", "Add data", "On the Data page: the reference (FASTA) and your raw reads (FASTQ, many GB is fine). Files are linked where they are, not copied.")
					startStep(c, "3", "Run the pipeline", "Mapping and hybrid calling make the .hyb files, using the CPUs set in Preferences.")
					startStep(c, "4", "Analyse", "QC, Explore, Compare (DESeq2) and Structure (CPLfold), then export a Report.")
				})
			})
			ui.Row(c).Gap(Space4).AlignItems(ui.Stretch).Wrap().Children(func() {
				card(c, "Start a new project", func() {
					ui.Text(c, "Use this the first time you analyse a data set.").FontSize(FontSmall).TextColor(t.TextMuted)
					Field(c, "Project name", func() {
						name := ui.TextInput(c.Key("new-name"), &s.newName).Placeholder("e.g. ZIKV virion RNA").Label("Project name")
						if s.focusName { // the palette's New project
							s.focusName = false
							name.Focus().ScrollIntoView()
						}
					})
					Field(c, "Save in", func() {
						ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
							ui.Text(c, nameOr(s.newParent, "Choose a folder")).FontSize(FontSmall).SingleLine().Grow(1).Shrink(1).MinWidth(0)
							if ui.Button(c, "Change…").Tooltip("Choose the folder the project folder is created in").Clicked() {
								a.Go(func() func() {
									path := PickFolder("Where should the project folder be created?")
									return func() {
										if path != "" {
											s.newParent = path
										}
									}
								})
							}
						})
					})
					Field(c, "Raw data folder (optional)", func() {
						ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
							ui.Text(c, nameOr(s.dataFolder, "Not chosen — you can add data later")).FontSize(FontSmall).SingleLine().Grow(1).Shrink(1).MinWidth(0)
							if s.dataFolder != "" && ui.Button(c, "Clear").Clicked() {
								s.dataFolder = ""
							}
							if ui.Button(c, "Choose…").Tooltip("The folder with your FASTQ files and reference FASTA; nothing in it is changed").Clicked() {
								a.Go(func() func() {
									path := PickFolder("Choose the folder with your raw data")
									return func() {
										if path != "" {
											s.dataFolder = path
											if strings.TrimSpace(s.newName) == "" {
												s.newName = filepath.Base(path)
											}
										}
									}
								})
							}
						})
					})
					if s.dataFolder != "" {
						ui.Text(c, "After the project is created, its files are matched to samples and references for you to review.").FontSize(FontSmall).TextColor(t.TextMuted)
					}
					name := strings.TrimSpace(s.newName)
					if name != "" && s.newParent != "" {
						ui.Text(c, "Creates the folder "+filepath.Join(s.newParent, ProjectFolderName(name))).FontSize(FontSmall).TextColor(t.TextMuted)
					}
					ui.Row(c).Gap(Space2).Justify(ui.End).AlignItems(ui.Center).Children(func() {
						ready := name != "" && s.newParent != "" && !s.creating && !s.preparing
						// Say what the disabled button waits for.
						switch {
						case s.creating:
						case s.preparing:
							ui.Text(c, "Waiting for the runtime to be ready.").FontSize(FontSmall).TextColor(t.TextMuted)
						case name == "":
							ui.Text(c, "Enter a project name to create it.").FontSize(FontSmall).TextColor(t.TextMuted)
						case s.newParent == "":
							ui.Text(c, "Choose where to save it.").FontSize(FontSmall).TextColor(t.TextMuted)
						}
						if ui.PrimaryButton(c, "Create project").Disabled(!ready).Clicked() {
							a.create(newProjectPath(s.newParent, name), name)
						}
					})
				}).Grow(1).Basis(360)
				card(c, "Open an existing project", func() {
					ui.Text(c, "Continue a project made earlier with HYB2 Desktop. Choose its folder — the one whose name ends in "+
						ProjectSuffix+" and that contains project.json.").FontSize(FontSmall).TextColor(t.TextMuted)
					ui.Row(c).Gap(Space2).Children(func() {
						if ui.PrimaryButton(c, "Choose project folder…").Disabled(s.preparing).Clicked() {
							a.chooseProject()
						}
					})
					ui.Collapsible(c.Key("open-paste"), "Or paste a folder path", &s.pasteOpen, func() {
						ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
							ui.TextInput(c.Key("open-path"), &s.openPath).Placeholder("/path/to/study" + ProjectSuffix).Label("Project folder").Grow(1)
							if ui.Button(c, "Open").Disabled(s.preparing || strings.TrimSpace(s.openPath) == "").Clicked() {
								a.Open(s.openPath)
							}
						})
					})
				}).Grow(1).Basis(360)
			})
			if s.status != "" {
				ui.Text(c, s.status).TextColor(t.TextMuted)
			}
			card(c, "Recent projects", func() {
				if len(a.recent) == 0 {
					ui.Text(c, "None yet. Projects you create or open are listed here for one-click reopening.").FontSize(FontSmall).TextColor(t.TextMuted)
				}
				for _, r := range a.recent {
					r := r
					ui.Row(c.Key(r.Path)).Gap(Space2).Children(func() {
						ui.Column(c).Grow(1).Shrink(1).MinWidth(0).Children(func() {
							if ui.Link(c, nameOr(r.Name, filepath.Base(r.Path)), "").Disabled(s.preparing).Clicked() {
								a.Open(r.Path)
							}
							ui.Text(c, r.Path).FontSize(FontSmall).TextColor(t.TextMuted).SingleLine()
						})
						if ui.Button(c, "Forget").Tooltip("Remove from this list (the folder is not deleted)").Clicked() {
							a.forget(r.Path)
						}
					})
				}
			})
			a.exampleStrip(c)
			if s.runtime != "" {
				ui.Text(c, s.runtime).FontSize(FontSmall).TextColor(t.TextMuted)
			}
		})
	})
}

// chooseProject asks for a project folder and opens it.
func (a *App) chooseProject() {
	a.Go(func() func() {
		path := PickFolder("Open a HYB2 project folder (" + ProjectSuffix + ")")
		return func() {
			if path != "" {
				a.start.openPath = path
				a.Open(path)
			}
		}
	})
}

func (a *App) create(path, name string) {
	a.start.creating = true
	a.start.status = "Creating " + path + "…"
	a.Go(func() func() {
		if info, err := os.Stat(path); err == nil && info.IsDir() {
			if entries, _ := os.ReadDir(path); len(entries) > 0 {
				return func() {
					a.start.creating = false
					a.start.status = "The folder is not empty; choose an empty or new folder."
				}
			}
		}
		_, err := a.B.CreateProject(path, name, "")
		return func() {
			a.start.creating = false
			if err != nil {
				a.start.status = fmt.Sprintf("Could not create the project: %v", err)
				return
			}
			a.start.newName = ""
			if a.start.dataFolder != "" {
				a.pendingFolder, a.start.dataFolder = pendingFolder{path, a.start.dataFolder}, ""
				a.Page = "data"
			}
			a.Open(path)
		}
	})
}

// ExampleProjectName names the example project (and its folder).
const ExampleProjectName = "ZIKV virion example"

// exampleSummary is the web's "What the example contains"
// (web/app.js renderExampleStrip), for the desktop.
const exampleSummary = "ZIKV virion RNA of the African lineage (ZAFR, replicates 1 and 2) and the Asian lineage " +
	"(ZASI = ZILM, French Polynesian isolate, replicates 2 and 3): every 10th record of each replicate .hyb " +
	"(133,457 records, 6.9 MB compressed), each on its own genome, with the NC_035889 gene track. " +
	"The files are copied into a new project; Run all pending on the Data page indexes them, then QC, Explore, " +
	"Compare and Structure work as with your own data. Because the data are a subset, the results reproduce the method, not the published numbers."

// exampleStrip is the web's "Try example": a new project with the bundled
// ZIKV example data set.
func (a *App) exampleStrip(c *ui.Context) {
	t := c.Theme()
	s := &a.start
	card(c, "", func() {
		ui.Row(c).Gap(Space3).AlignItems(ui.Center).Wrap().Children(func() {
			ui.Text(c, "No data yet? Try the ZIKV virion example, ZAFR vs ZASI.").Grow(1).Shrink(1).MinWidth(0)
			if ui.Button(c, "Try example").Tooltip("Create a project with the example data in the folder under Save in").
				Disabled(s.creating || s.preparing || s.newParent == "").Clicked() {
				a.createExample(newProjectPath(s.newParent, ExampleProjectName))
			}
		})
		ui.Collapsible(c.Key("start-example"), "What the example contains", &s.exampleOpen, func() {
			ui.Text(c, "1-in-10 subset · 4 replicates").FontSize(FontSmall).Bold().TextColor(t.Accent)
			ui.Text(c, exampleSummary).FontSize(FontSmall).TextColor(t.TextMuted)
		})
	})
}

// createExample makes a project at path and copies the example data set
// into it (add_example_data), then opens its Data page.
func (a *App) createExample(path string) {
	a.start.creating = true
	a.start.status = "Creating the example project " + path + "…"
	a.Go(func() func() {
		if info, err := os.Stat(path); err == nil && info.IsDir() {
			if entries, _ := os.ReadDir(path); len(entries) > 0 {
				return func() {
					a.start.creating = false
					a.start.status = "The folder is not empty; choose an empty or new folder."
				}
			}
		}
		_, err := a.B.CreateProject(path, ExampleProjectName, "The example data set bundled with HYB2 Desktop.")
		if err == nil {
			_, err = a.B.ProjectOp(path, "add_example_data", nil)
		}
		return func() {
			a.start.creating = false
			if err != nil {
				a.start.status = fmt.Sprintf("Could not create the example project: %v", err)
				return
			}
			a.Page = "data"
			a.Open(path)
		}
	})
}

// card is a titled panel.
func card(c *ui.Context, title string, body func()) ui.Element {
	t := c.Theme()
	return ui.Column(c).Padding(Space4).Gap(Space3).Radius(RadiusLarge).Background(t.Background).Border(1, t.Border).Children(func() {
		if title != "" {
			ui.Text(c, title).FontSize(FontTitle).Bold()
		}
		body()
	})
}

// Card is the shared panel for pages.
func Card(c *ui.Context, title string, body func()) ui.Element { return card(c, title, body) }

func nameOr(name, fallback string) string {
	if name != "" {
		return name
	}
	return fallback
}

// ---- preferences

type prefsState struct {
	loading bool
	err     string
	cpu     float64
	memMB   float64
	sysCPU  float64
	sysMem  float64
	custom  bool
	// cpuModel, performance/efficiency cores (0: unknown) and samples
	// measured for time estimates.
	cpuModel           string
	perfCores, effCore float64
	measured           float64
	// External public-data lookups (EVIDENCE.md).
	lookup       bool
	lookupNotice bool // the first-enable notice is open
	// mfold is the mfold path being edited ("" searches).
	mfold  string
	saving int // preference saves not yet stored
	// saveSeq numbers the saves; lastSave is closed when the latest one has
	// returned. Each save waits for the one before, so two quick changes
	// are stored in the order they were made.
	saveSeq  int
	lastSave chan struct{}
	// stored is the last preferences read or saved: after a failed save
	// whose stored values cannot be read either, the patched keys go back
	// to it.
	stored  core.Obj
	testing bool
	testMsg string
	testErr bool
}

func (a *App) openPrefs() {
	a.prefsOpen = true
	// A save from before the dialog was closed may still be running: keep
	// its bookkeeping so its answer lands on the same counters, and read
	// the preferences only after it has been stored.
	old := a.prefs
	a.prefs = prefsState{loading: true, saving: old.saving, saveSeq: old.saveSeq, lastSave: old.lastSave, stored: old.stored}
	prev := old.lastSave
	a.Go(func() func() {
		if prev != nil {
			<-prev
		}
		got, err := a.B.Preferences()
		return func() { a.applyPrefs(got, err) }
	})
}

func (a *App) applyPrefs(got core.Obj, err error) {
	a.prefs.loading = false
	if err != nil {
		a.prefs.err = err.Error()
		return
	}
	a.prefs.stored = got
	budget, _ := got["budget"].(map[string]any)
	system, _ := got["system"].(map[string]any)
	a.prefs.cpu, _ = budget["cpu"].(float64)
	a.prefs.memMB, _ = budget["mem_mb"].(float64)
	a.prefs.sysCPU, _ = system["cpus"].(float64)
	a.prefs.sysMem, _ = system["mem_mb"].(float64)
	a.prefs.custom, _ = got["custom_budget"].(bool)
	a.prefs.cpuModel, _ = system["cpu_model"].(string)
	a.prefs.perfCores, _ = system["performance_cores"].(float64)
	a.prefs.effCore, _ = system["efficiency_cores"].(float64)
	speed, _ := got["speed"].(map[string]any)
	a.prefs.measured, _ = speed["measured_samples"].(float64)
	a.prefs.lookup, _ = got["external_lookup"].(bool)
	a.prefs.mfold, _ = got["mfold"].(string)
	a.setLookup(got)
	a.setTheme(got)
	a.setMfold(got)
}

func (a *App) prefsDialog(c *ui.Context) {
	t := c.Theme()
	p := &a.prefs
	ui.Modal(c, &a.prefsOpen, func() {
		_, h := c.Size()
		// Modal reserves Space(10) outside the panel and Space(5) padding
		// on each side; the settings scroll within the remaining height.
		ui.Scroll(c).Width(420).MaxHeight(h-t.Space(20)).Padding(0, Space3, 0, 0).Gap(Space3).Children(func() {
			ui.Text(c, "Preferences").FontSize(FontTitle).Bold()
			switch {
			case p.loading:
				ui.Text(c, "Loading…").TextColor(t.TextMuted)
				return
			case p.err != "":
				ui.Text(c, p.err).TextColor(t.Danger)
				return
			}
			ui.Text(c, "Resource budget for tasks").Bold()
			ui.Text(c, "This computer: "+describeComputer(p)).FontSize(FontSmall).TextColor(t.TextMuted)
			speed := "Time estimates use a typical rate until a sample has finished on this computer."
			if p.measured > 0 {
				speed = fmt.Sprintf("Time estimates use the speed measured on this computer (%s).", dataPlural(int(p.measured), "finished sample", "finished samples"))
			}
			ui.Text(c, "By default tasks may use every CPU and 75% of the memory; tasks that do not fit wait in the queue. "+
				"One sample maps at a time with all CPUs while the next prepares its reads. "+speed).FontSize(FontSmall).TextColor(t.TextMuted)
			maxCPU := p.sysCPU
			if maxCPU < 1 {
				maxCPU = 1
			}
			ui.Row(c).Gap(Space2).Children(func() {
				ui.Text(c, "CPUs").Width(120)
				ui.NumberInput(c.Key("cpu"), &p.cpu, 1, maxCPU, 1).Width(120)
			})
			ui.Row(c).Gap(Space2).Children(func() {
				ui.Text(c, "Memory (MB)").Width(120)
				ui.NumberInput(c.Key("mem"), &p.memMB, 512, maxFloat(p.sysMem, 512), 256).Width(160)
			})
			ui.Row(c).Gap(Space2).Justify(ui.End).Children(func() {
				if ui.Button(c, "Use defaults").Disabled(!p.custom).Clicked() {
					a.savePrefs(core.Obj{"budget": nil})
				}
				if ui.PrimaryButton(c, "Save").Clicked() {
					a.savePrefs(core.Obj{"budget": core.Obj{"cpu": int(p.cpu), "mem_mb": int(p.memMB)}})
				}
			})
			ui.Divider(c)
			a.themePref(c)
			a.motionPref(c)
			ui.Divider(c)
			a.mfoldPrefs(c)
			ui.Divider(c)
			a.lookupPrefs(c)
		})
	})
}

// The lookup switch's notice; the Privacy page says the same.
const (
	lookupOffText    = "Off by default. Used by Structure › Related research."
	lookupNoticeText = "When you look up related research, HYB2 sends the public identifier and species you type — nothing else — " +
		"to RNAcentral (EMBL-EBI) over the internet. No sequence, structure, read file or project data is sent."
	lookupCaveatText = "Even public identifiers can reveal what you are working on. Summaries are AI-generated background, " +
		"not a validation of your results."
)

// lookupPrefs is the external public-data lookup switch, its first-enable
// notice, the connection test and the cache.
func (a *App) lookupPrefs(c *ui.Context) {
	t := c.Theme()
	p := &a.prefs
	ui.Row(c).Gap(Space3).AlignItems(ui.Center).Children(func() {
		on := p.lookup
		ui.Switch(c.Key("pref-lookup"), &on).Label("Allow external public-data lookups (RNAcentral)").OnClick(func() {
			switch {
			case on && !p.lookup:
				p.lookupNotice = true // enabled only after the notice
			case !on && p.lookup:
				p.lookupNotice = false
				a.savePrefs(core.Obj{"external_lookup": false})
				p.lookup = false
			}
		})
		ui.Text(c, "Allow external public-data lookups (RNAcentral)").Bold().Grow(1).Shrink(1).MinWidth(0)
	})
	ui.Text(c, lookupOffText).FontSize(FontSmall).TextColor(t.TextMuted)
	if p.lookupNotice {
		ui.Column(c.Key("pref-lookup-notice")).Gap(Space2).Padding(10).Radius(RadiusSmall).Background(t.Warning.Alpha(0.12)).Children(func() {
			ui.Text(c, "Before you turn this on").Bold()
			ui.Text(c, lookupNoticeText).FontSize(FontSmall)
			ui.Text(c, lookupCaveatText).FontSize(FontSmall)
			ui.Row(c).Gap(Space2).Justify(ui.End).Children(func() {
				if ui.Button(c, "Not now").Clicked() {
					p.lookupNotice = false
				}
				if ui.PrimaryButton(c, "Turn on").Clicked() {
					p.lookupNotice = false
					p.lookup = true
					a.savePrefs(core.Obj{"external_lookup": true})
				}
			})
		})
	}
	ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
		if ui.Button(c, "Test connection").Disabled(!p.lookup || p.testing || p.saving > 0).Tooltip("Start the RNAcentral helper on this computer and list its tools (RNAcentral itself is not contacted)").Clicked() {
			a.testLookup()
		}
		if ui.Button(c, "Clear cache").Tooltip("Forget the RNAcentral answers kept on this computer").Clicked() {
			a.Go(func() func() {
				err := a.B.ClearEvidenceCache()
				return func() {
					if err != nil {
						a.Toast("Could not clear the cache: %v", err)
						return
					}
					a.Toast("RNAcentral cache cleared")
				}
			})
		}
		if p.testing {
			ui.Spinner(c).Label("Testing")
		}
	})
	if p.testMsg != "" {
		color := t.TextMuted
		if p.testErr {
			color = t.Danger
		}
		ui.Text(c, p.testMsg).FontSize(FontSmall).TextColor(color)
	}
}

func (a *App) testLookup() {
	p := &a.prefs
	p.testing, p.testMsg, p.testErr = true, "", false
	a.Go(func() func() {
		status, err := a.B.EvidenceStatus(true)
		return func() {
			p.testing = false
			if err != nil {
				p.testMsg, p.testErr = "Connection failed: "+err.Error(), true
				return
			}
			// The helper is a local process; RNAcentral itself is first asked
			// by a lookup, so this says nothing about the internet connection.
			state := "RNAcentral helper ready on this computer"
			if status.Connected {
				state = "RNAcentral helper running on this computer"
			}
			p.testMsg = fmt.Sprintf("%s · RNAcentral MCP server %s · MCP SDK %s · %s · tools: %s. This does not contact RNAcentral; the first lookup does.", state,
				nameOr(status.ServerPackageVersion, "unknown"), nameOr(status.SDKVersion, "unknown"),
				nameOr(status.AdapterVersion, "unknown adapter"), nameOr(strings.Join(status.Tools, ", "), "none"))
		}
	})
}

// savePrefs stores a preference patch. Test connection reads the stored
// lookup preference, so it waits (p.saving) until the save has landed; after
// a failed save the dialog shows the preferences as stored.
// Saves are stored one after another in the order they were made, and
// only the latest one's answer updates the dialog.
func (a *App) savePrefs(patch core.Obj) {
	p := &a.prefs
	p.saving++
	p.saveSeq++
	seq := p.saveSeq
	prev, done := p.lastSave, make(chan struct{})
	p.lastSave = done
	a.Go(func() func() {
		if prev != nil {
			<-prev
		}
		got, err := a.B.SetPreferences(patch)
		// After a failed save, show what is actually stored rather than
		// guessing from the patch.
		var stored core.Obj
		var storedErr error
		if err != nil {
			stored, storedErr = a.B.Preferences()
		}
		close(done)
		return func() {
			p.saving--
			latest := seq == p.saveSeq
			if err != nil {
				if latest {
					if storedErr == nil {
						a.applyPrefs(stored, nil)
					} else {
						a.restorePatched(patch)
					}
				}
				a.Toast("Could not save preferences: %v", err)
				return
			}
			if latest {
				a.applyPrefs(got, nil)
			} else {
				p.stored = got
			}
			a.Toast("Preferences saved")
		}
	})
}

// restorePatched puts every key of a patch that could not be saved back to
// the last stored preferences (p.stored), when what is stored now cannot
// be read. Without them, a lookup switch goes back to the opposite.
func (a *App) restorePatched(patch core.Obj) {
	p := &a.prefs
	if p.stored == nil {
		if on, ok := patch["external_lookup"].(bool); ok {
			p.lookup = !on
		}
		return
	}
	for key := range patch {
		switch key {
		case "budget":
			budget, _ := p.stored["budget"].(map[string]any)
			p.cpu, _ = budget["cpu"].(float64)
			p.memMB, _ = budget["mem_mb"].(float64)
			p.custom, _ = p.stored["custom_budget"].(bool)
		case "external_lookup":
			p.lookup, _ = p.stored["external_lookup"].(bool)
			a.setLookup(p.stored)
		case "theme":
			a.setTheme(p.stored)
		case "mfold":
			p.mfold, _ = p.stored["mfold"].(string)
			a.setMfold(p.stored)
		}
	}
}

func maxFloat(x, y float64) float64 {
	if x > y {
		return x
	}
	return y
}

// describeComputer is "Apple M1 Pro · 10 CPUs (8 performance + 2 efficiency) · 32 GB memory".
func describeComputer(p *prefsState) string {
	var parts []string
	if p.cpuModel != "" {
		parts = append(parts, p.cpuModel)
	}
	cpus := fmt.Sprintf("%.0f CPUs", p.sysCPU)
	if p.perfCores > 0 {
		cpus += fmt.Sprintf(" (%.0f performance + %.0f efficiency)", p.perfCores, p.effCore)
	}
	parts = append(parts, cpus)
	if p.sysMem > 0 {
		parts = append(parts, fmt.Sprintf("%.0f GB memory", p.sysMem/1024))
	}
	return strings.Join(parts, " · ") + "."
}
