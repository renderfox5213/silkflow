/**
 * muxer.js — zero-dependency container muxers for SilkFlow.
 *
 * WebCodecs hands us raw encoded video chunks, but not a playable file. This
 * module wraps those chunks in either:
 *
 *   • WebM  (EBML / Matroska subset) — VP9 or VP8 video
 *   • MP4   (ISO Base Media File Format) — H.264 / AVC video (AVCC + avcC)
 *
 * Both muxers copy each chunk's bytes up-front, so callers are free to close
 * the WebCodecs `EncodedVideoChunk` immediately after `addChunk()`.
 */

/* -------------------------------------------------------------------------- */
/*  Shared byte helpers                                                        */
/* -------------------------------------------------------------------------- */

const encoder = new TextEncoder();

/** @param {string} text @returns {Uint8Array} */
function ascii(text) {
  return encoder.encode(text);
}

/** @param {...number} values @returns {Uint8Array} */
function bytes(...values) {
  return new Uint8Array(values);
}

/** @param {number} value @returns {Uint8Array} */
function u8(value) {
  return new Uint8Array([value & 0xff]);
}

/** @param {number} value @returns {Uint8Array} */
function u16(value) {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

/** @param {number} value @returns {Uint8Array} */
function u24(value) {
  return new Uint8Array([(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

/** @param {number} value @returns {Uint8Array} */
function u32(value) {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

/** @param {number} value @returns {Uint8Array} signed 32-bit, two's complement */
function i32(value) {
  return u32(value >>> 0);
}

/** @param {number} value @returns {Uint8Array} unsigned 64-bit (big-endian) */
export function u64(value) {
  const out = new Uint8Array(8);
  const big = BigInt(Math.max(0, Math.round(value)));
  for (let i = 0; i < 8; i += 1) {
    out[7 - i] = Number((big >> BigInt(i * 8)) & 0xffn);
  }
  return out;
}

/** @param {number} value @returns {Uint8Array} IEEE-754 float64 (big-endian) */
function f64(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value, false);
  return out;
}

/**
 * Concatenate byte arrays / array buffers.
 * @param {Array<Uint8Array|ArrayBuffer|ArrayBufferView|null|undefined>} parts
 * @returns {Uint8Array}
 */
function concat(parts) {
  const chunks = parts
    .filter(Boolean)
    .map((part) => {
      if (part instanceof Uint8Array) return part;
      if (ArrayBuffer.isView(part)) return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
      return new Uint8Array(part);
    });
  let length = 0;
  for (const chunk of chunks) length += chunk.byteLength;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** @param {unknown} value @returns {Uint8Array|null} */
function toBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/** @param {string} name @param {Uint8Array|ArrayBuffer|ArrayBufferView} data @returns {Uint8Array} */
function copyChunkData(data) {
  const source = toBytes(data);
  if (!source) return new Uint8Array(0);
  const out = new Uint8Array(source.byteLength);
  out.set(source);
  return out;
}

/* -------------------------------------------------------------------------- */
/*  WebM / EBML muxer                                                          */
/* -------------------------------------------------------------------------- */

// EBML element IDs used below.
const ID = {
  EBML: 0x1a45dfa3,
  EBML_VERSION: 0x4286,
  EBML_READ_VERSION: 0x42f7,
  EBML_MAX_ID_LENGTH: 0x42f2,
  EBML_MAX_SIZE_LENGTH: 0x42f3,
  DOC_TYPE: 0x4282,
  DOC_TYPE_VERSION: 0x4287,
  DOC_TYPE_READ_VERSION: 0x4285,
  SEGMENT: 0x18538067,
  SEEK_HEAD: 0x114d9b74,
  SEEK: 0x4dbb,
  SEEK_ID: 0x53ab,
  SEEK_POSITION: 0x53ac,
  INFO: 0x1549a966,
  TIMECODE_SCALE: 0x2ad7b1,
  MUXING_APP: 0x4d80,
  WRITING_APP: 0x5741,
  DURATION: 0x4489,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_UID: 0x73c5,
  TRACK_TYPE: 0x83,
  FLAG_LACING: 0x9c,
  FLAG_DEFAULT: 0x88,
  LANGUAGE: 0x22b59c,
  CODEC_ID: 0x86,
  DEFAULT_DURATION: 0x23e383,
  VIDEO: 0xe0,
  PIXEL_WIDTH: 0xb0,
  PIXEL_HEIGHT: 0xba,
  DISPLAY_WIDTH: 0x54b0,
  DISPLAY_HEIGHT: 0x54ba,
  CLUSTER: 0x1f43b675,
  CLUSTER_TIMECODE: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  CUES: 0x1c53bb6b,
  CUE_POINT: 0xbb,
  CUE_TIME: 0xb3,
  CUE_TRACK_POSITIONS: 0xb7,
  CUE_TRACK: 0xf7,
  CUE_CLUSTER_POSITION: 0xf1,
};

/** @param {number} id @returns {Uint8Array} */
function ebmlId(id) {
  const out = [];
  let value = id;
  while (value > 0) {
    out.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return new Uint8Array(out);
}

/**
 * Encode an EBML variable-length integer (used for element data sizes).
 * The all-ones value is reserved for "unknown size", so it is avoided.
 * @param {number} value
 * @returns {Uint8Array}
 */
function ebmlSize(value) {
  let length = 1;
  while (length < 8 && value >= 2 ** (7 * length) - 1) length += 1;
  const out = new Uint8Array(length);
  let remaining = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  out[0] |= 1 << (8 - length);
  return out;
}

/** @param {number} value @param {number} [fixedLength=0] @returns {Uint8Array} */
function ebmlUintPayload(value, fixedLength = 0) {
  let length = fixedLength;
  if (!length) {
    length = 1;
    while (value >= 2 ** (8 * length)) length += 1;
  }
  const out = new Uint8Array(length);
  let remaining = Math.max(0, value);
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  return out;
}

/**
 * Build an EBML element: ID + VINT size + concatenated payload parts.
 * @param {number} id
 * @param {...(Uint8Array|ArrayBuffer)} parts
 * @returns {Uint8Array}
 */
function ebml(id, ...parts) {
  const body = concat(parts);
  return concat([ebmlId(id), ebmlSize(body.byteLength), body]);
}

/** @param {number} id @param {number} value @param {number} [fixed=0] */
function ebmlUint(id, value, fixed = 0) {
  return ebml(id, ebmlUintPayload(value, fixed));
}

/** @param {number} id @param {number} value */
function ebmlFloat(id, value) {
  return ebml(id, f64(value));
}

/** @param {number} id @param {string} value */
function ebmlString(id, value) {
  return ebml(id, ascii(value));
}

/** @param {number} id @param {Uint8Array} value */
function ebmlBinary(id, value) {
  return ebml(id, value);
}

const SIMPLE_BLOCK_MAX_RELATIVE_MS = 30000;
const CLUSTER_MAX_MS = 30000;

/**
 * Muxes VP9 or VP8 WebCodecs chunks into a seekable WebM file.
 *
 * Layout: EBML header · Segment · SeekHead · Info · Tracks · Clusters · Cues.
 * One cluster is opened per keyframe (or when the 16-bit relative timecode
 * would overflow). All cluster sizes are computed without copying frame data
 * again, keeping memory usage close to the size of the encoded output.
 */
export class WebMMuxer {
  /**
   * @param {object} options
   * @param {number} options.width
   * @param {number} options.height
   * @param {number} options.frameRate
   * @param {'V_VP9'|'V_VP8'} [options.codecId='V_VP9']
   */
  constructor({ width, height, frameRate, codecId = 'V_VP9' }) {
    this.width = width;
    this.height = height;
    this.frameRate = frameRate;
    this.codecId = codecId;
    this.clusters = [];
    this.currentCluster = null;
    this.durationMs = 0;
    this.frameCount = 0;
  }

  /**
   * Add one encoded video chunk. The chunk data is copied; the caller may
   * close the WebCodecs chunk right after this method returns.
   * @param {EncodedVideoChunk} chunk
   * @param {EncodedVideoChunkMetadata} [_metadata]
   */
  addChunk(chunk, _metadata) {
    const tsUs = Math.max(0, Math.round(chunk.timestamp));
    const tsMs = Math.round(tsUs / 1000);
    const isKey = chunk.type === 'key';
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);

    let cluster = this.currentCluster;
    const relative = cluster ? tsMs - cluster.timecode : Infinity;

    // Open a new cluster on keyframes (roughly every 2s from the export loop),
    // or when the signed 16-bit SimpleBlock timecode would overflow.
    if (!cluster || relative > CLUSTER_MAX_MS || (isKey && relative >= 750)) {
      cluster = {
        timecode: tsMs,
        bodyParts: [],
        bodyLength: 0,
        position: 0,
        totalLength: 0,
      };
      this.clusters.push(cluster);
      this.currentCluster = cluster;
    }

    const blockRelative = tsMs - cluster.timecode;
    if (blockRelative < 0 || blockRelative > SIMPLE_BLOCK_MAX_RELATIVE_MS) {
      // Non-monotonic timestamps should never reach the muxer; fail loudly
      // rather than silently producing an unplayable file.
      throw new Error('WebM muxer received out-of-order video timestamps.');
    }

    // SimpleBlock payload: track number VINT (0x81), int16 relative timecode,
    // flags (keyframe = 0x80, no lacing), then the raw frame payload.
    const header = new Uint8Array(4);
    header[0] = 0x81;
    header[1] = (blockRelative >>> 8) & 0xff;
    header[2] = blockRelative & 0xff;
    header[3] = isKey ? 0x80 : 0x00;

    const blockSize = 4 + data.byteLength;
    const blockEl = concat([ebmlId(ID.SIMPLE_BLOCK), ebmlSize(blockSize), header, data]);
    cluster.bodyParts.push(blockEl);
    cluster.bodyLength += blockEl.byteLength;

    const frameDurationMs = chunk.duration ? chunk.duration / 1000 : 1000 / this.frameRate;
    this.durationMs = Math.max(this.durationMs, tsMs + frameDurationMs);
    this.frameCount += 1;
  }

  /**
   * Finish the file.
   * @returns {Blob} `video/webm` blob
   */
  finalize() {
    if (!this.clusters.length) throw new Error('Cannot finalize WebM: no encoded frames were added.');

    // --- EBML header -------------------------------------------------------
    const ebmlHeader = ebml(
      ID.EBML,
      ebmlUint(ID.EBML_VERSION, 1),
      ebmlUint(ID.EBML_READ_VERSION, 1),
      ebmlUint(ID.EBML_MAX_ID_LENGTH, 4),
      ebmlUint(ID.EBML_MAX_SIZE_LENGTH, 8),
      ebmlString(ID.DOC_TYPE, 'webm'),
      ebmlUint(ID.DOC_TYPE_VERSION, 4),
      ebmlUint(ID.DOC_TYPE_READ_VERSION, 2),
    );

    // --- Info --------------------------------------------------------------
    // TimecodeScale = 1,000,000 ns, i.e. all cluster/block timecodes are in ms.
    const info = ebml(
      ID.INFO,
      ebmlUint(ID.TIMECODE_SCALE, 1_000_000),
      ebmlString(ID.MUXING_APP, 'SilkFlow'),
      ebmlString(ID.WRITING_APP, 'SilkFlow'),
      ebmlFloat(ID.DURATION, this.durationMs),
    );

    // --- Tracks ------------------------------------------------------------
    const video = ebml(
      ID.VIDEO,
      ebmlUint(ID.PIXEL_WIDTH, this.width),
      ebmlUint(ID.PIXEL_HEIGHT, this.height),
      ebmlUint(ID.DISPLAY_WIDTH, this.width),
      ebmlUint(ID.DISPLAY_HEIGHT, this.height),
    );
    const trackEntry = ebml(
      ID.TRACK_ENTRY,
      ebmlUint(ID.TRACK_NUMBER, 1),
      ebmlUint(ID.TRACK_UID, 1),
      ebmlUint(ID.TRACK_TYPE, 1), // 1 = video
      ebmlUint(ID.FLAG_LACING, 0),
      ebmlUint(ID.FLAG_DEFAULT, 1),
      ebmlString(ID.LANGUAGE, 'und'),
      ebmlString(ID.CODEC_ID, this.codecId),
      ebmlUint(ID.DEFAULT_DURATION, Math.round(1e9 / this.frameRate)),
      video,
    );
    const tracks = ebml(ID.TRACKS, trackEntry);

    // --- Finalize cluster byte sizes --------------------------------------
    let clustersLength = 0;
    for (const cluster of this.clusters) {
      const sizeBytes = ebmlSize(cluster.bodyLength);
      // ID(4) + size VINT + body
      cluster.totalLength = 4 + sizeBytes.byteLength + cluster.bodyLength;
      clustersLength += cluster.totalLength;
    }

    const infoLength = info.byteLength;
    const tracksLength = tracks.byteLength;

    // SeekHead has a fixed length because every SeekPosition is written as an
    // 8-byte integer. That lets us compute the layout in a single pass.
    const makeSeekHead = (infoPos, tracksPos, cuesPos) =>
      ebml(
        ID.SEEK_HEAD,
        ebml(ID.SEEK, ebmlBinary(ID.SEEK_ID, ebmlId(ID.INFO)), ebmlUint(ID.SEEK_POSITION, infoPos, 8)),
        ebml(ID.SEEK, ebmlBinary(ID.SEEK_ID, ebmlId(ID.TRACKS)), ebmlUint(ID.SEEK_POSITION, tracksPos, 8)),
        ebml(ID.SEEK, ebmlBinary(ID.SEEK_ID, ebmlId(ID.CUES)), ebmlUint(ID.SEEK_POSITION, cuesPos, 8)),
      );

    const seekHeadLength = makeSeekHead(0, 0, 0).byteLength;
    const infoPos = seekHeadLength;
    const tracksPos = infoPos + infoLength;
    const clustersStart = tracksPos + tracksLength;
    let cursor = clustersStart;
    for (const cluster of this.clusters) {
      cluster.position = cursor;
      cursor += cluster.totalLength;
    }
    const cuesPos = cursor;
    const seekHead = makeSeekHead(infoPos, tracksPos, cuesPos);

    // --- Cues (one entry per cluster) -------------------------------------
    const cues = ebml(
      ID.CUES,
      ...this.clusters.map((cluster) =>
        ebml(
          ID.CUE_POINT,
          ebmlUint(ID.CUE_TIME, cluster.timecode),
          ebml(ID.CUE_TRACK_POSITIONS, ebmlUint(ID.CUE_TRACK, 1), ebmlUint(ID.CUE_CLUSTER_POSITION, cluster.position, 8)),
        ),
      ),
    );

    // --- Segment -----------------------------------------------------------
    const segmentSize = seekHeadLength + infoLength + tracksLength + clustersLength + cues.byteLength;
    const blobParts = [
      ebmlHeader,
      ebmlId(ID.SEGMENT),
      ebmlSize(segmentSize),
      seekHead,
      info,
      tracks,
    ];

    for (const cluster of this.clusters) {
      blobParts.push(ebmlId(ID.CLUSTER), ebmlSize(cluster.bodyLength), ...cluster.bodyParts);
    }
    blobParts.push(cues);

    return new Blob(blobParts, { type: 'video/webm' });
  }
}

/* -------------------------------------------------------------------------- */
/*  MP4 / ISO BMFF muxer (H.264)                                               */
/* -------------------------------------------------------------------------- */

/**
 * Build an ISO BMFF box: 4-byte big-endian size + 4-char type + payload.
 * @param {string} type
 * @param {...(Uint8Array|null|undefined)} parts
 * @returns {Uint8Array}
 */
function box(type, ...parts) {
  const body = concat(parts);
  const size = 8 + body.byteLength;
  if (size > 0xffffffff) throw new Error(`MP4 box "${type}" exceeds the 4 GB limit.`);
  return concat([u32(size), ascii(type), body]);
}

/**
 * Full box: size + type + version(1) + flags(3) + payload.
 * @param {string} type
 * @param {number} version
 * @param {number} flags
 * @param {...(Uint8Array|null|undefined)} parts
 */
function fullBox(type, version, flags, ...parts) {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...parts);
}

/** Identity transformation matrix used by mvhd / tkhd. */
const MATRIX = concat([
  u32(0x00010000), u32(0), u32(0),
  u32(0), u32(0x00010000), u32(0),
  u32(0), u32(0), u32(0x40000000),
]);

/**
 * Muxes H.264 / AVC WebCodecs chunks (AVCC format, with an `avcC` description
 * supplied by the encoder) into a progressive-download MP4.
 *
 * File layout: ftyp · moov · mdat, with one chunk per sample in `stco`.
 * Each sample's presentation timestamp is written through `ctts` when it
 * differs from its decode timestamp, which keeps the muxer correct even if
 * the platform encoder emits B-frames or reorders packets.
 */
export class MP4Muxer {
  /**
   * @param {object} options
   * @param {number} options.width
   * @param {number} options.height
   * @param {number} options.frameRate
   */
  constructor({ width, height, frameRate }) {
    this.width = width;
    this.height = height;
    this.frameRate = frameRate;
    this.timescale = 1_000_000; // microseconds — matches VideoFrame timestamps
    this.frameDurationUs = Math.round(1_000_000 / frameRate);
    this.samples = [];
    this.description = null;
  }

  /**
   * @param {EncodedVideoChunk} chunk
   * @param {EncodedVideoChunkMetadata} [metadata]
   */
  addChunk(chunk, metadata) {
    const description = toBytes(metadata?.decoderConfig?.description);
    if (description) this.description = copyChunkData(description);

    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.samples.push({
      data,
      key: chunk.type === 'key',
      timestampUs: Math.round(chunk.timestamp),
    });
  }

  /**
   * Build the final ISO BMFF file.
   * @returns {Blob} `video/mp4` blob
   */
  finalize() {
    const count = this.samples.length;
    if (!count) throw new Error('Cannot finalize MP4: no encoded frames were added.');
    if (!this.description) {
      throw new Error('The H.264 encoder did not provide an avcC decoder description.');
    }
    // avcC payload starts with configurationVersion = 1.
    if (this.description.byteLength < 7 || this.description[0] !== 1) {
      throw new Error('Unsupported H.264 decoder description (expected an avcC record).');
    }

    const width = this.width;
    const height = this.height;
    const mediaTimescale = this.timescale;
    const frameDurationUs = this.frameDurationUs;
    const mediaDurationUs = count * frameDurationUs;
    const movieTimescale = 1000;
    const movieDurationMs = Math.max(1, Math.round(mediaDurationUs / 1000));

    // --- Timing: constant decode duration, optional composition offsets ---
    const baseTimestamp = this.samples[0].timestampUs;
    const compositionOffsets = new Array(count);
    let hasCompositionOffsets = false;
    let hasNegativeOffsets = false;
    for (let i = 0; i < count; i += 1) {
      const presentationUs = this.samples[i].timestampUs - baseTimestamp;
      const decodeUs = i * frameDurationUs;
      const offset = Math.round(presentationUs - decodeUs);
      compositionOffsets[i] = offset;
      if (offset !== 0) hasCompositionOffsets = true;
      if (offset < 0) hasNegativeOffsets = true;
    }

    // --- ftyp --------------------------------------------------------------
    const ftyp = box(
      'ftyp',
      ascii('isom'),
      u32(0x00000200),
      ascii('isom'),
      ascii('iso2'),
      ascii('avc1'),
      ascii('mp41'),
    );

    // --- Sample tables -----------------------------------------------------
    const sampleSizes = this.samples.map((sample) => sample.data.byteLength);
    const keyIndices = [];
    for (let i = 0; i < count; i += 1) if (this.samples[i].key) keyIndices.push(i + 1);
    if (!keyIndices.length) keyIndices.push(1);

    /**
     * Assemble `moov` for a given set of absolute chunk offsets.
     * All offset-dependent fields are fixed-width, so moov's length does not
     * change between the sizing pass and the final pass.
     * @param {number[]} chunkOffsets
     */
    const buildMoov = (chunkOffsets) => {
      const mvhd = fullBox(
        'mvhd',
        0,
        0,
        u32(0), u32(0), // creation / modification time
        u32(movieTimescale),
        u32(movieDurationMs),
        u32(0x00010000), // rate 1.0
        u16(0x0100), // volume 1.0
        u16(0), // reserved
        u32(0), u32(0), // reserved
        MATRIX,
        new Uint8Array(24), // pre_defined
        u32(2), // next_track_ID
      );

      const tkhd = fullBox(
        'tkhd',
        0,
        0x000007, // enabled | in movie | in preview
        u32(0), u32(0), // creation / modification
        u32(1), // track_ID
        u32(0), // reserved
        u32(movieDurationMs),
        u32(0), u32(0), // reserved
        u16(0), u16(0), // layer, alternate_group
        u16(0), u16(0), // volume, reserved
        MATRIX,
        u32(width * 65536),
        u32(height * 65536),
      );

      const mdhd = fullBox(
        'mdhd',
        0,
        0,
        u32(0), u32(0),
        u32(mediaTimescale),
        u32(mediaDurationUs),
        u16(0x55c4), // language "und"
        u16(0),
      );

      const hdlr = fullBox(
        'hdlr',
        0,
        0,
        u32(0),
        ascii('vide'),
        u32(0), u32(0), u32(0),
        ascii('VideoHandler\0'),
      );

      const vmhd = fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0));
      const url = fullBox('url ', 0, 1); // self-contained
      const dref = fullBox('dref', 0, 0, u32(1), url);
      const dinf = box('dinf', dref);

      // VisualSampleEntry(avc1) -------------------------------------------
      const compressorName = new Uint8Array(32);
      const label = 'SilkFlow H.264';
      compressorName[0] = label.length;
      compressorName.set(ascii(label), 1);

      const avcC = box('avcC', this.description);
      const pasp = box('pasp', u32(1), u32(1)); // square pixels

      const avc1 = box(
        'avc1',
        new Uint8Array(6), // reserved
        u16(1), // data_reference_index
        u16(0), u16(0), // pre_defined, reserved
        new Uint8Array(12), // pre_defined[3]
        u16(width),
        u16(height),
        u32(0x00480000), // horizresolution 72 dpi
        u32(0x00480000), // vertresolution 72 dpi
        u32(0), // reserved
        u16(1), // frame_count
        compressorName,
        u16(0x0018), // depth
        u16(0xffff), // pre_defined = -1
        avcC,
        pasp,
      );

      const stsd = fullBox('stsd', 0, 0, u32(1), avc1);

      // Decode timing: every sample lasts exactly one output frame.
      const stts = fullBox('stts', 0, 0, u32(1), u32(count), u32(frameDurationUs));

      // Composition offsets (only present when timestamps aren't equal to DTS).
      let ctts = null;
      if (hasCompositionOffsets) {
        const entries = [];
        // Run-length encode identical offsets to keep the box compact.
        let run = 1;
        for (let i = 1; i <= count; i += 1) {
          if (i < count && compositionOffsets[i] === compositionOffsets[i - 1]) {
            run += 1;
          } else {
            const offset = compositionOffsets[i - 1];
            entries.push(u32(run), hasNegativeOffsets ? i32(offset) : u32(offset));
            run = 1;
          }
        }
        ctts = fullBox('ctts', hasNegativeOffsets ? 1 : 0, 0, u32(entries.length / 2), ...entries);
      }

      const stss = fullBox('stss', 0, 0, u32(keyIndices.length), ...keyIndices.map((n) => u32(n)));

      // One sample per chunk keeps the mapping trivial and universally valid.
      const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));

      const stsz = fullBox('stsz', 0, 0, u32(0), u32(count), ...sampleSizes.map((n) => u32(n)));

      const stco = fullBox('stco', 0, 0, u32(count), ...chunkOffsets.map((n) => u32(n)));

      const stbl = box('stbl', stsd, stts, ctts, stss, stsc, stsz, stco);
      const minf = box('minf', vmhd, dinf, stbl);
      const mdia = box('mdia', mdhd, hdlr, minf);
      const trak = box('trak', tkhd, mdia);
      return box('moov', mvhd, trak);
    };

    // Pass 1: measure moov with placeholder offsets.
    const placeholderOffsets = new Array(count).fill(0);
    const moovSizePass = buildMoov(placeholderOffsets);

    // Pass 2: absolute file offsets. The video payload starts right after
    // ftyp + moov + the 8-byte mdat header.
    const mdatPayloadStart = ftyp.byteLength + moovSizePass.byteLength + 8;
    const chunkOffsets = new Array(count);
    let byteCursor = mdatPayloadStart;
    let mediaPayloadSize = 0;
    for (let i = 0; i < count; i += 1) {
      chunkOffsets[i] = byteCursor;
      byteCursor += sampleSizes[i];
      mediaPayloadSize += sampleSizes[i];
    }
    if (byteCursor > 0xffffffff) {
      throw new Error('Export is larger than 4 GB; MP4 export is limited to 32-bit offsets.');
    }

    const moov = buildMoov(chunkOffsets);
    if (moov.byteLength !== moovSizePass.byteLength) {
      throw new Error('Internal MP4 layout error: moov size changed between passes.');
    }

    const mdatHeader = concat([u32(8 + mediaPayloadSize), ascii('mdat')]);
    const parts = [ftyp, moov, mdatHeader, ...this.samples.map((sample) => sample.data)];
    return new Blob(parts, { type: 'video/mp4' });
  }
}

/* -------------------------------------------------------------------------- */
/*  Encoder capability probing                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Pick the best WebCodecs video encoder configuration for a container.
 * Probing is done through `VideoEncoder.isConfigSupported`, so browsers that
 * cannot encode a codec simply fall through to the next candidate.
 *
 * @param {'webm'|'mp4'} container
 * @param {number} width
 * @param {number} height
 * @param {number} frameRate
 * @param {number} bitrate bits per second
 * @returns {Promise<null | {container: 'webm'|'mp4', codec: string, muxerCodec: string, config: VideoEncoderConfig}>}
 */
export async function pickVideoCodec(container, width, height, frameRate, bitrate) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') return null;

  const isMp4 = container === 'mp4';
  const candidates = isMp4
    ? [
        { codec: 'avc1.640034', muxerCodec: 'avc1' }, // High 5.2 (up to 4K)
        { codec: 'avc1.640033', muxerCodec: 'avc1' }, // High 5.1
        { codec: 'avc1.64002a', muxerCodec: 'avc1' }, // High 4.2
        { codec: 'avc1.640028', muxerCodec: 'avc1' }, // High 4.0
        { codec: 'avc1.4d0028', muxerCodec: 'avc1' }, // Main 4.0
        { codec: 'avc1.42e028', muxerCodec: 'avc1' }, // Constrained Baseline 4.0
        { codec: 'avc1.42e01f', muxerCodec: 'avc1' }, // Constrained Baseline 3.1
      ]
    : [
        { codec: 'vp09.00.51.08', muxerCodec: 'V_VP9' }, // VP9 Profile 0, Level 5.1
        { codec: 'vp09.00.41.08', muxerCodec: 'V_VP9' }, // VP9 Profile 0, Level 4.1
        { codec: 'vp09.00.40.08', muxerCodec: 'V_VP9' }, // VP9 Profile 0, Level 4.0
        { codec: 'vp8', muxerCodec: 'V_VP8' },
      ];

  for (const candidate of candidates) {
    /** @type {VideoEncoderConfig} */
    const config = {
      codec: candidate.codec,
      width,
      height,
      bitrate: Math.max(1_000_000, Math.round(bitrate)),
      framerate: frameRate,
      latencyMode: 'quality',
      hardwareAcceleration: 'no-preference',
    };
    if (isMp4) config.avc = { format: 'avc' };

    try {
      const support = await VideoEncoder.isConfigSupported(config);
      if (support?.supported) {
        // Merge the browser's normalized config, but keep our explicit fields
        // (notably `avc.format`) so H.264 chunks arrive in AVCC form.
        const merged = { ...(support.config || {}), ...config };
        if (isMp4) merged.avc = { format: 'avc' };
        return { container, codec: candidate.codec, muxerCodec: candidate.muxerCodec, config: merged };
      }
    } catch {
      // Malformed codec strings / unsupported profiles throw in some browsers.
    }
  }
  return null;
}

/** Human-readable codec names for the UI. */
export const CONTAINER_INFO = {
  webm: { label: 'WebM', ext: 'webm', mime: 'video/webm', codecLabel: 'VP9', codecShort: 'VP9' },
  mp4: { label: 'MP4', ext: 'mp4', mime: 'video/mp4', codecLabel: 'H.264', codecShort: 'H.264' },
};

/** @returns {boolean} whether the WebCodecs encoding API exists. */
export function hasWebCodecsEncoder() {
  return typeof VideoEncoder !== 'undefined';
}
