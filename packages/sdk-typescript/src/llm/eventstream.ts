/**
 * A reader of the AWS event stream framing (`application/vnd.amazon.eventstream`)
 * Bedrock's `ConverseStream` and `InvokeModelWithResponseStream` answer with.
 * It only observes a copy of the bytes the app reads, so checksums are not
 * verified: a broken frame costs the record its usage, never the app's stream.
 *
 * A message is a 12-byte prelude (total length, headers length, prelude CRC),
 * its headers, the payload and a 4-byte message CRC.
 */

export type EventMessage = {
  headers: Record<string, string>;
  payload: Uint8Array;
};

/** Largest frame accepted; a bigger length means the stream is not what we think. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class EventStreamReader {
  // Bytes not yet part of a whole frame, as received: a frame is copied out
  // once, when it is complete, so reading is linear in the stream's size.
  private chunks: Uint8Array[] = [];
  private size = 0;
  /** Length of the frame being assembled (0 until its prelude is in). */
  private frameLength = 0;
  private headersLength = 0;
  private broken = false;

  /** Feed bytes; returns the messages they completed. */
  push(chunk: Uint8Array): EventMessage[] {
    if (this.broken || chunk.length === 0) {
      return [];
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    const out: EventMessage[] = [];
    for (;;) {
      if (this.frameLength === 0) {
        if (this.size < 12) {
          break;
        }
        const prelude = this.head(12);
        const view = new DataView(prelude.buffer, prelude.byteOffset, 12);
        const total = view.getUint32(0);
        const headersLength = view.getUint32(4);
        if (total < 16 || total > MAX_FRAME_BYTES || headersLength > total - 16) {
          this.broken = true;
          this.chunks = [];
          this.size = 0;
          return out;
        }
        this.frameLength = total;
        this.headersLength = headersLength;
      }
      if (this.size < this.frameLength) {
        break;
      }
      const frame = this.take(this.frameLength);
      out.push({
        headers: readHeaders(frame.subarray(12, 12 + this.headersLength)),
        payload: frame.subarray(12 + this.headersLength, frame.length - 4),
      });
      this.frameLength = 0;
    }
    return out;
  }

  /** The first `n` buffered bytes (copied only when they span chunks). */
  private head(n: number): Uint8Array {
    const first = this.chunks[0];
    if (first.length >= n) {
      return first.subarray(0, n);
    }
    const out = new Uint8Array(n);
    let at = 0;
    for (const part of this.chunks) {
      const piece = part.subarray(0, n - at);
      out.set(piece, at);
      at += piece.length;
      if (at === n) {
        break;
      }
    }
    return out;
  }

  /** Remove and return the first `n` buffered bytes. */
  private take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let at = 0;
    let used = 0;
    while (at < n) {
      const part = this.chunks[used];
      const piece = part.subarray(0, n - at);
      out.set(piece, at);
      at += piece.length;
      if (piece.length === part.length) {
        used += 1;
      } else {
        this.chunks[used] = part.subarray(piece.length);
      }
    }
    this.chunks.splice(0, used);
    this.size -= n;
    return out;
  }
}

const textDecoder = new TextDecoder();

/** String-valued headers (`:event-type`, `:message-type`, `:exception-type`, ...). */
function readHeaders(bytes: Uint8Array): Record<string, string> {
  const headers: Record<string, string> = {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let i = 0;
  while (i < bytes.length) {
    const nameLength = bytes[i];
    const name = textDecoder.decode(bytes.subarray(i + 1, i + 1 + nameLength));
    i += 1 + nameLength;
    const type = bytes[i];
    i += 1;
    switch (type) {
      case 0:
      case 1:
        break;
      case 2:
        i += 1;
        break;
      case 3:
        i += 2;
        break;
      case 4:
        i += 4;
        break;
      case 5:
      case 8:
        i += 8;
        break;
      case 9:
        i += 16;
        break;
      case 6:
      case 7: {
        const length = view.getUint16(i);
        if (type === 7) {
          headers[name] = textDecoder.decode(bytes.subarray(i + 2, i + 2 + length));
        }
        i += 2 + length;
        break;
      }
      default:
        // Unknown header type: the rest cannot be read.
        return headers;
    }
  }
  return headers;
}
