"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repository = path.resolve(__dirname, "..", "..");
const parserSource = fs.readFileSync(path.join(repository, "web", "parser.worker.js"), "utf8");
const context = vm.createContext({
  Number,
  String,
  Boolean,
  Object,
  Array,
  Math,
  RegExp,
  Intl,
  TextDecoder,
  self: { postMessage: function () {} }
});

vm.runInContext(parserSource, context, { filename: "parser.worker.js" });

function line(options) {
  const value = Object.assign({
    id: "read_1",
    sequence: "ACGUACGU",
    dg: "-4.2",
    rnaOne: "RNA_A",
    oneStart: 1,
    oneEnd: 2,
    rnaTwo: "RNA_A",
    twoStart: 5,
    twoEnd: 6,
    overlap: "0",
    type: "Type_1"
  }, options || {});

  return [
    value.id,
    value.sequence,
    value.dg,
    value.rnaOne,
    "1",
    "4",
    String(value.oneStart),
    String(value.oneEnd),
    "1e-4",
    value.rnaTwo,
    "5",
    "8",
    String(value.twoStart),
    String(value.twoEnd),
    "2e-4",
    value.overlap,
    value.type
  ].join("\t");
}

function parse(text, lineNumber) {
  return context.parseRecord(text, lineNumber || 1);
}

// Canonical 17-column HYB semantics: overlap and type must not become support.
const canonical = parse(line({ id: "read_12_lane7", overlap: "7", type: "Type_9" }));
assert.equal(canonical.ok, true);
assert.equal(canonical.record.inputLayout, "hyb2_17_column");
assert.equal(canonical.record.supportCount, 1);
assert.equal(canonical.record.overlapScore, 7);
assert.equal(canonical.record.chimeraType, "Type_9");
assert.equal(canonical.record.chimeraTypeSource, "column_17");
assert.equal(parse(line({ dg: "   " })).record.dg, null);
assert.equal(parse(line({ dg: "0" })).record.dg, 0);
assert.equal(canonical.record.rawReadCount, 12);
assert.equal(canonical.record.isHomodimer, true);
// The documented terminal count wins over underscores in the original read
// name; nonnumeric trailing metadata keeps the older read_12_lane7 convention.
for (const [id, count] of [["sample_read_7", 7], ["sample_2_7", 7], ["read_12_lane7", 12],
  ["read", null], ["sample_2_0", null], ["sample_2_9007199254740992", null]]) {
  assert.equal(parse(line({ id })).record.rawReadCount, count, id);
}
// Real sam2hyb output: an empty column 16, then overlap and chimera type (18 fields).
const sam2hybColumns = line({ overlap: "-3", type: "Type_2" }).split("\t");
sam2hybColumns.splice(15, 0, "");
const sam2hyb = parse(sam2hybColumns.join("\t"));
assert.equal(sam2hyb.ok, true);
assert.equal(sam2hyb.record.inputLayout, "hyb2_sam2hyb_18_column");
assert.equal(sam2hyb.record.overlapScore, -3);
assert.equal(sam2hyb.record.chimeraType, "Type_2");
assert.equal(sam2hyb.record.chimeraTypeSource, "column_18");
assert.equal(parse([...sam2hybColumns.slice(0, 17), ""].join("\t")).record.chimeraTypeSource, "inferred");
assert.equal(sam2hyb.record.supportCount, 1);
const sam2hybInter = line({ rnaTwo: "RNA_B", overlap: ".", type: "Intermolecular" }).split("\t");
sam2hybInter.splice(15, 0, "");
assert.equal(parse(sam2hybInter.join("\t")).record.chimeraType, "Intermolecular");
assert.equal(parse(sam2hybInter.join("\t")).record.overlapScore, null);
const canonicalCountLikeOverlap = parse(line({ overlap: "count_total=7", type: "Type_1" }));
assert.equal(canonicalCountLikeOverlap.ok, true);
assert.equal(canonicalCountLikeOverlap.record.supportCount, 1,
  "a standard 17-column row must never reinterpret column 16 as legacy cluster support");
assert.equal(canonicalCountLikeOverlap.record.supportSource, "row");
assert.equal(canonicalCountLikeOverlap.record.overlapScore, null);
const canonicalWithTrailingMetadata = parse(line({ overlap: "3", type: "Type_1" }) + "\tcount_total=99");
assert.equal(canonicalWithTrailingMetadata.record.supportCount, 1,
  "trailing legacy metadata must not alter standard-row weighting");

// Legacy 16-column count annotations keep their established support semantics.
const legacyColumns = line({ id: "legacy_4", overlap: "9", type: "Type_1" }).split("\t");
legacyColumns.length = 16;
const legacy = parse(legacyColumns.join("\t"));
assert.equal(legacy.ok, true);
assert.equal(legacy.record.inputLayout, "legacy_clustered");
assert.equal(legacy.record.supportCount, 9);
assert.equal(legacy.record.overlapScore, null);
assert.equal(legacy.record.rawReadCount, 4);
assert.equal(legacy.record.isHomodimer, false);

const metadataColumns = line({ overlap: "count_total=7", type: "Type_1" }).split("\t");
metadataColumns.length = 16;
const metadataSupport = parse(metadataColumns.join("\t"));
assert.equal(metadataSupport.ok, true);
assert.equal(metadataSupport.record.supportCount, 7);
assert.equal(metadataSupport.record.supportSource, "count_metadata");
["count_total=2.5", "count_total=0", "count_total=" + "9".repeat(400)].forEach(function (metadata) {
  const columns = line({ overlap: metadata, type: "Type_1" }).split("\t");
  columns.length = 16;
  const invalidMetadata = parse(columns.join("\t"));
  assert.equal(invalidMetadata.ok, false, metadata + " must not enter cluster-support totals");
  assert.match(invalidMetadata.error.error, /positive safe integer/);
});
const unsupportedCountAlias = line({ overlap: "count=9", type: "Type_1" }).split("\t");
unsupportedCountAlias.length = 16;
const unsupportedCountRecord = parse(unsupportedCountAlias.join("\t"));
assert.equal(unsupportedCountRecord.ok, true);
assert.equal(unsupportedCountRecord.record.supportCount, 1,
  "count= must not be interpreted as bundled HYB2 count_total metadata");

// A non-positive numeric column 16 cannot be a valid legacy count, so a
// truncated 16-column row retains it as a partial-HYB2 overlap score.
["0", "-4", "-2.5"].forEach(function (overlap) {
  const columns = line({ overlap: overlap }).split("\t");
  columns.length = 16;
  const partial = parse(columns.join("\t"));
  assert.equal(partial.ok, true);
  assert.equal(partial.record.inputLayout, "partial_hyb2");
  assert.equal(partial.record.overlapScore, Number(overlap));
  assert.equal(partial.record.supportCount, 1);
});
const overflowColumns = line({ overlap: "9".repeat(400) }).split("\t");
overflowColumns.length = 16;
const overflowLegacyCount = parse(overflowColumns.join("\t"));
assert.equal(overflowLegacyCount.ok, false, "an overflowing legacy count must not enter support totals");
assert.match(overflowLegacyCount.error.error, /safe positive-integer range/);

// Blank and dot dG values are missing, not zero-valued measurements.
["", ".", "   "].forEach(function (dg) {
  const parsed = parse(line({ dg: dg }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.record.dg, null);
  assert.equal(parsed.record.hasDg, false);
});
assert.equal(parse(line({ dg: "0" })).record.hasDg, true);

// HYB RNA coordinates are one-based and must never accept zero.
assert.equal(parse(line({ oneStart: 0 })).ok, false);
assert.equal(parse(line({ oneEnd: 0 })).ok, false);
assert.equal(parse(line({ twoStart: 0 })).ok, false);
assert.equal(parse(line({ twoEnd: 0 })).ok, false);

// Match all 13 ordered branches in bin/hyb_chim_types.awk.
const typeCases = [
  ["Type_1", 1, 2, 5, 6],
  ["Type_2", 7, 8, 3, 4],
  ["Type_3", 1, 4, 3, 6],
  ["Type_4", 1, 6, 3, 6],
  ["Type_5", 1, 7, 3, 6],
  ["Type_6", 3, 7, 3, 6],
  ["Type_7", 4, 7, 3, 6],
  ["Type_8", 3, 6, 3, 6],
  ["Type_9", 4, 6, 3, 6],
  ["Type_10", 3, 5, 3, 6],
  ["Type_11", 4, 5, 3, 6],
  ["Type_12", 1, 3, 3, 6],
  ["Type_13", 6, 7, 3, 6]
];

typeCases.forEach(function (entry) {
  assert.equal(
    context.inferChimeraType("RNA_A", entry[1], entry[2], "RNA_A", entry[3], entry[4]),
    entry[0]
  );
});
assert.equal(context.inferChimeraType("RNA_A", 1, 2, "RNA_B", 5, 6), "Intermolecular");

// Raw-read provenance is independent of row/support weighting and homodimers.
const summary = context.createSummary({ name: "fixture.hyb", size: 100 });
[
  parse(line({ id: "alpha_12", overlap: "5", type: "Type_1" })).record,
  parse(line({ id: "beta_3", overlap: "4.9", type: "Type_1" })).record,
  parse(line({ id: "not_canonical", rnaTwo: "RNA_B", overlap: "8", type: "Intermolecular" })).record
].forEach(function (record) {
  context.addRecord(summary, record);
});

assert.equal(summary.validRecords, 3);
assert.equal(summary.supportInteractions, 3);
assert.equal(summary.rawReadInteractions, 15);
assert.equal(summary.rawReadCountRecords, 2);
assert.equal(summary.homodimerRecords, 1);
assert.equal(summary.homodimerRawReads, 12);
assert.equal(summary.homodimerRawReadCountRecords, 1);
context.finalizeSummary(summary);
assert.equal(summary.pairCounts.find(item => item.rnaTwo === "RNA_B").rawReads, null);
const unknown = context.createSummary({ name: "unknown.hyb", size: 100 });
context.addRecord(unknown, parse(line({ id: "unknown", overlap: "5" })).record);
context.finalizeSummary(unknown);
assert.equal(unknown.rawReadInteractions, null);
assert.equal(unknown.homodimerRawReads, null);
assert.equal(unknown.rnaCounts[0].rawReads, null);
const pair = summary.pairCounts.find(function (item) { return item.rnaOne === "RNA_A" && item.rnaTwo === "RNA_A"; });
assert.equal(pair.rawReads, 15);
assert.equal(pair.rawReadCountRecords, 2);
const rnaA = summary.rnaCounts.find(function (item) { return item.name === "RNA_A"; });
assert.equal(rnaA.rawReads, 30, "same-RNA records contribute one arm count for each arm");
assert.equal(rnaA.rawReadCountRecords, 4);

// Invalid-row totals remain complete while detail storage is explicitly
// bounded and labelled as a sample for browser memory safety.
const invalidSummary = context.createSummary({ name: "invalid-fixture.hyb", size: 1 });
for (let index = 1; index <= 250; index += 1) {
  invalidSummary.invalidRecords += 1;
  context.addError(invalidSummary, { line: index, error: "fixture", content: "bad" });
}
context.finalizeSummary(invalidSummary);
assert.equal(invalidSummary.errors.length, 100);
assert.equal(invalidSummary.errorSampleCount, 100);
assert.equal(invalidSummary.omittedErrorCount, 150);
assert.equal(invalidSummary.errorSampleTruncated, true);

// gzip input: recognised by its magic bytes and decompressed in the worker;
// progress counts compressed bytes
async function parseFile(file, globals, type) {
  const workerContext = vm.createContext(Object.assign({ TextDecoder, self: { postMessage: function () {} } }, globals || {}));
  vm.runInContext(parserSource, workerContext, { filename: "parser.worker.js" });
  const progress = [];
  return new Promise(function (resolve, reject) {
    workerContext.self.postMessage = function (message) {
      if (message.type === "progress") progress.push(message);
      if (message.type === "complete" || message.type === "text") resolve({ message: message, progress: progress });
      if (message.type === "error") reject(new Error(message.message));
    };
    workerContext.self.onmessage({ data: { file: file, type: type } });
  });
}

(async function () {
  const text = [line({ id: "1_3" }), line({ id: "2_5", rnaTwo: "RNA_B" }), "# comment", line({ id: "3_1" })].join("\n") + "\n";
  const gzip = require("node:zlib").gzipSync(Buffer.from(text));
  const streams = { TransformStream: TransformStream, DecompressionStream: DecompressionStream };
  const plain = await parseFile(new File([text], "fixture.hyb"), streams);
  const packed = await parseFile(new File([gzip], "fixture.hyb.gz"), streams);
  assert.equal(packed.message.summary.validRecords, 3);
  assert.equal(packed.message.summary.skippedCommentLines, 1);
  assert.equal(JSON.stringify(packed.message.records.map(function (r) { return r.id; })), JSON.stringify(plain.message.records.map(function (r) { return r.id; })));
  assert.ok(packed.progress.every(function (m) { return m.processedBytes <= gzip.length; }), "gzip progress counts compressed bytes");
  // a .gz name that is already plain text (a server that decoded it) parses as text
  const decoded = await parseFile(new File([text], "fixture.hyb.gz"), streams);
  assert.equal(decoded.message.summary.validRecords, 3);
  // multi-member gzip: `cat a.gz b.gz` (also the same member twice) and
  // bgzip/BGZF blocks lose no records; DecompressionStream alone stops (or
  // throws) at the end of the first member
  const zlib = require("node:zlib");
  const lines = [];
  for (let index = 0; index < 4000; index += 1) {
    lines.push(line({ id: (index + 1) + "_" + (1 + (index % 9)), rnaTwo: index % 3 ? "RNA_B" : "RNA_A" }));
  }
  const firstHalf = lines.slice(0, 1500).join("\n") + "\n";
  const secondHalf = lines.slice(1500).join("\n") + "\n";
  const ids = function (result) { return result.message.records.map(function (r) { return r.id; }).join(","); };
  const reference = await parseFile(new File([firstHalf + secondHalf], "all.hyb"), streams);
  const joined = Buffer.concat([zlib.gzipSync(Buffer.from(firstHalf)), zlib.gzipSync(Buffer.from(secondHalf))]);
  const joinedResult = await parseFile(new File([joined], "joined.hyb.gz"), streams);
  assert.equal(joinedResult.message.summary.validRecords, 4000, "both members of cat a.gz b.gz are read");
  assert.equal(ids(joinedResult), ids(reference));
  assert.ok(joinedResult.progress.every(function (m) { return m.processedBytes <= joined.length; }));
  const twice = Buffer.concat([zlib.gzipSync(Buffer.from(firstHalf)), zlib.gzipSync(Buffer.from(firstHalf)), zlib.gzipSync(Buffer.from(secondHalf)), Buffer.alloc(512)]);
  const twiceResult = await parseFile(new File([twice], "twice.hyb.gz"), streams);
  assert.equal(twiceResult.message.summary.validRecords, 5500, "a repeated member and zero padding are handled");
  // BGZF: blocks of <= 64 KB input, each a gzip member with a BC extra field
  const bgzf = function (text) {
    const source = Buffer.from(text);
    const blocks = [];
    for (let at = 0; at <= source.length; at += 20000) {
      const deflated = zlib.deflateRawSync(source.subarray(at, Math.min(source.length, at + 20000)));
      const header = Buffer.from([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 0xff, 6, 0, 66, 67, 2, 0, 0, 0]);
      header.writeUInt16LE(header.length + deflated.length + 8 - 1, 16);
      const trailer = Buffer.alloc(8);
      trailer.writeUInt32LE(zlib.crc32 ? zlib.crc32(source.subarray(at, Math.min(source.length, at + 20000))) : 0, 0);
      trailer.writeUInt32LE(Math.min(source.length, at + 20000) - at, 4);
      blocks.push(header, deflated, trailer);
    }
    return Buffer.concat(blocks);
  };
  if (zlib.crc32) {
    const blocked = bgzf(firstHalf + secondHalf);
    assert.ok(zlib.gunzipSync(blocked).toString() === firstHalf + secondHalf, "the BGZF fixture is valid gzip");
    const blockedResult = await parseFile(new File([blocked], "blocked.hyb.gz"), streams);
    assert.equal(blockedResult.message.summary.validRecords, 4000, "every BGZF block is read");
    assert.equal(ids(blockedResult), ids(reference));
    // BGZF followed by an ordinary member
    const mixed = Buffer.concat([bgzf(firstHalf), zlib.gzipSync(Buffer.from(secondHalf))]);
    assert.equal(ids(await parseFile(new File([mixed], "mixed.hyb.gz"), streams)), ids(reference));
  }
  // Runtimes differ in how much output DecompressionStream hands over before
  // it raises at the end of the first member (Node 26 all of it; the CI
  // runner's Node raised with output still held back). The worst case, no
  // output at all before the error, must lose nothing either.
  class WithholdingDecompressionStream {
    constructor(format) {
      const parts = [];
      const stream = new TransformStream({
        transform: function (chunk) { parts.push(chunk); },
        flush: async function (controller) {
          const out = [];
          const reader = new Blob(parts).stream().pipeThrough(new DecompressionStream(format)).getReader();
          while (true) {
            const next = await reader.read(); // throws before anything is enqueued
            if (next.done) break;
            out.push(next.value);
          }
          out.forEach(function (chunk) { controller.enqueue(chunk); });
        }
      });
      this.writable = stream.writable;
      this.readable = stream.readable;
    }
  }
  const withholding = { TransformStream: TransformStream, DecompressionStream: WithholdingDecompressionStream };
  assert.equal(ids(await parseFile(new File([joined], "joined.hyb.gz"), withholding)), ids(reference),
    "cat a.gz b.gz is read when the decompressor raises before handing over the first member's output");
  assert.equal((await parseFile(new File([twice], "twice.hyb.gz"), withholding)).message.summary.validRecords, 5500);
  await assert.rejects(parseFile(new File([joined.subarray(0, joined.length - 40)], "cut.hyb.gz"), withholding));
  // The other way round (the CI runner's Node): read on through every member
  // as zlib does, and raise only at trailing zero padding.
  class ConcatenatingDecompressionStream {
    constructor() {
      const parts = [];
      const stream = new TransformStream({
        transform: function (chunk) { parts.push(Buffer.from(chunk)); },
        flush: function (controller) {
          const all = Buffer.concat(parts);
          controller.enqueue(new Uint8Array(zlib.gunzipSync(all)));
          let end = all.length;
          while (end > 0 && all[end - 1] === 0) end -= 1;
          if (all.length - end > 8) throw new Error("Trailing junk found after the end of the compressed stream");
        }
      });
      this.writable = stream.writable;
      this.readable = stream.readable;
    }
  }
  const concatenating = { TransformStream: TransformStream, DecompressionStream: ConcatenatingDecompressionStream };
  assert.equal(ids(await parseFile(new File([joined], "joined.hyb.gz"), concatenating)), ids(reference),
    "cat a.gz b.gz is read once when the decompressor reads on through members");
  assert.equal((await parseFile(new File([twice], "twice.hyb.gz"), concatenating)).message.summary.validRecords, 5500,
    "members are not read twice when the decompressor reads on through them and raises at the padding");
  // Zero padding after the last member can be any length (tar and tape
  // blocking, disk images): well past 64 KB, and past the 1 MB the parser
  // reads at a time when it looks for where the padding starts. One member
  // and several, under each decompressor behaviour.
  const single = zlib.gzipSync(Buffer.from(firstHalf + secondHalf));
  const decompressors = [["native", streams], ["withholding", withholding], ["concatenating", concatenating]];
  for (const zeros of [512, 70000, 200000, 1024 * 1024 + 3]) {
    for (const [members, body] of [[1, single], [2, joined]]) {
      for (const [name, globals] of decompressors) {
        const padded = Buffer.concat([body, Buffer.alloc(zeros)]);
        assert.equal(ids(await parseFile(new File([padded], "padded.hyb.gz"), globals)), ids(reference),
          members + " gzip member(s) followed by " + zeros + " zero bytes are read (" + name + " decompressor)");
      }
    }
  }
  // an empty last member ends in 9 zero bytes of its own, which run into the padding
  for (const zeros of [512, 70000]) {
    const padded = Buffer.concat([single, zlib.gzipSync(Buffer.alloc(0)), Buffer.alloc(zeros)]);
    assert.equal(ids(await parseFile(new File([padded], "padded.hyb.gz"), streams)), ids(reference),
      "an empty member followed by " + zeros + " zero bytes is read");
    assert.equal(ids(await parseFile(new File([padded], "padded.hyb.gz"), withholding)), ids(reference));
  }
  // zeros between members are not padding: still an error
  await assert.rejects(parseFile(new File([Buffer.concat([single, Buffer.alloc(70000), single])], "gap.hyb.gz"), streams));
  // a truncated member still fails loudly
  await assert.rejects(parseFile(new File([joined.subarray(0, joined.length - 40)], "cut.hyb.gz"), streams));
  // without DecompressionStream a gzip file gets a clear error
  await assert.rejects(parseFile(new File([gzip], "fixture.hyb.gz")), /cannot decompress gzip files/);

  // Batch exports use the same decoder through the worker's read-text
  // message, retaining the exact source rather than reconstructing records.
  const exportSource = "\ufeff" + line({ id: "red" }) + "\r\n# retained 🧬\n\ninvalid\trow\r\n" + line({ id: "blue" });
  const exportBytes = Buffer.from(exportSource);
  const split = exportBytes.indexOf(Buffer.from("🧬")) + 1;
  const exportGzip = zlib.gzipSync(exportBytes);
  const exportMembers = Buffer.concat([zlib.gzipSync(exportBytes.subarray(0, split)), zlib.gzipSync(exportBytes.subarray(split)), Buffer.alloc(512)]);
  for (const [name, body] of [["source.hyb", exportBytes], ["source.hyb.gz", exportGzip], ["gzip.hyb", exportGzip], ["decoded.hyb.gz", exportBytes], ["members.hyb.gz", exportMembers]]) {
    const file = new File([body], name);
    const imported = await parseFile(file, streams);
    assert.equal(imported.message.summary.validRecords, 2);
    assert.equal(imported.message.records[0].id, "red", "the initial BOM is not part of the record ID");
    assert.equal(imported.message.records[1].lineNumber, 5);
    const output = await parseFile(file, streams, "read-text");
    assert.equal(output.message.type, "text");
    assert.equal(output.message.text, exportSource, name + " preserves BOM, UTF-8 across members, CRLF/LF, comments and invalid rows");
  }
  if (zlib.crc32) assert.equal((await parseFile(new File([bgzf(exportSource)], "blocks.hyb.gz"), streams, "read-text")).message.text, exportSource);
  for (const globals of [withholding, concatenating]) {
    assert.equal((await parseFile(new File([exportMembers], "members.hyb.gz"), globals, "read-text")).message.text, exportSource);
  }
  await assert.rejects(parseFile(new File([exportGzip.subarray(0, exportGzip.length - 3)], "cut.hyb.gz"), streams, "read-text"));
  await assert.rejects(parseFile(new File([exportGzip, "junk"], "junk.hyb.gz"), streams, "read-text"));
  await assert.rejects(parseFile(new File([exportGzip], "unsupported.hyb.gz"), {}, "read-text"), /cannot decompress gzip files/);
  await assert.rejects(parseFile(null, streams, "read-text"), /No file/);
  process.stdout.write("parser-contract: ok\n");
})().catch(function (error) {
  process.stderr.write((error && error.stack) || String(error));
  process.exit(1);
});
