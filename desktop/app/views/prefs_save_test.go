package views

import (
	"errors"
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
)

// slowPrefsFake holds each preference save until gate is closed, and can
// make it fail, to check what the Preferences dialog does meanwhile.
type slowPrefsFake struct {
	*researchFake
	gate chan struct{}
	fail bool
	// readFail makes Preferences fail too (the stored values are unknown).
	readFail atomic.Bool
}

func (f *slowPrefsFake) Preferences() (core.Obj, error) {
	if f.readFail.Load() {
		return nil, errors.New("cannot read preferences")
	}
	return f.researchFake.Preferences()
}

func (f *slowPrefsFake) SetPreferences(patch core.Obj) (core.Obj, error) {
	<-f.gate
	if f.fail {
		return nil, errors.New("disk full")
	}
	return f.researchFake.SetPreferences(patch)
}

func openLookupNotice(t *testing.T, fail bool) (*App, *slowPrefsFake, func()) {
	t.Helper()
	a, rf, tt, _ := openResearch(t, false)
	f := &slowPrefsFake{researchFake: rf, gate: make(chan struct{}), fail: fail}
	a.B = f
	mustClick(t, tt, "Turn on in Preferences…")
	rsSettle(a, tt)
	mustClick(t, tt, "Allow external public-data lookups (RNAcentral)")
	rsSettle(a, tt)
	mustClick(t, tt, "Turn on")
	tt.Frame()
	tt.Frame()
	// The save is still held: Test connection reads the stored preference,
	// so it must not run yet.
	if a.prefs.saving != 1 {
		t.Fatalf("saving = %d while the save is held", a.prefs.saving)
	}
	_ = tt.Click("Test connection")
	tt.Frame()
	if a.prefs.testing || a.prefs.testMsg != "" {
		t.Fatalf("Test connection ran before the preference was stored: testing %v, %q", a.prefs.testing, a.prefs.testMsg)
	}
	return a, f, func() {
		close(f.gate)
		rsSettle(a, tt)
		if a.prefs.saving != 0 {
			t.Fatalf("saving = %d after the save returned", a.prefs.saving)
		}
		if fail {
			return
		}
		mustClick(t, tt, "Test connection")
		rsSettle(a, tt)
		mustHave(t, tt, "RNAcentral answered (HTTP 200 OK) · hyb2-evidence 2.0. No identifier was sent.")
	}
}

// Test connection waits for a lookup preference that is still being saved.
func TestLookupTestWaitsForTheSave(t *testing.T) {
	a, f, release := openLookupNotice(t, false)
	release()
	if !f.lookup || !a.prefs.lookup || a.prefs.testErr {
		t.Fatalf("lookups not on after the save: fake %v prefs %+v", f.lookup, a.prefs)
	}
}

// A lookup switch that could not be stored goes back to off.
func TestLookupSwitchFollowsAFailedSave(t *testing.T) {
	a, f, release := openLookupNotice(t, true)
	release()
	if f.lookup || a.prefs.lookup {
		t.Fatalf("switch shows on although nothing was stored: fake %v prefs.lookup %v", f.lookup, a.prefs.lookup)
	}
}

// Two quick lookup changes are stored in the order they were made, and the
// switch shows the last one.
func TestQuickLookupChangesKeepTheirOrder(t *testing.T) {
	for i := 0; i < 20; i++ {
		a, f, _ := openLookupNotice(t, false)
		a.savePrefs(core.Obj{"external_lookup": false})
		a.savePrefs(core.Obj{"external_lookup": true})
		a.savePrefs(core.Obj{"external_lookup": false})
		close(f.gate)
		for n := 0; a.prefs.saving > 0 && n < 50; n++ {
			waitFlush(a)
		}
		if f.lookup || a.prefs.lookup {
			t.Fatalf("run %d: last change was off, stored %v, switch shows %v", i, f.lookup, a.prefs.lookup)
		}
	}
}

// After failed saves the switch shows what is stored, not the opposite of
// the last change: on (fails) then off (fails) leaves it off.
func TestFailedSavesShowTheStoredLookup(t *testing.T) {
	a, f, _ := openLookupNotice(t, true)
	a.savePrefs(core.Obj{"external_lookup": false})
	close(f.gate)
	for n := 0; a.prefs.saving > 0 && n < 50; n++ {
		waitFlush(a)
	}
	if f.lookup || a.prefs.lookup {
		t.Fatalf("nothing was stored, yet the switch shows %v (stored %v)", a.prefs.lookup, f.lookup)
	}
}

// Closing and reopening Preferences while a save is held keeps the save
// chain: the counters end at zero and the dialog shows the stored value.
func TestReopenedPreferencesKeepThePendingSave(t *testing.T) {
	a, f, _ := openLookupNotice(t, false)
	a.prefsOpen = false
	a.openPrefs()
	if a.prefs.saving != 1 || a.prefs.lastSave == nil {
		t.Fatalf("reopening dropped the pending save: %+v", a.prefs)
	}
	a.savePrefs(core.Obj{"external_lookup": false})
	close(f.gate)
	for n := 0; (a.prefs.saving > 0 || a.prefs.loading) && n < 50; n++ {
		waitFlush(a)
	}
	if a.prefs.saving != 0 || f.lookup || a.prefs.lookup {
		t.Fatalf("saving %d, stored %v, switch %v", a.prefs.saving, f.lookup, a.prefs.lookup)
	}
}

// A failed save whose stored values cannot be read either puts every
// patched key back to the last stored preferences: the budget too, not
// only the lookup switch.
func TestFailedSaveUnreadableRestoresEveryPatchedKey(t *testing.T) {
	a, f, _ := openLookupNotice(t, true)
	f.readFail.Store(true)
	a.prefs.cpu, a.prefs.memMB = 3, 2048 // edited, then Save
	a.savePrefs(core.Obj{"budget": core.Obj{"cpu": 3, "mem_mb": 2048}, "external_lookup": true})
	close(f.gate)
	for n := 0; a.prefs.saving > 0 && n < 50; n++ {
		waitFlush(a)
	}
	if a.prefs.cpu != 10 || a.prefs.memMB != 24576 || a.prefs.custom || a.prefs.lookup || a.lookup.on {
		t.Fatalf("dialog keeps unsaved values: cpu %v mem %v custom %v lookup %v/%v",
			a.prefs.cpu, a.prefs.memMB, a.prefs.custom, a.prefs.lookup, a.lookup.on)
	}
}

// scrollPrefsFake also stores the path and appearance, so the scroll test
// can check the results of clicks rather than just finding control labels.
type scrollPrefsFake struct {
	*researchFake
	theme string
}

func (f *scrollPrefsFake) Preferences() (core.Obj, error) {
	got, err := f.researchFake.Preferences()
	f.mu.Lock()
	got["theme"] = f.theme
	f.mu.Unlock()
	return got, err
}

func (f *scrollPrefsFake) SetPreferences(patch core.Obj) (core.Obj, error) {
	if _, err := f.fakeBackend.SetPreferences(patch); err != nil {
		return nil, err
	}
	if _, err := f.researchFake.SetPreferences(patch); err != nil {
		return nil, err
	}
	if theme, ok := patch["theme"].(string); ok {
		f.mu.Lock()
		f.theme = theme
		f.mu.Unlock()
	}
	return f.Preferences()
}

func TestPreferencesScrollReachability(t *testing.T) {
	// The tallest dialog: macOS and Linux add the mfold path, which Windows
	// does not offer.
	setGOOS(t, "darwin")
	for _, size := range [][2]int{{1280, 820}, {900, 600}} {
		name := fmt.Sprintf("%dx%d", size[0], size[1])
		t.Run(name, func(t *testing.T) {
			f := &scrollPrefsFake{researchFake: &researchFake{csFake: &csFake{fakeBackend: newFake(t)}}, theme: "light"}
			a := New(f, nil, "")
			defer a.Stop()
			tt := ui.NewTester(a.View, 1280, 820)
			rsSettle(a, tt)
			tt.Key(ui.Cmd, ui.KeyK)
			tt.Type("Preferences")
			mustClick(t, tt, "Preferences…")
			rsSettle(a, tt)
			// Resize the open dialog too, as a user shrinking the window does.
			tt.SetSize(size[0], size[1])
			if !a.prefsOpen || a.prefs.loading || a.prefs.err != "" {
				t.Fatalf("Preferences did not load: open %v, %+v", a.prefsOpen, a.prefs)
			}
			snapshot(t, tt, "preferences-"+name+"-top")

			// Use wheel events, not ScrollState or direct preference changes.
			// Leave room for the modal's outside margin and inside padding:
			// labels protruding below the panel must not count as reachable.
			margin := ui.LightTheme().Space(10)
			reveal := func(label string) ui.Rect {
				t.Helper()
				tt.Scroll(float32(size[0])/2, float32(size[1])/2, 0, -10000)
				var r ui.Rect
				for i := 0; i < 30; i++ {
					var ok bool
					r, ok = tt.Find(label)
					if ok && r.W > 0 && r.H >= ui.LightTheme().FontSize &&
						r.X >= margin && r.X+r.W <= float32(size[0])-margin &&
						r.Y >= margin && r.Y+r.H <= float32(size[1])-margin {
						t.Logf("%s reachable after %d wheel steps: %+v", label, i, r)
						return r
					}
					tt.Scroll(float32(size[0])/2, float32(size[1])/2, 0, 96)
				}
				snapshot(t, tt, "preferences-"+name+"-unreachable")
				t.Fatalf("%q remains clipped after scrolling at %s: %+v", label, name, r)
				return ui.Rect{}
			}
			click := func(label string) {
				t.Helper()
				r := reveal(label)
				tt.ClickAt(r.X+r.W/2, r.Y+r.H/2)
			}

			click("mfold path")
			tt.Command("selectAll")
			const path = "/test-tools/mfold"
			tt.Type(path)
			click("Save path")
			rsSettle(a, tt)
			if f.mfold != path || a.mfold != path || a.prefs.mfold != path {
				t.Fatalf("path not saved through the UI: stored %q, app %q, dialog %q", f.mfold, a.mfold, a.prefs.mfold)
			}
			snapshot(t, tt, "preferences-"+name+"-path-saved")

			const lookupLabel = "Allow external public-data lookups (RNAcentral)"
			click(lookupLabel)
			mustHave(t, tt, "Before you turn this on", lookupNoticeText, lookupCaveatText)
			if !a.prefs.lookupNotice || f.lookup || a.prefs.lookup {
				t.Fatal("lookups enabled before accepting the notice")
			}
			reveal("Turn on") // The notice makes the scroll content taller.
			snapshot(t, tt, "preferences-"+name+"-notice")
			click("Not now")
			if a.prefs.lookupNotice || f.lookup || a.prefs.lookup {
				t.Fatal("Not now did not leave lookups off")
			}
			click(lookupLabel)
			click("Turn on")
			rsSettle(a, tt)
			if !f.lookup || !a.lookup.on || !a.prefs.lookup || a.prefs.lookupNotice {
				t.Fatal("Turn on did not save the accepted lookup preference")
			}
			click("Test connection")
			rsSettle(a, tt)
			mustHave(t, tt, "RNAcentral answered (HTTP 200 OK) · hyb2-evidence 2.0. No identifier was sent.")
			if a.prefs.testErr || a.prefs.testing {
				t.Fatalf("connection test did not finish: %+v", a.prefs)
			}
			click("Clear cache")
			rsSettle(a, tt)
			if !f.cleared {
				t.Fatal("Clear cache did not run")
			}
			tt.Scroll(float32(size[0])/2, float32(size[1])/2, 0, 10000)
			if r, ok := tt.Find(a.prefs.testMsg); !ok || r.W <= 0 || r.H <= 0 ||
				r.Y < margin || r.Y+r.H > float32(size[1])-margin {
				t.Fatalf("connection result remains clipped at the bottom: %+v", r)
			}
			snapshot(t, tt, "preferences-"+name+"-bottom")

			click("Light")
			mustClick(t, tt, "Dark")
			rsSettle(a, tt)
			if a.theme != "dark" || f.theme != "dark" {
				t.Fatalf("appearance did not switch and save: app %q, stored %q", a.theme, f.theme)
			}
			reveal("Clear cache")
			tt.Scroll(float32(size[0])/2, float32(size[1])/2, 0, 10000)
			snapshot(t, tt, "preferences-"+name+"-dark")
			tt.Key(0, ui.KeyEscape)
			tt.Frame()
			if a.prefsOpen || tt.HasText("Resource budget for tasks") {
				t.Fatal("Escape did not dismiss the scrolled Preferences dialog")
			}
		})
	}
}
