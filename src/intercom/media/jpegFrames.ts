/**
 * Splits a byte stream of concatenated JPEGs into frames: an MJPEG-over-HTTP body
 * (`multipart/x-mixed-replace`, whose part headers and boundaries fall between the
 * images) or ffmpeg's raw `-f mjpeg` output. Pure, so it is tested without a camera.
 *
 * A frame runs from its SOI marker (FF D8) to its EOI marker (FF D9). A part's
 * `Content-Length`, where the camera sends one, gives the end at once; without it the
 * end is found by walking the JPEG's segments (so an EOI inside an embedded thumbnail
 * is not taken for the end) and scanning the entropy-coded data, where FF D9 cannot
 * occur by accident.
 */

const SOI = Buffer.from([0xff, 0xd8]);
const CONTENT_LENGTH = /content-length:\s*(\d+)/gi;
/** A part's headers sit in the last bytes before its image. */
const HEADER_WINDOW = 512;
const NOT_A_JPEG = -2;

export class JpegFrameSplitter {
  private buffer: Buffer = Buffer.alloc(0);
  /** Where the current frame's SOI is in `buffer`, once found. */
  private start = -1;
  /** How far the current frame has been walked for its end. */
  private scanned = 0;
  /** Whether the walk has reached the entropy-coded data (after SOS). */
  private inScan = false;
  /** The frame's length as the part's Content-Length gave it. */
  private declared = 0;

  /**
   * @param maxFrameBytes a "frame" that grows past this is noise: the splitter drops it and finds the next SOI.
   */
  constructor(private readonly maxFrameBytes = 8 * 1024 * 1024) {}

  /** Takes the next bytes; returns the frames they complete (each a copy of its own). */
  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: Buffer[] = [];

    for (;;) {
      if (this.start < 0 && !this.findStart()) {
        break;
      }
      const end = this.findEnd();
      if (end === NOT_A_JPEG) {
        this.drop(this.start + 2);
        continue;
      }
      if (end < 0) {
        if (this.buffer.length - this.start > this.maxFrameBytes) {
          this.drop(this.start + 2);
          continue;
        }
        break;
      }
      frames.push(Buffer.from(this.buffer.subarray(this.start, end)));
      this.drop(end);
    }

    return frames;
  }

  /** Forgets what was buffered (the stream was reconnected). */
  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.resetFrame();
  }

  private findStart(): boolean {
    const soi = this.buffer.indexOf(SOI);
    if (soi < 0) {
      // Keep a tail: a marker, or a part header, may be cut in two by the chunk boundary.
      if (this.buffer.length > HEADER_WINDOW) {
        this.buffer = this.buffer.subarray(this.buffer.length - HEADER_WINDOW);
      }
      return false;
    }
    // What precedes the image is its part's headers (the previous image was dropped from the buffer).
    const headers = this.buffer.subarray(Math.max(0, soi - HEADER_WINDOW), soi).toString('latin1');
    const lengths = [...headers.matchAll(CONTENT_LENGTH)];
    this.declared = lengths.length ? Number(lengths[lengths.length - 1][1]) : 0;
    this.start = soi;
    this.scanned = soi + 2;
    this.inScan = false;
    return true;
  }

  /** The offset just past the current frame's EOI, -1 while it is incomplete, or NOT_A_JPEG. */
  private findEnd(): number {
    const buffer = this.buffer;

    if (this.declared > 0) {
      const end = this.start + this.declared;
      if (buffer.length < end) {
        return -1;
      }
      if (buffer[end - 2] === 0xff && buffer[end - 1] === 0xd9) {
        return end;
      }
      // The declared length does not end on an EOI: do not trust it, walk the frame.
      this.declared = 0;
    }

    // Marker segments up to the start of scan: each carries its own length.
    while (!this.inScan) {
      const at = this.scanned;
      if (at + 4 > buffer.length) {
        return -1;
      }
      if (buffer[at] !== 0xff) {
        return NOT_A_JPEG; // no marker where one must be
      }
      const marker = buffer[at + 1];
      if (marker === 0xff) {
        this.scanned = at + 1; // fill byte
        continue;
      }
      if (marker === 0xd9) {
        return at + 2;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        this.scanned = at + 2; // markers without a length
        continue;
      }
      const length = buffer.readUInt16BE(at + 2);
      this.scanned = at + 2 + length;
      if (marker === 0xda) {
        this.inScan = true;
      }
    }

    // Entropy-coded data: FF is followed by 00 (stuffing) or RSTn; anything else is a marker.
    let at = Math.max(this.scanned, this.start + 2);
    for (;;) {
      at = buffer.indexOf(0xff, at);
      if (at < 0 || at + 1 >= buffer.length) {
        this.scanned = at < 0 ? buffer.length : at;
        return -1;
      }
      const marker = buffer[at + 1];
      if (marker === 0xd9) {
        return at + 2;
      }
      if (marker === 0x00 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7)) {
        at += marker === 0xff ? 1 : 2;
        continue;
      }
      // Another segment (a further scan of a progressive JPEG, DHT, …): back to walking segments.
      this.scanned = at;
      this.inScan = false;
      return this.findEnd();
    }
  }

  private drop(upTo: number): void {
    this.buffer = this.buffer.subarray(upTo);
    this.resetFrame();
  }

  private resetFrame(): void {
    this.start = -1;
    this.scanned = 0;
    this.inScan = false;
    this.declared = 0;
  }
}

/** The pixel size of a JPEG, from its frame header (SOFn), or undefined when it has none. */
export function jpegSize(jpeg: Buffer): { width: number; height: number } | undefined {
  let at = 2;
  while (at + 9 < jpeg.length) {
    if (jpeg[at] !== 0xff) {
      return undefined;
    }
    const marker = jpeg[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) };
    }
    if (marker === 0xda || marker === 0xd9) {
      return undefined;
    }
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  return undefined;
}
