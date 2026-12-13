"""mfold must return a complete CT for the requested sequence before the desktop runtime publishes it."""
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from hyb2analysis import comrades, mfold


ROOT = Path(__file__).resolve().parents[3]
SEQUENCE = "GGGAAACCC"
HEADER = "9  dG = -3.90   [initially -3.90] s"
PARTNERS = (8, 7, 0, 0, 0, 0, 2, 1, 0)


def ct(partners=PARTNERS, header=HEADER):
    rows = [header]
    for i, (base, partner) in enumerate(zip(SEQUENCE, partners), 1):
        following = i + 1 if i < len(SEQUENCE) else 0
        rows.append(f"{i}\t{base}\t{i - 1}\t{following}\t{partner}\t{i}")
    return "\n".join(rows) + "\n"


def failures():
    yield "process failure with complete CT", 9, ct()
    yield "process failure with header only", 9, HEADER + "\n"
    yield "empty CT", 0, ""
    yield "header only", 0, HEADER + "\n"
    yield "missing final base", 0, "\n".join(ct().splitlines()[:-1]) + "\n"
    yield "wrong sequence length", 0, ct(header=HEADER.replace("9  dG", "8  dG"))
    yield "invalid energy", 0, ct(header="9 dG = -1.5oops s")
    yield "non-finite energy", 0, ct(header="9 dG = 1e999 s")
    yield "missing columns", 0, ct().replace("1\tG\t0\t2\t8\t1", "1\tG\t0\t2\t8")
    for label, column, replacement in (
        ("out-of-order row", 0, "2"), ("different base", 1, "C"),
        ("broken backbone", 2, "7"), ("invalid next base", 3, "3"),
        ("invalid natural index", 5, "0"), ("self pair", 4, "1"),
        ("out-of-range pair", 4, "10"), ("negative pair", 4, "-1"),
        ("non-reciprocal pair", 4, "0"),
    ):
        lines = ct().splitlines()
        row = lines[1].split()
        row[column] = replacement
        lines[1] = "\t".join(row)
        yield label, 0, "\n".join(lines) + "\n"
    yield "crossing pairs", 0, ct((7, 8, 0, 0, 0, 0, 1, 2, 0))


class MfoldOutputTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.tables = self.root / "tables"
        self.tables.mkdir()

    def native(self, data, status, executable=sys.executable, diagnostic="", stderr=""):
        def run(args, *, cwd, **kwargs):
            self.assertTrue((cwd / args[0]).is_file())
            (cwd / "s.ct").write_text(data)
            return subprocess.CompletedProcess(args, status, diagnostic, stderr)

        with mock.patch.object(mfold, "data_dir", return_value=self.tables), mock.patch.object(mfold, "_run", run):
            return mfold.fold(SEQUENCE, {}, executable=executable)

    def test_relative_executable(self):
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.root)
        binary = self.root / "local-mfold"
        binary.touch()
        binary.chmod(0o755)
        with mock.patch.dict(os.environ, {mfold.ENV: "./local-mfold"}):
            for executable in (None, "./local-mfold"):
                with self.subTest(executable=executable):
                    self.assertEqual(self.native(ct(), 0, executable)["energy"], -3.9)

    def test_native(self):
        record = self.native(ct() + ct((0,) * len(SEQUENCE), "9 dG = 0 s"), 0)
        self.assertEqual((record["structure"], record["energy"]), ("((....)).", -3.9))
        for label, code, data in failures():
            with self.subTest(label=label):
                with self.assertRaises(mfold.MfoldError) as error:
                    self.native(data, code)
                if code:
                    self.assertIn("exit status 9", str(error.exception))

    def test_energy_helper_diagnostics(self):
        success = "Free energies re-evaluated using efn2 and added to ct file.\nAll done."
        plotting = "epstopdf: command not found\nconvert: command not found"
        initial = ct(header="9 dG = -7.60 s")
        for failure, reason in (
            ("*** buffer overflow detected ***: terminated\nmfold: line 506: 2237582 Aborted (core dumped) efn2 $i $j",
             "Aborted.*efn2"),
            ("efn2: command not found", "efn2: command not found"),
            (" miscloop missing", "miscloop"),
            ("One of the data files is missing", "data files is missing"),
        ):
            with self.subTest(failure=failure), self.assertRaisesRegex(mfold.MfoldError, reason):
                self.native(initial, 0, diagnostic=success, stderr=failure + "\n" + plotting)
        with self.assertRaisesRegex(mfold.MfoldError, "miscloop"):
            self.native("", 1, diagnostic="miscloop missing\nNo foldings.")
        # Other wrappers can emit plain CT without claiming efn2 ran.
        self.assertEqual(self.native(initial, 0, stderr=plotting)["energy"], -7.6)

    def test_silent_efn2_failure_leaves_initial_ct(self):
        success = "Free energies re-evaluated using efn2 and added to ct file.\nAll done."
        initial = ct(header="9 dG = -7.60 s")
        with self.assertRaisesRegex(mfold.MfoldError, "efn2"):
            self.native(initial + ct(), 0, diagnostic=success)
        # Re-evaluation may legitimately leave the energy unchanged.
        self.assertEqual(self.native(ct(), 0, diagnostic=success)["energy"], -3.9)

    def test_plotting_failure_in_efn2_directory(self):
        record = self.native(ct(header="9 dG = -7.90 [initially -7.60] s"), 0,
                             diagnostic="Free energies re-evaluated using efn2 and added to ct file.",
                             stderr="/opt/efn2/bin/mfold: line 569: convert: command not found")
        self.assertEqual(record["energy"], -7.9)

    @unittest.skipIf(os.name == "nt", "POSIX process groups")
    def test_timeout_ends_the_programs_mfold_started(self):
        # mfold is a shell script: its folding programs are its children
        pid_file = self.root / "child.pid"
        script = self.root / "mfold"
        script.write_text(f"#!/bin/sh\nsleep 300 &\necho $! > '{pid_file}'\nwait\n")
        script.chmod(0o755)

        def child_alive(pid):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return False
            # an exited child of this process (never here) would be a zombie
            return subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()[:1] not in ("", "Z")

        with mock.patch.object(mfold, "data_dir", return_value=self.tables), mock.patch.object(mfold, "TIMEOUT_S", 2):
            with self.assertRaisesRegex(mfold.MfoldError, "did not finish"):
                mfold.fold(SEQUENCE, {}, executable=str(script))
        pid = int(pid_file.read_text())
        self.addCleanup(lambda: child_alive(pid) and os.kill(pid, 9))
        deadline = time.monotonic() + 10
        while child_alive(pid) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertFalse(child_alive(pid), "mfold's child outlived the timeout")

    @unittest.skipIf(os.name == "nt", "POSIX process groups")
    def test_cancel_ends_the_programs_mfold_started(self):
        # the app cancels a task by SIGKILLing the sidecar's process group
        pid_file = self.root / "child.pid"
        script = self.root / "mfold"
        script.write_text(f"#!/bin/sh\nsleep 300 &\necho $! > '{pid_file}.tmp'\nmv '{pid_file}.tmp' '{pid_file}'\nwait\n")
        script.chmod(0o755)
        sidecar = ("import sys\nfrom pathlib import Path\nfrom unittest import mock\n"
                   "sys.path[:0] = ['pipeline', 'third_party/cplfold']\nfrom hyb2analysis import mfold\n"
                   "with mock.patch.object(mfold, 'data_dir', return_value=Path(sys.argv[1])):\n"
                   "    mfold.fold('GGGAAACCC', {}, executable=sys.argv[2])\n")
        helper = subprocess.Popen([sys.executable, "-B", "-c", sidecar, str(self.tables), str(script)], cwd=ROOT,
                                  start_new_session=True, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(helper.wait)
        self.addCleanup(lambda: helper.poll() is None and os.killpg(helper.pid, 9))
        deadline = time.monotonic() + 30
        while not pid_file.exists() and helper.poll() is None and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertTrue(pid_file.exists(), "the fake mfold did not start its child")
        pid = int(pid_file.read_text())

        def child_alive():
            ps = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
            return ps.stdout.strip()[:1] not in ("", "Z")

        self.addCleanup(lambda: child_alive() and os.kill(pid, 9))
        os.killpg(helper.pid, 9)
        deadline = time.monotonic() + 10
        while child_alive() and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertFalse(child_alive(), "mfold's child outlived the cancel")

    def test_fit_propagates_tool_errors_and_can_reject_an_infeasible_stem(self):
        stem = {"id": "F1", "rank": 1, "pairs": [(1, 8)]}
        params = {"fold_program": "mfold", "min_loop": 3}

        def fit(data, code, diagnostic=""):
            def folder(sequence, parameters, pairs):
                return self.native(data, code, diagnostic=diagnostic) if pairs else self.native(ct(), 0)
            return comrades._fit(SEQUENCE, [stem], params, folder)

        for data, code in [(HEADER + "\n", 0), (ct(), 9)]:
            with self.subTest(code=code), self.assertRaises(mfold.MfoldError):
                fit(data, code)
        record, accepted, rejected = fit("", 1, "Save file is empty. No foldings.\nJob Aborted")
        self.assertEqual((record["energy"], accepted, rejected[0]["reason"]), (-3.9, [], "mfold-incompatible"))
