/* VARNA's own drawing of a secondary structure, ported from VARNA 3.9
   (third_party/varna, GPL-3; github.com/yannponty/VARNA), so that the
   Structure page shows the picture HYB2 Desktop's VARNA view shows: VARNAcmd
   on the window's CT with plot_VARNA's options (desktop/app/views/varna.go,
   drawVARNA): -bpStyle simple, -spaceBetweenBases 0.6 and, when bases have
   chimera counts, Lau's colour map over log2(count + 1); a PNG 2400 px on its
   longer side, its white margins trimmed to 24 px.

   The layout is RNA.drawRNARadiate with a flat exterior loop, after
   RNA.applyStruct; the picture is what VARNAPanel.renderRNA paints through
   SwingGraphics, written as SVG in the PNG's pixels, including the integer
   casts Swing makes. Java's SansSerif and Dialog fonts are Arial on Windows. */
(function (root) {
  "use strict";

  // RNA
  const BASE_RADIUS = 10, LOOP_DISTANCE = 40, BASE_PAIR_DISTANCE = 65, MULTILOOP_DISTANCE = 35, VIRTUAL_LOOP_RADIUS = 40;
  const HYSTERESIS_EPSILON = .15;
  const HYSTERESIS_ATTRACTORS = [0., Math.PI / 4., Math.PI / 2., 3. * Math.PI / 4., Math.PI, 5. * (Math.PI) / 4., 3. * (Math.PI) / 2, 7. * (Math.PI) / 4.];
  // VARNAConfig's defaults, and plot_VARNA's -spaceBetweenBases
  const DIST_NUMBERS = 3.0, NUM_PERIOD = 10, BASE_THICKNESS = 1.5, BP_THICKNESS = 1.0, SPACE_BETWEEN_BASES = 0.6;
  const CM_WIDTH = 120, CM_HEIGHT = 30, CM_X_OFFSET = 40, CM_Y_OFFSET = 0, CM_STRIPE = 2, CM_FONT = 20;
  // Color.DARK_GRAY.brighter(), (242, 242, 242), Color.DARK_GRAY, Color.blue,
  // Color.gray and Color.gray.darker()
  const BACKBONE = "#5b5b5b", OUTLINE = "#5b5b5b", INNER = [242, 242, 242], NUMBER = "#404040", BOND = "#0000ff";
  const CM_OUTLINE = "#808080", CM_TEXT = "#595959";
  // varna.go: the PNG's longer side, and the white kept around the drawing
  const PNG_SIDE = 2400, MARGIN = 24;
  // plot_VARNA's -colorMapStyle: Lau's colours at these fractions of the top score
  const LAU = [[0, "#FFFFFF"], [.2, "#4747FF"], [.55, "#1CFF47"], [.65, "#FFFF47"], [.9, "#FF4747"], [1, "#B64747"]];
  // Arial and Arial Bold advance widths, in 1/2048 em. Java's SansSerif on
  // Windows is a composite of Arial, a CJK font, Wingdings and Symbol: its
  // letters are Arial's, its ascent and descent the largest, Symbol's (hhea).
  const ARIAL = widths("A1366 C1479 G1593 U1479 T1251 N1479 X1366 R1479 Y1366 K1366 M1706 S1366 W1933 B1366 D1479 H1479 V1366 I569 " +
    "a1139 c1024 g1139 u1139 t569 n1139 x1024 r682 y1024 k1024 m1706 s1024 w1479 b1139 d1139 h1139 v1024 i455");
  const ARIAL_BOLD = widths("");
  const ASCENT = 2059 / 2048, DESCENT = 450 / 2048, OTHER_WIDTH = 1139;
  // The ink of the digits and marks numbers are written with (glyf: xMin,
  // yMin, xMax, yMax), where the drawing's numbers and colour scale end.
  const INK = boxes("0:85,-25,1041,1472 1:223,0,763,1472 2:60,0,1031,1472 3:86,-26,1046,1472 4:26,0,1040,1466 5:85,-25,1057,1446 " +
    "6:77,-25,1045,1472 7:97,0,1046,1447 8:83,-25,1049,1472 9:85,-25,1049,1472 .:186,0,391,205 ,:170,-290,387,205 -:65,440,618,621");
  const INK_BOLD = boxes("0:86,-25,1038,1472 1:162,0,806,1472 2:51,0,1036,1472 3:77,-25,1051,1472 4:38,0,1092,1472 5:91,-25,1077,1446 " +
    "6:87,-25,1066,1472 7:87,0,1048,1446 8:83,-26,1047,1472 9:65,-26,1044,1472 .:147,0,428,281 ,:117,-327,421,281 -:115,391,667,672");

  function boxes(list) {
    const table = {};
    list.split(" ").forEach(function (entry) { table[entry[0]] = entry.slice(2).split(",").map(Number); });
    return table;
  }

  function widths(letters) {
    const table = {};
    (letters + " 01139 11139 21139 31139 41139 51139 61139 71139 81139 91139 .569 -682 ,569").trim().split(" ").forEach(function (entry) {
      table[entry[0]] = Number(entry.slice(1));
    });
    return table;
  }

  // Java's (int) cast
  function jint(value) {
    return value !== value ? 0 : Math.max(-2147483648, Math.min(2147483647, Math.trunc(value)));
  }

  // Point2D.distance
  function distance(dx, dy) {
    return Math.sqrt(dx * dx + dy * dy);
  }

  // RNAFactory.loadSecStrCT reads each base's partner from the CT, then
  // RNA.applyStruct makes the partners reciprocal and keeps the largest
  // nested subset (RNAMLParser.planarize) as the structure it lays out; the
  // pairs left out are drawn as extra lines.
  function structure(length, pairs) {
    let str = new Int32Array(length).fill(-1);
    (pairs || []).forEach(function (pair) {
      const a = Math.min(pair.left, pair.right) - 1, b = Math.max(pair.left, pair.right) - 1;
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b < length && a !== b) {
        str[a] = b;
        str[b] = a;
      }
    });
    str = correctReciprocity(str);
    const planar = planarize(str), paired = new Int32Array(length).fill(-1), aux = [];
    for (let i = 0; i < length; i += 1) {
      if (str[i] > i) {
        if (planar[i] > i) {
          paired[i] = planar[i];
          paired[planar[i]] = i;
        } else if (planar[i] !== str[i]) {
          aux.push([i, str[i]]);
        }
      }
    }
    return { paired: paired, aux: aux };
  }

  function correctReciprocity(str) {
    const result = new Int32Array(str.length); // Java's new int[]: zeros
    for (let i = 0; i < str.length; i += 1) {
      if (str[i] !== -1) {
        if (i === str[str[i]]) {
          result[i] = str[i];
        } else {
          str[str[i]] = i;
        }
      } else {
        result[i] = -1;
      }
    }
    return result;
  }

  function isSelfCrossing(str) {
    const intervals = [[0, str.length - 1]];
    while (intervals.length) {
      const p = intervals.pop();
      if (p[0] <= p[1]) {
        if (str[p[0]] === -1) {
          intervals.push([p[0] + 1, p[1]]);
        } else {
          const i = p[0], j = p[1], k = str[i];
          if (k <= i || k > j) {
            return true;
          }
          intervals.push([i + 1, k - 1]);
          intervals.push([k + 1, j]);
        }
      }
    }
    return false;
  }

  function planarize(str) {
    if (!isSelfCrossing(str)) {
      return str;
    }
    const length = str.length, result = new Int32Array(length).fill(-1);
    const tab = new Int16Array(length * length), backtrack = new Int16Array(length * length);
    const theta = 3;
    for (let i = 0; i < length; i += 1) {
      for (let j = i; j < Math.min(i + theta, length); j += 1) {
        tab[i * length + j] = 0;
        backtrack[i * length + j] = -1;
      }
    }
    for (let n = theta; n < length; n += 1) {
      for (let i = 0; i < length - n; i += 1) {
        const j = i + n, at = i * length + j;
        tab[at] = tab[(i + 1) * length + j];
        backtrack[at] = -1;
        const k = str[i];
        if (k !== -1 && k <= j && i < k) {
          let tmp = 1;
          if (i + 1 <= k - 1) {
            tmp += tab[(i + 1) * length + k - 1];
          }
          if (k + 1 <= j) {
            tmp += tab[(k + 1) * length + j];
          }
          if (tmp > tab[at]) {
            tab[at] = tmp;
            backtrack[at] = k;
          }
        }
      }
    }
    const intervals = [[0, length - 1]];
    while (intervals.length) {
      const p = intervals.pop();
      if (p[0] <= p[1]) {
        const k = backtrack[p[0] * length + p[1]];
        if (k === -1) {
          result[p[0]] = -1;
          intervals.push([p[0] + 1, p[1]]);
        } else {
          result[p[0]] = k;
          result[k] = p[0];
          intervals.push([p[0] + 1, k - 1]);
          intervals.push([k + 1, p[1]]);
        }
      }
    }
    return result;
  }

  // RNA.drawRNARadiate(-1.0, 0.6, flatExteriorLoop, straightBulges): the
  // exterior loop on a line, each helix and loop laid out by drawLoop, the
  // coordinates and loop centres scaled by -spaceBetweenBases.
  function radiate(paired) {
    const length = paired.length;
    const x = new Float64Array(length), y = new Float64Array(length);
    const cx = new Float64Array(length), cy = new Float64Array(length), angles = new Float64Array(length);

    function objFun(n1, n2, r, bpdist, multidist) {
      return n1 * 2.0 * Math.asin(bpdist / (2.0 * r)) + n2 * 2.0 * Math.asin(multidist / (2.0 * r)) - (2.0 * Math.PI);
    }

    function determineRadius(nbHel, nbUnpaired, bpdist, multidist) {
      let xmin = bpdist / 2.0, xmax = 3.0 * multidist + 1, r = (xmin + xmax) / 2.0, value = 10000.0;
      let numIt = 0;
      while (Math.abs(value) > 0.00001 && numIt < 10000) {
        r = (xmin + xmax) / 2.0;
        value = objFun(nbHel, nbUnpaired, r, bpdist, multidist);
        const ymin = objFun(nbHel, nbUnpaired, xmax, bpdist, multidist);
        const ymax = objFun(nbHel, nbUnpaired, xmin, bpdist, multidist);
        if (ymin > 0.0) {
          xmax = xmax + (xmax - xmin);
        } else if (value <= 0.0 && ymax > 0.0) {
          xmax = r;
        } else if (value >= 0.0 && ymin < 0.0) {
          xmin = r;
        } else if (ymax < 0.0) {
          xmin = Math.max(xmin - (r - xmin), Math.max(bpdist / 2.0, multidist / 2.0));
          xmax = r;
        }
        numIt += 1;
      }
      return r;
    }

    function normalizeAngle(angle, fromVal) {
      const toVal = fromVal + 2. * Math.PI;
      let result = angle;
      while (result < fromVal) {
        result += 2. * Math.PI;
      }
      while (result >= toVal) {
        result -= 2. * Math.PI;
      }
      return result;
    }

    function correctHysteresis(angle) {
      let result = normalizeAngle(angle, 0.);
      HYSTERESIS_ATTRACTORS.forEach(function (att) {
        if (Math.abs(normalizeAngle(att - result, -Math.PI)) < HYSTERESIS_EPSILON) {
          result = att;
        }
      });
      return result;
    }

    function drawLoop(i, j, px, py, dirAngle) {
      if (i > j) {
        return;
      }
      if (paired[i] === j) {
        const normalAngle = Math.PI / 2.0;
        cx[i] = px; cy[i] = py;
        cx[j] = px; cy[j] = py;
        x[i] = px + BASE_PAIR_DISTANCE * Math.cos(dirAngle - normalAngle) / 2.0;
        y[i] = py + BASE_PAIR_DISTANCE * Math.sin(dirAngle - normalAngle) / 2.0;
        x[j] = px + BASE_PAIR_DISTANCE * Math.cos(dirAngle + normalAngle) / 2.0;
        y[j] = py + BASE_PAIR_DISTANCE * Math.sin(dirAngle + normalAngle) / 2.0;
        drawLoop(i + 1, j - 1, px + LOOP_DISTANCE * Math.cos(dirAngle), py + LOOP_DISTANCE * Math.sin(dirAngle), dirAngle);
        return;
      }
      const bases = [], helices = [];
      let k = i;
      while (k <= j) {
        const l = paired[k];
        if (l > k) {
          bases.push(k, l);
          helices.push(k);
          k = l + 1;
        } else {
          bases.push(k);
          k += 1;
        }
      }
      const mlSize = bases.length + 2, numHelices = helices.length + 1;
      let radius, angleIncrementML, angleIncrementBP;
      if (mlSize > 3) {
        radius = determineRadius(numHelices, mlSize - numHelices, BASE_PAIR_DISTANCE, MULTILOOP_DISTANCE);
        angleIncrementML = -2.0 * Math.asin(MULTILOOP_DISTANCE / (2.0 * radius));
        angleIncrementBP = -2.0 * Math.asin(BASE_PAIR_DISTANCE / (2.0 * radius));
      } else {
        radius = 35.0;
        angleIncrementBP = -2.0 * Math.asin(BASE_PAIR_DISTANCE / (2.0 * radius));
        angleIncrementML = (-2.0 * Math.PI - angleIncrementBP) / 2.0;
      }
      const centerDist = Math.sqrt(Math.max(radius * radius - (BASE_PAIR_DISTANCE / 2.0) * (BASE_PAIR_DISTANCE / 2.0), 0.0)) - LOOP_DISTANCE;
      const mlx = px + centerDist * Math.cos(dirAngle), mly = py + centerDist * Math.sin(dirAngle);
      let baseAngle = dirAngle + Math.PI + 0.5 * angleIncrementBP + 1.0 * angleIncrementML;
      let unpaired = [], interval = { first: 0., second: baseAngle - 1.0 * angleIncrementML };
      const intervals = [];
      for (k = bases.length - 1; k >= 0; k -= 1) {
        const l = bases[k];
        cx[l] = mlx; cy[l] = mly;
        const isPaired = paired[l] !== -1, isPaired3 = isPaired && paired[l] < l, isPaired5 = isPaired && !isPaired3;
        if (isPaired3) {
          if (numHelices === 2) { // straightBulges
            baseAngle = dirAngle - angleIncrementBP / 2.;
          } else {
            baseAngle = correctHysteresis(baseAngle + angleIncrementBP / 2.) - angleIncrementBP / 2.;
          }
          interval.first = baseAngle;
          intervals.push([unpaired, interval]);
          interval = { first: -1., second: -1. };
          unpaired = [];
        } else if (isPaired5) {
          interval.second = baseAngle;
        } else {
          unpaired.push(l);
        }
        angles[l] = baseAngle;
        baseAngle += isPaired3 ? angleIncrementBP : angleIncrementML;
      }
      interval.first = dirAngle - Math.PI - 0.5 * angleIncrementBP;
      intervals.push([unpaired, interval]);
      intervals.forEach(function (entry) {
        const mina = entry[1].first, maxa = normalizeAngle(entry[1].second, mina);
        entry[0].forEach(function (b, n) {
          const ratio = (1. + n) / (1. + entry[0].length);
          angles[b] = mina + (1. - ratio) * (maxa - mina);
        });
      });
      for (k = bases.length - 1; k >= 0; k -= 1) {
        const l = bases[k];
        x[l] = mlx + radius * Math.cos(angles[l]);
        y[l] = mly + radius * Math.sin(angles[l]);
      }
      helices.forEach(function (m) {
        const n = paired[m], newAngle = (angles[m] + angles[n]) / 2.0;
        drawLoop(m + 1, n - 1, (LOOP_DISTANCE * Math.cos(newAngle)) + (x[m] + x[n]) / 2.0,
          (LOOP_DISTANCE * Math.sin(newAngle)) + (y[m] + y[n]) / 2.0, newAngle);
      });
    }

    let dirAngle = -1.0;
    dirAngle += 1.0 - Math.PI / 2.0;
    const vx = -Math.sin(dirAngle), vy = Math.cos(dirAngle);
    let i = 0, px = 0.0, py = 0.0;
    while (i < length) {
      x[i] = px; y[i] = py;
      cx[i] = px + BASE_PAIR_DISTANCE * vy;
      cy[i] = py - BASE_PAIR_DISTANCE * vx;
      const j = paired[i];
      if (j > i) {
        drawLoop(i, j, px + (BASE_PAIR_DISTANCE * vx / 2.0), py + (BASE_PAIR_DISTANCE * vy / 2.0), dirAngle);
        cx[i] = x[i] + BASE_PAIR_DISTANCE * vy;
        cy[i] = py - BASE_PAIR_DISTANCE * vx;
        i = j;
        px += BASE_PAIR_DISTANCE * vx;
        py += BASE_PAIR_DISTANCE * vy;
        cx[i] = x[i] + BASE_PAIR_DISTANCE * vy;
        cy[i] = py - BASE_PAIR_DISTANCE * vx;
      }
      px += MULTILOOP_DISTANCE * vx;
      py += MULTILOOP_DISTANCE * vy;
      i += 1;
    }
    for (let k = 0; k < length; k += 1) {
      x[k] *= SPACE_BETWEEN_BASES; y[k] *= SPACE_BETWEEN_BASES;
      cx[k] *= SPACE_BETWEEN_BASES; cy[k] *= SPACE_BETWEEN_BASES;
    }
    return { x: x, y: y, cx: cx, cy: cy };
  }

  // ModeleColorMap.parseColorMap of plot_VARNA's -colorMapStyle (Lau's stops
  // up to the top score, to two decimals), then as
  // VARNAConfigLoader.applyColorMapValues: RNA.readValues rescales it to the
  // scores' range, then -colorMapMin 0 and -colorMapMax top rescale it again.
  // null when no base has a count, as plot_VARNA draws white bases then.
  function colorMap(values, length) {
    const round2 = function (value) { return Math.round(value * 100) / 100; };
    const scores = [];
    let top = 0;
    for (let i = 0; i < length; i += 1) {
      const score = values && Number.isFinite(values[i]) ? round2(values[i]) : 0;
      scores.push(score);
      top = Math.max(top, score);
    }
    if (!(top > 0)) {
      return null;
    }
    const stops = [], colors = [];
    LAU.forEach(function (stop) {
      const at = round2(stop[0] * top);
      if (stops.indexOf(at) < 0) {
        let k = 0;
        while (k < stops.length && stops[k] < at) k += 1;
        stops.splice(k, 0, at);
        colors.splice(k, 0, [1, 3, 5].map(function (c) { return parseInt(stop[1].slice(c, c + 2), 16); }));
      }
    });
    function rescale(newMin, newMax) {
      if (newMax !== newMin) {
        newMax = Math.max(newMax, newMin + 1.0);
        const minBck = stops[0], maxBck = stops[stops.length - 1], spanBck = maxBck - minBck;
        for (let i = 0; i < stops.length; i += 1) {
          stops[i] = newMin + (newMax - newMin) * (stops[i] - minBck) / (spanBck);
        }
      }
    }
    let low = Number.MAX_VALUE, high = Number.MIN_VALUE;
    scores.forEach(function (score) {
      low = Math.min(low, score);
      high = Math.max(high, score);
    });
    rescale(low, high);
    rescale(0, stops[stops.length - 1]);
    rescale(stops[0], top);
    return { stops: stops, colors: colors, scores: scores };
  }

  // ModeleColorMap.getColorForValue: RGB channels blended, then truncated
  function colorFor(map, value) {
    const stops = map.stops, colors = map.colors;
    if (value <= stops[0]) {
      return colors[0];
    }
    if (value >= stops[stops.length - 1]) {
      return colors[colors.length - 1];
    }
    let k = 0;
    while (stops[k] < value) k += 1;
    if (stops[k] === value) {
      return colors[k];
    }
    const blend = (stops[k - 1] - value) / (stops[k - 1] - stops[k]);
    return [0, 1, 2].map(function (c) {
      return jint(blend * colors[k][c] + (1.0 - blend) * colors[k - 1][c]);
    });
  }

  function hex(rgb) {
    return "#" + rgb.map(function (c) { return c.toString(16).padStart(2, "0"); }).join("");
  }

  // RNA.whiteLabelPreferrable: white letters on a fill of luminance 0.32 or less
  function whiteLabel(rgb) {
    const component = function (c) {
      c = c / 255.0;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return !(0.2126 * component(rgb[0]) + 0.7152 * component(rgb[1]) + 0.0722 * component(rgb[2]) > 0.32);
  }

  // NumberFormat.getInstance() with at most two decimals
  function formatNumber(value) {
    const text = value.toFixed(2).replace(/\.?0+$/, "");
    const parts = text.split(".");
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return parts.join(".");
  }

  function num(value) {
    return String(Math.round(value * 100) / 100);
  }

  function escapeText(value) {
    return String(value).replace(/[&<>]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]; });
  }

  // VARNAcmd on the CT of the window shown, as varna.go runs it for the page:
  // sequence and pairs ({left, right}, 1-based), each base's score
  // (log2(count + 1); null or all 0 for none), and the number of the first
  // base. The SVG is in the PNG's pixels, its viewBox the trimmed drawing.
  function svg(sequence, pairs, values, firstNumber) {
    const length = sequence.length, start = Number.isInteger(firstNumber) ? firstNumber : 1;
    const parsed = structure(length, pairs), paired = parsed.paired;
    const layout = radiate(paired), map = colorMap(values, length);

    // RNA.getBBox: the bases' centres ± their radius
    let minx = Number.MAX_VALUE, miny = Number.MAX_VALUE, maxx = -Number.MAX_VALUE, maxy = -Number.MAX_VALUE;
    for (let i = 0; i < length; i += 1) {
      minx = Math.min(layout.x[i] - BASE_RADIUS, minx);
      miny = Math.min(layout.y[i] - BASE_RADIUS, miny);
      maxx = Math.max(layout.x[i] + BASE_RADIUS, maxx);
      maxy = Math.max(layout.y[i] + BASE_RADIUS, maxy);
    }
    const box = { x: minx, y: miny, width: Math.max(maxx - minx, 1), height: Math.max(maxy - miny, 1) };
    // varna.go's -resolution (VARNAcmd parses it as a float): 2400 px on the
    // longer side; VARNAcmd's panel is 400 px × resolution wide, shaped like box.
    let side = PNG_SIDE;
    if (box.height > box.width) side = PNG_SIDE * box.width / box.height;
    side = Math.max(side, 16, 2 * box.width / box.height);
    const scale = Math.fround(Number((side / 400).toFixed(3)));
    const W = jint(400 * scale), H = jint((scale * 400 * box.height) / box.width);

    // VARNAPanel.getExtendedRNABBox: room for the numbers, and for the arcs
    // of virtual loops (a base paired with the next)
    let virtualLoops = false;
    for (let i = 0; i < length; i += 1) virtualLoops = virtualLoops || paired[i] === i + 1;
    function extendedBox() {
      const result = {
        x: box.x - DIST_NUMBERS * BASE_RADIUS, y: box.y - DIST_NUMBERS * BASE_RADIUS,
        width: box.width + 2.0 * DIST_NUMBERS * BASE_RADIUS, height: box.height + 2.0 * DIST_NUMBERS * BASE_RADIUS
      };
      if (virtualLoops) {
        result.y -= VIRTUAL_LOOP_RADIUS; result.height += 2.0 * VIRTUAL_LOOP_RADIUS;
        result.x -= VIRTUAL_LOOP_RADIUS; result.width += 2.0 * VIRTUAL_LOOP_RADIUS;
      }
      return result;
    }

    const out = [];
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    function extend(x0, y0, x1, y1) {
      left = Math.min(left, x0); top = Math.min(top, y0);
      right = Math.max(right, x1); bottom = Math.max(bottom, y1);
    }
    // VARNAPanel.renderComponent paints only a panel larger than its
    // minimum size (FlowLayout's 10 × 10).
    if (length && W > 10 && H > 10) {
      // VARNAPanel.computeScaleFactor, on the clip (the whole panel: no
      // border, zoom 1, no title)
      const extended = extendedBox();
      let scaleFactor = Math.min(W / extended.width, H / extended.height);
      const firstFont = Math.max(1, jint((1.7 * BASE_RADIUS) * scaleFactor));
      scaleFactor = Math.min(W / (extended.width + firstFont), H / (extended.height + firstFont + (map ? CM_FONT + CM_HEIGHT : 0)));
      const sf = scaleFactor;

      // VARNAPanel.renderRNA
      const fontSize = Math.max(1, jint((1.7 * BASE_RADIUS) * sf));
      const newRadius = Math.max(1.0, sf * BASE_RADIUS);
      const rnabox = extendedBox();
      const offX = 0 + (W - Math.round(rnabox.width * sf)) / 2.0;
      const offY = 0 + (H - Math.round(rnabox.height * sf)) / 2.0;
      const X = new Float64Array(length), Y = new Float64Array(length), CX = new Float64Array(length), CY = new Float64Array(length);
      for (let i = 0; i < length; i += 1) {
        X[i] = offX + (sf * (layout.x[i] - rnabox.x));
        Y[i] = offY + (sf * (layout.y[i] - rnabox.y));
        let cx = layout.cx[i], cy = layout.cy[i];
        if (paired[i] !== -1 && i < length - 1 && i > 1 && ((paired[i - 1] === -1) !== (paired[i + 1] === -1))) {
          const d1 = distance(layout.cx[i - 1] - layout.x[i - 1], layout.cy[i - 1] - layout.y[i - 1]);
          const d2 = distance(layout.cx[i + 1] - layout.x[i + 1], layout.cy[i + 1] - layout.y[i + 1]);
          cx = layout.x[i] + (layout.cx[i - 1] - layout.x[i - 1]) / d1 + (layout.cx[i + 1] - layout.x[i + 1]) / d2;
          cy = layout.y[i] + (layout.cy[i - 1] - layout.y[i - 1]) / d1 + (layout.cy[i + 1] - layout.y[i + 1]) / d2;
        }
        CX[i] = offX + (sf * (cx - rnabox.x));
        CY[i] = offY + (sf * (cy - rnabox.y));
      }

      // SwingGraphics, with the plain stroke's thickness. Antialiased Java2D
      // moves the points of what it strokes (not what it fills) to the
      // centre of their pixel (Marlin's NearestPixelCenter).
      let thickness = 1.5 * sf;
      const stroked = function (value) { return Math.floor(value) + 0.5; };
      const line = function (x1, y1, x2, y2, color) {
        x1 = stroked(jint(x1)); y1 = stroked(jint(y1)); x2 = stroked(jint(x2)); y2 = stroked(jint(y2));
        out.push('<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="' + color + '" stroke-width="' + num(thickness) + '"/>');
        const h = thickness / 2;
        extend(Math.min(x1, x2) - h, Math.min(y1, y2) - h, Math.max(x1, x2) + h, Math.max(y1, y2) + h);
      };
      const text = function (value, x, y, size, bold, color) {
        // drawStringCentered: the string's integer width and ascent less
        // descent (FontMetrics), then drawString at float coordinates
        const table = bold ? ARIAL_BOLD : ARIAL, ink = bold ? INK_BOLD : INK, em = size / 2048;
        let advance = 0;
        for (const c of value) advance += Math.round((table[c] || OTHER_WIDTH) * em);
        const width = jint(advance), height = jint(0.95 + ASCENT * size) - jint(0.95 + DESCENT * size);
        const tx = Math.fround(x - width / 2.0), ty = Math.fround(y + height / 2.0);
        out.push('<text x="' + num(tx) + '" y="' + num(ty) + '" font-size="' + num(size) + '"' + (bold ? ' font-weight="bold"' : "") +
          ' fill="' + color + '">' + escapeText(value) + "</text>");
        let pen = tx;
        for (const c of value) {
          const box = ink[c] || [0, -15, table[c] || OTHER_WIDTH, 1500];
          extend(pen + box[0] * em, ty - box[3] * em, pen + box[2] * em, ty - box[1] * em);
          pen += Math.round((table[c] || OTHER_WIDTH) * em);
        }
      };

      // drawBackbone: a line between consecutive bases, an arc around a
      // virtual loop
      for (let i = 1; i < length; i += 1) {
        const dist = distance(X[i] - X[i - 1], Y[i] - Y[i - 1]);
        if (dist > 0) {
          const vbx = (X[i] - X[i - 1]) / dist, vby = (Y[i] - Y[i - 1]) / dist;
          if (paired[i - 1] === i && paired[i] === i - 1) {
            const turn = function (a, b, c) {
              return (layout.x[b] - layout.x[a]) * (layout.y[c] - layout.y[b]) - (layout.y[b] - layout.y[a]) * (layout.x[c] - layout.x[b]) < 0.0;
            };
            let dir = 0;
            if (i + 1 < length) {
              dir = turn(i - 1, i, i + 1) ? -1 : 1;
            } else if (i - 2 >= 0) {
              dir = turn(i - 2, i - 1, i) ? -1 : 1;
            }
            const vnx = dir * vby, vny = -dir * vbx;
            const segX = (X[i - 1] + X[i]) / 2.0, segY = (Y[i - 1] + Y[i]) / 2.0;
            const half = distance(X[i - 1] - segX, Y[i - 1] - segY);
            const centerDist = Math.sqrt((VIRTUAL_LOOP_RADIUS * sf * VIRTUAL_LOOP_RADIUS * sf) - half * half);
            const loopX = segX + centerDist * vnx, loopY = segY + centerDist * vny;
            const radius = distance(loopX - X[i - 1], loopY - Y[i - 1]);
            const a1 = 360. * (Math.atan2(-(Y[i - 1] - loopY), (X[i - 1] - loopX))) / (2. * Math.PI);
            const a2 = 360. * (Math.atan2(-(Y[i] - loopY), (X[i] - loopX))) / (2. * Math.PI);
            let angle = a2 - a1;
            if (-dir * angle < 0) {
              angle += -dir * 360.;
            }
            arc(loopX + .8 * newRadius * vnx, loopY + .8 * newRadius * vny, 2 * radius, 2 * radius, a1, angle);
          } else {
            line(X[i - 1] + newRadius * vbx, Y[i - 1] + newRadius * vby, X[i] - newRadius * vbx, Y[i] - newRadius * vby, BACKBONE);
          }
        }
      }
      // Graphics.drawArc: the circle inscribed in an integer box, whole
      // degrees counter-clockwise from three o'clock
      function arc(x, y, rx, ry, angleStart, angleExtent) {
        const bx = jint(x - rx / 2.), by = jint(y - ry / 2.), w = jint(rx), h = jint(ry);
        const start = jint(angleStart), extent = jint(angleExtent);
        if (!extent || w <= 0 || h <= 0) {
          return;
        }
        const ax = bx + w / 2, ay = by + h / 2, rw = w / 2, rh = h / 2;
        const point = function (degrees) {
          return [ax + rw * Math.cos(degrees * Math.PI / 180), ay - rh * Math.sin(degrees * Math.PI / 180)];
        };
        const steps = Math.min(Math.abs(extent), 360);
        const path = [];
        for (let s = 0; s <= steps; s += 1) {
          const p = point(start + extent * s / steps);
          path.push(num(p[0]) + " " + num(p[1]));
          extend(p[0] - thickness / 2, p[1] - thickness / 2, p[0] + thickness / 2, p[1] + thickness / 2);
        }
        out.push('<path d="M' + path.join("L") + '" fill="none" stroke="' + BACKBONE + '" stroke-width="' + num(thickness) + '"/>');
      }

      // the pairs, simple lines between the bases' circles, then those left
      // out of the nested structure
      thickness = BP_THICKNESS * 1.5 * sf;
      const pairLine = function (i, j) {
        const dist = distance(X[j] - X[i], Y[j] - Y[i]), dx = (X[j] - X[i]) / dist, dy = (Y[j] - Y[i]) / dist;
        line(X[i] + newRadius * dx, Y[i] + newRadius * dy, X[j] - newRadius * dx, Y[j] - newRadius * dy, BOND);
      };
      for (let i = 0; i < length; i += 1) {
        if (paired[i] > i) {
          pairLine(i, paired[i]);
        }
      }
      parsed.aux.forEach(function (pair) { pairLine(pair[0], pair[1]); });

      // drawBase: the filled, outlined circle and its letter; every tenth
      // base, the first and the last numbered on a tick away from the loop
      thickness = BASE_THICKNESS * sf;
      for (let i = 0; i < length; i += 1) {
        const inner = map ? colorFor(map, map.scores[i]) : INNER;
        out.push('<circle cx="' + num(X[i]) + '" cy="' + num(Y[i]) + '" r="' + num(newRadius) + '" fill="' + hex(inner) + '"/>');
        // the outline: Ellipse2D's four curves, their ends moved as stroked
        const x0 = stroked(X[i] - newRadius), x1 = stroked(X[i] + newRadius), y0 = stroked(Y[i] - newRadius), y1 = stroked(Y[i] + newRadius);
        out.push('<ellipse cx="' + num((x0 + x1) / 2) + '" cy="' + num((y0 + y1) / 2) + '" rx="' + num((x1 - x0) / 2) + '" ry="' + num((y1 - y0) / 2) +
          '" fill="none" stroke="' + OUTLINE + '" stroke-width="' + num(thickness) + '"/>');
        extend(x0 - thickness / 2, y0 - thickness / 2, x1 + thickness / 2, y1 + thickness / 2);
        text(sequence[i], X[i], Y[i], fontSize, false, whiteLabel(inner) ? "#ffffff" : "#000000");
        const number = start + i;
        if (i === 0 || number % NUM_PERIOD === 0 || i === length - 1) {
          const vn = excentricUnitVector(i, X, Y, CX, CY);
          line(X[i] + vn[0] * ((1 + .5) * newRadius), Y[i] + vn[1] * ((1 + .5) * newRadius),
            X[i] + vn[0] * ((1 + 1.5) * newRadius), Y[i] + vn[1] * ((1 + 1.5) * newRadius), NUMBER);
          text(String(number), X[i] + vn[0] * ((1 + DIST_NUMBERS) * newRadius), Y[i] + vn[1] * ((1 + DIST_NUMBERS) * newRadius), fontSize, true, NUMBER);
        }
      }

      // drawColorMap: 120 stripes below the drawing's right side, outlined,
      // the lowest and highest values under its ends
      if (map) {
        const v1 = map.stops[0], v2 = map.stops[map.stops.length - 1];
        let xSpace = 0;
        const ySpace = Math.min((H - rnabox.height * sf - 0) / 2.0, sf * (CM_HEIGHT + CM_FONT));
        if (jint(ySpace) === 0) {
          xSpace = Math.min((W - rnabox.width * sf) / 2, sf * (CM_WIDTH) + CM_STRIPE);
        }
        const xBase = xSpace + offX + sf * (rnabox.width - CM_WIDTH - CM_X_OFFSET);
        const yBase = ySpace + offY + sf * (rnabox.height - CM_HEIGHT - CM_Y_OFFSET - CM_FONT);
        for (let i = 0; i < CM_WIDTH; i += 1) {
          const value = v1 + (v2 - v1) * (i / CM_WIDTH);
          out.push('<rect x="' + num(xBase + sf * i) + '" y="' + num(yBase) + '" width="' + num(sf * CM_STRIPE) + '" height="' + num(sf * CM_HEIGHT) +
            '" fill="' + hex(colorFor(map, value)) + '"/>');
        }
        extend(xBase, yBase, xBase + sf * (CM_WIDTH - 1) + sf * CM_STRIPE, yBase + sf * CM_HEIGHT);
        const rx = stroked(jint(xBase)), ry = stroked(jint(yBase)), rw = jint(CM_STRIPE - 1 + sf * CM_WIDTH), rh = jint(sf * CM_HEIGHT);
        out.push('<rect x="' + rx + '" y="' + ry + '" width="' + rw + '" height="' + rh + '" fill="none" stroke="' + CM_OUTLINE +
          '" stroke-width="' + num(thickness) + '"/>');
        extend(rx - thickness / 2, ry - thickness / 2, rx + rw + thickness / 2, ry + rh + thickness / 2);
        const size = Math.fround(sf * CM_FONT), labelY = yBase + sf * (CM_HEIGHT + (CM_FONT / 1.7));
        text(formatNumber(v1), xBase, labelY, size, false, CM_TEXT);
        text(formatNumber(v2), xBase + CM_STRIPE + sf * CM_WIDTH, labelY, size, false, CM_TEXT);
      }
    }

    // varnaTrim: the drawing and 24 px of white around it, within the PNG
    let view = [0, 0, W, H];
    if (right > left) {
      const x0 = Math.max(0, Math.floor(left) - MARGIN), y0 = Math.max(0, Math.floor(top) - MARGIN);
      const x1 = Math.min(W, Math.ceil(right) + MARGIN), y1 = Math.min(H, Math.ceil(bottom) + MARGIN);
      view = [x0, y0, x1 - x0, y1 - y0];
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + view.join(" ") + '" width="' + view[2] + '" height="' + view[3] +
      '" font-family="Arial, Helvetica, sans-serif" stroke-linecap="round" stroke-linejoin="round" data-png-scale="1">' +
      '<rect x="' + view[0] + '" y="' + view[1] + '" width="' + view[2] + '" height="' + view[3] + '" fill="#ffffff"/>' + out.join("") + "</svg>";
  }

  // VARNAPanel.computeExcentricUnitVector: away from the loop, along the
  // bisector of the backbone at the base; along the chain at its ends
  function excentricUnitVector(i, X, Y, CX, CY) {
    const length = X.length, dist = distance(X[i] - CX[i], Y[i] - CY[i]);
    const byX = (X[i] - CX[i]) / dist, byY = (Y[i] - CY[i]) / dist;
    if (i > 0 && i < length - 1) {
      const dist1 = distance(X[i + 1] - X[i], Y[i + 1] - Y[i]);
      const v1x = (X[i + 1] - X[i]) / dist1, v1y = (Y[i + 1] - Y[i]) / dist1;
      const dist2 = distance(X[i] - X[i - 1], Y[i] - Y[i - 1]);
      const v2x = (X[i] - X[i - 1]) / dist2, v2y = (Y[i] - Y[i - 1]) / dist2;
      let vx = (v1y + v2y) / 2.0, vy = (-v1x + -v2x) / 2.0;
      const d = distance(vx, vy);
      vx /= d;
      vy /= d;
      if (byX * vx + byY * vy < 0) {
        vx = -vx;
        vy = -vy;
      }
      return [vx, vy];
    }
    if ((i === 0 || i === length - 1) && length > 1) {
      const a = i === 0 ? 0 : length - 1, b = i === 0 ? 1 : length - 2;
      const d = distance(X[a] - X[b], Y[a] - Y[b]);
      return [(X[a] - X[b]) / d, (Y[a] - Y[b]) / d];
    }
    return [byX, byY];
  }

  root.Hyb2Varna = { svg: svg };
})(typeof window !== "undefined" ? window : self);
