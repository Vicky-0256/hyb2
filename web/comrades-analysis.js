(function (root, factory) {
  "use strict";

  const api = factory();
  if (typeof module === "object" && module.exports) {
    if (!globalThis.Hyb2FoldText) require("./support-kernels.js");
    module.exports = api;
  }
  if (root) {
    root.Hyb2Comrades = api;
  }
}(typeof self !== "undefined" ? self : (typeof window !== "undefined" ? window : globalThis), function () {
  "use strict";

  const ORIGINAL_LINKER_LENGTH = 100;
  const ORIGINAL_EVIDENCE_LIMIT = 1001;
  const ORIGINAL_CONSTRAINT_LIMIT = 75;
  // A stem loses the pairs at its ends that have less than this share of its
  // best pair's observations (hyb2 gk-dev's bp2hyb trim_fraction; 0 keeps them).
  const STEM_TRIM_FRACTION = 0.05;
  const CANONICAL_PAIRS = new Set(["AU", "UA", "CG", "GC", "GU", "UG"]);

  // Diagnose selection failures without clipping arms or fabricating evidence.
  function diagnoseIrisRegion(records, region, referenceLength) {
    const counts = { total: records.length, sameRna: 0, forward: 0, contained: 0, tooWide: 0 };
    let suggestion = null, bestDistance = Infinity;
    records.forEach(function (record) {
      if (record.rnaOne !== region.rna || record.rnaTwo !== region.rna) return;
      counts.sameRna += 1;
      if (!forwardRecord(record)) return;
      counts.forward += 1;
      const start = Math.min(record.rnaOneStart, record.rnaTwoStart);
      const end = Math.max(record.rnaOneEnd, record.rnaTwoEnd);
      if (start >= Number(region.start) && end <= Number(region.end)) counts.contained += 1;
      if (end - start + 1 > 300) { counts.tooWide += 1; return; }
      if (start < 1 || end > referenceLength) return;
      const distance = Math.abs((start + end) / 2 - (Number(region.start) + Number(region.end)) / 2);
      if (distance < bestDistance) {
        bestDistance = distance;
        // Retain local context around the nearest complete record, within 300 nt.
        const windowStart = Math.max(1, Math.min(Math.floor((start + end - 299) / 2), referenceLength - 299));
        suggestion = { rna: region.rna, start: windowStart, end: Math.min(referenceLength, windowStart + 299) };
      }
    });
    const message = !counts.total ? "No HYB records are loaded for the active dataset selection." :
      !counts.sameRna ? "No HYB rows have both arms on " + region.rna + ". IRIS requires one RNA region; cross-RNA interactions are not supported here." :
      !counts.forward ? "All HYB rows on this RNA have reverse or invalid arm coordinates; this IRIS input adapter requires forward coordinates." :
      !counts.contained ? "No complete HYB arm pair is inside " + region.rna + ":" + region.start + "-" + region.end + ". Both arms of each row must fit inside the same region (IRIS limit: 300 nt)." : "";
    return { counts: counts, suggestion: suggestion, message: message +
      (counts.forward && counts.tooWide === counts.forward ? " Every forward arm pair spans more than 300 nt, so none fits the browser limit." : "") };
  }

  function prepareReferenceAssembly(records, fasta, options) {
    const settings = options || {};
    const regions = normaliseRegions(settings.regions || []);
    if (!fasta || !Array.isArray(fasta.sequences)) {
      throw new Error("A parsed reference FASTA is required for HYB-guided folding.");
    }
    if (regions.length < 1 || regions.length > 2) {
      throw new Error("HYB-guided folding requires one or two reference regions.");
    }

    const segments = regions.map(function (region, index) {
      const entry = globalThis.Hyb2FoldText.findFastaEntry(fasta, region.rna);
      if (!entry) {
        throw new Error("No mapped FASTA sequence is available for " + region.rna + ".");
      }
      const sequence = globalThis.Hyb2FoldText.reference(entry).window(region.start, region.end, settings.cofold);
      const minimum = regions.length === 1 ? globalThis.Hyb2FoldText.minWindowNt : globalThis.Hyb2FoldText.minSequenceNt;
      if (sequence.length < minimum) {
        throw new Error(`Reference region ${index + 1} is ${sequence.length} nt; select at least ${minimum} nt.`);
      }
      return {
        index: index,
        rna: region.rna,
        referenceId: entry.id,
        referenceStart: region.start,
        referenceEnd: region.end,
        sequence: sequence,
        preparedStart: 0,
        preparedEnd: 0
      };
    });

    const linker = segments.length === 2 && !settings.cofold ? globalThis.Hyb2FoldText.readSequence(originalLinker(), "COMRADES spacer") : "";
    let preparedSequence = "";
    segments.forEach(function (segment, index) {
      if (index > 0) {
        preparedSequence += linker;
      }
      segment.preparedStart = preparedSequence.length + 1;
      preparedSequence += segment.sequence;
      segment.preparedEnd = preparedSequence.length;
    });

    const skipped = {
      antisense: 0,
      outsideSelectedRegions: 0,
      homodimerFilter: 0,
      invalidSequence: 0
    };
    const evidenceArms = [];

    (records || []).forEach(function (record) {
      if (!forwardRecord(record)) {
        skipped.antisense += 1;
        return;
      }
      if (settings.homodimerOnly && !record.isHomodimer) {
        skipped.homodimerFilter += 1;
        return;
      }

      const orientation = orientRecord(record, segments, settings.cofold);
      if (!orientation) {
        skipped.outsideSelectedRegions += 1;
        return;
      }

      const first = preparedArm(orientation.first, orientation.firstSegment, preparedSequence);
      const second = preparedArm(orientation.second, orientation.secondSegment, preparedSequence);
      if (!first || !second) { // both arms are slices of the checked segments
        skipped.invalidSequence += 1;
        return;
      }

      evidenceArms.push({
        recordId: String(record.id || ""),
        recordIndex: Number.isSafeInteger(record.index) ? record.index : evidenceArms.length,
        sequenceOne: first.sequence,
        sequenceTwo: second.sequence,
        oneStart: first.preparedStart,
        oneEnd: first.preparedEnd,
        twoStart: second.preparedStart,
        twoEnd: second.preparedEnd,
        reversedFromHyb: orientation.reversed
      });
    });

    return {
      sequence: preparedSequence,
      label: segments.map(function (segment) {
        return segment.rna + ":" + segment.referenceStart + "-" + segment.referenceEnd;
      }).join(" + "),
      segments: segments.map(copySegment),
      linker: linker ? {
        length: linker.length,
        sequence: linker,
        preparedStart: segments[0].preparedEnd + 1,
        preparedEnd: segments[1].preparedStart - 1,
        source: "HYB2 original 50 A + 50 T spacer, normalised to RNA as 50 A + 50 U"
      } : null,
      evidenceArms: evidenceArms,
      inputRecordCount: (records || []).length,
      eligibleRecordCount: evidenceArms.length,
      skipped: skipped,
      homodimerOnly: !!settings.homodimerOnly
    };
  }

  function normaliseRegions(regions) {
    return regions.map(function (region, index) {
      const rna = String(region && region.rna || "").trim();
      const start = globalThis.Hyb2FoldText.coordinateOrNull(region && region.start);
      const end = globalThis.Hyb2FoldText.coordinateOrNull(region && region.end);
      if (!rna || start === null || end === null || end < start) {
        throw new Error("Reference region " + (index + 1) + " must have an RNA name and 1-based start/end coordinates.");
      }
      return { rna: rna, start: start, end: end };
    });
  }

  function originalLinker() {
    return "A".repeat(ORIGINAL_LINKER_LENGTH / 2) + "U".repeat(ORIGINAL_LINKER_LENGTH / 2);
  }

  function forwardRecord(record) {
    return Number.isSafeInteger(record && record.rnaOneStart) &&
      Number.isSafeInteger(record && record.rnaOneEnd) &&
      Number.isSafeInteger(record && record.rnaTwoStart) &&
      Number.isSafeInteger(record && record.rnaTwoEnd) &&
      record.rnaOneStart <= record.rnaOneEnd &&
      record.rnaTwoStart <= record.rnaTwoEnd;
  }

  function orientRecord(record, segments, cofold) {
    const one = arm(record.rnaOne, record.rnaOneStart, record.rnaOneEnd);
    const two = arm(record.rnaTwo, record.rnaTwoStart, record.rnaTwoEnd);

    if (segments.length === 1) {
      if (armInSegment(one, segments[0]) && armInSegment(two, segments[0])) {
        return { first: one, second: two, firstSegment: segments[0], secondSegment: segments[0], reversed: false };
      }
      return null;
    }

    if (armInSegment(one, segments[0]) && armInSegment(two, segments[1])) {
      return { first: one, second: two, firstSegment: segments[0], secondSegment: segments[1], reversed: false };
    }
    if (armInSegment(two, segments[0]) && armInSegment(one, segments[1])) {
      // CPLcofold's arms go region 1 first. COMRADES keeps the record's arm
      // order, as hyb2_fold cofolded them: RNAcofold's MFE of one&two can
      // differ from that of two&one.
      return cofold
        ? { first: two, second: one, firstSegment: segments[0], secondSegment: segments[1], reversed: true }
        : { first: one, second: two, firstSegment: segments[1], secondSegment: segments[0], reversed: false };
    }
    if (cofold) {
      const segment = segments.find(function (entry) {
        return armInSegment(one, entry) && armInSegment(two, entry);
      });
      if (segment) {
        return { first: one, second: two, firstSegment: segment, secondSegment: segment, reversed: false };
      }
    }
    return null;
  }

  function arm(rna, start, end) {
    return { rna: String(rna || ""), start: Number(start), end: Number(end) };
  }

  function armInSegment(candidate, segment) {
    return candidate.rna === segment.rna &&
      candidate.start >= segment.referenceStart &&
      candidate.end <= segment.referenceEnd;
  }

  function preparedArm(candidate, segment, preparedSequence) {
    const preparedStart = segment.preparedStart + candidate.start - segment.referenceStart;
    const preparedEnd = segment.preparedStart + candidate.end - segment.referenceStart;
    if (preparedStart < segment.preparedStart || preparedEnd > segment.preparedEnd || preparedStart > preparedEnd) {
      return null;
    }
    return {
      preparedStart: preparedStart,
      preparedEnd: preparedEnd,
      sequence: preparedSequence.slice(preparedStart - 1, preparedEnd)
    };
  }

  function copySegment(segment) {
    return {
      index: segment.index,
      rna: segment.rna,
      referenceId: segment.referenceId,
      referenceStart: segment.referenceStart,
      referenceEnd: segment.referenceEnd,
      preparedStart: segment.preparedStart,
      preparedEnd: segment.preparedEnd,
      length: segment.sequence.length
    };
  }

  function mapCofoldPairs(job, pairs) {
    const firstLength = job.sequenceOne.length;
    const totalLength = firstLength + job.sequenceTwo.length;
    const mapped = [];
    (pairs || []).forEach(function (pair) {
      const left = Number(pair.left);
      const right = Number(pair.right);
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) ||
          left < 1 || right <= firstLength || left > firstLength || right > totalLength) {
        return;
      }
      mapped.push({
        one: job.oneStart + left - 1,
        two: job.twoStart + right - firstLength - 1,
        recordId: job.recordId
      });
    });
    return mapped;
  }

  // Observations per base pair, with `one` the lower position: chimeras are
  // sequenced in both arm orders, and keeping (i, j) apart from (j, i) would
  // split one pair's count.
  function aggregateEvidence(mappedPairs) {
    const counts = new Map();
    (mappedPairs || []).forEach(function (pair) {
      const first = Number(pair.one);
      const second = Number(pair.two);
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second) || first < 1 || second < 1 || first === second) {
        return;
      }
      const one = Math.min(first, second);
      const two = Math.max(first, second);
      const key = one + "\t" + two;
      const current = counts.get(key) || { one: one, two: two, count: 0, recordIds: [] };
      current.count += 1;
      if (pair.recordId !== undefined && current.recordIds.length < 20) {
        current.recordIds.push(String(pair.recordId));
      }
      counts.set(key, current);
    });
    return Array.from(counts.values()).sort(evidenceOrder);
  }

  function evidenceOrder(left, right) {
    return right.count - left.count || left.one - right.one || left.two - right.two;
  }

  function selectFragmentEvidence(evidence, begin, end, limit) {
    const first = Number(begin);
    const last = Number(end);
    const maximum = limit === undefined ? ORIGINAL_EVIDENCE_LIMIT : Number(limit);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
      throw new Error("Evidence selection requires a valid 1-based fragment range.");
    }
    if (!Number.isSafeInteger(maximum) || maximum < 1) {
      throw new Error("Evidence selection limit must be a positive integer.");
    }
    return (evidence || []).filter(function (entry) {
      return entry.one >= first && entry.one <= last && entry.two >= first && entry.two <= last;
    }).sort(evidenceOrder).slice(0, maximum);
  }

  // Drop the pairs at either end of a stem whose count is below `fraction` of
  // its best pair's; pairs inside the stem are kept.
  function trimStemEnds(stem, fraction) {
    const pairs = stem.evidencePairs; // one ascending, two descending
    const cutoff = fraction * Math.max.apply(null, pairs.map(function (pair) { return pair.count; }));
    let low = 0;
    let high = pairs.length - 1;
    while (low < high && pairs[low].count < cutoff) low += 1;
    while (high > low && pairs[high].count < cutoff) high -= 1;
    const kept = pairs.slice(low, high + 1);
    if (kept.length < pairs.length) {
      stem.oneStart = kept[0].one;
      stem.oneEnd = kept[kept.length - 1].one;
      stem.twoStart = kept[kept.length - 1].two;
      stem.twoEnd = kept[0].two;
      stem.length = kept.length;
      stem.support = kept.reduce(function (sum, pair) { return sum + pair.count; }, 0);
      stem.evidencePairs = kept;
    }
  }

  // Pairs that touch on a diagonal, merged into stems, strongest first.
  // Merging joins neighbouring pairs whatever their counts, so one weak pair
  // could lengthen a strong stem and, as a forced constraint, block the stem
  // next to it; trimFraction removes such pairs from the stems' ends.
  function mergeTouchingStems(evidence, trimFraction) {
    const fraction = trimFraction === undefined ? STEM_TRIM_FRACTION : Number(trimFraction);
    const stems = [];
    (evidence || []).slice().sort(function (left, right) {
      return left.one - right.one || left.two - right.two;
    }).forEach(function (entry) {
      const current = {
        oneStart: entry.one,
        oneEnd: entry.one,
        twoStart: entry.two,
        twoEnd: entry.two,
        length: 1,
        support: Number(entry.count) || 0,
        evidencePairs: [{ one: entry.one, two: entry.two, count: Number(entry.count) || 0 }]
      };
      const existing = stems.find(function (stem) {
        return current.oneStart === stem.oneEnd + 1 && current.twoEnd === stem.twoStart - 1;
      });
      if (existing) {
        existing.oneStart = Math.min(existing.oneStart, current.oneStart);
        existing.oneEnd = Math.max(existing.oneEnd, current.oneEnd);
        existing.twoStart = Math.min(existing.twoStart, current.twoStart);
        existing.twoEnd = Math.max(existing.twoEnd, current.twoEnd);
        existing.length += 1;
        existing.support += current.support;
        existing.evidencePairs.push(current.evidencePairs[0]);
      } else {
        stems.push(current);
      }
    });
    if (fraction > 0) {
      stems.forEach(function (stem) { trimStemEnds(stem, fraction); });
    }

    return stems.sort(function (left, right) {
      return right.support - left.support || right.length - left.length ||
        left.oneStart - right.oneStart || left.twoStart - right.twoStart;
    }).map(function (stem, index) {
      return Object.assign({ rank: index + 1 }, stem);
    });
  }

  function stemsToConstraints(stems, limit) {
    const maximum = limit === undefined ? ORIGINAL_CONSTRAINT_LIMIT : Number(limit);
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1000) {
      throw new Error("Constraint limit must be a whole number from 1 to 1000.");
    }
    return (stems || []).filter(function (stem) {
      return inclusiveOverlap(stem.oneStart, stem.oneEnd, stem.twoStart, stem.twoEnd) <= 0;
    }).slice(0, maximum).map(function (stem, index) {
      const coordinates = [stem.oneStart, stem.oneEnd, stem.twoStart, stem.twoEnd].sort(function (a, b) { return a - b; });
      const length = coordinates[1] - coordinates[0] + 1;
      const constraint = {
        id: "F" + (index + 1),
        rank: stem.rank || index + 1,
        left: coordinates[0],
        right: coordinates[3],
        length: length,
        support: stem.support,
        evidencePairs: stem.evidencePairs || []
      };
      constraint.pairs = expandConstraint(constraint);
      return constraint;
    });
  }

  function inclusiveOverlap(firstStart, firstEnd, secondStart, secondEnd) {
    return 1 + Math.min(firstEnd, secondEnd) - Math.max(firstStart, secondStart);
  }

  function expandConstraint(constraint) {
    const length = Number(constraint.length);
    const left = Number(constraint.left);
    const right = Number(constraint.right);
    if (!Number.isSafeInteger(length) || length < 1 || !Number.isSafeInteger(left) || !Number.isSafeInteger(right)) {
      return [];
    }
    return Array.from({ length: length }, function (_, index) {
      return { left: left + index, right: right - index };
    });
  }

  function flattenConstraintPairs(constraints) {
    return (constraints || []).reduce(function (pairs, constraint) {
      return pairs.concat(constraint.pairs || expandConstraint(constraint));
    }, []).sort(function (left, right) {
      return left.left - right.left || right.right - left.right;
    });
  }

  function validateConstraintSet(constraints, sequence, minimumLoop) {
    const pairs = flattenConstraintPairs(constraints);
    const endpoints = new Set();
    const rna = String(sequence || "");
    const loop = Number(minimumLoop);
    for (let index = 0; index < pairs.length; index += 1) {
      const pair = pairs[index];
      if (pair.left < 1 || pair.right > rna.length || pair.left >= pair.right) {
        return { valid: false, reason: "outside-sequence", pair: pair };
      }
      if (pair.right - pair.left - 1 < loop) {
        return { valid: false, reason: "minimum-loop", pair: pair };
      }
      if (!CANONICAL_PAIRS.has(rna.charAt(pair.left - 1) + rna.charAt(pair.right - 1))) {
        return { valid: false, reason: "non-canonical", pair: pair };
      }
      if (endpoints.has(pair.left) || endpoints.has(pair.right)) {
        return { valid: false, reason: "reused-endpoint", pair: pair };
      }
      endpoints.add(pair.left);
      endpoints.add(pair.right);
      for (let previous = 0; previous < index; previous += 1) {
        const other = pairs[previous];
        if ((other.left < pair.left && pair.left < other.right && other.right < pair.right) ||
            (pair.left < other.left && other.left < pair.right && pair.right < other.right)) {
          return { valid: false, reason: "crossing-pairs", pair: pair };
        }
      }
    }
    return { valid: true, reason: "", pairs: pairs };
  }

  function seededShuffle(items, seed) {
    const shuffled = (items || []).slice();
    const random = mulberry32(hashSeed(seed));
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1));
      const value = shuffled[index];
      shuffled[index] = shuffled[swap];
      shuffled[swap] = value;
    }
    return shuffled;
  }

  function hashSeed(value) {
    const text = String(value == null ? "HYB2" : value);
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function mulberry32(seed) {
    let state = seed >>> 0;
    return function () {
      state += 0x6D2B79F5;
      let value = state;
      value = Math.imul(value ^ value >>> 15, value | 1);
      value ^= value + Math.imul(value ^ value >>> 7, value | 61);
      return ((value ^ value >>> 14) >>> 0) / 4294967296;
    };
  }

  function indexPairSupport(evidence) {
    const support = new Map();
    (evidence || []).forEach(function (entry) {
      const left = Math.min(entry.one, entry.two);
      const right = Math.max(entry.one, entry.two);
      const key = left + ":" + right;
      support.set(key, (support.get(key) || 0) + (Number(entry.count) || 0));
    });
    return support;
  }

  // Lau's bp_score.sh passes -m 1000000 to make_VARNA_scores_2.sh. The rule is
  // shared with the Python runtime through the generated catalog
  // (support_kernels.COMRADES_SCORE). The scalar counts both endpoints;
  // drawing colours retain the full count.
  function pairScoreContribution(count) {
    const rule = globalThis.Hyb2SupportKernels.comradesScore;
    return rule.endpointsPerPair * Math.min(count, rule.endpointCap);
  }

  function scoreCapLabel() {
    return globalThis.Hyb2SupportKernels.comradesScore.endpointCap.toLocaleString("en-US");
  }

  function scoreStructurePairs(pairs, evidence, sequenceLength) {
    const support = evidence instanceof Map ? evidence : indexPairSupport(evidence);
    const nucleotideSupport = Array.from({ length: Math.max(0, Number(sequenceLength) || 0) }, function () { return 0; });
    let comradesScore = 0;
    let matchedPairSupport = 0;
    let matchedPairs = 0;
    const annotatedPairs = (pairs || []).map(function (pair) {
      const left = Math.min(Number(pair.left), Number(pair.right));
      const right = Math.max(Number(pair.left), Number(pair.right));
      const evidenceSupport = support.get(left + ":" + right) || 0;
      if (evidenceSupport > 0) {
        comradesScore += pairScoreContribution(evidenceSupport);
        matchedPairSupport += evidenceSupport;
        matchedPairs += 1;
        if (left >= 1 && left <= nucleotideSupport.length) nucleotideSupport[left - 1] = evidenceSupport;
        if (right >= 1 && right <= nucleotideSupport.length) nucleotideSupport[right - 1] = evidenceSupport;
      }
      return Object.assign({}, pair, { evidenceSupport: evidenceSupport });
    });

    return {
      pairs: annotatedPairs,
      matchedPairs: matchedPairs,
      matchedPairSupport: matchedPairSupport,
      comradesScore: comradesScore,
      nucleotideSupport: nucleotideSupport,
      maximumNucleotideSupport: nucleotideSupport.reduce(function (maximum, value) { return Math.max(maximum, value); }, 0)
    };
  }

  // Both pair kernels supply the raw count for each pair of this candidate,
  // not the transformed CPLfold bonus at that position in the matrix.
  function rawNucleotideSupport(result) {
    const values = Array(result.sequence.length).fill(0);
    result.pairs.forEach(function (pair, index) {
      values[pair.left - 1] = values[pair.right - 1] = result.comradesPairCounts[index];
    });
    return values;
  }

  function pairCountSource(result) {
    if (result.evidence.pairCounter === "host-supplied evidencePairs") return "host-supplied";
    const kernel = result.evidence.supportKernel;
    if (!kernel) return "RNAduplex";
    return globalThis.Hyb2SupportKernels.options.find(option => option.value === kernel)?.pairModel || "recorded pair";
  }

  function evidenceModel(result) {
    if (Array.isArray(result.comradesPairCounts)) return pairCountSource(result);
    // Before the pairModel field, standalone COMRADES and IRIS support used RNAcofold.
    return result.comradesEvidence?.pairModel || result.evidence?.pairModel || "RNAcofold";
  }

  return {
    originalLinkerLength: ORIGINAL_LINKER_LENGTH,
    originalEvidenceLimit: ORIGINAL_EVIDENCE_LIMIT,
    originalConstraintLimit: ORIGINAL_CONSTRAINT_LIMIT,
    prepareReferenceAssembly: prepareReferenceAssembly,
    diagnoseIrisRegion: diagnoseIrisRegion,
    mapCofoldPairs: mapCofoldPairs,
    aggregateEvidence: aggregateEvidence,
    selectFragmentEvidence: selectFragmentEvidence,
    mergeTouchingStems: mergeTouchingStems,
    stemsToConstraints: stemsToConstraints,
    expandConstraint: expandConstraint,
    flattenConstraintPairs: flattenConstraintPairs,
    validateConstraintSet: validateConstraintSet,
    seededShuffle: seededShuffle,
    indexPairSupport: indexPairSupport,
    pairScoreContribution: pairScoreContribution,
    scoreCapLabel: scoreCapLabel,
    pairCountSource: pairCountSource,
    evidenceModel: evidenceModel,
    rawNucleotideSupport: rawNucleotideSupport,
    scoreStructurePairs: scoreStructurePairs
  };
}));
