// HYB2 Desktop: native MyGo shell over the bundled Python runtime
// (desktop/runtime/bridge.py). See MYGO_DESKTOP_PLAN.md.
package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	goruntime "runtime"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/views"
)

// repoRoot is the source checkout, for development builds without a
// bundled runtime (desktop/app/main.go -> repository root).
func repoRoot() string {
	_, file, _, ok := goruntime.Caller(0)
	if !ok {
		return ""
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

// resolveRuntime finds the runtime: the packed archive of a packaged app
// (unpacked into the cache on first launch, which can take a while), else
// a runtime directory (development). It runs off the main thread.
func resolveRuntime(resources, cache string) (*core.Bridge, error) {
	archive, digest, ok, err := core.PackedRuntime(resources)
	if err != nil {
		return nil, err
	}
	if ok {
		if cache == "" {
			return nil, fmt.Errorf("cannot unpack the bundled runtime: the app cache directory is unavailable")
		}
		return core.UnpackRuntime(archive, digest, filepath.Join(cache, "runtime"))
	}
	return core.ResolveBridge(resources, mygo.IsDev() || !mygo.App.IsPackaged(), repoRoot())
}

// detectSummary is one line about the runtime for the start page.
func detectSummary(response core.Obj) string {
	result, _ := response["result"].(map[string]any)
	platform, _ := result["platform"].(map[string]any)
	return fmt.Sprintf("Runtime: %v %v · Python %v", platform["os"], platform["architecture"], platform["python"])
}

func main() {
	resources, _ := mygo.App.Path(mygo.PathResources)
	cache, cacheErr := mygo.App.Path(mygo.PathCache)
	if cacheErr != nil {
		log.Printf("app cache directory unavailable: %v", cacheErr)
		cache = ""
	}
	userData, _ := mygo.App.Path(mygo.PathUserData)
	// What the former evidence worker left on disk: RNAcentral answers in
	// the cache and its logs (the server's named the identifiers looked
	// up). Lookups now keep answers in memory only (EVIDENCE.md).
	if cache != "" {
		_ = os.RemoveAll(filepath.Join(cache, "evidence"))
	}
	if logs, _ := mygo.App.Path(mygo.PathLogs); logs != "" {
		_ = os.Remove(filepath.Join(logs, "evidence-worker.log"))
		_ = os.Remove(filepath.Join(logs, "rnacentral-server.log"))
	}
	service := core.NewService(nil, core.ServiceOptions{PreferencesPath: filepath.Join(userData, "preferences.json")})
	service.SetPending(true)
	app := views.New(service, nil, userData)
	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:     "HYB2 Desktop",
			Width:     1280,
			Height:    820,
			MinWidth:  900,
			MinHeight: 600,
			StateKey:  "main",
			Content:   ui.View(app.View),
		})
		app.SetPoster(win)
		if _, digest, ok, _ := core.PackedRuntime(resources); ok && cache != "" && !core.RuntimeReady(filepath.Join(cache, "runtime"), digest) {
			app.SetRuntimePreparing()
		}
		// Resolve (and on first launch unpack) the runtime, detect it, then
		// compile the CPLfold kernels so the first fold does not wait.
		// Nothing here starts a process before SetRuntime. When the window
		// was closed first (service.Shutdown), SetRuntime stops rt instead of
		// attaching it, and later service calls fail. win.Update after the
		// window has closed is harmless: MyGo still runs fn on the main
		// thread but skips the redraw, or drops fn once the event loop has
		// stopped.
		go func() {
			bridge, err := resolveRuntime(resources, cache)
			var rt *core.Runtime
			if err == nil {
				// Files linked on this computer (trust.py): a project from
				// elsewhere cannot make Python open other absolute paths.
				rt, err = core.NewRuntimeWith(*bridge, cache,
					core.TrustedLinksEnv+"="+filepath.Join(userData, "linked-files.json"))
			}
			if err != nil {
				service.SetPending(false)
				win.Update(func() { app.SetRuntimeStatus("", err.Error()) })
				return
			}
			if !service.SetRuntime(rt) {
				return
			}
			detected, err := service.Detect()
			win.Update(func() {
				if err != nil {
					app.SetRuntimeStatus("", err.Error())
					return
				}
				app.SetRuntimeStatus(detectSummary(detected), "")
			})
			if err == nil {
				service.WarmUp()
			}
		}()
	})
	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
		app.Stop()
		service.Shutdown()
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
