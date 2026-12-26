// A screen view's frames as a member's device sees them: a byte of kind, the payload's length in four, the payload
// (the station's: `screen_packet`, pion/station-host/host_connects/src/desktop_frames.pion).
import type { Stream } from "./endpoint.ts";

/// The kinds the drills read and write: below 16 the station's, from 16 on the viewer's.
export const KIND = { config: 1, video: 2, clipboard: 4, input: 16, ack: 17, setClipboard: 19 } as const;

export function frame(kind: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/// A stream's frames one at a time, on from `carry` (what was read past the reply's head), each of `most` bytes at most.
export class FrameIn {
  readonly #stream: Pick<Stream, "read">;
  readonly #most: number;
  #parts: Buffer[];
  #held: number;

  constructor(stream: Pick<Stream, "read">, carry: Buffer, most: number) {
    this.#stream = stream;
    this.#most = most;
    this.#parts = [carry];
    this.#held = carry.length;
  }

  /// The next `n` bytes; null where the stream ended before the first of them.
  async #take(n: number): Promise<Buffer | null> {
    while (this.#held < n) {
      const more = await this.#stream.read();
      if (more === null) {
        if (this.#held === 0) return null;
        throw new Error("the stream ended inside a screen frame");
      }
      this.#parts.push(more);
      this.#held += more.length;
    }
    const all = Buffer.concat(this.#parts, this.#held);
    this.#parts = [all.subarray(n)];
    this.#held -= n;
    return all.subarray(0, n);
  }

  /// The next frame, or null where the stream ended between frames.
  async next(): Promise<{ kind: number; payload: Buffer } | null> {
    const head = await this.#take(5);
    if (head === null) return null;
    const length = head.readUInt32BE(1);
    if (length > this.#most) throw new Error("screen frame too large");
    const payload = await this.#take(length);
    if (payload === null) throw new Error("the stream ended inside a screen frame");
    return { kind: head[0]!, payload };
  }
}
