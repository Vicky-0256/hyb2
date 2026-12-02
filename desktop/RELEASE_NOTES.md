HYB2 Desktop: from raw chimeric reads (FASTQ) to hybrids, interactions and
RNA structure, on your own computer. Your data is not uploaded anywhere. The
only network use is the optional RNAcentral lookup, which is off until you
turn it on in Preferences.

## Changes in 0.1.6

- Windows: the installer now includes Microsoft's Visual C++ runtime. On a
  PC without the Visual C++ Redistributable, 0.1.5 could not load Numba or
  ViennaRNA, so CPLfold and ViennaRNA folds, hybrid energies (dG), DESeq2
  Compare, COMRADES, IRIS and binding energies failed. They now work with
  nothing else installed.
- Windows: binding-energy calculations no longer fail at the end when the
  project's folder path contains certain non-ASCII characters, such as a
  Chinese user name.
- Windows: a CPLfold run that fails is reported as failed rather than as a
  success. `bin/cplfold` and `bin/cplcofold` wait for the fold and return
  its exit status.
- Windows: Compare writes inter-RNA contact files with LF line endings, as
  the command line does.

## Download

| Computer | File |
|---|---|
| Mac with Apple silicon (M1 or later) | `HYB2-Desktop-macOS-arm64.dmg` |
| Windows 10/11, 64-bit | `HYB2-Desktop-Windows-x64-Setup.exe` |
| Linux x86-64 (Debian/Ubuntu) | `HYB2-Desktop-Linux-x64.deb` |
| Linux x86-64 (other) | `HYB2-Desktop-Linux-x64.tar.gz` (run `install.sh`) |

`SHA256SUMS.txt` lists the checksum of every file.

## First launch

The app is not yet signed with an Apple or Microsoft developer certificate,
so the system asks you to confirm the first time you open it:

- **macOS**: open the .dmg and drag HYB2 Desktop to Applications. Open it
  once. If macOS says it cannot verify the app, go to System Settings →
  Privacy & Security and click **Open Anyway**.
- **Windows**: if SmartScreen shows "Windows protected your PC", click
  **More info** and then **Run anyway**.

On first launch the app unpacks its bundled analysis runtime (Python with
NumPy, Numba and ViennaRNA, plus Bowtie2), which takes a few seconds. After
that it starts straight away and works offline.
