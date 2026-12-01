# Browser CPLfold bridge

`cplfold_web.py` adapts the vendored pure-Python CPLfold source to a small JSON
API used by `cplfold.worker.mjs`. Bridge version 6 also accepts two RNA strands
as `sequence` plus `sequenceTwo`, an `A&B` string, or compact `sequence` plus
integer `cutpoint`. Two-strand results identify `engine: "CPLcofold"`, retain
compact sequence/pair coordinates, and include `displaySequence`,
`dotBracketWithBreak`, `cutpoint`, and `strandLengths`. Cofold read support is
clipped to the strand containing each arm; the matrix export follows the same
rule. Energy metadata is retained, including experimental pseudoknot scoring.

It also builds CPLfold's bonus matrix directly from the prepared HYB arms,
with the read-support kernel of `hyb2analysis.support_kernels`: the RNAduplex
pairs between read arms (`duplex`), without arm-internal pairing, unless a
request names another, such as the original IRIS-style Gaussian. A request
that names `comrades`, once RNAcofold pairs, folds with `duplex`. The
`bonus_matrix_json` operation exports that same matrix as sparse
upper-triangle entries for local `bin/cplfold` handoff without running a
browser fold.

The browser runtime is intentionally conservative:

- Pyodide 0.29.4, Python 3.13.2 and NumPy 2.2.5 are pinned by
  `scripts/build/build-cplfold-web.sh`.
- Pyodide does not provide Numba. The bridge replaces `numba.njit` with an
  identity decorator, so the same Python algorithm runs without JIT.
- The UI keeps a 75-nt baseline, measures a representative local run for
  longer requests, and derives a conservative session recommendation. The
  bridge and worker enforce a 500-nt hard safety ceiling; longer production
  workloads should use the local `bin/cplfold` command.
- Build output is generated into `web/vendor/pyodide-cplfold/` and is not
  committed. The Python source bundle has a content-addressed filename and is
  checked against its SHA-256 manifest in the worker before import. Increment
  `BRIDGE_VERSION` in the bridge, worker and build manifest whenever that
  packaged interface changes. GitHub Actions publishes the same-origin assets.
- The bridge imports the public `cplfold` API (`cplfold.fold`, `cplfold.bonus`,
  `cplfold.sequence`) and the Hyb2 settings `hyb2analysis.engine_parameters`
  and `hyb2analysis.support_kernels`. The browser archive has one import root
  holding `cplfold/` (from `third_party/cplfold/cplfold/`, with its
  `_internal/energy_params/` data), `cplfold_web.py`, and `hyb2analysis/` with
  only `__init__.py`, `engine_parameters.py`, `iris_parameters.py` and
  `support_kernels.py` from `pipeline/hyb2analysis/`
  (`scripts/build/bundle_sources.py`).
- Put shared runtime resources inside the `cplfold` package or under
  `web/cplfold/` and track them in Git. Both builds include package files,
  including nested `data/` directories. Top-level example datasets are excluded.

CPLfold's own code is GPL-3.0-or-later (`third_party/cplfold/LICENSE`); the
LinearFold terms of its parser and the remaining licensing question are
documented in `third_party/cplfold/THIRD_PARTY_NOTICES.md`.
