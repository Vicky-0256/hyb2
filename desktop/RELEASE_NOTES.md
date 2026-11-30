HYB2 Desktop: from raw chimeric reads (FASTQ) to hybrids, interactions and
RNA structure, on your own computer. Your data is not uploaded anywhere. The
only network use is the optional RNAcentral lookup, which is off until you
turn it on in Preferences.

## Changes in 0.1.5

- Binding-energy calculations refresh the analysis table from a new working
  copy while preserving the original HYB file. The results show raw Cij
  pair counts and include a full Cij TSV in the downloadable ZIP.
- The Structure page displays and exports the same saved Cij counts used
  for that prediction's folding bonus and candidate scores. Switching
  candidates does not change the input counts.
- New HYB and comparison energies, CPLfold/CPLcofold read support and the
  default COMRADES variant use RNAduplex. RNAcofold remains available for
  explicit requests; saved RNAcofold results retain their original model
  labels. The default COMRADES variant does not reproduce the original
  method's RNAcofold evidence model.
- Comparison reports and exports record the actual energy model. Missing
  duplex energies remain missing, and an interaction missing either
  lineage's energy is excluded from both sides of paired statistics.
- CLI, web and desktop readers detect gzip-compressed HYB data by its
  contents rather than its filename. Cross-client regression checks cover
  counts, coordinates, export metadata and real HYB inputs.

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
