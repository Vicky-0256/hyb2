"""2M-read regression golden on real data (ZAFR_REP1, first 2,000,000 reads).

Needs the ``zika_files`` directory (``$HYB2_ZIKA_DIR`` or a ``zika_files``
directory next to a parent of this checkout), Bowtie2 and, for the ``-e 1``
run, the ViennaRNA Python package.  Skipped otherwise, or when
``HYB2_SKIP_SLOW=1``.  Takes one to two minutes.
"""
import gzip
import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from hyb2pipe import Options, inputs, run  # noqa: E402

GOLDEN = json.loads((HERE / "golden/zafr_rep1_2m.json").read_text())


def find_zika_files():
    """``$HYB2_ZIKA_DIR``, else a ``zika_files`` directory next to any parent of this checkout."""
    env = os.environ.get("HYB2_ZIKA_DIR")
    if env:
        return Path(env) if Path(env).is_dir() else None
    for parent in HERE.parents:
        candidate = parent / "zika_files"
        if candidate.is_dir():
            return candidate
    return None


def write_subset(source, reads, target):
    """Copy the first ``4 * reads`` lines; returns the sha256 of what was written."""
    digest = hashlib.sha256()
    opener = gzip.open if str(source).endswith(".gz") else open
    target.parent.mkdir(parents=True, exist_ok=True)
    remaining = 4 * reads
    with opener(source, "rb") as src, open(target, "wb") as out:
        for line in src:
            if remaining == 0:
                break
            out.write(line)
            digest.update(line)
            remaining -= 1
    return digest.hexdigest()


try:
    ZIKA = find_zika_files()
except OSError:
    ZIKA = None


def _is_readable_file(path):
    try:
        return path.is_file() and os.access(path, os.R_OK)
    except OSError:
        return False


def _source():
    if ZIKA is None or not _is_readable_file(ZIKA / GOLDEN["reference"]):
        return None
    for name in (GOLDEN["source"], GOLDEN["source_gz"]):
        candidate = ZIKA / name
        if _is_readable_file(candidate):
            return candidate
    return None


def _has_bowtie2():
    return bool(inputs._tool("bowtie2-align-s", "bowtie2") and inputs._tool("bowtie2-build-s", "bowtie2-build"))


def _has_viennarna():
    try:
        import RNA  # noqa: F401
        return True
    except ImportError:
        return False


def _digest(path):
    data = Path(path).read_bytes()
    return {"sha256": hashlib.sha256(data).hexdigest(), "lines": data.count(b"\n")}


def _options(**kw):
    if "keep_sam" not in Options.__dataclass_fields__:
        kw.pop("keep_sam", None)
    return Options(**kw)


@unittest.skipIf(os.environ.get("HYB2_SKIP_SLOW") == "1", "HYB2_SKIP_SLOW=1")
@unittest.skipUnless(_source() is not None, "zika_files/ZAFR_REP1.fastq not found")
@unittest.skipUnless(_has_bowtie2(), "Bowtie2 not installed")
class ZafrRegressionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="hyb2-zafr2m-"))
        cls.reads = cls.tmp / "zafr_2m.fastq"
        try:
            digest = write_subset(_source(), GOLDEN["lines"] // 4, cls.reads)
        except PermissionError as exc:
            shutil.rmtree(cls.tmp, ignore_errors=True)
            raise unittest.SkipTest("cannot read zika_files source: %s" % exc)
        if digest != GOLDEN["subset_sha256"]:
            raise AssertionError("subset digest %s differs from the golden's %s" % (digest, GOLDEN["subset_sha256"]))
        cls.reference = ZIKA / GOLDEN["reference"]

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _check(self, result, run_name):
        expected = GOLDEN["runs"][run_name]
        for key, path in (("hyb", result.hyb), ("homodimers", result.homodimers), ("stats", result.stats)):
            self.assertEqual(_digest(path), expected[key], "%s %s" % (run_name, key))

    def test_fastq_and_sam_paths(self):
        # the golden is legacy hyb2's output: no adapter trimming, Bowtie2 -L 16 --score-min L,18,0
        legacy = dict(adapter=None, seed_length=16, score_min="L,18,0")
        result = run(self.reads, self.reference, self.tmp / "fq/zafr_2m", _options(keep_sam="plain", **legacy))
        self._check(result, "fastq_e0")
        sam = result.sam
        self.assertTrue(sam and Path(sam).is_file())
        if _has_viennarna():
            result = run(sam, self.reference, self.tmp / "sam/zafr_2m", _options(energy=True, energy_engine="rnacofold"))
            self._check(result, "sam_e1")
        else:
            result = run(sam, self.reference, self.tmp / "sam/zafr_2m", _options())
            self._check(result, "fastq_e0")


if __name__ == "__main__":
    unittest.main()
