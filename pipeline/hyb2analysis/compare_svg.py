"""Standalone SVG figure rendering and CIELAB colour helpers for ``hyb2analysis``.

Extracted from :mod:`hyb2analysis.compare_cli` so colour scales (matching
``spec/similarity_scale.json``, Web Lite, and Desktop) and SVG generation can
be tested and reused independently of CLI argument parsing.
"""
from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple
from xml.sax.saxutils import escape

try:
    import numpy as np
except ImportError:  # pragma: no cover - allows pure colour helpers without NumPy
    np = None  # type: ignore[assignment]

BIN_SIZE = 10
_SHIFT = 1 << 32
_MAX_SVG_CELLS = 8000
_SVG_GRID_TARGET = 160

# Unified HYB2 similarity heatmap high colour (#00A087, spec/similarity_scale.json).
SIMILARITY_HIGH_COLOR: Tuple[int, int, int] = (0, 160, 135)


def _require_numpy() -> Any:
    if np is None:
        raise ImportError("numpy is required for SVG rendering in hyb2analysis.compare_svg")
    return np


def _nice_ticks(vmin: float, vmax: float, target: int = 5) -> List[float]:
    if vmax <= vmin:
        return [vmin]
    span = vmax - vmin
    raw_step = span / max(1, target)
    mag = 10.0 ** math.floor(math.log10(raw_step))
    norm = raw_step / mag
    if norm <= 1.5:
        step = 1.0 * mag
    elif norm <= 3.0:
        step = 2.0 * mag
    elif norm <= 7.0:
        step = 5.0 * mag
    else:
        step = 10.0 * mag
    start = math.ceil(vmin / step - 1e-9) * step
    ticks: List[float] = []
    cur = start
    while cur <= vmax + step * 1e-9:
        ticks.append(0.0 if abs(cur) < 1e-12 else cur)
        cur += step
    return ticks


def _fmt_tick(val: float) -> str:
    if abs(val - round(val)) < 1e-9:
        return str(int(round(val)))
    return f"{val:.3g}"


def _lerp_color(c0: Tuple[int, int, int], c1: Tuple[int, int, int], t: float) -> str:
    t = max(0.0, min(1.0, t))
    r = int(round(c0[0] + (c1[0] - c0[0]) * t))
    g = int(round(c0[1] + (c1[1] - c0[1]) * t))
    b = int(round(c0[2] + (c1[2] - c0[2]) * t))
    return f"#{r:02x}{g:02x}{b:02x}"


def _srgb_to_lab(rgb: Tuple[int, int, int]) -> Tuple[float, float, float]:
    """Convert 8-bit sRGB to D65 CIELAB (matching Web Lite, Desktop, and ggplot2)."""
    lin = []
    for channel in rgb:
        v = channel / 255.0
        lin.append(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4)
    r, g, b = lin
    x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
    y = (0.2126729 * r + 0.7151522 * g + 0.0721750 * b) / 1.00000
    z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883

    def f(t: float) -> float:
        return math.copysign(abs(t) ** (1.0 / 3.0), t) if t > 216.0 / 24389.0 else (24389.0 / 27.0 * t + 16.0) / 116.0

    fx, fy, fz = f(x), f(y), f(z)
    return 116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)


def _lab_to_srgb(L: float, a: float, b_lab: float) -> Tuple[int, int, int]:
    """Convert D65 CIELAB to clamped 8-bit sRGB."""
    fy = (L + 16.0) / 116.0
    fx = fy + a / 500.0
    fz = fy - b_lab / 200.0

    def finv(t: float) -> float:
        return t ** 3 if t > 6.0 / 29.0 else 3.0 * (6.0 / 29.0) ** 2 * (t - 4.0 / 29.0)

    x = 0.95047 * finv(fx)
    y = 1.00000 * finv(fy)
    z = 1.08883 * finv(fz)
    lin = (
        3.2404542 * x - 1.5371385 * y - 0.4985314 * z,
        -0.9692660 * x + 1.8760108 * y + 0.0415560 * z,
        0.0556434 * x - 0.2040259 * y + 1.0572252 * z,
    )
    out = []
    for c in lin:
        c = max(0.0, min(1.0, c))
        v = 12.92 * c if c <= 0.0031308 else 1.055 * (c ** (1.0 / 2.4)) - 0.055
        out.append(max(0, min(255, int(round(v * 255.0)))))
    return out[0], out[1], out[2]


def _cielab_color(c0: Tuple[int, int, int], c1: Tuple[int, int, int], t: float) -> str:
    t = max(0.0, min(1.0, t))
    l0, a0, b0 = _srgb_to_lab(c0)
    l1, a1, b1 = _srgb_to_lab(c1)
    r, g, b = _lab_to_srgb(l0 + (l1 - l0) * t, a0 + (a1 - a0) * t, b0 + (b1 - b0) * t)
    return f"#{r:02x}{g:02x}{b:02x}"


def _differential_colors(scores: Sequence[float]) -> List[str]:
    """The paper's blue/white/red scale, interpolated in CIELAB as in ggplot2."""
    _require_numpy()
    t = np.clip(np.asarray(scores, dtype=float) / 2.0, -1.0, 1.0)[:, None]
    # sRGB anchors in CIELAB, D65 white point.
    white = np.array([100.0, 0.0, 0.0])
    red = np.array([53.240794, 80.092460, 67.203197])
    blue = np.array([32.297011, 79.187520, -107.860162])
    lab = white + np.abs(t) * (np.where(t >= 0, red, blue) - white)
    fy = (lab[:, 0] + 16.0) / 116.0
    f = np.column_stack((fy + lab[:, 1] / 500.0, fy, fy - lab[:, 2] / 200.0))
    xyz = np.where(f > 6 / 29, f ** 3, 3 * (6 / 29) ** 2 * (f - 4 / 29))
    xyz *= [0.95047, 1.0, 1.08883]
    linear = np.clip(xyz @ np.array([
        [3.2404542, -0.9692660, 0.0556434],
        [-1.5371385, 1.8760108, -0.2040259],
        [-0.4985314, 0.0415560, 1.0572252],
    ]), 0.0, 1.0)
    rgb = np.where(linear <= 0.0031308, 12.92 * linear, 1.055 * linear ** (1 / 2.4) - 0.055)
    return [f"#{r:02x}{g:02x}{b:02x}" for r, g, b in np.rint(255 * rgb).astype(np.uint8)]


def _render_differential_svg(
    out_path: Path,
    *,
    results: Dict[str, List[Any]],
    label_one: str,
    label_two: str,
    description: str,
) -> Path:
    """Paper-style differential map; retain every finite-padj 10-nt cell."""
    _require_numpy()
    lfc = np.asarray(results["log2FoldChange"], dtype=float)
    padj = np.asarray(results["padj"], dtype=float)
    keep = np.isfinite(lfc) & np.isfinite(padj)
    xs = np.asarray(results["x"], dtype=float)[keep]
    ys = np.asarray(results["y"], dtype=float)[keep]
    scores = -np.log10(np.maximum(padj[keep], 1e-300)) * np.where(lfc[keep] > 0, 1.0, -1.0)
    limit = max(float(xs.max()), float(ys.max())) + BIN_SIZE if len(xs) else float(BIN_SIZE)

    width, height = 720, 680  # 18 x 17 cm, as in the paper's plotting script.
    left, top, size = 40, 46, 596
    bar_x, bar_y, bar_w, bar_h = 680, 244, 10, 204
    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="18cm" height="17cm" '
        f'data-view-box="0 0 {width} {height}" data-limit="{limit:.0f}" data-bin-size="{BIN_SIZE}" tabindex="0">\n',
        f'<title>Differential Contact Map ({escape(label_one)} vs {escape(label_two)})</title>\n',
        f'<desc>{escape(description)} All finite adjusted p-values; red is positive log2 fold change, '
        'blue is negative. Color magnitude is -log10(adjusted p), capped at 2. '
        'In a browser, scroll over the panel to zoom, drag to pan, and double-click or press Home to reset. '
        'The + and - keys zoom around the panel center.</desc>\n',
        '<style>text{font-family:Arial,Helvetica,sans-serif;font-size:13.5px;fill:#000}'
        '.one{fill:#f00}.two{fill:#00f}.tick{font-size:12.5px;fill:#4d4d4d}</style>\n',
        f'<rect width="{width}" height="{height}" fill="#fff"/>\n',
        f'<text x="{left}" y="17" class="one">red: enriched in {escape(label_one)}</text>\n',
        f'<text x="{left}" y="37" class="two">blue: enriched in {escape(label_two)}</text>\n',
        '<defs>\n<clipPath id="panel">',
        f'<rect x="{left}" y="{top}" width="{size}" height="{size}"/>',
        '</clipPath>\n<linearGradient id="significance" x1="0" y1="0" x2="0" y2="1">\n',
    ]
    for offset, color in zip(np.linspace(0, 100, 257), _differential_colors(np.linspace(2, -2, 257))):
        parts.append(f'<stop offset="{offset:g}%" stop-color="{color}"/>\n')
    parts.append('</linearGradient>\n</defs>\n<g id="grid">\n')

    for tick in _nice_ticks(0, limit):
        px = left + tick / limit * size
        py = top + size - tick / limit * size
        parts.extend([
            f'<line x1="{px:.4f}" y1="{top}" x2="{px:.4f}" y2="{top + size}" stroke="#ebebeb"/>\n',
            f'<line x1="{left}" y1="{py:.4f}" x2="{left + size}" y2="{py:.4f}" stroke="#ebebeb"/>\n',
            f'<line x1="{px:.4f}" y1="{top + size}" x2="{px:.4f}" y2="{top + size + 4}" stroke="#333"/>\n',
            f'<line x1="{left - 4}" y1="{py:.4f}" x2="{left}" y2="{py:.4f}" stroke="#333"/>\n',
            f'<text x="{px:.4f}" y="{top + size + 18}" text-anchor="middle" class="tick">{_fmt_tick(tick)}</text>\n',
            f'<text transform="translate({left - 8} {py:.4f}) rotate(-90)" text-anchor="middle" '
            f'class="tick">{_fmt_tick(tick)}</text>\n',
        ])
    parts.append('</g>\n')

    # Unlike coverage/similarity previews, do not merge or widen these cells:
    # each color represents one statistical test. geom_tile centers on x/y.
    cell_width = BIN_SIZE / limit * size
    parts.append('<g id="contacts" clip-path="url(#panel)">\n')
    for x, y, color in zip(xs, ys, _differential_colors(scores)):
        px = left + (x - BIN_SIZE / 2) / limit * size
        py = top + size - (y + BIN_SIZE / 2) / limit * size
        parts.append(f'<rect x="{px:.15g}" y="{py:.15g}" width="{cell_width:.15g}" '
                     f'height="{cell_width:.15g}" fill="{color}" data-x="{x:.0f}" data-y="{y:.0f}"/>\n')
    parts.append('</g>\n')
    if not len(xs):
        parts.append(f'<text x="{left + size / 2}" y="{top + size / 2}" text-anchor="middle" '
                     'class="tick">No cells with finite adjusted p-values</text>\n')
    parts.extend([
        f'<rect x="{left}" y="{top}" width="{size}" height="{size}" fill="none" stroke="#333" stroke-width="0.7"/>\n',
        f'<text x="{left + size / 2}" y="{height - 4}" text-anchor="middle">Arm 1 (nt)</text>\n',
        f'<text transform="translate(16 {top + size / 2}) rotate(-90)" text-anchor="middle">Arm 2 (nt)</text>\n',
        f'<rect x="{bar_x}" y="{bar_y}" width="{bar_w}" height="{bar_h}" fill="url(#significance)"/>\n',
        f'<text transform="translate({bar_x + 24} {bar_y + bar_h / 2}) rotate(90)" '
        'text-anchor="middle">-log10 adjusted p</text>\n',
    ])
    for y, label in ((bar_y, "2"), (bar_y + bar_h / 2, "0"), (bar_y + bar_h, "2")):
        parts.extend([
            f'<line x1="{bar_x}" y1="{y}" x2="{bar_x + 4}" y2="{y}" stroke="#000" stroke-width="0.5"/>\n',
            f'<line x1="{bar_x + bar_w - 4}" y1="{y}" x2="{bar_x + bar_w}" y2="{y}" stroke="#000" stroke-width="0.5"/>\n',
            f'<text transform="translate({bar_x - 14} {y}) rotate(90)" text-anchor="middle">{label}</text>\n',
        ])
    # Browser SVG geometry is single precision. Reproject from integer nt
    # coordinates when zooming, instead of magnifying tiny absolute rectangles.
    # Inline code keeps the export standalone and needs no package assets/CDN.
    parts.append(r'''<script><![CDATA[
(() => {
  const svg = document.currentScript.ownerSVGElement;
  const cells = [...svg.querySelectorAll('#contacts rect')].map(node => ({
    node, x: Number(node.dataset.x), y: Number(node.dataset.y), shown: true,
  }));
  if (!cells.length) return;
  const panel = svg.querySelector('#panel rect');
  const left = Number(panel.getAttribute('x'));
  const top = Number(panel.getAttribute('y'));
  const size = Number(panel.getAttribute('width'));
  const limit = Number(svg.dataset.limit);
  const bin = Number(svg.dataset.binSize);
  const home = svg.dataset.viewBox;
  const grid = svg.querySelector('#grid');
  let view = { x: 0, y: 0, span: limit };
  let pending = false;
  let drag = null;

  function ticks(start, end) {
    const raw = (end - start) / 5;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const norm = raw / mag;
    const step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * mag;
    const values = [];
    for (let t = Math.ceil(start / step - 1e-9) * step; t <= end + step * 1e-9; t += step) values.push(t);
    return values;
  }

  function render() {
    pending = false;
    const half = bin / 2;
    const width = bin / view.span * size;
    for (const cell of cells) {
      const visible = cell.x + half > view.x && cell.x - half < view.x + view.span
        && cell.y + half > view.y && cell.y - half < view.y + view.span;
      if (visible !== cell.shown) {
        cell.node.style.display = visible ? '' : 'none';
        cell.shown = visible;
      }
      if (!visible) continue;
      cell.node.setAttribute('x', left + (cell.x - view.x - half) / view.span * size);
      cell.node.setAttribute('y', top + size - (cell.y - view.y + half) / view.span * size);
      cell.node.setAttribute('width', width);
      cell.node.setAttribute('height', width);
    }
    grid.innerHTML = ticks(view.x, view.x + view.span).map(t => {
      const x = left + (t - view.x) / view.span * size;
      return `<line x1="${x}" y1="${top}" x2="${x}" y2="${top + size}" stroke="#ebebeb"/>
        <line x1="${x}" y1="${top + size}" x2="${x}" y2="${top + size + 4}" stroke="#333"/>
        <text x="${x}" y="${top + size + 18}" text-anchor="middle" class="tick">${t}</text>`;
    }).join('') + ticks(view.y, view.y + view.span).map(t => {
      const y = top + size - (t - view.y) / view.span * size;
      return `<line x1="${left}" y1="${y}" x2="${left + size}" y2="${y}" stroke="#ebebeb"/>
        <line x1="${left - 4}" y1="${y}" x2="${left}" y2="${y}" stroke="#333"/>
        <text transform="translate(${left - 8} ${y}) rotate(-90)" text-anchor="middle" class="tick">${t}</text>`;
    }).join('');
  }

  function setView(x, y, span) {
    span = Math.max(bin, Math.min(limit, span));
    view = { x: Math.max(0, Math.min(limit - span, x)), y: Math.max(0, Math.min(limit - span, y)), span };
    if (!pending) {
      pending = true;
      requestAnimationFrame(render);
    }
  }

  function point(event) {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());
  }

  function inside(p) {
    return p.x >= left && p.x <= left + size && p.y >= top && p.y <= top + size;
  }

  function zoom(p, factor) {
    const span = Math.max(bin, Math.min(limit, view.span * factor));
    setView(view.x + (p.x - left) / size * (view.span - span),
      view.y + (top + size - p.y) / size * (view.span - span), span);
  }

  svg.addEventListener('wheel', event => {
    const p = point(event);
    if (event.ctrlKey || drag || event.deltaY === 0 || !inside(p)) return;
    event.preventDefault();
    const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? svg.clientHeight : 1);
    zoom(p, Math.exp(pixels * 0.002));
  }, { passive: false });
  svg.addEventListener('pointerdown', event => {
    const p = point(event);
    if (event.button !== 0 || drag || !inside(p)) return;
    event.preventDefault();
    svg.focus({ preventScroll: true });
    drag = { id: event.pointerId, point: p, view };
    svg.setPointerCapture(event.pointerId);
    svg.style.cursor = 'grabbing';
  });
  svg.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const p = point(event);
    setView(drag.view.x - (p.x - drag.point.x) / size * drag.view.span,
      drag.view.y + (p.y - drag.point.y) / size * drag.view.span, drag.view.span);
  });
  function stopPan(event) {
    if (drag && (!event || event.pointerId === drag.id)) {
      const id = drag.id;
      drag = null;
      svg.style.cursor = '';
      if (svg.hasPointerCapture(id)) svg.releasePointerCapture(id);
    }
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) svg.addEventListener(name, stopPan);
  svg.addEventListener('dblclick', event => {
    if (inside(point(event))) {
      stopPan();
      setView(0, 0, limit);
    }
  });
  svg.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!['Home', '0', '+', '=', '-'].includes(event.key)) return;
    stopPan();
    if (event.key === 'Home' || event.key === '0') setView(0, 0, limit);
    else zoom({ x: left + size / 2, y: top + size / 2 }, event.key === '-' ? 1.25 : 0.8);
    event.preventDefault();
  });

  // Also rebase viewBox zooms requested by an embedding SVG viewer. Keep the
  // actual browser viewport small: a tiny viewBox near x=600 loses precision.
  function readViewBox() {
    const value = svg.getAttribute('viewBox');
    if (value === home) {
      stopPan();
      setView(0, 0, limit);
      return;
    }
    const box = (value || '').trim().split(/[\s,]+/).map(Number);
    if (box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0) {
      stopPan();
      // Absolute requests use the original export, not the current window.
      const span = Math.max(box[2], box[3]) / size * limit;
      const x = (box[0] + box[2] / 2 - left) / size * limit;
      const y = (top + size - box[1] - box[3] / 2) / size * limit;
      setView(x - span / 2, y - span / 2, span);
    }
    svg.setAttribute('viewBox', home);
    // Ignore only our own normalization, not a later external reset to home.
    observer.takeRecords();
  }
  const observer = new MutationObserver(readViewBox);
  observer.observe(svg, { attributes: true, attributeFilter: ['viewBox'] });
  if (svg.getAttribute('viewBox') !== home) readViewBox();
})();
]]></script>
</svg>
''')
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("".join(parts), encoding="utf-8")
    return out_path


def _downsample_heatmap(
    xs: Any,
    ys: Any,
    vals: Any,
    bin_size: int,
    max_x: float,
    max_y: float,
    *,
    diverging: bool,
) -> Tuple[Any, Any, Any, float, float]:
    _require_numpy()
    if len(xs) <= _MAX_SVG_CELLS:
        return xs.astype(np.float64), ys.astype(np.float64), vals.astype(np.float64), float(bin_size), float(bin_size)
    cell_x = max(float(bin_size), max_x / _SVG_GRID_TARGET)
    cell_y = max(float(bin_size), max_y / _SVG_GRID_TARGET)
    gx = (xs // cell_x).astype(np.int64)
    gy = (ys // cell_y).astype(np.int64)
    keys = gx * _SHIFT + gy
    order = np.argsort(keys, kind="stable")
    sk = keys[order]
    sv = vals[order]
    breaks = np.flatnonzero(np.concatenate(([True], sk[1:] != sk[:-1])))
    uk = sk[breaks]
    if diverging:
        # keep the extreme signed score within each display bucket
        out_v = np.empty(len(uk), dtype=np.float64)
        ends = np.append(breaks[1:], len(sv))
        for idx, (lo, hi) in enumerate(zip(breaks, ends)):
            chunk = sv[lo:hi]
            out_v[idx] = float(chunk[int(np.argmax(np.abs(chunk)))])
    else:
        out_v = np.maximum.reduceat(sv.astype(np.float64), breaks)
    ux = (uk // _SHIFT).astype(np.float64) * cell_x
    uy = (uk % _SHIFT).astype(np.float64) * cell_y
    return ux, uy, out_v, cell_x, cell_y


def _render_heatmap_svg(
    out_path: Path,
    *,
    title: str,
    subtitle: str,
    xlabel: str,
    ylabel: str,
    legend_title: str,
    xs: Sequence[int],
    ys: Sequence[int],
    values: Sequence[float],
    bin_size: int = BIN_SIZE,
    max_x: Optional[float] = None,
    max_y: Optional[float] = None,
    diverging: bool = False,
    vmin: float = 0.0,
    vmax: float = 1.0,
    high_color: Tuple[int, int, int] = (17, 24, 39),
    low_color: Tuple[int, int, int] = (37, 99, 235),
    cielab: bool = False,
    empty_message: str = "No contacts to display",
) -> Path:
    width, height = 740, 650
    left, top, size = 84, 72, 490
    bar_x, bar_y, bar_w, bar_h = left + size + 28, top + 60, 18, 280

    _require_numpy()
    x_arr = np.asarray(xs, dtype=np.float64)
    y_arr = np.asarray(ys, dtype=np.float64)
    v_arr = np.asarray(values, dtype=np.float64)

    dom_x = float(max_x) if max_x and max_x > 0 else (float(x_arr.max()) + bin_size if len(x_arr) else 100.0)
    dom_y = float(max_y) if max_y and max_y > 0 else (float(y_arr.max()) + bin_size if len(y_arr) else 100.0)
    if max_x is None and max_y is None:
        dom_x = dom_y = max(dom_x, dom_y)

    parts: List[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">\n',
        "<style>",
        "text{font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;fill:#111827}",
        ".title{font-size:15px;font-weight:700}",
        ".sub{font-size:12px;fill:#4b5563}",
        ".axis{font-size:12px;font-weight:600}",
        ".tick{font-size:10px;fill:#374151}",
        "</style>\n",
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>\n',
        f'<text x="{left}" y="30" class="title">{escape(title)}</text>\n',
        f'<text x="{left}" y="49" class="sub">{escape(subtitle)}</text>\n',
        f'<rect x="{left}" y="{top}" width="{size}" height="{size}" fill="#ffffff" stroke="#d1d5db" stroke-width="1"/>\n',
    ]

    # Gridlines & ticks
    for tick in _nice_ticks(0.0, dom_x, 5):
        px = left + (tick / dom_x) * size
        parts.append(f'<line x1="{px:.1f}" y1="{top}" x2="{px:.1f}" y2="{top + size}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{px:.1f}" y1="{top + size}" x2="{px:.1f}" y2="{top + size + 5}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{px:.1f}" y="{top + size + 18}" text-anchor="middle" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    for tick in _nice_ticks(0.0, dom_y, 5):
        py = top + size - (tick / dom_y) * size
        parts.append(f'<line x1="{left}" y1="{py:.1f}" x2="{left + size}" y2="{py:.1f}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{left - 5}" y1="{py:.1f}" x2="{left}" y2="{py:.1f}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{left - 9}" y="{py + 3:.1f}" text-anchor="end" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    if len(x_arr):
        dx, dy, dv, cw, ch = _downsample_heatmap(x_arr, y_arr, v_arr, bin_size, dom_x, dom_y, diverging=diverging)
        rw = max(1.2, (cw / dom_x) * size)
        rh = max(1.2, (ch / dom_y) * size)
        white = (255, 255, 255)
        parts.append('<g shape-rendering="crispEdges">\n')
        if diverging:
            bound = max(abs(vmin), abs(vmax), 1e-9)
            for xv, yv, vv in zip(dx.tolist(), dy.tolist(), dv.tolist()):
                if vv >= 0:
                    col = _lerp_color(white, high_color, min(1.0, vv / bound))
                else:
                    col = _lerp_color(white, low_color, min(1.0, -vv / bound))
                px = left + (xv / dom_x) * size
                py = top + size - ((yv + ch) / dom_y) * size
                parts.append(f'<rect x="{px:.1f}" y="{py:.1f}" width="{rw:.1f}" height="{rh:.1f}" fill="{col}"/>\n')
        elif cielab:
            top_v = max(1.0, vmax) if vmax > 0 else (max(1.0, float(dv.max())) if len(dv) else 1.0)
            floor_v = min(top_v, vmin)
            order = np.argsort(dv, kind="stable")
            for idx in order.tolist():
                xv, yv, vv = float(dx[idx]), float(dy[idx]), float(dv[idx])
                if not (top_v > floor_v):
                    t = 0.5
                else:
                    t = min(1.0, max(0.0, (min(vv, top_v) - floor_v) / (top_v - floor_v)))
                col = _cielab_color(white, high_color, t)
                px = left + (xv / dom_x) * size
                py = top + size - ((yv + ch) / dom_y) * size
                parts.append(f'<rect x="{px:.1f}" y="{py:.1f}" width="{rw:.1f}" height="{rh:.1f}" fill="{col}"/>\n')
        else:
            top_v = vmax if vmax > 0 else (float(dv.max()) if len(dv) else 1.0)
            for xv, yv, vv in zip(dx.tolist(), dy.tolist(), dv.tolist()):
                t = min(1.0, max(0.0, vv / top_v)) if top_v > 0 else 0.0
                col = _lerp_color(white, high_color, t)
                px = left + (xv / dom_x) * size
                py = top + size - ((yv + ch) / dom_y) * size
                parts.append(f'<rect x="{px:.1f}" y="{py:.1f}" width="{rw:.1f}" height="{rh:.1f}" fill="{col}"/>\n')
        parts.append("</g>\n")
    else:
        parts.append(
            f'<text x="{left + size / 2:.1f}" y="{top + size / 2:.1f}" text-anchor="middle" '
            f'class="sub">{escape(empty_message)}</text>\n'
        )

    # Plot border on top of tiles
    parts.append(f'<rect x="{left}" y="{top}" width="{size}" height="{size}" fill="none" stroke="#374151" stroke-width="1"/>\n')

    # Axis titles
    parts.append(f'<text x="{left + size / 2:.1f}" y="{top + size + 42}" text-anchor="middle" class="axis">{escape(xlabel)}</text>\n')
    parts.append(
        f'<text x="24" y="{top + size / 2:.1f}" text-anchor="middle" class="axis" '
        f'transform="rotate(-90 24 {top + size / 2:.1f})">{escape(ylabel)}</text>\n'
    )

    # Colorbar legend
    grad_id = "grad_legend"
    high_hex = f"#{high_color[0]:02x}{high_color[1]:02x}{high_color[2]:02x}"
    low_hex = f"#{low_color[0]:02x}{low_color[1]:02x}{low_color[2]:02x}"
    parts.append("<defs>\n")
    parts.append(f'<linearGradient id="{grad_id}" x1="0" y1="0" x2="0" y2="1">\n')
    if diverging:
        parts.append(f'<stop offset="0%" stop-color="{high_hex}"/>\n')
        parts.append('<stop offset="50%" stop-color="#ffffff"/>\n')
        parts.append(f'<stop offset="100%" stop-color="{low_hex}"/>\n')
    elif cielab:
        for step in range(11):
            t = 1.0 - step / 10.0
            parts.append(f'<stop offset="{step * 10}%" stop-color="{_cielab_color((255, 255, 255), high_color, t)}"/>\n')
    else:
        parts.append(f'<stop offset="0%" stop-color="{high_hex}"/>\n')
        parts.append('<stop offset="100%" stop-color="#ffffff"/>\n')
    parts.append("</linearGradient>\n</defs>\n")
    parts.append(
        f'<rect x="{bar_x}" y="{bar_y}" width="{bar_w}" height="{bar_h}" '
        f'fill="url(#{grad_id})" stroke="#374151" stroke-width="1"/>\n'
    )
    parts.append(f'<text x="{bar_x}" y="{bar_y - 12}" class="tick" font-weight="600">{escape(legend_title)}</text>\n')
    if diverging:
        bound = max(abs(vmin), abs(vmax))
        labels = [
            (bar_y + 4, f"+{_fmt_tick(bound)}"),
            (bar_y + bar_h / 2 + 4, "0"),
            (bar_y + bar_h + 3, f"-{_fmt_tick(bound)}"),
        ]
    elif cielab:
        top_v = max(1.0, vmax) if vmax > 0 else (float(v_arr.max()) if len(v_arr) else 0.0)
        floor_v = min(top_v, vmin) if len(v_arr) else 0.0
        labels = [
            (bar_y + 4, _fmt_tick(top_v)),
            (bar_y + bar_h / 2 + 4, _fmt_tick((top_v + floor_v) / 2.0)),
            (bar_y + bar_h + 3, _fmt_tick(floor_v)),
        ]
    else:
        top_v = vmax if vmax > 0 else (float(v_arr.max()) if len(v_arr) else 0.0)
        labels = [
            (bar_y + 4, _fmt_tick(top_v)),
            (bar_y + bar_h / 2 + 4, _fmt_tick(top_v / 2.0)),
            (bar_y + bar_h + 3, "0"),
        ]
    for ly, text in labels:
        parts.append(f'<text x="{bar_x + bar_w + 6}" y="{ly:.1f}" class="tick">{escape(text)}</text>\n')

    parts.append("</svg>\n")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("".join(parts), encoding="utf-8")
    return out_path


def _render_viewpoint_svg(
    out_path: Path,
    *,
    title: str,
    subtitle: str,
    ylabel: str,
    starts: Sequence[int],
    ends: Sequence[int],
    values: Sequence[float],
    x_min: int,
    x_max: Optional[int],
) -> Path:
    width, height = 840, 420
    left, top, plot_w, plot_h = 78, 66, 720, 285

    _require_numpy()
    s_arr = np.asarray(starts, dtype=np.float64)
    e_arr = np.asarray(ends, dtype=np.float64)
    v_arr = np.asarray(values, dtype=np.float64)
    lo = float(x_min)
    hi = float(x_max) if x_max is not None and x_max >= x_min else (float(e_arr.max()) if len(e_arr) else lo + 100.0)
    if hi <= lo:
        hi = lo + 1.0
    max_y = float(v_arr.max()) if len(v_arr) and float(v_arr.max()) > 0 else 1.0

    parts: List[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">\n',
        "<style>",
        "text{font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;fill:#111827}",
        ".title{font-size:15px;font-weight:700}",
        ".sub{font-size:12px;fill:#4b5563}",
        ".axis{font-size:12px;font-weight:600}",
        ".tick{font-size:10px;fill:#374151}",
        "</style>\n",
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>\n',
        f'<text x="{left}" y="28" class="title">{escape(title)}</text>\n',
        f'<text x="{left}" y="47" class="sub">{escape(subtitle)}</text>\n',
        f'<rect x="{left}" y="{top}" width="{plot_w}" height="{plot_h}" fill="#ffffff" stroke="#d1d5db" stroke-width="1"/>\n',
    ]

    for tick in _nice_ticks(lo, hi, 6):
        px = left + ((tick - lo) / (hi - lo)) * plot_w
        parts.append(f'<line x1="{px:.1f}" y1="{top}" x2="{px:.1f}" y2="{top + plot_h}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{px:.1f}" y1="{top + plot_h}" x2="{px:.1f}" y2="{top + plot_h + 5}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{px:.1f}" y="{top + plot_h + 18}" text-anchor="middle" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    for tick in _nice_ticks(0.0, max_y, 5):
        py = top + plot_h - (tick / max_y) * plot_h
        parts.append(f'<line x1="{left}" y1="{py:.1f}" x2="{left + plot_w}" y2="{py:.1f}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{left - 5}" y1="{py:.1f}" x2="{left}" y2="{py:.1f}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{left - 9}" y="{py + 3:.1f}" text-anchor="end" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    if len(v_arr) and float(v_arr.max()) > 0:
        if len(v_arr) > 900:
            step = int(math.ceil(len(v_arr) / 900))
            trimmed = len(v_arr) - (len(v_arr) % step)
            s_ds = s_arr[:trimmed].reshape(-1, step)[:, 0]
            e_ds = e_arr[:trimmed].reshape(-1, step)[:, -1]
            v_ds = v_arr[:trimmed].reshape(-1, step).max(axis=1)
            if trimmed < len(v_arr):
                s_ds = np.append(s_ds, s_arr[trimmed])
                e_ds = np.append(e_ds, e_arr[-1])
                v_ds = np.append(v_ds, float(v_arr[trimmed:].max()))
            s_arr, e_arr, v_arr = s_ds, e_ds, v_ds

        mids = 0.5 * (s_arr + e_arr)
        pts = [(left + ((m - lo) / (hi - lo)) * plot_w, top + plot_h - (v / max_y) * plot_h)
               for m, v in zip(mids.tolist(), v_arr.tolist())]
        baseline_y = top + plot_h
        poly = [f"{pts[0][0]:.1f},{baseline_y:.1f}"] + [f"{x:.1f},{y:.1f}" for x, y in pts] + [f"{pts[-1][0]:.1f},{baseline_y:.1f}"]
        line = [f"{x:.1f},{y:.1f}" for x, y in pts]
        parts.append(f'<polygon points="{" ".join(poly)}" fill="#64748b" fill-opacity="0.35"/>\n')
        parts.append(f'<polyline points="{" ".join(line)}" fill="none" stroke="#0f172a" stroke-width="1.5"/>\n')
    else:
        parts.append(
            f'<text x="{left + plot_w / 2:.1f}" y="{top + plot_h / 2:.1f}" text-anchor="middle" '
            f'class="sub">No viewpoint coverage in range</text>\n'
        )

    parts.append(f'<rect x="{left}" y="{top}" width="{plot_w}" height="{plot_h}" fill="none" stroke="#374151" stroke-width="1"/>\n')
    parts.append(f'<text x="{left + plot_w / 2:.1f}" y="{top + plot_h + 40}" text-anchor="middle" class="axis">Nucleotide position (nt)</text>\n')
    parts.append(
        f'<text x="22" y="{top + plot_h / 2:.1f}" text-anchor="middle" class="axis" '
        f'transform="rotate(-90 22 {top + plot_h / 2:.1f})">{escape(ylabel)}</text>\n'
    )
    parts.append("</svg>\n")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("".join(parts), encoding="utf-8")
    return out_path
