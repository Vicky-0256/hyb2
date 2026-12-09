#!/usr/bin/env python3
"""Download a pinned, hash-verified Temurin JDK and link from it the Java
runtime VARNA needs, with jlink.

The desktop app draws structures with VARNA (third_party/varna) in this
runtime, which stage-native.py stages as ``java/``: the Structure page's
VARNA view and Open in VARNA (desktop/app/views/varna.go). VARNA is Swing,
so the runtime holds java.desktop and the modules it requires (java.base,
java.datatransfer, java.prefs, java.xml); ``jdeps`` on VARNA.jar lists no
others. Like the rest of the native staging, run it on the target
operating system and CPU: jlink links the JDK's own platform.

Hashes are the SHA-256 digests Adoptium publishes for the 21.0.13.1+2
assets. OpenJDK is GPL-2.0 with the Classpath Exception; jlink copies each
module's notices to ``legal/``.
"""
from __future__ import annotations

import argparse
import hashlib
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

VERSION = "21.0.13.1+2"
BASE = "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/"
RELEASES = {
    "macos-aarch64": ("OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13.1_2.tar.gz", "48067f2b7c958ed104a9d8a5749be7d25220b0a356b4d2d1bcfaab3e16ad0b14"),
    "linux-x86_64": ("OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz", "bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e"),
    "linux-aarch64": ("OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.13.1_2.tar.gz", "8c72816a6b308842d5ed1f13e5826b69c567da4784f7238d7e800efa71fe54b1"),
    "windows-x86_64": ("OpenJDK21U-jdk_x64_windows_hotspot_21.0.13.1_2.zip", "bbebea1469996b276683c9299c227b294f85c847039c82633218186a4ad4fbf2"),
}
# Uncompressed modules: the runtime archive compresses them better than
# jlink does (24.5 MiB against 30.9 MiB packed on Windows x64), and VARNA
# starts faster.
JLINK = ["--add-modules", "java.desktop", "--strip-debug", "--no-man-pages", "--no-header-files"]


def digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def extract(archive: Path, into: Path) -> None:
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as bundle:
            bundle.extractall(into)
    else:
        with tarfile.open(archive) as bundle:
            # refuses absolute paths, links out of the tree and device files
            bundle.extractall(into, filter="data")


def find_jlink(jdk: Path) -> Path:
    # Linux and Windows: <top>/bin; macOS: <top>/Contents/Home/bin
    found = sorted(jdk.glob("*/bin/jlink*")) + sorted(jdk.glob("*/Contents/Home/bin/jlink*"))
    if len(found) != 1:
        raise SystemExit("expected one jlink in the JDK archive, found: %s" % [str(p) for p in found])
    return found[0]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", required=True, choices=sorted(RELEASES))
    parser.add_argument("--output", required=True, type=Path, help="empty or absent directory")
    parser.add_argument("--archive", type=Path, help="use a local copy of the JDK archive (air-gapped builds)")
    args = parser.parse_args()
    name, expected = RELEASES[args.platform]
    output = args.output.absolute()
    if output.exists() and any(output.iterdir()):
        parser.error("output must be empty or absent: %s" % output)
    with tempfile.TemporaryDirectory(prefix="java-") as tmp:
        archive = args.archive or Path(tmp) / name
        if not args.archive:
            urllib.request.urlretrieve(BASE + name, archive)
        actual = digest(archive)
        if actual != expected:
            raise SystemExit("SHA-256 mismatch for %s: %s != %s" % (name, actual, expected))
        jdk = Path(tmp) / "jdk"
        extract(archive, jdk)
        image = Path(tmp) / "image"
        subprocess.run([str(find_jlink(jdk)), *JLINK, "--output", str(image)], check=True)
        # On Linux and macOS jlink links each module's copies of the shared
        # notices to java.base's; the runtime keeps links only in python/,
        # so they become files.
        if output.exists():
            output.rmdir()
        shutil.copytree(image, output, symlinks=False)
        (output / "VERSION").write_text("Temurin %s\n%s sha256=%s\njlink %s\n" % (VERSION, BASE + name, expected, " ".join(JLINK)),
                                        encoding="utf-8")
    print(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
