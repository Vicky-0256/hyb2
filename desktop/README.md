# HYB2 Desktop

The desktop product: one local project, from raw chimeric reads to RNA
structure. It is a Go program using [MyGo](https://mygo.egoist.dev) native UI
(no webview, no cgo) over a bundled Python runtime. It works offline and does
not share code with the web deployment (`web/`) beyond the Python analysis
packages and the project format.

| Directory | Contents |
|---|---|
| `app/` | The application (Go module `hyb2desktop`): `core/` runtime link, task scheduler, preferences; `views/` the native pages; `widgets/` heatmap, arc and profile widgets; `model/` typed project data |
| `runtime/` | `bridge.py`, the Python process boundary (project, samples, analysis queries, `compare_run`, `structure_run`) and its tests |
| `resources/native/` | The staged runtime (CPython 3.11 + numpy/numba/ViennaRNA, Bowtie2, the Python sources), made by `scripts/stage-native.py`; not in git |
| `scripts/` | Runtime acquisition, staging and release verification |
| `spec/` | Project, task, capability and result schemas (`PROTOCOL.md`) |
| `task-runner/` | The structured child-process contract, staged with the runtime |

The original migration and product plans, `MYGO_DESKTOP_PLAN.md` and
`RAWDATA_APP_PLAN.md`, are historical references not included in this repository.
The current architecture and build steps are below; the runtime interface is
documented in [spec/PROTOCOL.md](spec/PROTOCOL.md).

## Prerequisites

- Go 1.27 or newer. MyGo itself is pinned in `app/go.mod` and its CLI runs as
  `go tool mygo`.
- For running against real data: the staged runtime in `resources/native/`
  (see below). Development builds fall back to it automatically.

Native UI needs nothing else on macOS and Windows; on Linux it needs GTK 3.

## Run and build

```bash
cd desktop/app
go tool mygo dev                      # development app with live reload
go tool mygo build -skip-dmg          # build/darwin-arm64/HYB2 Desktop.app
go tool mygo build -platform windows/amd64,linux/amd64
```

The runtime ships as one archive per platform,
`app/resources/<platform>/native.tar.gz` with its `.sha256` (not in git),
because MyGo leaves hidden files out of resources and the runtime needs some
(`numpy/.dylibs`, `numpy/.libs`). The app unpacks it on first launch into its
cache (`runtime/packed-<digest-prefix>/<generation>/native`). Concurrent
launches share the published generation. A missing interpreter or bridge is
repaired in a new generation; other versions keep their files. To reclaim
space, quit all instances and their sidecars before removing obsolete runtime
cache directories. Stage and pack it with:

```bash
python3 desktop/scripts/stage-native.py --standalone-python <cpython> \
  --bowtie2 <bowtie2 dir> --source-id "<source id>" --output <empty dir>
python3 desktop/scripts/verify-native-release.py --resource-root <same staged dir>
python3 desktop/scripts/pack-runtime.py --platform darwin-arm64 --runtime <same staged dir>
```

Use the target platform's runtime and platform name when packing. After
changing shared Python code, rebuild the browser bundle as well as this
archive; a MyGo rebuild alone will still embed the old archive. Run
`node scripts/verify/verify-cplfold-pyodide.mjs` against the rebuilt browser bundle
and `python3 desktop/scripts/verify-installer.py <installer>` on the target OS.

In development builds `HYB2_REPOSITORY_ROOT` / `HYB2_PYTHON` select another
runtime; packaged builds ignore them.

## How it works

- `core.Runtime` keeps two persistent Python sidecars (`bridge --serve`,
  newline JSON, contract C1): `control` for project operations and `compute`
  for analysis queries, so Numba stays warm (`NUMBA_CACHE_DIR` in the app
  cache).
- Long jobs (`sample_pipeline`, `analysis_index`, `structure`, `compare`, ...)
  run as one child process each under `core.Scheduler`: a CPU/memory budget
  (Preferences), FIFO admission, `runs/<id>/status.json` written by Go,
  `progress.json` and `result.json` by Python, cancel of the whole process
  tree, resume from the stored request, and registration in `project.json`
  when a task ends. Tasks still running at exit become `interrupted`.
- Samples: one maps at a time with every CPU (a machine-wide map slot,
  `HYB2_MAP_SLOT`); while it maps, the next sample starts early and
  prepares its reads on one core (6–15% faster batches on an M1 Pro,
  `TestOverlapBenchmark`).
- Time estimates (`core/perf.go`): every finished sample adds its active
  time to `performance.json` beside the preferences; the Run dialog shows
  the expected time of a batch and the task drawer the time left, from
  this computer's speed (a built-in rate until the first sample is done).
  Structure folds likewise: the Setup on the Structure page shows the expected time and
  memory (time ~ length^1.7 x beam), folds that compiled the Numba kernels
  (the first after an install, ~1 min) are not recorded as speed.
- Project and analysis operations are allowlisted in `core/service.go`.
- `project.json` writes are locked and atomic (Python side).

## Pages

One project, one navigation; the top bar holds the reference, gene and the
current selection (a sample, or a condition = its replicates merged), the
task drawer and Preferences.

1. **Data**: references and samples; import a data folder (samples,
   conditions, replicates and references matched from the file names and
   reviewed before import), single raw files or a sample sheet (dry-run
   preview); run/resume pipelines after a disk estimate, check and relink
   inputs. A new project can name its data folder on the start page.
2. **QC**: per-sample and merged counts.
3. **Explore**: contact map, interactions, viewpoint and region, from the
   per-sample SQLite indexes.  *Binding energies* is the web's HYB batch
   tool: a `batch_energy` task recalculates column 3 of one sample's .hyb
   (all records, or those matching the Interactions filters) with
   RNAduplex (the pipeline default, intermolecular pairs only) or RNAcofold
   (also allowing arm-internal pairs) and writes `energies.hyb`, `audit.tsv`, `cij.tsv`, `parameters.json`
   and a ZIP of the four to its run folder (`runtime/batch_energy.py`).
   On completion, the analysis table uses the updated working copy and
   its new index; the original HYB and previous outputs remain unchanged.
   **Cij pair support** shows the same folds' raw cross-arm counts, a ranked
   20-pair preview and a full TSV export in mapped FASTA coordinates (1-based).
   Each predicted pair contributes one per selected eligible HYB row, not its
   read multiplicity; arm-internal pairs do not contribute. The card distinguishes
   zero support, no evaluated rows and older tasks that did not record Cij.
   Raw Cij counts are not ΔG or a candidate structure score.
4. **Compare**: the DESeq2 differential test (numpy port, validated against
   R), hyb2's similarity heatmap of the two groups (as the original HYB2's
   plot_similarity_map on each group's merged map, which it matched on the
   ZIKV ZAFR vs ZILM virion data) and the CPM quick view; Locate, Region and
   Fold A & B.
   Two panels per test, for a lineage comparison figure:
   - *Enriched regions*: for each direction, the most significant merged
     interaction (padj < 0.01) that the enriched lineage's own whole-RNA
     fold forms (a pair within ±50 nt of both arms), its two windows
     (those pairs ± 15 nt) cut from both lineages' folds and drawn as 2D
     diagrams (RNAplot layout, windows joined by a 3-nt linker), with pairs
     inside / between the windows and the partners outside; another
     candidate, the reach and flank can be chosen (`structure_regions`,
     `runtime/regions.py`).  B's fold, and cells of condition two, move onto
     A's coordinates by the Structure page's alignment (`runtime/seqmap.py`
     is a port of `app/seqmap`).
   - *Folding energy*: an `energy` task hybridises the arms (RNAduplex, ViennaRNA
     defaults) 2 × 40 nt around the arms of every interaction with
     padj < 0.01 in both lineages' sequences and shows violins with a paired
     t-test per direction (`runtime/energy.py`; stored as
     `comparisons/<id>/energy_rnaduplex_L40.tsv/.json`, also in the HTML report).
     No duplex is missing dG, not zero: keep the row but exclude the pair
     from both lineages' plots and statistics. Historical `energy_L40` files
     remain readable as RNAcofold and are not overwritten.
   With explicit `parameters.engine: "rnacofold"` for folding energies,
   the ZIKV AFR vs ILM historical controls reproduce reproduce_zikv/analysis
   (select_regions_cplfold.py, window_from_structure.py,
   folding_energy.py + folding_energy_stats.R).
5. **Structure**: CPLfold genome and window folds with chimera evidence, and
   the arc viewer comparing two structures.  A structure folded on another
   reference (another strain) is moved onto A's coordinates by a banded
   global alignment (`app/seqmap`), so arcs and shared pairs compare the
   same nucleotides.  A Compare test can be overlaid as differential arcs
   (higher in condition one above, two below, padj cutoff), with the
   structures in one colour, and the reference's gene annotation (GenBank,
   GFF/GTF, BED or TSV, attached with "Gene annotation…") is drawn as a
   track; a GenBank file's own sequence is aligned to the reference first.
6. **Report**: the project summary, its HTML export and Save PDF (that
   file printed, A4), and the web's two result packages (For AI, For
   further analysis).  As on the web, the researcher can state the purpose
   of the analysis, untick steps for a selected-results report (every
   export then leaves them out and says so), leave files out of a package
   (listed in README.md and manifest.json) and copy the AI summary
   (report.md).

## Checks

```bash
cd desktop/app
CGO_ENABLED=0 ../../scripts/verify/with-validation-cache.sh bash -c \
  'go test ./... && go vet ./... && go tool mygo vet . && gofmt -l .'
HYB2_SNAPSHOT_DIR=/tmp/snap CGO_ENABLED=0 ../../scripts/verify/with-validation-cache.sh go test ./views/   # PNG snapshots of the pages
HYB2_E2E_SHEET=<samples.tsv> CGO_ENABLED=0 ../../scripts/verify/with-validation-cache.sh go test -tags e2e -run TestEndToEnd -timeout 60m -v .

cd ../..
scripts/verify/with-validation-cache.sh python3 -B -m unittest discover -s desktop/runtime/tests -p 'test_*.py'

# All three Python suites and Go, with slow tests enabled:
HYB2_SLOW=1 CGO_ENABLED=0 scripts/verify/check-vienna-swap.sh
```

`with-validation-cache.sh` gives each invocation a fresh temporary directory
for Python bytecode, Numba, XDG cache and Go build cache, then removes only
that directory on exit. Its settings are inherited by child processes;
existing cache directories are neither reused nor cleaned. The full-suite
script uses a separate invocation for each suite. JIT, warning and slow-test
settings are left unchanged.

This is environment isolation, not a filesystem sandbox. Run foreground
commands that wait for their children. Python subprocesses using `-I` or
`-E` ignore these Python environment settings and need their own `-B`;
commands that clear or override the environment can bypass the isolation.

The view tests run headless (`ui.NewTester`) against a fake backend with
fixtures captured from a real project; `integration_test.go` and the e2e test
drive the views against the real core and bridge. CI invokes `go test ./...`
on Windows, Linux and macOS (`.github/workflows/desktop-native.yml`). It does
not enable the `e2e` build tag. The real-data tests in `e2e_test.go` and
`flow_acceptance_test.go` are separate manual checks: use `-tags e2e`, a staged
runtime, and their input settings (`HYB2_E2E_SHEET` or `HYB2_FLOW_DATA`).
[VERIFICATION.md](VERIFICATION.md) preserves the recorded manual runs, not
evidence that those runs are repeated by CI.
