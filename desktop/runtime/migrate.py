"""Explicit, versioned schema migration layer for HYB2 Desktop artifacts.

Centralizes in-memory upgrades for:
  - ``project.json`` manifests (v1.x -> v2.0)
  - Comparison ``summary.json`` files (legacy ``normalization`` object shape)
  - Folding-energy ``energy_*.json`` files (legacy ``energy_L<N>`` engine default)

Keeping migrations in one auditable module avoids ad-hoc fallback branches
scattered across readers and guarantees read-only projects open cleanly.
"""
from __future__ import annotations

import math
import re
from typing import Any, Dict, Optional

SCHEMA_VERSION = "2.0"
SUPPORTED_MAJOR = 2
_SCHEMA_RE = re.compile(r"^[0-9]+\.[0-9]+$")


def schema_major(manifest: Dict[str, Any]) -> Optional[int]:
    version = manifest.get("schema_version")
    if not isinstance(version, str) or not _SCHEMA_RE.match(version):
        return None
    return int(version.split(".", 1)[0])


def migrate_manifest(manifest: Any) -> Any:
    """Upgrade an older ``project.json`` manifest in place (in memory) to schema 2.0.

    1.x -> 2.0 adds empty ``references`` and ``samples`` arrays; ``inputs``,
    ``runs`` and ``artifacts`` are kept unchanged. 2.0 manifests written before
    ``structures``/``comparisons`` existed get empty arrays. Unknown or newer
    major versions are returned untouched so validation can report them.
    """
    if not isinstance(manifest, dict):
        return manifest
    if schema_major(manifest) == 1:
        manifest.setdefault("references", [])
        manifest.setdefault("samples", [])
        manifest["schema_version"] = SCHEMA_VERSION
    if schema_major(manifest) == 2:
        manifest.setdefault("structures", [])
        manifest.setdefault("comparisons", [])
    return manifest


def migrate_comparison_summary(summary: Any) -> Dict[str, Any]:
    """Normalize a comparison ``summary.json`` payload in memory.

    Upgrades earlier builds that stored ``normalization`` as
    ``{"method": "median_of_ratios", "library_sizes": ...}`` into the flat
    ``normalization`` string + ``library_sizes`` keys expected by the desktop
    and report renderers, and sanitizes non-finite/non-positive ``similarity_floor``.
    """
    if not isinstance(summary, dict):
        return {}
    out = dict(summary)
    normalization = out.get("normalization")
    if isinstance(normalization, dict):
        out["library_sizes"] = normalization.get("library_sizes")
        out["normalization"] = str(normalization.get("method") or "").replace("_", "-")
    if "similarity_floor" in out:
        floor = out["similarity_floor"]
        if isinstance(floor, bool) or not isinstance(floor, (int, float)) or not math.isfinite(floor) or floor <= 0:
            out.pop("similarity_floor", None)
    return out


def migrate_energy_summary(summary: Any, *, inferred_engine: str = "rnacofold") -> Dict[str, Any]:
    """Normalize a folding-energy ``energy_*.json`` payload in memory.

    Legacy ``energy_L<N>.json`` files predated explicit ``parameters.engine``
    provenance and always used ViennaRNA ``rnacofold``.
    """
    if not isinstance(summary, dict):
        return {"parameters": {"engine": inferred_engine}}
    out = dict(summary)
    params = out.get("parameters")
    if not isinstance(params, dict):
        params = {}
    else:
        params = dict(params)
    params.setdefault("engine", inferred_engine)
    out["parameters"] = params
    return out
