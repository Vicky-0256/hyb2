# hyb2pipe — HYB2 step 1 in pure Python

`hyb2pipe` is HYB2's step 1: it trims the adapter and collapses identical
reads, maps them with Bowtie2, filters the alignments and calls the hybrids,
with their dG on request. It runs anywhere CPython 3.9+ runs, including
Windows, with no Perl, awk, sed or sort.

```bash
PYTHONPATH=pipeline python3 -m hyb2pipe -i reads.fastq.gz -d reference.fasta -o out/sample
PYTHONPATH=pipeline python3 -m hyb2pipe -i aligned.sam -d reference.fasta -o out/sample -e 1
```

Install the Python dependencies with `python -m pip install -r pipeline/requirements.txt`;
FASTQ and FASTA input also need Bowtie2 (see [External tools](#external-tools)).
Or install `hyb2pipe` and `hyb2analysis` as a package, with the `hyb2pipe`
and `hyb2analysis` commands and no `PYTHONPATH`:
`python -m pip install ./third_party/cplfold ./pipeline` (cplfold is used by
hyb2analysis's IRIS and engine settings and is not on PyPI).

`-v` and `-m` accept scientific notation such as `1e-5`. With `-e 1`, dG
comes from RNAduplex, as in the desktop app and the web pages;
`--energy-engine rnacofold` explicitly allows arm-internal pairs as well
(see [Differences from the original scripts](#differences-from-the-original-scripts)).
The command writes `<out>.hyb`, `<out>_homodimers.hyb` and
`<out>_hybrids.hyb_stats.txt`, plus `<out>.sam` or `<out>.sam.gz` with
`--keep-sam plain|gz` (default: no SAM). Invalid input or options stop it
with exit status 2 and a one-line message. In the desktop app the same code
runs as the `sample_pipeline` task kind, once per sample.

## Memory, temp files and resuming

Every stage reads one file and writes another, so memory does not grow with
the input: FASTQ and FASTA reads are counted in a table that spills to hash buckets,
Bowtie2's output is piped straight into hybrid calling one read at a time,
and the collapse steps are external sorts (sorted chunks merged with
`heapq.merge`, same keys and tie-breaks as `sort -kN`).

- `--memory-mb N` (default 1024, or a quarter of `$HYB2_TASK_MEM_MB`) sizes
  the in-memory chunks; peak RSS is about 0.5 GB for the Python process
  plus Bowtie2.
- `--tmp-dir DIR` holds work and sort files and the Bowtie2 index
  (default `<out>.work/`). They peak at about twice the size of the
  collapsed reads FASTA (7.7 GB for the 33M-read ZAFR_REP1) and are
  deleted at the end.
- `<out>.checkpoint.json` records finished stages. Rerunning the same
  command (same input, reference and options) continues after the last
  finished stage; `--no-resume` starts over. A rerun that changes only the
  energy settings (`-e`, `--energy-engine`) keeps the stages before `energy`
  while their work files are still there.
- `-p` (Bowtie2 threads and worker processes) defaults to
  `$HYB2_TASK_CPUS`, else all CPUs.
- With `--json-progress`, long stages also print
  `{"type": "progress", "stage", "bytes_done", "bytes_total"}` events.

The gene ranking used to break ties between a read's hybrids needs the whole
BLAST table; it is only built when the reference has more than one sequence
(with a single sequence the ranking cannot change the result).

`tests/test_zafr_regression.py` checks a 2M-read ZAFR_REP1 subset against
a golden made before the streaming rewrite (needs `zika_files/`). Wall time,
peak RSS and temp disk of one run:

| reads (ZAFR_REP1) | before: time / peak RSS | now: time / peak RSS (Python, Python + Bowtie2) / temp disk |
|---|---|---|
| 2 M | 71 s / 1.7 GB | 41 s / 0.40, 0.85 GB / 0.5 GB |
| 8 M | 258 s / 7.1 GB | 160 s / 0.50, 1.7 GB / 2.0 GB |
| 32.9 M (whole `.fastq.gz`) | ≈ 18 min / ≈ 29 GB (extrapolated) | 662 s / 0.50, 1.7 GB / 7.7 GB |

10-core M-series Mac, bundled runtime, Bowtie2 on all cores. Bowtie2 takes
most of the time (≈ 550 s of the full run); its RSS stays near 230 MB. The
Python + Bowtie2 peak is during FASTQ collapsing, when four bucket workers
run at once. The whole-sample `.hyb` has the same 224,154 lines as the
legacy `reproduce_zikv/results_combined/ZAFR_REP1.hyb`; only their order
differs (the legacy run had no `--reorder`).

## Golden files

`tests/test_pipeline.py` checks that `data/testData.sam` gives byte-identical
output to golden files made with the original HYB2 scripts (`sam_filt` and
`sam2hyb -e 0`, macOS one-true-awk 20200816, `LANG=C.UTF-8`). hyb2pipe keeps
the quirks that decide which duplicate line is kept: awk hash iteration
order, `sort` last-resort ordering, and the collapse steps dropping each
group's first line. `tests/test_analysis.py` checks `query.viewpoint` (gene
and partner `Zika_virusRNA`) against `golden/testData_Zika_virusRNA.gplot`,
the original `plot_viewpoint` profile of the same `testData.hyb` (from the
`python-migration` branch's `fixtures/legacy_run/direct_viewpoint`): equal at
all 10,807 nucleotides.

## SAM records, read names and reference IDs

`hyb2pipe` keeps only SAM headers and records with flag 0, 16, 256 or 272
(single-end primary and secondary alignments):

- a record with the paired bit (0x1) is an error: Hyb2 expects single-end
  reads;
- unmapped records (0x4) are skipped and counted on stderr;
- supplementary alignments (0x800) are skipped and counted with a warning,
  because chimeric arms reported that way are not used; the mapper should
  report them as secondary alignments (for example `bwa mem -M`);
- any other flag (for example QC-fail 0x200, duplicate 0x400, or a flag that
  is not a decimal number) is skipped and counted with a warning.

Hyb2 takes the number of identical reads from the read name, `<rank>_<count>`
(for example `1_523`), so `hyb2pipe` collapses FASTA reads before mapping, as
it does FASTQ reads: identical reads become one read named `<rank>_<count>`.
FASTA reads that all have such a name already (`<rank>_<count>` or
`<rank>-<barcodes>_<count>`, as Hyb and Hyb2 write them) are mapped as they
are, which keeps their counts (as Hyb and the `gk-dev` branch of hyb2 do).

A SAM input is not renamed, so its read names must carry the count:
`hyb2pipe` stops when the first read name does not end in `_<count>`, or when
a read name starts with `@` (its lines would read as SAM header lines); give
it the reads instead. A read name with colons (`a:b:c:d:e`) becomes its last
three fields joined by `-`, with `_1` (`c-d-e_1`).
Earlier underscores are allowed: `sample_read_7` and `sample_2_7` both
contribute seven reads to statistics and reference ranking.

When a header of the reference FASTA contains `|`, `hyb2pipe` maps to a copy,
`<out>.reference.hyb.fasta`, whose headers are rewritten in this order: `_`
to `-`, `protein-coding` to `mRNA`, `|` to `_`, `__` to `_unknown_`
(`>Zika|virusRNA` becomes `>Zika_virusRNA`); records whose header then
contains `unknown` or `pseudogene` are left out. The `.hyb` uses these IDs.

## Mapped, single and chimeric reads

`Result.counts` (and the `--json-progress` result event) counts the reads
of the mapping, in raw reads: a collapsed read counts as the `<count>` of its
name, a read whose name carries no count once.

- `mapped_reads`: reads with at least one alignment the hybrid caller reads
  (flag 0, 16, 256 or 272). Unmapped reads and the records skipped above do
  not count. As for hybrid calling, a read is a run of consecutive
  alignments with the same name.
- `chimeric_reads`: the mapped reads called as hybrids, counted when they are
  called: before the homopolymer filter and the collapsing of the `.hyb`, so
  the `.hyb`'s read counts can add up to slightly fewer.
- `single_reads`: `mapped_reads - chimeric_reads`, the mapped reads without
  a hybrid.

The desktop app keeps them with the sample and shows chimeric reads /
(single + chimeric reads) on its QC page.

## Differences from the original scripts

`hyb2pipe` deliberately differs from the original HYB2 scripts in these places:

- With `-e 1`, dG comes from ViennaRNA's RNAduplex (37 °C, intermolecular
  pairs only)
  for each line's own two arms, so it does not depend on the read-name
  format. Older RNAcofold checkpoints keyed energies by the first two `_`
  fields of the read ID; resuming them now recomputes the energy stage.
  Arms that form no intermolecular pair get `.` for dG.
  `--energy-engine rnacofold` also allows arm-internal pairs; switching engines
  invalidates the energy checkpoint, not the preceding mapping stages.
  The desktop app always runs with `-e 1` and RNAduplex. Historical results are not relabelled.
  `Result.energy` and the checkpoint's `energy` stage record
  the engine, program, ViennaRNA version, parameters and scope. For a CLI run,
  `executable` is the path used to calculate dG and `version` comes from
  that program's `--version` output. For a Python run, `executable` is
  `None` and `version` comes from the module. Missing version information
  stays `None` on resume. With energy off, `Result.energy` is `None`.
- With `-e 1`, dG is written as a plain `%.2f` number. The legacy `sed`
  wrote a TAB inside the value whenever |dG| < 10, which shifted every later
  column.
- Bowtie2 runs with `--reorder`, so a multi-threaded run writes the same
  alignments in the same order every time. The original runs did not.
- When reference genes tie in the ranking, the first-seen gene wins. Perl's
  hash order made this random.

## External tools

- **Bowtie2:** needed for FASTQ and FASTA input only. The pipeline looks
  in `$HYB2PIPE_TOOL_DIR` first (the desktop bundle's `bin/`), then on the
  PATH. It prefers `bowtie2-align-s` / `bowtie2-build-s`, because the
  `bowtie2` wrapper needs Perl. The desktop runtime ships these binaries;
  see `desktop/scripts/acquire-bowtie2.py`.
- **cutadapt:** needed for FASTQ and FASTA input unless `--adapter none`
  (already-collapsed FASTA is never trimmed). The pipeline runs the cutadapt
  package of its own Python (`python -m cutadapt`, as the desktop runtime
  bundles it), else `cutadapt` on the PATH. It trims the 3' adapter
  (`--adapter`, default TGGAATTCTCGGGTGCCAAGG) and drops reads shorter than
  `--min-length` (18), then Bowtie2 maps with `--seed-length` 10 and
  `--score-min` L,15,0 (legacy hyb2: 16 and L,18,0; `--bowtie2-args` adds
  more). These are gk-dev's mapping defaults from the U2 benchmark on the
  Brr2 CLASH data. The report goes to `<out>.cutadapt.log`.
- **ViennaRNA:** needed for `-e 1` (and so for every desktop sample run).
  The pipeline uses the Python `RNA` module, or `RNAduplex` (`RNAcofold`
  with `--energy-engine rnacofold`) on the PATH if the module is missing. A
  run without it stops before mapping; a run resumed past its `energy` stage
  (same energy settings) does not need it, and
  `energy_stage_pending(input, reference, out, options)` tells which, from
  the checkpoint alone. `Result.energy_ran` says whether this invocation
  computed the dG column. The desktop
  runtime bundles the ViennaRNA 2.7.2 wheel, which exists for Windows, macOS
  and Linux. ViennaRNA's licence allows free redistribution with credit; a
  commercial product needs the authors' permission. In-process RNAduplex
  and cofolding can use one worker process per CPU. The earlier measurement
  of about 13 s for the 10k hybrids in `testData.sam` on 10 workers used
  RNAduplex; it is not an RNAcofold timing. Cite Lorenz et al. (2011),
  ViennaRNA Package 2.0, Algorithms Mol Biol 6:26.

HYB2's later steps (contact maps, viewpoints, the differential comparison)
are in `hyb2analysis`, below, and in the web and desktop analysis pages, which
also fold.

## Analysis backend (`hyb2analysis`)

`hyb2analysis` (needs numpy) serves the desktop analysis pages from large
.hyb files without loading them into the WebView:

- `coverage.write_contact(hyb, gene_id, out)` writes `hyb2_coverage`'s
  `contact.txt` byte-for-byte for valid records (one-true-awk order included).
  It streams; memory depends on gene length, not file size.
- `index.build(hyb, index_path)` writes a per-sample SQLite index (hybrid
  coordinates, read counts, dG, type, and per gene pair the distinct arm
  rectangles that every contact map is drawn from).
  Read counts use the terminal numeric `_<count>`, with the legacy second
  field retained for nonnumeric trailing metadata (`read_12_lane7` → 12).
  Rebuild existing indexes to correct counts for IDs with earlier underscores;
  saved indexes are not migrated automatically.
- `query.summary / contact_bins / hybrids / top_interactions` accept a list
  of indexes and sum replicates.
- `differential.compare(contacts, names, condition_one, out_dir)` is
  `hyb2_compare` without the plots: one count table over the samples'
  contact.txt cells, the DESeq2 Wald test (condition one vs two, rows with
  total count > `min_count`, alpha 0.01), `padj < 0.05` cells, and the greedy
  ±`range` merge into interactions (results.tsv, significant.tsv,
  interactions.tsv, similarity.tsv, summary.json). The legacy split's dummy
  (0, 0) cell is not reproduced. Optional `library_sizes` supplies each
  sample's target-RNA read count, converted to size factors by dividing by
  their geometric mean; otherwise normalization remains median-of-ratios.
  `differential.rna_library_sizes(hybs, genes)` gives the desktop's and the
  CLI's sizes (`hyb-target-rna`): each sample's valid HYB records with either
  arm on its RNA, one per record. `summary.json` records `normalization`
  (`hyb-target-rna`, `supplied-target-rna` or `median-of-ratios`) and
  `library_sizes`.
- `deseq.deseq_two_conditions(counts, condition_one)` is a numpy port of
  DESeq2 1.46 for a two-level design (size factors, Cox-Reid gene-wise
  dispersions with the C++ line search, parametric trend with the locfit
  fallback, MAP shrinkage, IRLS with the optim fallback, Cook's filtering,
  independent filtering with R's `lowess`, BH). numba compiles the per-row
  loops when installed; without it the same code runs in plain Python. On all
  14 `reproduce_zikv/compare_*` runs the padj rank correlation with R is at
  least 0.9994 (1.0 on 13). The one gap is the prior variance of the log
  dispersions when there are 1-3 residual degrees of freedom: R estimates it
  from 1e4 random draws (`set.seed(2)`) and loess; here the draws are replaced
  by the exact distribution, which is the limit R approaches as the number of
  draws grows (`compare_BRA_human_vs_insect_min30`: 0.801 vs R's 0.825;
  54,088 of R's 54,120 significant cells shared).

### Command line: `python3 -m hyb2analysis compare|coverage|viewpoint`

Each command writes a table and an SVG (no R, no plotting library) and prints
the table's path; invalid input or options exit with status 2 and a one-line
message. `coverage` and `viewpoint` read (`-i`) a `.hyb`, gzip-compressed or
not, or an index from `index.build`; for valid records both give the same
cells and profiles.

Contact maps use the Web/index HYB parser, including comment, coordinate and
legacy support-metadata validation. Unlike Tom's `gk-dev` coverage reader,
they exclude invalid records rather than counting them. For valid records,
the `gk-dev` binning rule is unchanged: every covered cell gets one count,
with the target RNA on x for inter-RNA maps. Long arms are not dropped at
10,000 nt. Native HYB counting fails explicitly if a single record would
expand to more than 4,194,304 cells; use a larger CLI bin size in that case.
Packed native maps and Web Compare reject positions above 2,147,483,647
instead of truncating coordinates or silently omitting records. Web Compare
also rejects bins outside its safe numeric cell-key range; increase the bin
size for that case. Explore/query can retain larger coordinates without
using the Compare key format.
CLI and Desktop Compare rebuild contacts whenever a HYB path is supplied,
so cached maps cannot retain the previous parser's counts. A missing HYB is
an error, not a reason to fall back to a cache; historical runs are not rewritten.

Optional dG, overlap, e-value and read-coordinate annotations accept finite
decimal/scientific numbers only. Blank/dot, non-decimal forms (`0x10`, `1_0`)
and overflowing values are missing; canonical 17/18-column records remain
valid. Non-finite numeric annotations in legacy 16-column records remain
invalid. Indexes store parsed annotations: rebuild affected older indexes
to apply the corrected parsing.

Viewpoint and Region sequence ranges are 1-based inclusive: zero is invalid,
while omitted optional bounds keep their defaults. Contact bin origins can
still be zero. Full-reference Viewpoint mode ignores typed range bounds.

Across CLI, Web and Desktop, `records` gives each record weight 1, `support`
uses legacy cluster support, and `reads` uses the raw-read suffix of its ID
(missing or zero reads contribute zero). Provider/query `total` sums each
selected record's weight once, not once per covered cell. A region selects
records whose bins intersect it and clips the returned cells to that region.
Thus the sum of cell counts can exceed `total` when arms span several bins.
The CLI SVG labels that sum as `cell contributions (MEASURE)`, not a record total.

- `coverage -i IN -a GENE [-b GENE2] [-o DIR or FILE.contact.txt]`: the
  contact map of GENE (x = arm 1, y = arm 2) or of GENE x GENE2 (GENE on x,
  whichever arm it is), as `x<TAB>y<TAB>count` cells of `--bin-size` nt
  (default 10), weighted by `--measure records|support|reads`, with
  `--homodimer all|only|exclude`; and `contact_map.svg`. With the defaults, a
  `.hyb` gives `coverage.write_contact`'s contact.txt.
- `viewpoint -i IN -a GENE [-b PARTNER] [-d REFERENCE.fasta] [--start N]
  [--end N] [-o DIR or FILE.gplot]`: the coverage of each nucleotide of GENE
  by the arms on it (mean per nucleotide with `--bin-size`), from `--start`
  (default 1) to `--end`, else GENE's length in `-d`, else its last arm end,
  as `position<TAB>value` lines after a `#<name>_<gene>_<end>` line; and
  `viewpoint.svg`.
- `compare --one A.hyb B.hyb --two C.hyb D.hyb -a GENE [-b GENE2] -o DIR`
  (or `-i TABLE`): the desktop's comparison, with its defaults (`-m 2`,
  `-r 100`, `--padj 0.05`, `--similarity-min 1`, DESeq2 alpha 0.01). Each
  sample's map is made as the desktop makes it: `coverage.write_contact` for
  GENE, or with `-b` the GENE x GENE2 cells. It writes `differential.compare`'s
  results.tsv, significant.tsv, interactions.tsv, similarity.tsv and
  summary.json, the maps it made under `contacts/`, `differential_map.svg`
  and `similarity_heatmap.svg`. A TABLE row is `<hyb> <contact.txt or ->
  <condition> [<coverage or gene>]` (TAB- or space-separated, as in
  `data/hyb2_compare_input.table`), or `<hyb or contact.txt> <condition>`.
  Relative paths are also looked up next to the table. Use exactly two
  condition labels (e.g. `Ar`, `NT`): log2FC is log2(first condition encountered
  / second condition). Legacy `condition_one`/`condition_two` aliases
  (`one`/`two`, `1`/`2`, case-insensitive) retain one-vs-two direction regardless
  of row order. Labels appear in the SVGs and summary; `--label-one` and
  `--label-two` override their display text.

  `differential_map.svg` uses the paper's 18 x 17 cm layout: square nucleotide
  axes, red/blue condition labels, and a blue-white-red CIELAB color scale.
  It shows **all cells with finite adjusted p-values**, including nonsignificant
  cells, at their original 10 x 10 nt resolution without display downsampling.
  Color intensity is `-log10(padj)`, capped at 2; red means enriched in the first
  condition, blue in the second, with magnitude labels `2 / 0 / 2` on the legend.
  `--padj` still selects `significant.tsv` and interactions, not the plotted cells;
  DESeq2 independent filtering (`--alpha`) still determines which padj values exist.

  Open this SVG directly in a browser to zoom with the scroll wheel, drag to pan,
  and double-click or press `Home` to reset. With the figure focused, `+` / `-`
  zoom around the center. Its embedded script redraws the visible window from
  the original nucleotide coordinates, so 10-nt cells remain distinct even at
  billion-scale coordinates; axis labels retain the actual nucleotide positions.
  No external script or network connection is needed. Image embeddings and
  viewers with JavaScript disabled keep the original static figure, without
  interactive zoom. The browser regression runs both high-coordinate fixtures
  in Chromium, Firefox and WebKit: `python scripts/verify/verify-compare-svg.py`
  (requires Playwright and all three browsers; installation commands are in
  that script). Missing browser dependencies fail the check rather than skip it.

  A numeric fourth column supplies focal-RNA read coverage for normalization,
  **for every sample**. Values must be finite and positive. Size factors are
  coverage divided by the geometric mean across all samples; the contact
  counts remain integers, without pre-dividing or rounding them. Without a
  coverage column, HYB inputs are normalized as the desktop normalizes them:
  by each sample's valid HYB records with either arm on its gene
  (`hyb-target-rna`). If any input is contact-only, the whole test falls back
  to median-of-ratios with a warning. `summary.json` records the normalization
  method, the library sizes and the resulting size factors.

  Text fourth columns still select the gene of each row's map (`-a` overrides
  it). Use a header `hyb contact condition gene` for numeric gene IDs, or
  `hyb contact condition coverage` to declare coverage explicitly. A supplied
  HYB always rebuilds the map and requires a gene, even when contact.txt
  exists; with a coverage table, pass `-a GENE`. To use a contact file directly,
  omit the HYB path: `- contact.txt condition [coverage]` or
  `contact.txt condition` (no gene is required).

  For the NORAD four-column `ArvsNT_reads.input.table`, matching the upstream
  DESeq2 filtering alpha requires `--alpha 0.05` (the local default stays 0.01):

  ```bash
  PYTHONPATH=pipeline python3 -m hyb2analysis compare -i ArvsNT_reads.input.table -a ENSG_ENST_NORAD_lincRNA --alpha 0.05 -o ArvsNT
  ```

On the bundled test data:

```bash
PYTHONPATH=pipeline python3 -m hyb2pipe -i data/testData.sam -d data/Zika_18S.fasta -o out/testData
PYTHONPATH=pipeline python3 -m hyb2analysis coverage -i out/testData.hyb -a Zika_virusRNA -o out/coverage
PYTHONPATH=pipeline python3 -m hyb2analysis viewpoint -i out/testData.hyb -a Zika_virusRNA -d data/Zika_18S.fasta -o out/viewpoint
```

`out/coverage/testData.Zika_virusRNA.contact.txt` and
`out/viewpoint/testData_Zika_virusRNA.gplot` (10,807 positions) have their
SVGs next to them.
