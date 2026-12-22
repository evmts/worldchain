// Durable fsync-framed binary journal for persist-before-send consensus and replay-from-genesis recovery.
// Frame format: [magic "WCJ1" (4B)][kind: u8][len: u32_le][sha256(kind || payload): 32B][payload: len]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAGIC = Buffer.from("WCJ1", "ascii");
const HEADER_LEN = 4 + 1 + 4 + 32; // 41 bytes

export const FRAME_KIND = {
  GENESIS: 1,
  CONSENSUS_EVENT: 2,
};

export class JournalCorruptionError extends Error {
  constructor(message, offset) {
    super(`Journal corruption at offset ${offset}: ${message}`);
    this.offset = offset;
  }
}

function frameHash(kind, payload) {
  const h = crypto.createHash("sha256");
  h.update(Buffer.from([kind]));
  h.update(payload);
  return h.digest();
}

export class DurableJournal {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (!fs.existsSync(filePath)) {
      const fd = fs.openSync(filePath, "w");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
    }
  }

  /// Append a checksummed frame and fsync BEFORE returning (persist-before-send guarantee).
  append(kind, payload) {
    const body = Buffer.from(payload);
    const digest = frameHash(kind, body);
    const header = Buffer.alloc(HEADER_LEN);
    MAGIC.copy(header, 0);
    header.writeUInt8(kind, 4);
    header.writeUInt32LE(body.length, 5);
    digest.copy(header, 9);
    const frame = Buffer.concat([header, body]);
    const fd = fs.openSync(this.filePath, "a");
    try {
      fs.writeSync(fd, frame, 0, frame.length);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return frame.length;
  }

  /// Replay all valid frames from byte 0.
  /// - Discards ONLY an incomplete trailing frame (torn write during crash), truncating it safely.
  /// - Throws JournalCorruptionError immediately on bad magic or bad SHA-256 in any complete frame!
  readAndRecover() {
    const raw = fs.readFileSync(this.filePath);
    const frames = [];
    let offset = 0;
    let truncatedTailBytes = 0;

    while (offset < raw.length) {
      const rem = raw.length - offset;
      if (rem < HEADER_LEN) {
        // Torn header at EOF — check partial magic bytes if >= 1 byte present:
        // Wait: a crash mid-header may have partial magic; truncate tail cleanly.
        truncatedTailBytes = rem;
        break;
      }
      if (!raw.subarray(offset, offset + 4).equals(MAGIC)) {
        throw new JournalCorruptionError("bad frame magic", offset);
      }
      const kind = raw.readUInt8(offset + 4);
      const len = raw.readUInt32LE(offset + 5);
      if (len > 16 * 1024 * 1024) {
        throw new JournalCorruptionError(`unreasonable frame length ${len}`, offset);
      }
      if (offset + HEADER_LEN + len > raw.length) {
        // Torn payload at EOF — discard incomplete trailing frame cleanly!
        truncatedTailBytes = raw.length - offset;
        break;
      }
      const expectedDigest = raw.subarray(offset + 9, offset + 41);
      const payload = raw.subarray(offset + HEADER_LEN, offset + HEADER_LEN + len);
      const actualDigest = frameHash(kind, payload);
      if (!actualDigest.equals(expectedDigest)) {
        throw new JournalCorruptionError("frame SHA-256 checksum mismatch", offset);
      }
      frames.push({ kind, payload: new Uint8Array(payload), offset });
      offset += HEADER_LEN + len;
    }

    if (truncatedTailBytes > 0) {
      const fd = fs.openSync(this.filePath, "r+");
      try {
        fs.ftruncateSync(fd, offset);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }

    return { frames, truncatedTailBytes, validBytes: offset };
  }
}
