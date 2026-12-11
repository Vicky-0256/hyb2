HYB2 Desktop: from raw chimeric reads (FASTQ) to hybrids, interactions and
RNA structure, on your own computer. Your data is not uploaded anywhere. The
only network use is the optional RNAcentral lookup, which is off until you
turn it on in Preferences.

## Changes in 0.1.9

- Structure: the choice of one region or two now sits at the top of the
  Sequence column, above the region inputs it decides, instead of under
  Method next to them. In What to fold, "Regions (windows)" is now called
  "Windows of the RNA".
- Explore, contact map: "Fold this region" now opens Structure with both
  sequences of the picked cell, as Region 1 and Region 2, when its two arms
  lie apart. Arms that overlap or meet still open as one window. The
  separate "Fold both arms (CPLcofold)" button is gone; to fold overlapping
  arms as two strands, use Explore region, then "Send both regions to
  CPLcofold".
- Explore: the five views (Interactions, Contact map, Viewpoint, Region and
  Binding energies) are now large tabs on a bar under the page title, with
  the current view in blue, so they are easier to find.

Nothing else in the app changes. The changes in
[0.1.8](https://github.com/Vicky-0256/hyb2/releases/tag/v0.1.8) and earlier
releases are listed on their release pages.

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
