/**
 * Cuts ffmpeg's fragmented-MP4 output into what HomeKit Secure Video takes: first the
 * initialization segment (`ftyp` + `moov`), then one media fragment (`moof` + `mdat`)
 * at a time. Pure, so it is tested without ffmpeg.
 */

export interface Mp4Box {
  type: string;
  /** The whole box, header included. */
  data: Buffer;
}

/** Splits a byte stream into MP4 boxes. */
export class Mp4BoxSplitter {
  private chunks: Buffer[] = [];
  private buffered = 0;

  /** Takes the next bytes; returns the boxes they complete. */
  push(chunk: Buffer): Mp4Box[] {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    const boxes: Mp4Box[] = [];

    for (;;) {
      if (this.buffered < 8) {
        break;
      }
      const header = this.peek(8);
      const size = header.readUInt32BE(0);
      if (size < 8) {
        // A 64-bit or to-end-of-file size: ffmpeg's fragmented output never writes one.
        throw new Error(`Unsupported MP4 box size ${size}`);
      }
      if (this.buffered < size) {
        break;
      }
      const data = this.take(size);
      boxes.push({ type: data.toString('latin1', 4, 8), data });
    }
    return boxes;
  }

  private peek(length: number): Buffer {
    if (this.chunks[0].length >= length) {
      return this.chunks[0];
    }
    this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0];
  }

  private take(length: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const taken = all.subarray(0, length);
    const rest = all.subarray(length);
    this.chunks = rest.length ? [rest] : [];
    this.buffered = rest.length;
    return taken;
  }
}

export interface Fmp4Segment {
  /** `init`: ftyp + moov. `fragment`: moof + mdat. */
  kind: 'init' | 'fragment';
  data: Buffer;
}

/** Groups MP4 boxes into the initialization segment and the media fragments after it. */
export class Fmp4Segmenter {
  private readonly splitter = new Mp4BoxSplitter();
  private pending: Buffer[] = [];
  private initialized = false;

  /** Takes the next bytes of ffmpeg's output; returns the segments they complete. */
  push(chunk: Buffer): Fmp4Segment[] {
    const segments: Fmp4Segment[] = [];
    for (const box of this.splitter.push(chunk)) {
      if (!this.initialized) {
        this.pending.push(box.data);
        if (box.type === 'moov') {
          segments.push({ kind: 'init', data: Buffer.concat(this.pending) });
          this.pending = [];
          this.initialized = true;
        }
        continue;
      }
      if (box.type === 'moof') {
        // A moof opens a fragment: whatever came before without an mdat is dropped.
        this.pending = [box.data];
      } else if (box.type === 'mdat' && this.pending.length) {
        this.pending.push(box.data);
        segments.push({ kind: 'fragment', data: Buffer.concat(this.pending) });
        this.pending = [];
      } else if (this.pending.length) {
        // styp/sidx/prft and the like belong to the fragment they sit in.
        this.pending.push(box.data);
      }
    }
    return segments;
  }
}
