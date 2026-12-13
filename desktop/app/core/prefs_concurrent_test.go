package core

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// Two concurrent patches touching different keys: both should survive.
func TestPreferencesConcurrentSavesKeepBoth(t *testing.T) {
	lost, failed := 0, 0
	for i := 0; i < 200; i++ {
		path := filepath.Join(t.TempDir(), "prefs.json")
		var wg sync.WaitGroup
		var e1, e2 error
		wg.Add(2)
		go func() { defer wg.Done(); _, e1 = ApplyPreferences(path, Obj{"theme": "dark"}) }()
		go func() { defer wg.Done(); _, e2 = ApplyPreferences(path, Obj{"external_lookup": true}) }()
		wg.Wait()
		if e1 != nil || e2 != nil {
			failed++
			if i == 0 {
				t.Log(e1, e2)
			}
			continue
		}
		stored := readPrefs(path)
		if stored["theme"] != "dark" || stored["external_lookup"] != true {
			lost++
		}
	}
	if lost+failed > 0 {
		t.Fatalf("of 200 concurrent patch pairs: %d lost an update, %d returned an error", lost, failed)
	}
}

// A budget change is in force before the next one is saved, so two quick
// changes cannot reach the scheduler in the opposite order.
func TestBudgetChangeAppliesBeforeTheNextIsSaved(t *testing.T) {
	s := newTestService(t)
	// Vary memory so both budgets are valid even on a single CPU.
	set := func(mem int, done chan<- struct{}) {
		if _, err := s.SetPreferences(Obj{"budget": Obj{"cpu": 1, "mem_mb": mem}}); err != nil {
			t.Error(err)
		}
		close(done)
	}
	// The scheduler is busy: the first change is saved but cannot apply yet.
	s.tasks.mu.Lock()
	first, second := make(chan struct{}), make(chan struct{})
	go set(512, first)
	deadline := time.Now().Add(5 * time.Second)
	for LoadBudget(s.prefsPath) != (Budget{1, 512}) {
		if time.Now().After(deadline) {
			s.tasks.mu.Unlock()
			<-first
			t.Fatal("first budget was not saved while the scheduler was busy")
		}
		time.Sleep(time.Millisecond)
	}
	go set(256, second)
	time.Sleep(100 * time.Millisecond)
	saved := LoadBudget(s.prefsPath)
	s.tasks.mu.Unlock()
	<-first
	<-second
	if saved != (Budget{1, 512}) {
		t.Fatalf("second change saved before the first applied: %v", saved)
	}
	if got := s.tasks.Budget(); got != (Budget{1, 256}) || got != LoadBudget(s.prefsPath) {
		t.Fatalf("scheduler %v, saved %v", got, LoadBudget(s.prefsPath))
	}
}

// A save while a read of the file is still open (as after the previous
// save, which reads the preferences back outside the lock) waits for the
// reader: Windows refuses to replace a file that Go has open.
func TestSaveWhileTheFileIsBeingRead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "prefs.json")
	if _, err := ApplyPreferences(path, Obj{"theme": "dark"}); err != nil {
		t.Fatal(err)
	}
	reader, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(50*time.Millisecond, func() { reader.Close() })
	if _, err := ApplyPreferences(path, Obj{"theme": "light"}); err != nil {
		t.Fatal(err)
	}
	if theme := LoadTheme(path); theme != "light" {
		t.Fatalf("theme %q after the save", theme)
	}
}
