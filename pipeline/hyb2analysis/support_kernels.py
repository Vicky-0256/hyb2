"""HYB read-support kernels: how the chimeras of a fold become CPLfold's B_ij.

CPLfold and CPLcofold use DEFAULT_SUPPORT_KERNEL: RNAduplex pairs between
the two arms of each chimera, with no arm-internal pairing. The same raw
counts supply the bonus and a structure's COMRADES-style endpoint score.
The apps offer no other kernel. The others stay for saved results and for
runtime requests that name one. ``comrades`` is the RNAcofold arm model that
the COMRADES comparison method used before it switched to RNAduplex; it is
kept to describe saved results, and a request that names it gets its
``replacedBy`` kernel, ``duplex``.

Each option names its B_ij transform: ``bonus`` is the kind written to
bonus-matrix exports and ``transform`` the rule recorded in results.
``resultLabel`` is the short name shown for the kernel.
"""

DEFAULT_SUPPORT_KERNEL = "duplex"
_SATURATING = ("{} cross-arm pairs, C = observed pair counts; symmetric; "
               "s C / (C + q), s = 3.6 kcal/mol, q = mean C of the n/3 best-supported pairs")
KERNEL_OPTIONS = (
    dict(value="gaussian", resultLabel="Gaussian arm support", bonus="log1p_hyb_bonus",
         transform="IRIS Gaussian arm blocks; symmetric float64 accumulation; threshold 2^-23; log1p"),
    dict(value="block", resultLabel="full arm blocks", bonus="log1p_hyb_bonus",
         transform="Full arm blocks, w per cell of arm one x arm two; symmetric; threshold 1e-6; log1p"),
    dict(value="block-normalized", resultLabel="full arm blocks ÷ √(arm lengths)", bonus="log1p_hyb_bonus",
         transform="Full arm blocks, w / sqrt(len one x len two) per cell; symmetric; threshold 1e-6; log1p"),
    dict(value="duplex", pairModel="RNAduplex", resultLabel="RNAduplex pairs (saturating)",
         bonus="saturating_hyb_bonus", transform=_SATURATING.format("RNAduplex")),
    dict(value="comrades", pairModel="RNAcofold", resultLabel="COMRADES (RNAcofold, saturating)",
         bonus="saturating_hyb_bonus", transform=_SATURATING.format("RNAcofold"), replacedBy="duplex"),
)
SUPPORT_KERNELS = tuple(option["value"] for option in KERNEL_OPTIONS)
# saved results' kernels that a new request folds with another
REPLACED_SUPPORT_KERNELS = {option["value"]: option["replacedBy"] for option in KERNEL_OPTIONS if option.get("replacedBy")}
PAIR_MODELS = {option["value"]: option["pairModel"] for option in KERNEL_OPTIONS if option.get("pairModel")}
SUPPORT_TRANSFORMS = {option["value"]: option["transform"] for option in KERNEL_OPTIONS}

# COMRADES score of a predicted structure: each endpoint of a pair adds the
# pair's raw count C, capped (Lau's bp_score.sh passes -m 1000000 to
# make_VARNA_scores_2.sh). The cap does not affect bonuses or drawing colours.
COMRADES_SCORE = dict(endpointCap=1_000_000, endpointsPerPair=2)


def comrades_pair_score(count):
    return COMRADES_SCORE["endpointsPerPair"] * min(count, COMRADES_SCORE["endpointCap"])
