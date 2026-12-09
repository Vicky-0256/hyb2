HYB2 Desktop: from raw chimeric reads (FASTQ) to hybrids, interactions and
RNA structure, on your own computer. Your data is not uploaded anywhere. The
only network use is the optional RNAcentral lookup, which is off until you
turn it on in Preferences.

## Changes in 0.1.6

- Structure: the app now includes Java and VARNA. The Structure page shows
  VARNA's own drawing of a window, coloured and numbered as the original
  `hyb2` drew it with `plot_VARNA`. **Export SVG…** and **Export PNG…** save
  the drawing, and **Open in VARNA** opens it in VARNA, where you can edit it.
- Structure: the output gives each window's sequence and dot-bracket under a
  header with its ΔG and Cij sum, to copy in one go, and lists its base pairs
  with their Cij (the chimeras that support each pair), to copy or save as
  TSV.
- Data: when the file names do not give a sample's condition, type or pick it
  for each sample, or give several samples one condition with
  **Set condition**.
- Data: a task in progress shows the step it is on, and a processed sample
  offers **Save .hyb…** to save its .hyb file.
- Compare: DESeq2's size factors now come from each sample's target-RNA
  library size (its .hyb records with either arm on the compared RNA) instead
  of the median-of-ratios estimate, so results change. The result page and
  the report show the normalization and the library sizes. Comparisons from
  0.1.5 keep their median-of-ratios results until you run them again; the web
  app marks them out of date.
- Explore: the contact map is white and black by default, shows the whole
  sequence when you choose a window, and updates when you choose another
  sequence and press Explore.
- CPLfold folds can differ slightly from 0.1.5: special hairpin loops (tri-,
  tetra- and hexaloops) now get their ViennaRNA energy terms, an interior loop
  or bulge may be one base longer on its 5′ side, suboptimal structures
  include the chimera bonus of the pair that closes them, and a chimera whose
  two arms overlap no longer counts the same base pair twice.
- Projects keep fewer files: opening a project deletes the leftovers of
  finished sample pipelines and keeps the run folders of the 20 newest tasks
  (and of any still in use), and Compare no longer writes
  `sample_metadata.tsv`.
- Exports are fewer and simpler: the result package is one ZIP for scripts
  and other tools, without the "For AI" package and its AI summary.
- RNAcentral lookups no longer start a separate helper process and keep
  their answers in memory only. The answers and logs that earlier versions
  saved on disk are deleted when the app starts.
- Web app: structures are coloured as `plot_VARNA` coloured them by default,
  with a larger colour legend. COMRADES and IRIS are no longer offered in the
  web app; they remain in the desktop app and on the command line.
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
