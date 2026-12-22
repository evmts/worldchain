// Minimal zero-dependency RFC 6455 WebSocket server over Node built-in HTTP upgrade.

import crypto from "node:crypto";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.alloc(2);
    hdr[0] = 0x80 | opcode;
    hdr[1] = len;
  } else if (len < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, payloadBuf]);
}

export class WsClient {
  constructor(socket, id) {
    this.socket = socket;
    this.id = id;
    this.closed = false;
    this.buf = Buffer.alloc(0);
    this.handlers = { message: [], close: [] };
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._onClose());
    socket.on("error", () => this._onClose());
  }

  on(ev, fn) {
    if (this.handlers[ev]) this.handlers[ev].push(fn);
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    const data = Buffer.from(JSON.stringify(obj), "utf8");
    this.socket.write(encodeFrame(0x1, data));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeFrame(0x8, Buffer.alloc(0)));
      this.socket.end();
    } catch {
      // ignore
    }
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.handlers.close) fn();
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let pos = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        pos = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        pos = 10;
      }
      if (len > 4 * 1024 * 1024) {
        this.close();
        return;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < pos + maskLen + len) return;
      const maskKey = masked ? this.buf.subarray(pos, pos + 4) : null;
      pos += maskLen;
      const payload = Buffer.from(this.buf.subarray(pos, pos + len));
      this.buf = this.buf.subarray(pos + len);
      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!this.closed) this.socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        const text = payload.toString("utf8");
        for (const fn of this.handlers.message) fn(text);
      }
    }
  }
}

export class WsServer {
  constructor() {
    this.clients = new Set();
    this.nextId = 1;
    this.onConnection = null;
  }

  attach(httpServer) {
    httpServer.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      const client = new WsClient(socket, this.nextId++);
      this.clients.add(client);
      client.on("close", () => this.clients.delete(client));
      if (this.onConnection) this.onConnection(client, req);
    });
  }

  broadcast(obj) {
    for (const c of this.clients) c.sendJson(obj);
  }
}
