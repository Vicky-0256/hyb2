# Native runtime acquisition and release matrix

The native sidecar is built **on the target operating system and CPU**.  The
repository does not contain guessed download URLs or generated binaries.

## Acquire a verified archive

Obtain a relocatable CPython 3.11 `install_only` archive from the approved
upstream release, record its exact URL and SHA-256, then run on the matching
runner:

```bash
python3 desktop/scripts/acquire-native-runtime.py \
  --platform linux-x86_64 \
  --url "$CPYTHON_URL" \
  --sha256 "$CPYTHON_SHA256" \
  --output /tmp/cpython-runtime
```

Use `--archive path/to/archive.tar.gz` for an air-gapped build.  The command
rejects mismatched hashes, path traversal, links, and archives with multiple
top-level directories.  It does not install Python packages.

Install only the pinned wheels with the acquired interpreter, then stage and
verify on the same runner:

```bash
/tmp/cpython-runtime/bin/python3 -m pip install --no-index --only-binary=:all: --require-hashes \
  --find-links "$WHEELHOUSE" -r desktop/runtime/requirements-native.txt
python3 desktop/scripts/acquire-bowtie2.py --platform linux-x86_64 --output /tmp/bowtie2
python3 desktop/scripts/acquire-java.py --platform linux-x86_64 --output /tmp/java
python3 desktop/scripts/stage-native.py \
  --standalone-python /tmp/cpython-runtime \
  --source-id "$CPYTHON_URL; sha256=$CPYTHON_SHA256" \
  --bowtie2 /tmp/bowtie2 \
  --java /tmp/java \
  --output desktop/resources/native
python3 desktop/scripts/verify-native-release.py
```

Windows uses `python/python.exe` and `--platform windows-x86_64`; Linux and
macOS use the corresponding Unix platform identifier.  Never run `stage-native`
with a runtime downloaded for another OS or architecture: it executes a real
Numba and CPLfold smoke test and records the target platform in the manifest.

## Which project revision is in the runtime?

`source_id` identifies the CPython archive. `project_commit` in
`native-manifest.json` identifies the **packaged project files**, not CPython,
the wheels or Bowtie2. In a release job, leave the event's `GITHUB_SHA` set
for both staging and preflight. Each command requires it to equal checkout
`HEAD` and requires the staged project file names and raw bytes to match that
commit. Preflight also checks the manifest's recorded revision, its file
inventory and SHA-256 hashes, and the current project sources. Re-stage an
old runtime without `project_commit`; do not add a SHA by hand.

The native and browser builds take paths from the Git index and bytes from
the working tree. They support ordinary Git files, not Git symlinks or
submodules in the source inputs. `.gitattributes` preserves the required
checkout bytes on Windows; release checks do not normalize line endings.
For local builds, leave `GITHUB_SHA` **unset**. A clean set of packaged files
gets the full `HEAD` commit; edits, staged additions or staged deletions get
`local`. Changes outside those inputs don't affect the label. Use `git add`
to include a new input. An extracted source archive with no Git metadata
uses the same directory and cache exclusions and is always labeled `local`.

## Required release matrix

| target | runner | platform argument |
|---|---|---|
| Windows 11 x64 | `windows-2022` | `windows-x86_64` |
| Ubuntu x64 | `ubuntu-22.04` | `linux-x86_64` |
| macOS Apple Silicon | `macos-15` | `macos-aarch64` |

Windows x64, Linux x64 and macOS Apple Silicon build and unpack the desktop
application. Each packaged runtime contains its source manifest and ships
with its archive SHA-256. The Pages deployment and the manual release gate
reuse these package checks. Missing pinned archives or wheels fail the package
job even when distribution is disabled.

The tag workflow builds and checks the versioned installers on the runners.
It uploads them only if the repository Actions variable
`CPLFOLD_DISTRIBUTION_APPROVED` is `true`. Creating the GitHub Release also
requires a matching version tag on a commit on `main` and passing browser
and desktop checks. The manual `upload_debug_build` option requires the same
approval: that artifact contains the full bundled runtime too.

## Bowtie2

`acquire-bowtie2.py` downloads the pinned Bowtie2 2.5.5 release for the
target and checks it against the SHA-256 that GitHub publishes for that
release. It keeps only `bowtie2-align-s` and `bowtie2-build-s` (plus `.exe`
on Windows) and the GPL-3.0 `LICENSE`. These binaries run without the Perl
and Python wrappers, so FASTQ mapping works on Windows with no extra
installs.

`stage-native.py --bowtie2 DIR` copies them to `bin/` and checks them by
building an index and aligning a probe read. `verify-native-release.py`
requires Bowtie2 and repeats that check.

Bowtie2 publishes no macOS x86_64 build. An Intel Mac release needs a
self-built binary, or that target ships without FASTQ mapping (SAM input
still works).

## Java (VARNA)

The Structure page shows VARNA's drawing of a window, as the original
`plot_VARNA` drew it, and **Open in VARNA** opens VARNA's own window, so the
runtime ships the Java that runs `VARNA.jar`. `acquire-java.py` downloads the
pinned Temurin 21.0.13.1+2 JDK for the target (`--archive` for an air-gapped
build), checks the SHA-256 that Adoptium publishes for it, and links with
jlink a runtime of `java.desktop` and the modules it needs; `jdeps` on
`VARNA.jar` lists no others. On Windows x64 it is 74 MiB unpacked and adds
about 25 MiB to `native.tar.gz`. OpenJDK is GPL-2.0 with the Classpath
Exception, and jlink copies each module's notices to `legal/`.

`stage-native.py --java DIR` copies it to `java/` and checks it by drawing a
probe structure with VARNA as SVG and PNG, headless. `verify-native-release.py`
requires `java/legal/java.base/LICENSE` and that recorded check. Without the
runtime's Java, as in development, the app runs VARNA with a Java installed
on the computer.

## ViennaRNA

`requirements-native.txt` pins `ViennaRNA==2.7.2` next to NumPy, Numba and
llvmlite, each with the SHA-256 of its CPython 3.11 wheel for macOS arm64,
Windows amd64 and Linux x86_64 (installed with `--require-hashes`).
It is used for folding energy (`pipeline -e 1`), and binary wheels exist for
every target. `stage-native.py` checks the import with a dimer-fold smoke
test, and `verify-native-release.py` fails if ViennaRNA is missing.

## cutadapt

The pipeline trims the 3' adapter with cutadapt before collapsing reads
(`hyb2pipe --adapter`, gk-dev's mapping defaults). `requirements-native.txt`
pins `cutadapt==5.2` with `dnaio`, `xopen` and `backports.zstd`, plus `isal`
and `zlib-ng` on x86_64/AMD64 (xopen's markers), each with the SHA-256 of its
CPython 3.11 wheel for the three targets. The pipeline runs it as
`python -m cutadapt`. `stage-native.py` trims a test read, and
`verify-native-release.py` fails if cutadapt 5.2 is missing.

## Visual C++ runtime (Windows)

The Windows standalone CPython ships only `vcruntime140.dll` and
`vcruntime140_1.dll`. Numba, llvmlite and ViennaRNA also link `msvcp140.dll`,
and Numba's OpenMP threading layer (the DESeq2 port's parallel loops) links
`vcomp140.dll`. Windows has these only where some program installed the
Visual C++ Redistributable. The `windows-2022` runner has them in System32,
so a runtime without them passes CI but cannot import Numba or ViennaRNA on a
clean PC.

`requirements-native.txt` therefore pins `msvc-runtime==14.44.35112` on
Windows. pip installs its DLLs, unmodified Microsoft-signed files from the
Visual Studio 2022 redistributable, into the CPython directory beside
`python.exe`, with a second copy in `Scripts/`. Version 14.44 matches the
pinned CPython's `vcruntime140.dll` and is the last `msvc-runtime` release
with a CPython 3.11 wheel. On Windows, `stage-native.py` and
`verify-native-release.py` fail when `python/msvcp140.dll` or
`python/vcomp140.dll` is missing.
