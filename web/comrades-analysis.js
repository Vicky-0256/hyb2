// Hyb2Comrades: the reference regions and HYB rows that CPLfold and
// CPLcofold fold, and the COMRADES score of their candidates.
//   prepareReferenceAssembly   one reference region, or two as strands A and
//                              B, with the forward HYB rows whose arms lie in them
//   pairScoreContribution, scoreCapLabel   Lau's bp_score rule (the catalog's
//                              comradesScore in support-kernels.js)
//   rawNucleotideSupport, pairCountSource, evidenceModel   each base's raw
//                              count and its pair model, for the views and the
//                              drawing editor's evidence colours
// The COMRADES and IRIS folding methods run in HYB2 Desktop and on the
// command line, not in the browser; the file keeps its name because other
// code loads it by that name.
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

    // Two regions follow each other with nothing between them.
    let preparedSequence = "";
    segments.forEach(function (segment) {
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

      const orientation = orientRecord(record, segments);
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
        twoEnd: second.preparedEnd
      });
    });

    return {
      sequence: preparedSequence,
      label: segments.map(function (segment) {
        return segment.rna + ":" + segment.referenceStart + "-" + segment.referenceEnd;
      }).join(" + "),
      segments: segments.map(copySegment),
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

  function forwardRecord(record) {
    return Number.isSafeInteger(record && record.rnaOneStart) &&
      Number.isSafeInteger(record && record.rnaOneEnd) &&
      Number.isSafeInteger(record && record.rnaTwoStart) &&
      Number.isSafeInteger(record && record.rnaTwoEnd) &&
      record.rnaOneStart <= record.rnaOneEnd &&
      record.rnaTwoStart <= record.rnaTwoEnd;
  }

  function orientRecord(record, segments) {
    const one = arm(record.rnaOne, record.rnaOneStart, record.rnaOneEnd);
    const two = arm(record.rnaTwo, record.rnaTwoStart, record.rnaTwoEnd);

    if (segments.length === 1) {
      if (armInSegment(one, segments[0]) && armInSegment(two, segments[0])) {
        return { first: one, second: two, firstSegment: segments[0], secondSegment: segments[0] };
      }
      return null;
    }

    if (armInSegment(one, segments[0]) && armInSegment(two, segments[1])) {
      return { first: one, second: two, firstSegment: segments[0], secondSegment: segments[1] };
    }
    if (armInSegment(two, segments[0]) && armInSegment(one, segments[1])) {
      // CPLcofold keeps the record's arm order, as hyb2_fold cofolded
      // them: RNAduplex can pair one&two differently from two&one.
      return { first: one, second: two, firstSegment: segments[1], secondSegment: segments[0] };
    }
    // a row with both arms on one strand
    const segment = segments.find(function (entry) {
      return armInSegment(one, entry) && armInSegment(two, entry);
    });
    if (segment) {
      return { first: one, second: two, firstSegment: segment, secondSegment: segment };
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
    prepareReferenceAssembly: prepareReferenceAssembly,
    pairScoreContribution: pairScoreContribution,
    scoreCapLabel: scoreCapLabel,
    pairCountSource: pairCountSource,
    evidenceModel: evidenceModel,
    rawNucleotideSupport: rawNucleotideSupport
  };
}));
