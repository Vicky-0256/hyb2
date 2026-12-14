/* HYB2 Web Lite: all file parsing runs in this dedicated browser worker. */

const ERROR_SAMPLE_LIMIT = 100;
const PROGRESS_INTERVAL = 2000;
const NUMBER_SYNTAX = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

self.onmessage = async function (event) {
  const file = event.data && event.data.file;

  if (!file) {
    self.postMessage({
      type: "error",
      message: "No file was received by the local parser."
    });
    return;
  }

  try {
    // Batch exports need the original text, including unparsed lines. Use
    // exactly the import decoder (magic bytes, gzip members and BGZF), in a
    // disposable worker so cancelling a batch also stops source decoding.
    if (event.data.type === "read-text") {
      const chunks = [];
      await readFileInChunks(file, function (text) { chunks.push(text); });
      self.postMessage({ type: "text", text: chunks.join("") });
      return;
    }

    const summary = createSummary(file);
    let pending = "";
    let lineNumber = 0;
    let recordsSinceProgress = 0;

    function consumeLine(rawLine) {
      lineNumber += 1;
      summary.totalLines = lineNumber;
      const line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, "") : rawLine;

      if (!line.trim()) {
        summary.skippedBlankLines += 1;
        return;
      }

      if (/^\s*#/.test(line)) {
        summary.skippedCommentLines += 1;
        return;
      }

      const parsed = parseRecord(line, lineNumber);

      if (!parsed.ok) {
        summary.invalidRecords += 1;
        addError(summary, parsed.error);
        return;
      }

      addRecord(summary, parsed.record);
      recordsSinceProgress += 1;

      if (recordsSinceProgress >= PROGRESS_INTERVAL) {
        recordsSinceProgress = 0;
        self.postMessage({
          type: "progress",
          stage: "Parsing HYB records",
          percent: 0,
          parsedRecords: summary.validRecords,
          processedBytes: summary.processedBytes,
          totalBytes: file.size
        });
      }
    }

    await readFileInChunks(file, function (text, processedBytes) {
      summary.processedBytes = processedBytes;
      const combined = pending + text;
      const lines = combined.split(/\r?\n/);
      pending = lines.pop() || "";

      for (let index = 0; index < lines.length; index += 1) {
        consumeLine(lines[index]);
      }

      self.postMessage({
        type: "progress",
        stage: "Parsing HYB records",
        percent: file.size ? Math.min(94, Math.round((processedBytes / file.size) * 94)) : 0,
        parsedRecords: summary.validRecords,
        processedBytes: processedBytes,
        totalBytes: file.size
      });
    });

    if (pending.length > 0) {
      consumeLine(pending);
    }

    summary.processedBytes = file.size;
    const records = summary.records;
    finalizeSummary(summary);
    delete summary.records;

    self.postMessage({
      type: "complete",
      summary: summary,
      records: records
    });
  } catch (error) {
    self.postMessage({
      type: "error",
      message: error && error.message ? error.message : "The local parser could not read this file."
    });
  }
};

// gzip input (.hyb.gz) is recognised by its magic bytes, so a server that
// already decoded a .gz download (Content-Encoding) is read as plain text
async function isGzip(file) {
  if (typeof file.slice !== "function" || file.size < 2) {
    return false;
  }
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  return head[0] === 0x1f && head[1] === 0x8b;
}

// A gzip file can hold several members back to back: bgzip output (BGZF,
// blocks of at most 64 KB) or `cat a.gz b.gz`. DecompressionStream reads one
// member and then errors on the bytes after it, so members are decompressed
// one at a time. BGZF blocks state their own length (BSIZE); for any other
// member the end is the first gzip trailer after it whose ISIZE equals the
// output length just read and that is followed by the end of the file,
// another gzip header or zero padding.
const GZIP_TRAILER_SCAN_BYTES = 4 * 1024 * 1024;
const BGZF_READ_BYTES = 4 * 1024 * 1024;
const ZERO_PADDING_SCAN_BYTES = 1024 * 1024;
// the most zero bytes a member can end in: the 8 trailer bytes (CRC-32 and
// ISIZE of an empty member) and up to 2 bytes of an end-of-block code
const GZIP_MEMBER_ZERO_TAIL_BYTES = 10;

async function readGzipMembers(file, onBytes) {
  // looked for at most once per file, and only when a member's end has to be
  // searched for
  let padding = null;
  const paddingStart = function () {
    if (padding === null) {
      padding = zeroPaddingStart(file);
    }
    return padding;
  };
  let memberStart = 0;
  while (memberStart < file.size) {
    const head = new Uint8Array(await file.slice(memberStart, Math.min(file.size, memberStart + 18)).arrayBuffer());
    if (head.length >= 18 && bgzfBlockSize(head, 0)) {
      memberStart = await readBgzfBlocks(file, memberStart, onBytes);
    } else if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
      memberStart = await readGzipMember(file, memberStart, onBytes, paddingStart);
    } else if (await isZeroPadding(file, memberStart)) {
      return;
    } else {
      throw new Error((file.name || "The file") + " has data after its last gzip member that is not gzip; decompress it with gunzip and load the text file.");
    }
  }
}

// BSIZE + 1 of the BGZF block at bytes[at], or 0 when it is not one (the BC
// extra subfield comes first, as bgzip and htslib write it).
function bgzfBlockSize(bytes, at) {
  if (bytes[at] !== 0x1f || bytes[at + 1] !== 0x8b || bytes[at + 2] !== 8 || !(bytes[at + 3] & 4)) {
    return 0;
  }
  const extraLength = bytes[at + 10] | (bytes[at + 11] << 8);
  if (extraLength < 6 || bytes[at + 12] !== 66 || bytes[at + 13] !== 67 || bytes[at + 14] !== 2 || bytes[at + 15] !== 0) {
    return 0;
  }
  return (bytes[at + 16] | (bytes[at + 17] << 8)) + 1;
}

// Decompresses consecutive BGZF blocks from start (a few MB at a time, the
// blocks of one read in parallel); returns where the first non-BGZF member
// begins, or file.size.
async function readBgzfBlocks(file, start, onBytes) {
  let offset = start;
  while (offset < file.size) {
    const buffer = new Uint8Array(await file.slice(offset, Math.min(file.size, offset + BGZF_READ_BYTES)).arrayBuffer());
    const blocks = [];
    let at = 0;
    let other = false;
    while (at + 18 <= buffer.length) {
      const size = bgzfBlockSize(buffer, at);
      if (!size) {
        other = true;
        break;
      }
      if (at + size > buffer.length) {
        if (offset + at + size > file.size) {
          throw new Error((file.name || "The file") + " ends inside a BGZF block; the gzip file looks truncated.");
        }
        break;
      }
      blocks.push({ bytes: buffer.subarray(at, at + size), end: offset + at + size });
      at += size;
    }
    const outputs = await Promise.all(blocks.map(function (block) { return inflateGzipBytes(block.bytes); }));
    outputs.forEach(function (parts, index) {
      parts.forEach(function (part) { onBytes(part, blocks[index].end); });
    });
    offset += at;
    if (other || !blocks.length) {
      return offset;
    }
  }
  return offset;
}

// One complete gzip member held in memory, decompressed to its parts.
async function inflateGzipBytes(bytes) {
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const writing = writer.write(bytes).then(function () { return writer.close(); });
  writing.catch(function () {});
  const reader = stream.readable.getReader();
  const parts = [];
  while (true) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    parts.push(next.value);
  }
  await writing;
  return parts;
}

// Streams one gzip member from start; returns where the next member begins
// (file.size after the last one). paddingStart() resolves to where the file's
// trailing zero bytes begin.
async function readGzipMember(file, start, onBytes, paddingStart) {
  let fed = start;
  let produced = 0;
  const reader = file.slice(start).stream().pipeThrough(new TransformStream({
    transform: function (chunk, controller) {
      fed += chunk.byteLength;
      controller.enqueue(chunk);
    }
  })).pipeThrough(new DecompressionStream("gzip")).getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      produced += next.value.byteLength;
      onBytes(next.value, Math.min(fed, file.size));
    }
  } catch (error) {
    // the usual way a member that is followed by another one ends. Runtimes
    // differ in how much of the member's output they hand over before
    // raising (all of it, some or none), so the length read cannot locate the
    // trailer: the member is found by decompressing it alone, up to each
    // following gzip header in turn.
    const member = await gzipMemberByHeaders(file, start, fed, produced, onBytes, await paddingStart());
    if (member === null) {
      throw error;
    }
    return member;
  }
  // A decompressor that stops quietly at the first member's end would drop
  // the members after it, so check that the trailer really ends the file.
  if (await gzipTrailerEndsAt(file, file.size, produced)) {
    return file.size;
  }
  const end = await findGzipMemberEnd(file, start, fed, produced);
  return end === null ? file.size : end;
}

// The end of the member at start when the decompressor raised before handing
// over all of its output: the first following gzip header (or the end of the
// file, or zero padding) up to which the member decompresses cleanly on its
// own. The output past the produced bytes already passed on goes to onBytes.
// padding is where the file's trailing zero bytes begin. null when no such
// end exists (a damaged member).
async function gzipMemberByHeaders(file, start, limit, produced, onBytes, padding) {
  const top = Math.min(file.size, limit);
  for (let from = start + 18; from <= top; from += GZIP_TRAILER_SCAN_BYTES) {
    const to = Math.min(top, from + GZIP_TRAILER_SCAN_BYTES);
    const bytes = new Uint8Array(await file.slice(from, Math.min(file.size, to + 3)).arrayBuffer());
    for (let i = 0; from + i <= to; i += 1) {
      const p = from + i;
      const header = bytes[i] === 0x1f && bytes[i + 1] === 0x8b && bytes[i + 2] === 8;
      // the member may itself end in zero bytes (its length's high bytes; an
      // empty member's whole trailer and the last byte or two of its deflate
      // data), so its end can lie a few bytes into the zero run
      if (!header && p !== file.size && !(p >= padding && p <= padding + GZIP_MEMBER_ZERO_TAIL_BYTES)) {
        continue;
      }
      // a header byte pattern inside compressed data fails here and the scan
      // goes on; so does an end short of the output already passed on (a
      // decompressor that read on through later members before raising)
      if (await inflateRange(file, start, p, produced, null) >= produced) {
        await inflateRange(file, start, p, produced, onBytes);
        return p;
      }
    }
  }
  return null;
}

// Where the zero bytes that end the file begin (file.size when it does not
// end in zeros). The padding can be any length (tar and tape blocking, disk
// images), so the file is read backwards a chunk at a time until a non-zero
// byte turns up.
async function zeroPaddingStart(file) {
  let end = file.size;
  while (end > 0) {
    const from = Math.max(0, end - ZERO_PADDING_SCAN_BYTES);
    const bytes = new Uint8Array(await file.slice(from, end).arrayBuffer());
    let i = bytes.length;
    while (i > 0 && bytes[i - 1] === 0) {
      i -= 1;
    }
    if (i > 0) {
      return from + i;
    }
    end = from;
  }
  return 0;
}

// Decompresses file[start, end): the output length when it decompresses
// cleanly (one member, or several where the decompressor reads on through
// them), -1 when it does not. With onBytes, the output after the first skip
// bytes is passed on (progress at end).
async function inflateRange(file, start, end, skip, onBytes) {
  const reader = file.slice(start, end).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  let seen = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        return seen;
      }
      const chunk = next.value;
      if (onBytes && seen + chunk.byteLength > skip) {
        onBytes(seen >= skip ? chunk : chunk.subarray(skip - seen), end);
      }
      seen += chunk.byteLength;
    }
  } catch (error) {
    return -1;
  }
}

async function gzipTrailerEndsAt(file, end, produced) {
  if (end < 8) {
    return false;
  }
  const bytes = new Uint8Array(await file.slice(end - 4, end).arrayBuffer());
  return ((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0) === produced % 4294967296;
}

// The first end of a member starting at start, at or before limit (the
// decompressor stopped within the last chunks it was given, so the search
// starts GZIP_TRAILER_SCAN_BYTES before limit and widens back to start).
async function findGzipMemberEnd(file, start, limit, produced) {
  const isize = produced % 4294967296;
  const lowest = start + 20;
  let top = Math.min(file.size, limit);
  while (top >= lowest) {
    const from = Math.max(lowest, top - GZIP_TRAILER_SCAN_BYTES);
    // trailer ends p in [from, top]; read the 4 ISIZE bytes before and 3 after
    const sliceStart = from - 4;
    const bytes = new Uint8Array(await file.slice(sliceStart, Math.min(file.size, top + 3)).arrayBuffer());
    for (let p = from; p <= top; p += 1) {
      const i = p - sliceStart;
      if (((bytes[i - 4] | (bytes[i - 3] << 8) | (bytes[i - 2] << 16) | (bytes[i - 1] << 24)) >>> 0) !== isize) {
        continue;
      }
      if (p === file.size || bytes[i] === 0 || (bytes[i] === 0x1f && bytes[i + 1] === 0x8b && bytes[i + 2] === 8)) {
        return p;
      }
    }
    top = from - 1;
  }
  return null;
}

async function isZeroPadding(file, start) {
  for (let offset = start; offset < file.size; offset += BGZF_READ_BYTES) {
    const bytes = new Uint8Array(await file.slice(offset, Math.min(file.size, offset + BGZF_READ_BYTES)).arrayBuffer());
    for (let i = 0; i < bytes.length; i += 1) {
      if (bytes[i] !== 0) {
        return false;
      }
    }
  }
  return true;
}

async function readFileInChunks(file, onChunk) {
  // Preserve the BOM in source exports; consumeLine removes it for parsing.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const gzip = await isGzip(file);

  if (gzip && (typeof file.stream !== "function" || typeof DecompressionStream !== "function")) {
    throw new Error("This browser cannot decompress gzip files; decompress " + (file.name || "the file") + " first.");
  }

  if (gzip) {
    // progress counts compressed bytes read, so it stays within file.size
    await readGzipMembers(file, function (bytes, processedBytes) {
      onChunk(decoder.decode(bytes, { stream: true }), processedBytes);
    });
    const tail = decoder.decode();
    if (tail) {
      onChunk(tail, file.size);
    }
    return;
  }

  if (typeof file.stream === "function") {
    let processedBytes = 0;
    const reader = file.stream().getReader();

    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }

      processedBytes += next.value.byteLength;
      onChunk(decoder.decode(next.value, { stream: true }), processedBytes);
    }

    const tail = decoder.decode();
    if (tail) {
      onChunk(tail, file.size);
    }
    return;
  }

  const chunkSize = 1024 * 1024;
  let offset = 0;

  while (offset < file.size) {
    const slice = file.slice(offset, Math.min(offset + chunkSize, file.size));
    const buffer = await slice.arrayBuffer();
    offset += buffer.byteLength;
    onChunk(decoder.decode(buffer, { stream: offset < file.size }), offset);
  }

  const tail = decoder.decode();
  if (tail) {
    onChunk(tail, file.size);
  }
}

function createSummary(file) {
  return {
    fileName: file.name,
    fileSize: file.size,
    totalLines: 0,
    processedBytes: 0,
    validRecords: 0,
    invalidRecords: 0,
    skippedBlankLines: 0,
    skippedCommentLines: 0,
    supportInteractions: 0,
    rawReadInteractions: null,
    rawReadCountRecords: 0,
    withDg: 0,
    supportMetadataRecords: 0,
    overlapScoreRecords: 0,
    canonicalRecords: 0,
    legacyClusterRecords: 0,
    ambiguousColumn16Records: 0,
    inferredChimeraTypeRecords: 0,
    records: [],
    rnaMap: Object.create(null),
    pairMap: Object.create(null),
    rnaRecordCounts: Object.create(null),
    chimeraTypeMap: Object.create(null),
    intraRecords: 0,
    intraSupport: 0,
    interRecords: 0,
    interSupport: 0,
    homodimerRecords: 0,
    homodimerRawReads: null,
    homodimerRawReadCountRecords: 0,
    errorSampleLimit: ERROR_SAMPLE_LIMIT,
    errorSampleCount: 0,
    omittedErrorCount: 0,
    errorSampleTruncated: false,
    errors: []
  };
}

function parseRecord(line, lineNumber) {
  const columns = line.split("\t");

  if (columns.length < 15) {
    return invalid(lineNumber, "Expected at least 15 tab-separated columns", line);
  }

  const rnaOne = columns[3].trim();
  const rnaTwo = columns[9].trim();

  if (!rnaOne || !rnaTwo) {
    return invalid(lineNumber, "Missing RNA name", line);
  }

  const armOneStart = parseCoordinate(columns[6]);
  const armOneEnd = parseCoordinate(columns[7]);
  const armTwoStart = parseCoordinate(columns[12]);
  const armTwoEnd = parseCoordinate(columns[13]);

  if (
    armOneStart === null ||
    armOneEnd === null ||
    armTwoStart === null ||
    armTwoEnd === null ||
    armOneStart > armOneEnd ||
    armTwoStart > armTwoEnd
  ) {
    return invalid(lineNumber, "Invalid RNA coordinates", line);
  }

  const annotations = parseAnnotations(columns);
  if (annotations.invalidReason) {
    return invalid(lineNumber, annotations.invalidReason, line);
  }
  const dg = parseOptionalNumber(columns[2]);
  const sourceId = columns[0].trim();
  const rawReadCount = parseRawReadCount(sourceId);
  const isHomodimer = rnaOne === rnaTwo &&
    annotations.overlapScore !== null &&
    annotations.overlapScore >= 5;

  return {
    ok: true,
    record: {
      id: sourceId || "line_" + lineNumber,
      sequence: columns[1].trim(),
      dg: dg,
      rnaOne: rnaOne,
      rnaOneReadStart: parseOptionalNumber(columns[4]),
      rnaOneReadEnd: parseOptionalNumber(columns[5]),
      rnaOneStart: armOneStart,
      rnaOneEnd: armOneEnd,
      rnaOneEvalue: parseOptionalNumber(columns[8]),
      rnaTwo: rnaTwo,
      rnaTwoReadStart: parseOptionalNumber(columns[10]),
      rnaTwoReadEnd: parseOptionalNumber(columns[11]),
      rnaTwoStart: armTwoStart,
      rnaTwoEnd: armTwoEnd,
      rnaTwoEvalue: parseOptionalNumber(columns[14]),
      supportCount: annotations.supportCount,
      supportSource: annotations.supportSource,
      rawReadCount: rawReadCount,
      overlapScore: annotations.overlapScore,
      isHomodimer: isHomodimer,
      chimeraType: annotations.chimeraType || inferChimeraType(rnaOne, armOneStart, armOneEnd, rnaTwo, armTwoStart, armTwoEnd),
      chimeraTypeSource: annotations.chimeraType ? annotations.chimeraTypeSource : "inferred",
      inputLayout: annotations.inputLayout,
      ambiguousColumn16: annotations.ambiguousColumn16,
      hasDg: dg !== null,
      lineNumber: lineNumber,
      raw: line
    }
  };
}

function invalid(line, error, content) {
  return {
    ok: false,
    error: {
      line: line,
      error: error,
      content: content.slice(0, 600)
    }
  };
}

function parseCoordinate(value) {
  const trimmed = String(value || "").trim();

  if (!/^\d+$/.test(trimmed)) {
    return null;
  }

  const number = Number(trimmed);
  return Number.isSafeInteger(number) && number >= 1 ? number : null;
}

function parseRawReadCount(id) {
  const fields = String(id || "").trim().split("_");
  if (fields.length < 2) {
    return null;
  }
  // Prefer the terminal count; retain read_12_lane7-style legacy metadata.
  const value = /^\d+$/.test(fields[fields.length - 1]) ? fields[fields.length - 1] : fields[1];
  if (!/^\d+$/.test(value)) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 1 ? count : null;
}

function parseOptionalNumber(value) {
  const trimmed = String(value || "").trim();
  if (!NUMBER_SYNTAX.test(trimmed)) {
    return null;
  }

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseAnnotations(columns) {
  const tail = columns.slice(15).map(function (value) { return String(value || "").trim(); });
  const column16 = tail[0] || "";
  const column17 = tail[1] || "";
  const integerSyntax = /^\d+$/.test(column16);
  const integerValue = integerSyntax ? Number(column16) : null;
  const directInteger = Number.isSafeInteger(integerValue) ? integerValue : null;
  const numberSyntax = NUMBER_SYNTAX.test(column16);
  const numberValue = numberSyntax ? Number(column16) : null;
  const directNumber = Number.isFinite(numberValue) ? numberValue : null;

  // HYB2's documented current layout has 17 fields: column 16 is the
  // overlap score and column 17 is the chimera type. Older clustered files
  // instead have 15 fields plus a 16th count/count_total annotation.
  // sam2hyb itself writes 18 fields: txt2hyb.awk leaves an empty column 16,
  // so the overlap score and chimera type sit in columns 17 and 18.
  if (columns.length >= 18 && column16 === "") {
    return {
      supportCount: 1,
      supportSource: "row",
      overlapScore: parseOptionalNumber(tail[1] || ""),
      chimeraType: normaliseChimeraType(tail[2] || ""),
      chimeraTypeSource: "column_18",
      inputLayout: "hyb2_sam2hyb_18_column",
      ambiguousColumn16: false
    };
  }
  if (columns.length >= 17) {
    return {
      supportCount: 1,
      supportSource: "row",
      overlapScore: parseOptionalNumber(column16),
      chimeraType: normaliseChimeraType(column17),
      chimeraTypeSource: "column_17",
      inputLayout: "hyb2_17_column",
      ambiguousColumn16: false
    };
  }

  const metadataResult = findSupportMetadata(tail);
  if (metadataResult.invalidReason) {
    return { invalidReason: metadataResult.invalidReason };
  }
  const metadata = metadataResult.value;

  if (metadata !== null) {
    return {
      supportCount: metadata,
      supportSource: "count_metadata",
      overlapScore: null,
      chimeraType: "",
      inputLayout: "legacy_clustered",
      ambiguousColumn16: false
    };
  }

  if (columns.length === 16 && ((integerSyntax && directInteger === null) || (numberSyntax && directNumber === null))) {
    return {
      invalidReason: "Legacy column 16 count is outside the safe positive-integer range"
    };
  }

  if (directInteger !== null && directInteger > 0) {
    return {
      supportCount: directInteger,
      supportSource: "legacy_column_16_count",
      overlapScore: null,
      chimeraType: "",
      inputLayout: "legacy_clustered",
      ambiguousColumn16: true
    };
  }

  if (directNumber !== null) {
    return {
      supportCount: 1,
      supportSource: "row",
      overlapScore: directNumber,
      chimeraType: "",
      inputLayout: "partial_hyb2",
      ambiguousColumn16: false
    };
  }

  return {
    supportCount: 1,
    supportSource: "row",
    overlapScore: null,
    chimeraType: "",
    inputLayout: columns.length === 16 ? "legacy_unannotated" : "hyb_15_column",
    ambiguousColumn16: false
  };
}

function findSupportMetadata(values) {
  const joined = values.join(";");
  const match = joined.match(/(?:^|[;,\s])count_total\s*=\s*([^;,\s]+)(?=$|[;,\s])/i);
  if (!match) {
    return { value: null, invalidReason: "" };
  }
  if (!/^\d+$/.test(match[1])) {
    return { value: null, invalidReason: "count_total metadata must be a positive safe integer" };
  }
  const parsed = Number(match[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { value: null, invalidReason: "count_total metadata must be a positive safe integer" };
  }
  return { value: parsed, invalidReason: "" };
}

function normaliseChimeraType(value) {
  const type = String(value || "").trim();
  return !type || type === "." || /^na$/i.test(type) ? "" : type;
}

function inferChimeraType(rnaOne, startOne, endOne, rnaTwo, startTwo, endTwo) {
  if (rnaOne !== rnaTwo) {
    return "Intermolecular";
  }

  if (startOne < startTwo && endOne < startTwo) return "Type_1";
  if (startOne > endTwo && endOne > endTwo) return "Type_2";
  if (startOne < startTwo && endOne > startTwo && endOne < endTwo) return "Type_3";
  if (startOne < startTwo && endOne === endTwo) return "Type_4";
  if (startOne < startTwo && endOne > endTwo) return "Type_5";
  if (startOne === startTwo && endOne > endTwo) return "Type_6";
  if (startOne < endTwo && endOne > endTwo) return "Type_7";
  if (startOne === startTwo && endOne === endTwo) return "Type_8";
  if (startOne > startTwo && endOne === endTwo) return "Type_9";
  if (startOne === startTwo && endOne < endTwo) return "Type_10";
  if (startOne > startTwo && endOne < endTwo) return "Type_11";
  if (startOne < startTwo && endOne === startTwo) return "Type_12";
  if (startOne === endTwo && endOne > endTwo) return "Type_13";
  return "Unclassified intramolecular";
}

function addRecord(summary, record) {
  summary.records.push(record);
  summary.validRecords += 1;
  summary.supportInteractions += record.supportCount;

  if (record.rawReadCount !== null) {
    summary.rawReadInteractions = (summary.rawReadInteractions || 0) + record.rawReadCount;
    summary.rawReadCountRecords += 1;
  }

  if (record.hasDg) {
    summary.withDg += 1;
  }

  if (record.supportSource !== "row") {
    summary.supportMetadataRecords += 1;
  }

  if (record.overlapScore !== null) {
    summary.overlapScoreRecords += 1;
  }

  if (record.inputLayout === "hyb2_17_column" || record.inputLayout === "hyb2_sam2hyb_18_column") {
    summary.canonicalRecords += 1;
  }
  if (record.inputLayout === "legacy_clustered") {
    summary.legacyClusterRecords += 1;
  }
  if (record.ambiguousColumn16) {
    summary.ambiguousColumn16Records += 1;
  }
  if (record.chimeraTypeSource === "inferred") {
    summary.inferredChimeraTypeRecords += 1;
  }

  addRna(summary.rnaMap, record.rnaOne, record.supportCount, record.overlapScore, record.rawReadCount);
  addRna(summary.rnaMap, record.rnaTwo, record.supportCount, record.overlapScore, record.rawReadCount);

  const pair = normalisePair(record.rnaOne, record.rnaTwo);
  const existingPair = summary.pairMap[pair.key] || {
    rnaOne: pair.rnaOne,
    rnaTwo: pair.rnaTwo,
    records: 0,
    support: 0,
    rawReads: null,
    rawReadCountRecords: 0,
    overlapTotal: 0,
    overlapRecords: 0
  };

  existingPair.records += 1;
  const counts = summary.rnaRecordCounts;
  counts[record.rnaOne] = (counts[record.rnaOne] || 0) + 1;
  if (record.rnaTwo !== record.rnaOne) counts[record.rnaTwo] = (counts[record.rnaTwo] || 0) + 1;
  if (!summary.topRecordPair || existingPair.records > summary.topRecordPair.records) summary.topRecordPair = existingPair;
  existingPair.support += record.supportCount;
  if (record.rawReadCount !== null) {
    existingPair.rawReads = (existingPair.rawReads || 0) + record.rawReadCount;
    existingPair.rawReadCountRecords += 1;
  }
  if (record.overlapScore !== null) {
    existingPair.overlapTotal += record.overlapScore;
    existingPair.overlapRecords += 1;
  }
  summary.pairMap[pair.key] = existingPair;

  addChimeraType(summary.chimeraTypeMap, record.chimeraType, record.supportCount);

  if (record.rnaOne === record.rnaTwo) {
    summary.intraRecords += 1;
    summary.intraSupport += record.supportCount;
  } else {
    summary.interRecords += 1;
    summary.interSupport += record.supportCount;
  }

  if (record.isHomodimer) {
    summary.homodimerRecords += 1;
    if (record.rawReadCount !== null) {
      summary.homodimerRawReads = (summary.homodimerRawReads || 0) + record.rawReadCount;
      summary.homodimerRawReadCountRecords += 1;
    }
  }
}

function addRna(map, name, support, overlapScore, rawReadCount) {
  const existing = map[name] || { name: name, records: 0, support: 0, rawReads: null, rawReadCountRecords: 0, overlapTotal: 0, overlapRecords: 0 };
  existing.records += 1;
  existing.support += support;
  if (rawReadCount !== null) {
    existing.rawReads = (existing.rawReads || 0) + rawReadCount;
    existing.rawReadCountRecords += 1;
  }
  if (overlapScore !== null) {
    existing.overlapTotal += overlapScore;
    existing.overlapRecords += 1;
  }
  map[name] = existing;
}

function addChimeraType(map, type, support) {
  const name = type || "Unclassified";
  const existing = map[name] || { name: name, records: 0, support: 0 };
  existing.records += 1;
  existing.support += support;
  map[name] = existing;
}

function normalisePair(left, right) {
  return left.localeCompare(right) <= 0
    ? { rnaOne: left, rnaTwo: right, key: left + "\u0000" + right }
    : { rnaOne: right, rnaTwo: left, key: right + "\u0000" + left };
}

function addError(summary, error) {
  if (summary.errors.length < ERROR_SAMPLE_LIMIT) {
    summary.errors.push(error);
  }
}

function finalizeSummary(summary) {
  summary.errorSampleCount = summary.errors.length;
  summary.omittedErrorCount = Math.max(0, summary.invalidRecords - summary.errors.length);
  summary.errorSampleTruncated = summary.omittedErrorCount > 0;
  summary.rnaCounts = Object.keys(summary.rnaMap)
    .map(function (key) { return summary.rnaMap[key]; })
    .sort(function (left, right) { return right.support - left.support || left.name.localeCompare(right.name); })
    .slice(0, 10);

  summary.rnaNames = Object.keys(summary.rnaMap)
    .sort(function (left, right) { return left.localeCompare(right); });

  summary.pairCounts = Object.keys(summary.pairMap)
    .map(function (key) { return summary.pairMap[key]; })
    .sort(function (left, right) {
      return right.support - left.support ||
        left.rnaOne.localeCompare(right.rnaOne) ||
        left.rnaTwo.localeCompare(right.rnaTwo);
    })
    .slice(0, 10);

  summary.chimeraTypes = Object.keys(summary.chimeraTypeMap)
    .map(function (key) { return summary.chimeraTypeMap[key]; })
    .sort(function (left, right) { return right.records - left.records || left.name.localeCompare(right.name); });

  summary.uniqueRNAs = Object.keys(summary.rnaMap).length;
  summary.uniquePairs = Object.keys(summary.pairMap).length;
  delete summary.rnaMap;
  delete summary.pairMap;
  delete summary.chimeraTypeMap;
}
