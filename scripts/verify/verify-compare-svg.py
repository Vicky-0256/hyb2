#!/usr/bin/env python3
"""Exercise exported compare SVGs in Chromium, Firefox and WebKit.

Requires the pipeline dependencies, plus:
    python -m pip install playwright
    python -m playwright install --with-deps chromium firefox webkit
Run from the repository root:
    python scripts/verify/verify-compare-svg.py [--out /path/to/evidence]
Each high-coordinate CLI export is shared across all three browsers; screenshots
are grouped by coordinates and browser under --out.
Missing browser dependencies fail explicitly; this check does not skip them.
"""
from __future__ import annotations

import argparse
import base64
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

import numpy as np
from playwright.sync_api import Error as PlaywrightError, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
NS = {"s": "http://www.w3.org/2000/svg"}


def fixture(directory, ox, oy):
    # Checkerboard enrichments catch a lost/merged row or column, not just a
    # blank image. Distant origin cells prevent whole-data translation fixes.
    cells = sorted({(ox + 10 * c, oy + 10 * r) for c in range(60) for r in range(20)}
                   | {(0, 0), (0, 10), (10, 0), (10, 10)})
    rng = np.random.default_rng(71)
    up = np.array([(x // 10 + y // 10) % 2 == 0 for x, y in cells])
    base = 20 + np.arange(len(cells)) % 11
    rows = []
    for j in range(4):
        mean = base * np.where(up == (j < 2), 100, 1)
        counts = rng.negative_binomial(8, 8 / (8 + mean))
        contact = directory / f"sample{j}.contact.txt"
        contact.write_text("".join(f"{x}\t{y}\t{n}\n" for (x, y), n in zip(cells, counts)), encoding="utf-8")
        rows.append(f"-\t{contact.name}\t{'one' if j < 2 else 'two'}\t1\n")
    table = directory / "samples.table"
    table.write_text("".join(rows), encoding="utf-8")
    env = dict(os.environ, PYTHONPATH=str(ROOT / "pipeline"))
    env.setdefault("NUMBA_NUM_THREADS", "2")
    run = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "compare", "-i", str(table),
                          "-o", str(directory / "result")], cwd=ROOT, env=env, capture_output=True, text=True)
    assert run.returncode == 0, run.stdout + run.stderr
    return directory / "result" / "differential_map.svg", max(max(p) for p in cells) + 10


def settled(page):
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")


def focus(page, limit, x, y, span):
    box = [40 + x / limit * 596, 642 - (y + span) / limit * 596, span / limit * 596, span / limit * 596]
    page.locator("svg").evaluate("(svg, box) => svg.setAttribute('viewBox', box.join(' '))", box)
    settled(page)


def check_pixels(page, path, samples):
    image = page.locator("svg").screenshot(path=str(path))
    actual = page.evaluate("""async ({image, samples}) => {
      const img = new Image(); img.src = 'data:image/png;base64,' + image; await img.decode();
      const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
      canvas.width = img.width; canvas.height = img.height;
      const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
      return samples.map(([x, y]) => [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data].slice(0, 3));
    }""", {"image": base64.b64encode(image).decode(), "samples": samples})
    matches = sum(rgb == sample[2] for rgb, sample in zip(actual, samples))
    print(f"  {path.name}: {matches}/{len(samples)} pixel samples match", flush=True)
    assert matches == len(samples), f"Incorrect painted cells in {path}: {matches}/{len(samples)}"


def verify(page, directory, ox, oy, path, limit):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(path.as_uri())

    # A horizontal-only wheel must scroll an oversized standalone SVG, not be
    # swallowed by the vertical-wheel zoom handler. Test both directions.
    page.set_viewport_size({"width": 400, "height": 400})
    settled(page)
    page.mouse.move(200, 200)
    for delta, expected_scroll in ((160, 160), (-80, 80)):
        page.mouse.wheel(delta, 0)
        page.wait_for_function("expected => window.scrollX === expected", arg=expected_scroll, timeout=2000)
    page.set_viewport_size({"width": 900, "height": 800})
    page.locator("svg").evaluate("svg => { svg.setAttribute('width', '720'); svg.setAttribute('height', '680'); }")
    focus(page, limit, ox + 95, oy + 15, 100)
    samples = []
    for c in range(10, 20):
        for r in range(2, 12):
            color = [255, 0, 0] if (c + r) % 2 == 0 else [0, 0, 255]
            for dx, dy in ((0, 0), (-4, -4), (4, 4)):
                samples.append([40 + (10 * c + dx - 95) / 100 * 596,
                                642 - (10 * r + dy - 15) / 100 * 596, color])
    check_pixels(page, directory / "zoom.png", samples)
    # An absolute viewBox is idempotent; it must not magnify the current view.
    focus(page, limit, ox + 95, oy + 15, 100)
    check_pixels(page, directory / "repeated-viewbox.png", samples)
    assert not errors, errors
    assert str(ox + 100) in page.locator("text.tick").all_text_contents()
    probe = page.locator(f'rect[data-x="{ox + 150}"][data-y="{oy + 70}"]')
    # Firefox rounds screen bounds outwards by ~0.033 CSS px even for a constant
    # SVG rect. Allow 0.05 px here; the painted-cell checks stay exact.
    box = probe.bounding_box()
    assert math.isclose(box["width"], 59.6, abs_tol=0.05), box
    assert math.isclose(box["height"], 59.6, abs_tol=0.05), box

    # Different absolute requests translate by the requested nt displacement,
    # without further scaling. Asymmetric offsets expose axis/sign mistakes.
    focus(page, limit, ox + 115, oy + 25, 100)
    moved = probe.bounding_box()
    assert moved is not None, "The contact disappeared after an absolute pan"
    assert math.isclose(moved["x"] - box["x"], -119.2, abs_tol=0.05), (box, moved)
    assert math.isclose(moved["y"] - box["y"], 59.6, abs_tol=0.05), (box, moved)
    assert math.isclose(moved["width"], 59.6, abs_tol=0.05), moved
    focus(page, limit, ox + 95, oy + 15, 100)

    # Exercise actual input events, not a test-only zoom API.
    page.mouse.move(338, 344)
    page.mouse.wheel(0, -100)
    page.wait_for_function("node => node.getBoundingClientRect().width > 60", arg=probe.element_handle())
    before = probe.bounding_box()
    page.mouse.down()
    page.mouse.move(398, 374, steps=4)
    page.mouse.up()
    settled(page)
    after = probe.bounding_box()
    assert math.isclose(after["x"] - before["x"], 60, abs_tol=0.05), (before, after)
    assert math.isclose(after["y"] - before["y"], 30, abs_tol=0.05), (before, after)
    # The absolute request must also work after built-in wheel/pan input, even
    # when it matches the last requested viewBox (a cached-value fix is wrong).
    focus(page, limit, ox + 95, oy + 15, 100)
    check_pixels(page, directory / "absolute-after-input.png", samples)
    page.mouse.dblclick(338, 344)
    settled(page)
    expected = {"x": 40 + (ox + 145) / limit * 596, "y": 642 - (oy + 75) / limit * 596,
                "width": 10 / limit * 596, "height": 10 / limit * 596}
    for name, value in expected.items():
        assert math.isclose(float(probe.get_attribute(name)), value, abs_tol=1e-9), name

    # Low coordinates in the same wide-domain map still clip at the axes.
    focus(page, limit, 0, 0, 100)
    low = [[40 + x / 100 * 596, 642 - y / 100 * 596, color]
           for x, y, color in ((2, 2, [255, 0, 0]), (10, 2, [0, 0, 255]),
                               (2, 10, [0, 0, 255]), (10, 10, [255, 0, 0]))]
    low.extend([[37, 630, [255, 255, 255]], [52, 647, [255, 255, 255]]])
    check_pixels(page, directory / "origin.png", low)
    page.locator("svg").evaluate("svg => svg.setAttribute('viewBox', '0 0 720 680')")
    settled(page)
    for name, value in expected.items():
        assert math.isclose(float(probe.get_attribute(name)), value, abs_tol=1e-9), name

    # Keyboard reset/zoom during a held drag must survive the next move. Check
    # the requested scale first, so ignoring the keyboard cannot pass this test.
    for key, span in (("Home", limit), ("0", limit), ("=", 80), ("-", 125)):
        focus(page, limit, ox + 95, oy + 15, 100)
        page.mouse.move(338, 344)
        page.mouse.down()
        page.mouse.move(358, 354)
        page.keyboard.press(key)
        settled(page)
        after_key = {name: float(probe.get_attribute(name)) for name in expected}
        assert math.isclose(after_key["width"], 10 / span * 596, abs_tol=1e-9), (key, after_key)
        page.mouse.move(360, 356)
        settled(page)
        for name, value in after_key.items():
            assert math.isclose(float(probe.get_attribute(name)), value, abs_tol=1e-9), (key, name)
        page.mouse.up()

    page.reload()
    page.locator("svg").evaluate("svg => { svg.setAttribute('width', '720'); svg.setAttribute('height', '680'); }")
    focus(page, limit, ox + 95, oy + 15, 100)
    check_pixels(page, directory / "reload.png", samples)
    assert not errors, errors

    # All cells remain in the file and DOM; zooming only changes the view.
    assert len(ET.parse(path).findall(".//s:g/s:rect", NS)) == 1204
    assert page.locator("g[clip-path] > rect").count() == 1204
    print(f"PASS: {ox}, {oy}: painted 10-nt cells, horizontal scroll, absolute viewBox, "
          "wheel, pan, reset during drag, clipping, reload", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, help="Keep inputs, CLI results and screenshots here")
    args = parser.parse_args()
    failures = []
    with tempfile.TemporaryDirectory() as temporary, sync_playwright() as p:
        out = (args.out or Path(temporary)).resolve()
        for ox, oy in ((200_000_000, 80_000_000), (2_147_477_640, 2_000_000_000)):
            directory = out / str(ox)
            directory.mkdir(parents=True, exist_ok=True)
            path, limit = fixture(directory, ox, oy)
            for browser_type in (p.chromium, p.firefox, p.webkit):
                evidence = directory / browser_type.name
                evidence.mkdir(parents=True, exist_ok=True)
                print(f"RUN: {browser_type.name}: {ox}, {oy}", flush=True)
                try:
                    with browser_type.launch() as browser:
                        page = browser.new_page(viewport={"width": 900, "height": 800}, device_scale_factor=1)
                        verify(page, evidence, ox, oy, path, limit)
                except (AssertionError, PlaywrightError) as error:
                    failures.append(f"{browser_type.name}: {ox}, {oy}: {error}")
    if failures:
        raise AssertionError("\n".join(failures))


if __name__ == "__main__":
    main()
