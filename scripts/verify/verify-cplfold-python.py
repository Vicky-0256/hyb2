#!/usr/bin/env python3
"""Verify the vendored CPLfold tests and a real-Numba end-to-end fold."""

from __future__ import annotations

import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


SEQUENCE = "GGCGCGGCACCGUCCGCGGAACAAACGG"
EXPECTED_STRUCTURE = "..(((((..[[[[)))))......]]]]"
EXPECTED_ENERGY_LINE = "Energy: -8.02 kcal/mol"


def run(command: list[str], *, cwd: Path, environment: dict[str, str], timeout: int = 300) -> str:
    completed = subprocess.run(
        command,
        cwd=cwd,
        env=environment,
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=timeout,
    )
    if completed.returncode:
        raise SystemExit(f"Command exited with status {completed.returncode}: {command}\n{completed.stdout}")
    return completed.stdout


def verify_cache_permissions(cache: Path) -> None:
    if os.name != "nt":
        if stat.S_IMODE(cache.stat().st_mode) != 0o700:
            raise SystemExit("The default Numba cache is not mode 0700")
        return

    # Windows stat reports 0777 even for a private directory. Check the ACL
    # by SID (independent of display language) and exercise access as this user.
    check = r"""
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.SecurityIdentifier]
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    # Current user, OWNER RIGHTS, Local System and built-in Administrators.
    $trusted = @($user, 'S-1-3-4', 'S-1-5-18', 'S-1-5-32-544')
    foreach ($path in @($env:CACHE_DIR, $env:CACHE_FILE)) {
        $acl = Get-Acl -LiteralPath $path
        if ($acl.GetOwner($sid).Value -ne $user) { throw "Unexpected cache owner: $path" }
        $grants = @($acl.GetAccessRules($true, $true, $sid) | Where-Object AccessControlType -eq Allow)
        if (!$grants.Count) { throw "No verifiable cache grants: $path" }
        foreach ($grant in $grants) {
            if ($grant.IdentityReference.Value -notin $trusted) {
                throw "Unexpected cache access for $($grant.IdentityReference.Value): $path"
            }
        }
    }
    """
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as file:
        probe = Path(file.name)
        file.write(b"cache")
    try:
        if probe.read_bytes() != b"cache":
            raise SystemExit("Cannot read back the Numba cache probe")
        run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", check],
            cwd=cache,
            environment=dict(os.environ, CACHE_DIR=str(cache), CACHE_FILE=str(probe)),
        )
    finally:
        probe.unlink()


def main() -> None:
    repository = Path(__file__).resolve().parents[2]
    vendor = repository / "third_party" / "cplfold"
    wrapper = repository / "bin" / "cplfold"
    configured = os.environ.get("HYB2_PYTHON")
    candidates = [
        Path(configured).expanduser() if configured else None,
        repository / ".venv-cplfold" / "bin" / "python",
        Path(sys.executable),
    ]
    runner = next((candidate for candidate in candidates if candidate and candidate.is_file()), Path(sys.executable))
    probe = subprocess.run(
        [str(runner), "-B", "-c", "import numpy, numba"],
        cwd=repository, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, check=False,
    )
    if probe.returncode != 0:
        raise SystemExit(
            "CPLfold verification needs a Python environment with NumPy and Numba. "
            "Set HYB2_PYTHON or create .venv-cplfold."
        )

    with tempfile.TemporaryDirectory(prefix="hyb2-cplfold-numba-") as cache:
        environment = os.environ.copy()
        environment["PYTHONDONTWRITEBYTECODE"] = "1"
        environment["NUMBA_DISABLE_JIT"] = "0"
        environment.pop("CPLFOLD_PYTHON_OUTSIDE", None)
        # The native parity process and CLI smoke tests can reuse compiled signatures.
        environment["NUMBA_CACHE_DIR"] = str(Path(cache) / "jit-cache")

        oversized_sequence = "A" * 1001
        oversized_file = Path(cache) / "oversized-input.fasta"
        oversized_file.write_text(">oversized\n" + oversized_sequence + "\n", encoding="utf-8")
        guard_cases = [
            ["--sequence", oversized_sequence],
            [f"--sequence={oversized_sequence}"],
            [f"-s{oversized_sequence}"],
            [f"-s={oversized_sequence}"],
            ["--sequence", "A", "--sequence", oversized_sequence],
            ["--sequence-file", str(oversized_file)],
        ]
        for arguments in guard_cases:
            oversized = subprocess.run(
                [str(runner), str(wrapper), *arguments, "--quiet"],
                cwd=repository,
                env=environment,
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                # As in run(): a heavily loaded machine can take over 30 s
                # just to start Python and import NumPy/Numba.
                timeout=300,
            )
            if (
                oversized.returncode == 0
                or "safety limit is 1000 nt" not in oversized.stdout
            ):
                raise SystemExit(
                    f"The CPLfold length guard was bypassed by arguments: {arguments[:1]}"
                )

        default_cache_environment = environment.copy()
        default_cache_environment.pop("NUMBA_CACHE_DIR", None)
        default_cache_root = Path(cache) / "xdg-cache"
        default_cache_environment["XDG_CACHE_HOME"] = str(default_cache_root)
        run(
            [str(runner), str(wrapper), "--help"],
            cwd=repository,
            environment=default_cache_environment,
        )
        default_cache = default_cache_root / "hyb2" / "cplfold-numba"
        if default_cache_root.exists():
            raise SystemExit("Showing help unexpectedly created a cache")

        no_pseudoknot_environment = default_cache_environment.copy()
        no_pseudoknot_environment["NUMBA_DISABLE_JIT"] = "1"
        no_pseudoknot = subprocess.run(
            [str(runner), str(wrapper), "--sequence", "AAAAA", "--quiet"],
            cwd=repository,
            env=no_pseudoknot_environment,
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            # As in run(): with NUMBA_DISABLE_JIT this pure-Python fold
            # timed out at 30 s once under a load average above 130.
            timeout=300,
        )
        if no_pseudoknot.returncode != 0:
            raise SystemExit(
                "A valid Phase-1-only fold incorrectly returned command failure"
            )
        if not default_cache.is_dir():
            raise SystemExit("The wrapper did not create its user-scoped Numba cache")
        verify_cache_permissions(default_cache)

        sequence_file = Path(cache) / "cplfold-input.fasta"
        sequence_file.write_text(
            ">HYB2_Web_prepared_sequence\n" + SEQUENCE + "\n", encoding="utf-8"
        )

        # Keep the broad logic suite interpreted. The parity test enables
        # nopython compilation in its own child for the inside and outside kernels.
        unit_environment = environment.copy()
        unit_environment["NUMBA_DISABLE_JIT"] = "1"
        unit_output = run(
            [
                str(runner),
                "-m",
                "unittest",
                "discover",
                "-s",
                "tests",
                "-v",
            ],
            cwd=vendor,
            environment=unit_environment,
            timeout=600,
        )
        test_count = re.search(r"^Ran (\d+) tests?", unit_output, re.MULTILINE)
        if test_count is None or int(test_count.group(1)) < 28:
            raise SystemExit("CPLfold did not run at least its 28 baseline regression tests")
        if re.search(r"^OK$", unit_output, re.MULTILINE) is None:
            raise SystemExit("CPLfold unit tests did not report success")
        parity = re.search(r"CPLfold nopython parity passed \([^\r\n)]+\)", unit_output)
        if parity is None:
            raise SystemExit("CPLfold unit tests did not verify the compiled kernels against the pure kernels")

        smoke_output = run(
            [
                str(runner),
                str(wrapper),
                "--sequence-file",
                str(sequence_file),
                "--beam",
                "20",
                "--max-phase1",
                "3",
                "--max-phase2",
                "2",
            ],
            cwd=repository,
            environment=environment,
        )

        bonus_matrix_file = Path(cache) / "cplfold-bonus-matrix.tsv"
        bonus_matrix_file.write_text(
            "# HYB2 CPLfold bonus matrix\n"
            "# sequence_length=28\n"
            "# coordinate_system=prepared-sequence-1-based-inclusive\n"
            "prepared_position_1\tprepared_position_2\tlog1p_gaussian_hyb_bonus\n"
            "3\t20\t0.80000000\n"
            "4\t19\t0.40000000\n",
            encoding="utf-8",
        )
        guided_output = run(
            [
                str(runner),
                str(wrapper),
                "--sequence-file",
                str(sequence_file),
                "--bonus-matrix-file",
                str(bonus_matrix_file),
                "--alpha",
                "0.5",
                "--beam",
                "20",
                "--max-phase1",
                "2",
                "--max-phase2",
                "1",
            ],
            cwd=repository,
            environment=environment,
        )

    if EXPECTED_STRUCTURE not in smoke_output:
        raise SystemExit("CPLfold smoke test did not reproduce the reference structure")
    if EXPECTED_ENERGY_LINE not in smoke_output:
        raise SystemExit("CPLfold smoke test did not reproduce the reference energy")
    if "Using bonus matrix with alpha: 0.5" not in guided_output:
        raise SystemExit("CPLfold CLI did not apply the downloaded bonus matrix")

    print(
        "CPLfold Python verification passed: length guard, secure cache, "
        f"{test_count.group(1)} unit tests, "
        "FASTA and bonus-matrix file input, and real-JIT smoke."
    )
    print(parity.group(0))
    print(f"Reference structure: {EXPECTED_STRUCTURE}")
    print("Reference DP09 energy: -8.0204 kcal/mol (CLI rounded to -8.02).")


if __name__ == "__main__":
    main()
