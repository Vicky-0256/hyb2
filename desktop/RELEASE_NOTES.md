HYB2 Desktop: from raw chimeric reads (FASTQ) to hybrids, interactions and
RNA structure, on your own computer. Your data is not uploaded anywhere. The
only network use is the optional RNAcentral lookup, which is off until you
turn it on in Preferences.

## Changes in 0.1.10

- Contact map selects the full area you drag. Region explorer keeps the
  filters you used on the map.
- QC reports chimeric reads as a fraction of all mapped reads (single plus
  chimeric). For imported HYB files, you can enter the counts manually.
- Reports distinguish missing read counts from zero and label partial totals.
  QC and sample TSV exports include a new `records_with_reads` column.
- Compare checks for duplicate input files and reports count overflow before
  writing results. Resumed runs check file contents and rebuild missing SAM
  files you chose to keep.
- Structure checks strand boundaries and evidence values more strictly.
  IRIS requires at least two candidates, even for a single ensemble member.
  COMRADES asks for confirmation before folding regions longer than 3,000 nt.
- You can adjust motion in Preferences again.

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
