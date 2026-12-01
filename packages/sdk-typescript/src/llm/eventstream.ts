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
  private pending: Uint8Array = new Uint8Array(0);
  private broken = false;

  /** Feed bytes; returns the messages they completed. */
  push(chunk: Uint8Array): EventMessage[] {
    if (this.broken || chunk.length === 0) {
      return [];
    }
    const joined = new Uint8Array(this.pending.length + chunk.length);
    joined.set(this.pending, 0);
    joined.set(chunk, this.pending.length);
    const out: EventMessage[] = [];
    let offset = 0;
    while (joined.length - offset >= 12) {
      const view = new DataView(joined.buffer, joined.byteOffset + offset, joined.length - offset);
      const total = view.getUint32(0);
      const headersLength = view.getUint32(4);
      if (total < 16 || total > MAX_FRAME_BYTES || headersLength > total - 16) {
        this.broken = true;
        this.pending = new Uint8Array(0);
        return out;
      }
      if (joined.length - offset < total) {
        break;
      }
      const frame = joined.subarray(offset, offset + total);
      out.push({
        headers: readHeaders(frame.subarray(12, 12 + headersLength)),
        payload: frame.slice(12 + headersLength, total - 4),
      });
      offset += total;
    }
    this.pending = joined.slice(offset);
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
