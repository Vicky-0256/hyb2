HYB2 Desktop: from raw chimeric reads (FASTQ) to hybrids, interactions and
RNA structure, on your own computer. Your data is not uploaded anywhere. The
only network use is the optional RNAcentral lookup, which is off until you
turn it on in Preferences.

## Changes in 0.1.11

- Multi-RNA and multi-condition projects now use the same workflow as the
  bundled example. Projects with multiple conditions open on the first
  condition merged; single-condition projects merge all samples. You can
  switch between all samples, any condition or an individual sample.
- Searchable RNA pickers handle large reference FASTA files (tested up to
  50,000 sequences) and rank RNAs by distinct HYB record count without
  double-counting same-RNA records.
- QC shows per-condition totals and lets you click a top RNA to open it in
  Explore. Contact map defaults to the highest-count RNA pair, preserves
  manual selections across scope changes and warns when a chosen RNA has no
  records in the new scope.
- Compare lets you choose independent X and Y RNAs per condition for both
  Quick view and differential testing, including manual FASTA matches.
- RNA structure separates HYB-guided folds from sequence-only folds and
  supports folding reference FASTA sequences without any HYB samples
  (single region, two strands or windows).
- Reports and machine-readable result packages record the active condition,
  sample scope, RNA pair and reference provenance without tagging
  sequence-only folds as HYB-guided.

## Signing status

The macOS app has no Apple Developer ID signature or notarization. The Windows
installer has no Microsoft developer certificate signature. Gatekeeper or
SmartScreen may block the first launch. Verify the download against
`SHA256SUMS.txt` before opening it.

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
