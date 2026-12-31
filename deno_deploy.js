function env(name, fallback) {
  try {
    return Deno.env.get(name) || fallback;
  } catch {
    return fallback;
  }
}

const RELAY_HOST = env("RELAY_HOST", "ns1.qeiv.tech");
const RELAY_PORT = Number(env("RELAY_PORT", "19132"));
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const REQUEST_MAGIC = encoder.encode("UDP1");
const RESPONSE_MAGIC = encoder.encode("UDR1");

function toUint8Array(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError("Expected binary data");
}

function concatArrays(...arrays) {
  const chunks = arrays.map((array) => toUint8Array(array));
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function bytesToIpv6(bytes) {
  const groups = [];
  for (let index = 0; index < 8; index++) {
    groups.push(((bytes[index * 2] << 8) | bytes[index * 2 + 1]).toString(16));
  }
  return groups.join(":");
}

function ipv6ToBytes(input) {
  let value = input.split("%")[0];
  const lastColon = value.lastIndexOf(":");
  const possibleIpv4 = value.slice(lastColon + 1);
  if (possibleIpv4.includes(".")) {
    const parts = possibleIpv4.split(".");
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
      throw new Error("Invalid IPv6 address");
    }
    const high = ((Number(parts[0]) << 8) | Number(parts[1])).toString(16);
    const low = ((Number(parts[2]) << 8) | Number(parts[3])).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) {
    throw new Error("Invalid IPv6 address");
  }
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new Error("Invalid IPv6 address");
  }
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) {
    throw new Error("Invalid IPv6 address");
  }
  const bytes = new Uint8Array(16);
  groups.forEach((group, index) => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      throw new Error("Invalid IPv6 address");
    }
    const number = Number.parseInt(group, 16);
    bytes[index * 2] = number >> 8;
    bytes[index * 2 + 1] = number & 255;
  });
  return bytes;
}

function parseAddress(data, offset = 0) {
  if (data.byteLength <= offset) {
    return null;
  }
  const type = data[offset++];
  if (type === 1) {
    if (data.byteLength < offset + 4) {
      return null;
    }
    return {
      type,
      host: Array.from(data.subarray(offset, offset + 4)).join("."),
      nextOffset: offset + 4,
    };
  }
  if (type === 3) {
    if (data.byteLength < offset + 1) {
      return null;
    }
    const length = data[offset++];
    if (length === 0 || data.byteLength < offset + length) {
      return null;
    }
    return {
      type,
      host: decoder.decode(data.subarray(offset, offset + length)),
      nextOffset: offset + length,
    };
  }
  if (type === 4) {
    if (data.byteLength < offset + 16) {
      return null;
    }
    return {
      type,
      host: bytesToIpv6(data.subarray(offset, offset + 16)),
      nextOffset: offset + 16,
    };
  }
  throw new Error(`Unsupported address type: ${type}`);
}

function encodeAddress(host) {
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    return { type: 1, bytes: new Uint8Array(parts.map(Number)), domain: false };
  }
  if (host.includes(":")) {
    return { type: 4, bytes: ipv6ToBytes(host), domain: false };
  }
  const bytes = encoder.encode(host);
  if (bytes.byteLength === 0 || bytes.byteLength > 255) {
    throw new Error("Invalid Trojan domain");
  }
  return { type: 3, bytes, domain: true };
}

function readTrojanHeader(buffer) {
  const data = toUint8Array(buffer);
  if (data.byteLength < 59) {
    return null;
  }
  if (data[56] !== 0x0d || data[57] !== 0x0a) {
    throw new Error("Invalid Trojan header delimiter");
  }
  const command = data[58];
  const address = parseAddress(data, 59);
  if (!address) {
    return null;
  }
  let offset = address.nextOffset;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < offset + 2) {
    return null;
  }
  const portRemote = view.getUint16(offset);
  offset += 2;
  if (data.byteLength < offset + 2) {
    return null;
  }
  if (data[offset] !== 0x0d || data[offset + 1] !== 0x0a) {
    throw new Error("Invalid Trojan request delimiter");
  }
  offset += 2;
  return {
    command,
    addressRemote: address.host,
    portRemote,
    rest: data.slice(offset),
  };
}

function readTrojanUdpPacket(buffer) {
  const data = toUint8Array(buffer);
  const address = parseAddress(data, 0);
  if (!address) {
    return null;
  }
  let offset = address.nextOffset;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < offset + 2) {
    return null;
  }
  const portRemote = view.getUint16(offset);
  offset += 2;
  if (data.byteLength < offset + 2) {
    return null;
  }
  const payloadLength = view.getUint16(offset);
  offset += 2;
  if (data.byteLength < offset + 2) {
    return null;
  }
  if (data[offset] !== 0x0d || data[offset + 1] !== 0x0a) {
    throw new Error("Invalid Trojan UDP packet delimiter");
  }
  offset += 2;
  const frameLength = offset + payloadLength;
  if (data.byteLength < frameLength) {
    return null;
  }
  return {
    addressRemote: address.host,
    portRemote,
    payload: data.slice(offset, frameLength),
    rest: data.slice(frameLength),
  };
}

function encodeTrojanUdpPacket(host, port, payload) {
  const address = encodeAddress(host);
  const payloadBytes = toUint8Array(payload);
  if (payloadBytes.byteLength > 65535) {
    throw new Error("Trojan UDP payload is too large");
  }
  const headerLength = 1 + (address.domain ? 1 : 0) + address.bytes.byteLength + 6;
  const packet = new Uint8Array(headerLength + payloadBytes.byteLength);
  const view = new DataView(packet.buffer);
  let offset = 0;
  packet[offset++] = address.type;
  if (address.domain) {
    packet[offset++] = address.bytes.byteLength;
  }
  packet.set(address.bytes, offset);
  offset += address.bytes.byteLength;
  view.setUint16(offset, port);
  offset += 2;
  view.setUint16(offset, payloadBytes.byteLength);
  offset += 2;
  packet[offset++] = 0x0d;
  packet[offset++] = 0x0a;
  packet.set(payloadBytes, offset);
  return packet;
}

function encodeUdpRelayFrame(host, port, payload, response = false) {
  const hostBytes = encoder.encode(host);
  const payloadBytes = toUint8Array(payload);
  if (hostBytes.byteLength === 0 || hostBytes.byteLength > 65535) {
    throw new Error("Invalid UDP relay host length");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid UDP relay port");
  }
  if (payloadBytes.byteLength > 65535) {
    throw new Error("UDP payload is too large");
  }
  const frame = new Uint8Array(12 + hostBytes.byteLength + payloadBytes.byteLength);
  frame.set(response ? RESPONSE_MAGIC : REQUEST_MAGIC, 0);
  const view = new DataView(frame.buffer);
  view.setUint16(4, hostBytes.byteLength);
  view.setUint16(6, port);
  view.setUint32(8, payloadBytes.byteLength);
  frame.set(hostBytes, 12);
  frame.set(payloadBytes, 12 + hostBytes.byteLength);
  return frame;
}

function readUdpRelayFrame(buffer, response = false) {
  const data = toUint8Array(buffer);
  if (data.byteLength < 4) {
    return null;
  }
  const expectedMagic = response ? RESPONSE_MAGIC : REQUEST_MAGIC;
  for (let index = 0; index < 4; index++) {
    if (data[index] !== expectedMagic[index]) {
      throw new Error("Invalid UDP relay frame magic");
    }
  }
  if (data.byteLength < 12) {
    return null;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const hostLength = view.getUint16(4);
  const port = view.getUint16(6);
  const payloadLength = view.getUint32(8);
  if (hostLength === 0 || hostLength > 1024 || payloadLength > 65535) {
    throw new Error("Invalid UDP relay frame length");
  }
  const frameLength = 12 + hostLength + payloadLength;
  if (data.byteLength < frameLength) {
    return null;
  }
  return {
    host: decoder.decode(data.subarray(12, 12 + hostLength)),
    port,
    payload: data.slice(12 + hostLength, frameLength),
    rest: data.slice(frameLength),
  };
}

function decodeEarlyData(value) {
  if (!value) {
    return new Uint8Array(0);
  }
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return new Uint8Array(0);
  }
}

async function writeAll(conn, data) {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = await conn.write(data.subarray(offset));
    if (!written || written < 0) {
      throw new Error("TCP write failed");
    }
    offset += written;
  }
}

function createWriter(conn) {
  let chain = Promise.resolve();
  return (data) => {
    const bytes = toUint8Array(data);
    const write = chain.then(() => writeAll(conn, bytes));
    chain = write.catch(() => {});
    return write;
  };
}

function closeQuietly(conn) {
  try {
    conn.close();
  } catch {
    return;
  }
}

async function readConnection(conn, onData, onClose) {
  const buffer = new Uint8Array(65536);
  try {
    while (true) {
      const count = await conn.read(buffer);
      if (count === null) {
        break;
      }
      if (count > 0) {
        onData(buffer.slice(0, count));
      }
    }
  } catch (error) {
    console.error("TCP read error", error);
  } finally {
    onClose();
  }
}

function createTcpSession(conn, socket) {
  const write = createWriter(conn);
  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    closeQuietly(conn);
    if (socket.readyState === 1) {
      socket.close();
    }
  };
  readConnection(conn, (chunk) => {
    if (socket.readyState === 1) {
      socket.send(chunk);
    }
  }, close);
  return {
    write,
    close: () => {
      if (closed) {
        return;
      }
      closed = true;
      closeQuietly(conn);
    },
  };
}

function createUdpSession(socket) {
  let conn = null;
  let connecting = null;
  let write = null;
  let relayBuffer = new Uint8Array(0);
  let closed = false;

  function processRelayChunk(connection, chunk) {
    if (conn !== connection) {
      return;
    }
    relayBuffer = concatArrays(relayBuffer, chunk);
    while (true) {
      const frame = readUdpRelayFrame(relayBuffer, true);
      if (!frame) {
        break;
      }
      relayBuffer = frame.rest;
      if (socket.readyState === 1) {
        socket.send(encodeTrojanUdpPacket(frame.host, frame.port, frame.payload));
      }
    }
  }

  async function getConnection() {
    if (closed) {
      throw new Error("UDP session is closed");
    }
    if (conn) {
      return conn;
    }
    if (!connecting) {
      connecting = Deno.connect({ hostname: RELAY_HOST, port: RELAY_PORT })
        .then((connection) => {
          if (closed) {
            closeQuietly(connection);
            throw new Error("UDP session is closed");
          }
          conn = connection;
          relayBuffer = new Uint8Array(0);
          write = createWriter(connection);
          readConnection(connection, (chunk) => processRelayChunk(connection, chunk), () => {
            if (conn === connection) {
              conn = null;
              write = null;
            }
            closeQuietly(connection);
            if (!closed && socket.readyState === 1) {
              socket.close();
            }
          });
          return connection;
        })
        .finally(() => {
          connecting = null;
        });
    }
    return connecting;
  }

  return {
    async send(host, port, payload) {
      await getConnection();
      if (!write) {
        throw new Error("Relay connection is closed");
      }
      await write(encodeUdpRelayFrame(host, port, payload));
    },
    close() {
      closed = true;
      if (conn) {
        closeQuietly(conn);
      }
      conn = null;
      write = null;
    },
  };
}

function parseFallback(pathname) {
  const match = pathname.match(/^\/(.+?)[:=-](\d+)$/);
  if (!match) {
    return null;
  }
  return { host: match[1], port: Number(match[2]) };
}

function createSession(socket, fallback) {
  let buffer = new Uint8Array(0);
  let mode = null;
  let tcp = null;
  let udp = null;
  let closed = false;
  let queue = Promise.resolve();

  async function startTcp(header) {
    const targets = [{ host: header.addressRemote, port: header.portRemote }];
    if (fallback && (fallback.host !== header.addressRemote || fallback.port !== header.portRemote)) {
      targets.push(fallback);
    }
    let lastError = null;
    for (const target of targets) {
      try {
        const conn = await Deno.connect({ hostname: target.host, port: target.port });
        tcp = createTcpSession(conn, socket);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("TCP connection failed");
  }

  async function processBuffer() {
    if (!mode) {
      const header = readTrojanHeader(buffer);
      if (!header) {
        return;
      }
      buffer = header.rest;
      if (header.command === 3) {
        mode = "udp";
        udp = createUdpSession(socket);
      } else if (header.command === 1) {
        mode = "tcp";
        await startTcp(header);
      } else {
        throw new Error(`Unsupported Trojan command: ${header.command}`);
      }
    }
    if (mode === "tcp") {
      if (buffer.byteLength > 0) {
        const data = buffer;
        buffer = new Uint8Array(0);
        await tcp.write(data);
      }
      return;
    }
    if (mode === "udp") {
      while (true) {
        const packet = readTrojanUdpPacket(buffer);
        if (!packet) {
          break;
        }
        buffer = packet.rest;
        await udp.send(packet.addressRemote, packet.portRemote, packet.payload);
      }
    }
  }

  function close() {
    if (closed) {
      return;
    }
    closed = true;
    if (tcp) {
      tcp.close();
    }
    if (udp) {
      udp.close();
    }
  }

  function enqueue(data) {
    const run = queue.then(() => {
      if (closed) {
        return;
      }
      buffer = concatArrays(buffer, toUint8Array(data));
      return processBuffer();
    });
    queue = run.catch((error) => {
      console.error("Session error", error);
      close();
      if (socket.readyState === 1) {
        socket.close();
      }
    });
    return queue;
  }

  return { enqueue, close };
}

Deno.serve((request) => {
  const upgrade = request.headers.get("upgrade");
  if (upgrade?.toLowerCase() !== "websocket") {
    return new Response("Deno Trojan relay is running", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  }
  const fallback = parseFallback(new URL(request.url).pathname);
  const { socket, response } = Deno.upgradeWebSocket(request);
  socket.binaryType = "arraybuffer";
  const session = createSession(socket, fallback);
  socket.addEventListener("open", () => {
    const earlyData = decodeEarlyData(request.headers.get("sec-websocket-protocol"));
    if (earlyData.byteLength > 0) {
      session.enqueue(earlyData);
    }
  });
  socket.addEventListener("message", (event) => session.enqueue(event.data));
  socket.addEventListener("close", () => session.close());
  socket.addEventListener("error", () => session.close());
  return response;
});
