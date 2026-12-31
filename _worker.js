import { connect } from "cloudflare:sockets";

// Variables
let serviceName = "";
let APP_DOMAIN = "";

let prxIP = "";
let cachedPrxList = [];

// Cache daftar proxy KV (hindari fetch GitHub tiap koneksi WS baru)
let kvPrxCache = { data: null, ts: 0 };
const KV_PRX_CACHE_TTL = 5 * 60 * 1000; // 5 menit

// Constant
const horse = "dHJvamFu";
const flash = "dm1lc3M=";
const neko = "dmxlc3M=";
const v2 = "djJyYXk=";

const PORTS = [443, 80];
const PROTOCOLS = [atob(horse), atob(flash), atob(neko), "ss"];
const SUB_PAGE_URL = "https://foolvpn.web.id/nautica";
const KV_PRX_URL = "https://raw.githubusercontent.com/FoolVPN-ID/Nautica/refs/heads/main/kvProxyList.json";
const PRX_BANK_URL = "https://raw.githubusercontent.com/FoolVPN-ID/Nautica/refs/heads/main/proxyList.txt";
const DNS_SERVER_ADDRESS = "8.8.8.8";
const DNS_SERVER_PORT = 53;
const RELAY_SERVER_UDP = {
  host: "ns1.qeiv.tech", // Relay sendiri: https://hub.docker.com/r/kelvinzer0/udp-relay
  port: 19132,
};
const PRX_HEALTH_CHECK_API = "https://id1.foolvpn.web.id/api/v1/check";
const CONVERTER_URL = "https://api.foolvpn.web.id/convert";
const WS_READY_STATE_OPEN = 1;
const WS_READY_STATE_CLOSING = 2;
const CORS_HEADER_OPTIONS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,HEAD,POST,OPTIONS",
  "Access-Control-Max-Age": "86400",
};

// Encrypted Stream Constants (Base64 Encoded)
const SALT_A1 = atob("Vk1lc3MgSGVhZGVyIEFFQUQgS2V5X0xlbmd0aA==");
const SALT_A2 = atob("Vk1lc3MgSGVhZGVyIEFFQUQgTm9uY2VfTGVuZ3Ro");
const SALT_A3 = atob("Vk1lc3MgSGVhZGVyIEFFQUQgS2V5");
const SALT_A4 = atob("Vk1lc3MgSGVhZGVyIEFFQUQgTm9uY2U=");
const SALT_B1 = atob("QUVBRCBSZXNwIEhlYWRlciBMZW4gS2V5");
const SALT_B2 = atob("QUVBRCBSZXNwIEhlYWRlciBMZW4gSVY=");
const SALT_B3 = atob("QUVBRCBSZXNwIEhlYWRlciBLZXk=");
const SALT_B4 = atob("QUVBRCBSZXNwIEhlYWRlciBJVg==");

async function getKVPrxList(kvPrxUrl = KV_PRX_URL) {
  if (!kvPrxUrl) {
    throw new Error("No URL Provided!");
  }

  // Pakai cache kalau masih segar (menghemat CPU limit & latency per koneksi WS)
  if (kvPrxCache.data && Date.now() - kvPrxCache.ts < KV_PRX_CACHE_TTL) {
    return kvPrxCache.data;
  }

  const kvPrx = await fetch(kvPrxUrl);
  if (kvPrx.status == 200) {
    const data = await kvPrx.json();
    kvPrxCache = { data, ts: Date.now() };
    return data;
  } else {
    // Fallback ke cache lama kalau fetch gagal
    return kvPrxCache.data || {};
  }
}

async function getPrxList(prxBankUrl = PRX_BANK_URL) {
  /**
   * Format:
   *
   * <IP>,<Port>,<Country ID>,<ORG>
   * Contoh:
   * 1.1.1.1,443,SG,Cloudflare Inc.
   */
  if (!prxBankUrl) {
    throw new Error("No URL Provided!");
  }

  const prxBank = await fetch(prxBankUrl);
  if (prxBank.status == 200) {
    const text = (await prxBank.text()) || "";

    const prxString = text.split("\n").filter(Boolean);
    cachedPrxList = prxString
      .map((entry) => {
        const [prxIP, prxPort, country, org] = entry.split(",");
        return {
          prxIP: prxIP || "Unknown",
          prxPort: prxPort || "Unknown",
          country: country || "Unknown",
          org: org || "Unknown Org",
        };
      })
      .filter(Boolean);
  }

  return cachedPrxList;
}

async function reverseWeb(request, target, targetPath) {
  const targetUrl = new URL(request.url);
  const targetChunk = target.split(":");

  targetUrl.hostname = targetChunk[0];
  targetUrl.port = targetChunk[1]?.toString() || "443";
  targetUrl.pathname = targetPath || targetUrl.pathname;

  const modifiedRequest = new Request(targetUrl, request);

  modifiedRequest.headers.set("X-Forwarded-Host", request.headers.get("Host"));

  const response = await fetch(modifiedRequest);

  const newResponse = new Response(response.body, response);
  for (const [key, value] of Object.entries(CORS_HEADER_OPTIONS)) {
    newResponse.headers.set(key, value);
  }
  newResponse.headers.set("X-Proxied-By", "Cloudflare Worker");

  return newResponse;
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      APP_DOMAIN = url.hostname;
      serviceName = APP_DOMAIN.split(".")[0];

      const upgradeHeader = request.headers.get("Upgrade");

      // Handle prx client
      if (upgradeHeader === "websocket") {
        const prxMatch = url.pathname.match(/^\/(.+[:=-]\d+)$/);

        if (url.pathname.length == 3 || url.pathname.match(",")) {
          // Contoh: /ID, /SG, dll
          const prxKeys = url.pathname.replace("/", "").toUpperCase().split(",");
          const prxKey = prxKeys[Math.floor(Math.random() * prxKeys.length)];
          const kvPrx = await getKVPrxList();

          prxIP = kvPrx[prxKey][Math.floor(Math.random() * kvPrx[prxKey].length)];

          return await websocketHandler(request);
        } else if (prxMatch) {
          prxIP = prxMatch[1];
          return await websocketHandler(request);
        }
      }

      if (url.pathname.startsWith("/sub")) {
        return Response.redirect(SUB_PAGE_URL + `?host=${APP_DOMAIN}`, 301);
      } else if (url.pathname.startsWith("/check")) {
        const target = url.searchParams.get("target").split(":");
        const result = await checkPrxHealth(target[0], target[1] || "443");

        return new Response(JSON.stringify(result), {
          status: 200,
          headers: {
            ...CORS_HEADER_OPTIONS,
            "Content-Type": "application/json",
          },
        });
      } else if (url.pathname.startsWith("/api/v1")) {
        const apiPath = url.pathname.replace("/api/v1", "");

        if (apiPath.startsWith("/sub")) {
          const filterCC = url.searchParams.get("cc")?.split(",") || [];
          const filterPort = url.searchParams.get("port")?.split(",") || PORTS;
          const filterVPN = url.searchParams.get("vpn")?.split(",") || PROTOCOLS;
          const filterLimit = parseInt(url.searchParams.get("limit")) || 10;
          const filterFormat = url.searchParams.get("format") || "raw";
          const fillerDomain = url.searchParams.get("domain") || APP_DOMAIN;

          const prxBankUrl = url.searchParams.get("prx-list") || env.PRX_BANK_URL;
          const prxList = await getPrxList(prxBankUrl)
            .then((prxs) => {
              // Filter CC
              if (filterCC.length) {
                return prxs.filter((prx) => filterCC.includes(prx.country));
              }
              return prxs;
            })
            .then((prxs) => {
              // shuffle result
              shuffleArray(prxs);
              return prxs;
            });

          const uuid = crypto.randomUUID();
          const result = [];
          for (const prx of prxList) {
            const uri = new URL(`${atob(horse)}://${fillerDomain}`);
            uri.searchParams.set("encryption", "none");
            uri.searchParams.set("type", "ws");
            uri.searchParams.set("host", APP_DOMAIN);

            for (const port of filterPort) {
              for (const protocol of filterVPN) {
                if (result.length >= filterLimit) break;

                uri.protocol = protocol;
                uri.port = port.toString();
                if (protocol == "ss") {
                  uri.username = btoa(`none:${uuid}`);
                  uri.searchParams.set(
                    "plugin",
                    `${atob(v2)}-plugin${port == 80 ? "" : ";tls"};mux=0;mode=websocket;path=/${prx.prxIP}-${
                      prx.prxPort
                    };host=${APP_DOMAIN}`,
                  );
                } else {
                  uri.username = uuid;
                }

                uri.searchParams.set("security", port == 443 ? "tls" : "none");
                uri.searchParams.set("sni", port == 80 && protocol == atob(flash) ? "" : APP_DOMAIN);
                uri.searchParams.set("path", `/${prx.prxIP}-${prx.prxPort}`);

                uri.hash = `${result.length + 1} ${getFlagEmoji(prx.country)} ${prx.org} WS ${
                  port == 443 ? "TLS" : "NTLS"
                } [${serviceName}]`;
                result.push(uri.toString());
              }
            }
          }

          let finalResult = "";
          switch (filterFormat) {
            case "raw":
              finalResult = result.join("\n");
              break;
            case atob(v2):
              finalResult = btoa(result.join("\n"));
              break;
            case atob(neko):
            case "sfa":
            case "bfr":
              const res = await fetch(CONVERTER_URL, {
                method: "POST",
                body: JSON.stringify({
                  url: result.join(","),
                  format: filterFormat,
                  template: "cf",
                }),
              });
              if (res.status == 200) {
                finalResult = await res.text();
              } else {
                return new Response(res.statusText, {
                  status: res.status,
                  headers: {
                    ...CORS_HEADER_OPTIONS,
                  },
                });
              }
              break;
          }

          return new Response(finalResult, {
            status: 200,
            headers: {
              ...CORS_HEADER_OPTIONS,
            },
          });
        } else if (apiPath.startsWith("/myip")) {
          return new Response(
            JSON.stringify({
              ip:
                request.headers.get("cf-connecting-ipv6") ||
                request.headers.get("cf-connecting-ip") ||
                request.headers.get("x-real-ip"),
              colo: request.headers.get("cf-ray")?.split("-")[1],
              ...request.cf,
            }),
            {
              headers: {
                ...CORS_HEADER_OPTIONS,
              },
            },
          );
        }
      }

      const targetReversePrx = env.REVERSE_PRX_TARGET || "example.com";
      return await reverseWeb(request, targetReversePrx);
    } catch (err) {
      return new Response(`An error occurred: ${err.toString()}`, {
        status: 500,
        headers: {
          ...CORS_HEADER_OPTIONS,
        },
      });
    }
  },
};

async function websocketHandler(request) {
  const webSocketPair = new WebSocketPair();
  const [client, webSocket] = Object.values(webSocketPair);

  webSocket.accept();

  let addressLog = "";
  let portLog = "";
  const log = (info, event) => {
    console.log(`[${addressLog}:${portLog}] ${info}`, event || "");
  };
  const earlyDataHeader = request.headers.get("sec-websocket-protocol") || "";

  const readableWebSocketStream = makeReadableWebSocketStream(webSocket, earlyDataHeader, log);

  let remoteSocketWrapper = {
    value: null,
  };
  let isDNS = false;
  let trojanUdpSession = null;

  // Pool koneksi relay UDP per destination: satu handshake TCP, dipakai
  // berkali-kali untuk semua paket UDP ke tujuan yang sama (bukan connect baru
  // per paket). Ini penghematan latency paling besar untuk traffic game.
  const udpRelayPool = new Map();

  readableWebSocketStream
    .pipeTo(
      new WritableStream({
        async write(chunk, controller) {
          if (trojanUdpSession) {
            return handleTrojanUdpChunk(trojanUdpSession, chunk);
          }
          if (isDNS) {
            return handleUDPOutbound(
              DNS_SERVER_ADDRESS,
              DNS_SERVER_PORT,
              chunk,
              webSocket,
              null,
              log,
              RELAY_SERVER_UDP,
              udpRelayPool,
            );
          }
          if (remoteSocketWrapper.value) {
            const writer = remoteSocketWrapper.value.writable.getWriter();
            await writer.write(chunk);
            writer.releaseLock();
            return;
          }

          const protocol = await protocolSniffer(chunk);
          let protocolHeader;

          if (protocol === atob(horse)) {
            protocolHeader = readHorseHeader(chunk);
          } else if (protocol === atob(flash)) {
            protocolHeader = await readStreamHeader(chunk);
          } else if (protocol === atob(neko)) {
            protocolHeader = readNekoHeader(chunk);
          } else if (protocol === "ss") {
            protocolHeader = readSsHeader(chunk);
          } else {
            throw new Error("Unknown Protocol!");
          }

          addressLog = protocolHeader.addressRemote;
          portLog = `${protocolHeader.portRemote} -> ${protocolHeader.isUDP ? "UDP" : "TCP"}`;

          if (protocolHeader.hasError) {
            throw new Error(protocolHeader.message);
          }

          // Generate stream response header if needed
          let responseHeader = protocolHeader.version;
          if (protocol === atob(flash) && protocolHeader.needsResponse) {
            responseHeader = await generateStreamResponseHeader(
              protocolHeader.responseOptions,
              protocolHeader.encKey,
              protocolHeader.encIv,
            );
          }

          if (protocolHeader.isUDP) {
            if (protocol === atob(horse)) {
              trojanUdpSession = {
                buffer: toUint8Array(protocolHeader.rawClientData),
                webSocket,
                log,
                relayPool: udpRelayPool,
              };
              return processTrojanUdpBuffer(trojanUdpSession);
            }
            if (protocolHeader.portRemote === 53) {
              isDNS = true;
              return handleUDPOutbound(
                DNS_SERVER_ADDRESS,
                DNS_SERVER_PORT,
                chunk,
                webSocket,
                responseHeader,
                log,
                RELAY_SERVER_UDP,
                udpRelayPool,
              );
            }

            return handleUDPOutbound(
              protocolHeader.addressRemote,
              protocolHeader.portRemote,
              chunk,
              webSocket,
              responseHeader,
              log,
              RELAY_SERVER_UDP,
              udpRelayPool,
            );
          }

          handleTCPOutBound(
            remoteSocketWrapper,
            protocolHeader.addressRemote,
            protocolHeader.portRemote,
            protocolHeader.rawClientData,
            webSocket,
            responseHeader,
            log,
          );
        },
        close() {
          log(`readableWebSocketStream is close`);
        },
        abort(reason) {
          log(`readableWebSocketStream is abort`, JSON.stringify(reason));
        },
      }),
    )
    .catch((err) => {
      log("readableWebSocketStream pipeTo error", err);
    });

  return new Response(null, {
    status: 101,
    webSocket: client,
  });
}

async function protocolSniffer(buffer) {
  if (buffer.byteLength >= 62) {
    const horseDelimiter = new Uint8Array(buffer.slice(56, 60));
    if (horseDelimiter[0] === 0x0d && horseDelimiter[1] === 0x0a) {
      if (horseDelimiter[2] === 0x01 || horseDelimiter[2] === 0x03 || horseDelimiter[2] === 0x7f) {
        if (horseDelimiter[3] === 0x01 || horseDelimiter[3] === 0x03 || horseDelimiter[3] === 0x04) {
          return atob(horse);
        }
      }
    }
  }

  // Light protocol detection (VLESS) - check UUID v4 pattern
  if (buffer.byteLength >= 18) {
    const version = new Uint8Array(buffer.slice(0, 1))[0];
    if (version === 0) {
      const protocolUuid = new Uint8Array(buffer.slice(1, 17));
      // Hanya mendukung UUID v4
      if (arrayBufferToHex(protocolUuid).match(/^[0-9a-f]{8}[0-9a-f]{4}4[0-9a-f]{3}[89ab][0-9a-f]{3}[0-9a-f]{12}$/i)) {
        return atob(neko);
      }
    }
  }

  // VMess AEAD detection: minimum 42 bytes (authId 16 + encLen 18 + nonce 8)
  // But we need to be more selective - check if it's NOT shadowsocks first
  if (buffer.byteLength >= 42) {
    // Shadowsocks ATYP is always 1, 3, or 4 at first byte
    const firstByte = new Uint8Array(buffer.slice(0, 1))[0];

    // If first byte looks like SS address type, it's probably SS
    if (firstByte === 0x01 || firstByte === 0x03 || firstByte === 0x04) {
      // Likely Shadowsocks, not VMess
      return "ss";
    }

    // Otherwise, assume it's VMess AEAD
    return atob(flash);
  }

  return "ss"; // default
}

async function generateStreamResponseHeader(responseOptions, encKey, encIv) {
  try {
    // Hash the key and IV from request header - NOTE: swapped compared to variable names!
    // In Rust: key = SHA256(key)[..16], iv = SHA256(iv)[..16]
    // Then use these for KDF base
    const key = (await sha256(encKey)).slice(0, 16);
    const iv = (await sha256(encIv)).slice(0, 16);

    // Encrypt length (2 bytes for value 4)
    const lengthKey = (await kdf(key, [SALT_B1])).slice(0, 16);
    const lengthIv = (await kdf(iv, [SALT_B2])).slice(0, 12);

    const lengthData = new Uint8Array(2);
    lengthData[0] = 0;
    lengthData[1] = 4;

    const encryptedLength = await aesGcmEncrypt(lengthKey, lengthIv, lengthData, new Uint8Array(0));

    // Create header payload (4 bytes)
    const headerPayload = new Uint8Array([
      responseOptions[0], // options[0] from request
      0x00,
      0x00,
      0x00, // padding
    ]);

    const payloadKey = (await kdf(key, [SALT_B3])).slice(0, 16);
    const payloadIv = (await kdf(iv, [SALT_B4])).slice(0, 12);

    const encryptedPayload = await aesGcmEncrypt(payloadKey, payloadIv, headerPayload, new Uint8Array(0));

    // Combine length + payload
    const response = new Uint8Array(encryptedLength.length + encryptedPayload.length);
    response.set(encryptedLength, 0);
    response.set(encryptedPayload, encryptedLength.length);

    return response;
  } catch (e) {
    console.error("Failed to generate stream response:", e);
    return new Uint8Array(0);
  }
}

async function handleTCPOutBound(
  remoteSocket,
  addressRemote,
  portRemote,
  rawClientData,
  webSocket,
  responseHeader,
  log,
) {
  async function connectAndWrite(address, port) {
    const tcpSocket = connect({
      hostname: address,
      port: port,
    });
    remoteSocket.value = tcpSocket;
    log(`connected to ${address}:${port}`);
    const writer = tcpSocket.writable.getWriter();
    await writer.write(rawClientData);
    writer.releaseLock();

    return tcpSocket;
  }

  async function retry() {
    const tcpSocket = await connectAndWrite(
      prxIP.split(/[:=-]/)[0] || addressRemote,
      prxIP.split(/[:=-]/)[1] || portRemote,
    );
    tcpSocket.closed
      .catch((error) => {
        console.log("retry tcpSocket closed error", error);
      })
      .finally(() => {
        safeCloseWebSocket(webSocket);
      });
    remoteSocketToWS(tcpSocket, webSocket, responseHeader, null, log);
  }

  const tcpSocket = await connectAndWrite(addressRemote, portRemote);

  remoteSocketToWS(tcpSocket, webSocket, responseHeader, retry, log);
}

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

function concatUint8Arrays(...arrays) {
  const chunks = arrays.map((array) => toUint8Array(array));
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function encodeUdpRelayFrame(host, port, payload, response = false) {
  const hostBytes = new TextEncoder().encode(host);
  const payloadBytes = toUint8Array(payload);
  if (hostBytes.length === 0 || hostBytes.length > 65535) {
    throw new Error("Invalid UDP relay host length");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid UDP relay port");
  }
  if (payloadBytes.byteLength > 65535) {
    throw new Error("UDP payload is too large");
  }
  const frame = new Uint8Array(12 + hostBytes.byteLength + payloadBytes.byteLength);
  frame.set(new TextEncoder().encode(response ? "UDR1" : "UDP1"), 0);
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
  const expectedMagic = new TextEncoder().encode(response ? "UDR1" : "UDP1");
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
  const host = new TextDecoder().decode(data.subarray(12, 12 + hostLength));
  return {
    host,
    port,
    payload: data.slice(12 + hostLength, frameLength),
    rest: data.slice(frameLength),
  };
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

function bytesToIpv6(bytes) {
  const groups = [];
  for (let index = 0; index < 8; index++) {
    groups.push(((bytes[index * 2] << 8) | bytes[index * 2 + 1]).toString(16));
  }
  return groups.join(":");
}

function encodeTrojanAddress(host) {
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    return { type: 1, bytes: new Uint8Array(parts.map(Number)), domain: false };
  }
  if (host.includes(":")) {
    return { type: 4, bytes: ipv6ToBytes(host), domain: false };
  }
  const bytes = new TextEncoder().encode(host);
  if (bytes.byteLength === 0 || bytes.byteLength > 255) {
    throw new Error("Invalid Trojan domain");
  }
  return { type: 3, bytes, domain: true };
}

function encodeTrojanUdpPacket(host, port, payload) {
  const address = encodeTrojanAddress(host);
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

function readTrojanUdpPacket(buffer) {
  const data = toUint8Array(buffer);
  if (data.byteLength < 1) {
    return null;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const addressType = data[0];
  let offset = 1;
  let addressRemote;
  if (addressType === 1) {
    if (data.byteLength < 11) {
      return null;
    }
    addressRemote = Array.from(data.subarray(1, 5)).join(".");
    offset = 5;
  } else if (addressType === 3) {
    if (data.byteLength < 2) {
      return null;
    }
    const addressLength = data[1];
    if (data.byteLength < 8 + addressLength) {
      return null;
    }
    addressRemote = new TextDecoder().decode(data.subarray(2, 2 + addressLength));
    offset = 2 + addressLength;
  } else if (addressType === 4) {
    if (data.byteLength < 23) {
      return null;
    }
    addressRemote = bytesToIpv6(data.subarray(1, 17));
    offset = 17;
  } else {
    throw new Error(`Unsupported Trojan address type: ${addressType}`);
  }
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
    addressRemote,
    portRemote,
    payload: data.slice(offset, frameLength),
    rest: data.slice(frameLength),
  };
}

async function handleTrojanUdpChunk(session, chunk) {
  session.buffer = concatUint8Arrays(session.buffer, toUint8Array(chunk));
  return processTrojanUdpBuffer(session);
}

async function processTrojanUdpBuffer(session) {
  while (true) {
    const packet = readTrojanUdpPacket(session.buffer);
    if (!packet) {
      return;
    }
    session.buffer = packet.rest;
    await handleUDPOutbound(
      packet.addressRemote,
      packet.portRemote,
      packet.payload,
      session.webSocket,
      null,
      session.log,
      RELAY_SERVER_UDP,
      session.relayPool,
      "trojan",
    );
  }
}

async function handleUDPOutbound(targetAddress, targetPort, dataChunk, webSocket, responseHeader, log, relay, relayPool, responseType = "raw") {
  try {
    const poolKey = JSON.stringify([responseType, targetAddress, targetPort]);
    let pooled = relayPool.get(poolKey);

    if (!pooled) {
      const tcpSocket = connect({
        hostname: relay.host,
        port: relay.port,
      });
      const writer = tcpSocket.writable.getWriter();
      pooled = {
        tcpSocket,
        writer,
        protocolHeader: responseHeader,
        responseType,
        buffer: new Uint8Array(0),
        writeChain: Promise.resolve(),
      };
      relayPool.set(poolKey, pooled);

      tcpSocket.closed
        .catch((error) => {
          log(`relay socket error for ${targetAddress}`, error);
        })
        .finally(() => {
          if (relayPool.get(poolKey) === pooled) {
            relayPool.delete(poolKey);
          }
          log(`relay connection to ${targetAddress} closed`);
        });

      tcpSocket.readable
        .pipeTo(
          new WritableStream({
            async write(chunk) {
              pooled.buffer = concatUint8Arrays(pooled.buffer, toUint8Array(chunk));
              while (true) {
                const frame = readUdpRelayFrame(pooled.buffer, true);
                if (!frame) {
                  break;
                }
                pooled.buffer = frame.rest;
                if (webSocket.readyState !== WS_READY_STATE_OPEN) {
                  continue;
                }
                if (pooled.responseType === "trojan") {
                  webSocket.send(encodeTrojanUdpPacket(frame.host, frame.port, frame.payload));
                } else {
                  let payload = frame.payload;
                  if (pooled.protocolHeader) {
                    payload = concatUint8Arrays(pooled.protocolHeader, payload);
                    pooled.protocolHeader = null;
                  }
                  webSocket.send(payload);
                }
              }
            },
            close() {
              log(`UDP connection to ${targetAddress} closed`);
            },
            abort(reason) {
              console.error(`UDP connection aborted due to ${reason}`);
            },
          }),
        )
        .catch((error) => {
          log(`relay pipe error for ${targetAddress}`, error);
          if (relayPool.get(poolKey) === pooled) {
            relayPool.delete(poolKey);
          }
        });
    }

    const relayMessage = encodeUdpRelayFrame(targetAddress, targetPort, dataChunk);
    const write = pooled.writeChain.then(() => pooled.writer.write(relayMessage));
    pooled.writeChain = write.catch(() => {});
    await write;
  } catch (error) {
    console.error(`Error while handling UDP outbound: ${error.stack || error}`);
  }
}

function makeReadableWebSocketStream(webSocketServer, earlyDataHeader, log) {
  let readableStreamCancel = false;
  const stream = new ReadableStream({
    start(controller) {
      webSocketServer.addEventListener("message", (event) => {
        if (readableStreamCancel) {
          return;
        }
        const message = event.data;
        controller.enqueue(message);
      });
      webSocketServer.addEventListener("close", () => {
        safeCloseWebSocket(webSocketServer);
        if (readableStreamCancel) {
          return;
        }
        controller.close();
      });
      webSocketServer.addEventListener("error", (err) => {
        log("webSocketServer has error");
        controller.error(err);
      });
      const { earlyData, error } = base64ToArrayBuffer(earlyDataHeader);
      if (error) {
        controller.error(error);
      } else if (earlyData) {
        controller.enqueue(earlyData);
      }
    },

    pull(controller) {},
    cancel(reason) {
      if (readableStreamCancel) {
        return;
      }
      log(`ReadableStream was canceled, due to ${reason}`);
      readableStreamCancel = true;
      safeCloseWebSocket(webSocketServer);
    },
  });

  return stream;
}

// Crypto Helper Functions
async function md5(...inputs) {
  const combined = new Uint8Array(inputs.reduce((acc, input) => acc + input.length, 0));
  let offset = 0;
  for (const input of inputs) {
    combined.set(new Uint8Array(input), offset);
    offset += input.length;
  }
  const hashBuffer = await crypto.subtle.digest("MD5", combined);
  return new Uint8Array(hashBuffer);
}

async function sha256(input) {
  const hashBuffer = await crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(hashBuffer);
}

async function kdf(key, path) {
  // VMess KDF uses custom recursive HMAC
  // Reference: https://github.com/v2ray/v2ray-core/blob/master/common/crypto/auth.go

  // Create HMAC-SHA256
  async function hmacSha256(key, data) {
    const hmacKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", hmacKey, data);
    return new Uint8Array(signature);
  }

  // RecursiveHash implementation matching Rust code
  async function recursiveHash(keyBytes, innerHashFn) {
    return async (data) => {
      // Prepare HMAC pads
      const ipad = new Uint8Array(64);
      const opad = new Uint8Array(64);

      // Copy key into pads
      ipad.set(keyBytes.slice(0, Math.min(64, keyBytes.length)));
      opad.set(keyBytes.slice(0, Math.min(64, keyBytes.length)));

      // XOR with HMAC constants
      for (let i = 0; i < 64; i++) {
        ipad[i] ^= 0x36;
        opad[i] ^= 0x5c;
      }

      // Compute inner hash: H(ipad || data)
      const innerData = new Uint8Array(ipad.length + data.length);
      innerData.set(ipad);
      innerData.set(data, ipad.length);
      const innerResult = await innerHashFn(innerData);

      // Compute outer hash: H(opad || innerResult)
      const outerData = new Uint8Array(opad.length + innerResult.length);
      outerData.set(opad);
      outerData.set(innerResult, opad.length);
      return await innerHashFn(outerData);
    };
  }

  // Base SHA256 hash function
  const sha256Hash = async (data) => {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  };

  // Build recursive hash chain
  let currentHashFn = await recursiveHash(new TextEncoder().encode("VMess AEAD KDF"), sha256Hash);

  for (const salt of path) {
    const saltBytes = typeof salt === "string" ? new TextEncoder().encode(salt) : new Uint8Array(salt);
    currentHashFn = await recursiveHash(saltBytes, currentHashFn);
  }

  // Final hash with key
  return await currentHashFn(key);
}

async function aesGcmDecrypt(key, nonce, data, aad) {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["decrypt"]);

  try {
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, cryptoKey, data);
    return new Uint8Array(decrypted);
  } catch (e) {
    throw new Error("AEAD decryption failed: " + e.message);
  }
}

async function aesGcmEncrypt(key, nonce, data, aad) {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt"]);

  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, cryptoKey, data);
  return new Uint8Array(encrypted);
}

// Stream Protocol Handler
async function readStreamHeader(buffer) {
  try {
    // For simplicity, we'll use a fixed UUID for decryption
    // In production, this should be configured
    const uuidString = "00000000-0000-0000-0000-000000000000";
    const uuidBytes = new Uint8Array(
      uuidString
        .replace(/-/g, "")
        .match(/.{1,2}/g)
        .map((byte) => parseInt(byte, 16)),
    );

    // Create MD5 hash of UUID + constant
    const authKey = await md5(
      uuidBytes,
      new TextEncoder().encode(atob("YzQ4NjE5ZmUtOGYwMi00OWUwLWI5ZTktZWRmNzYzZTE3ZTIx")),
    );

    // Read AEAD header structure
    const authId = new Uint8Array(buffer.slice(0, 16));
    const encryptedLength = new Uint8Array(buffer.slice(16, 34));
    const nonce = new Uint8Array(buffer.slice(34, 42));

    // Derive keys for length decryption
    const lengthKey = (await kdf(authKey, [SALT_A1, authId, nonce])).slice(0, 16);

    const lengthIv = (await kdf(authKey, [SALT_A2, authId, nonce])).slice(0, 12);

    // Decrypt header length (AAD is authId)
    const lengthBytes = await aesGcmDecrypt(lengthKey, lengthIv, encryptedLength, authId);
    const headerLength = (lengthBytes[0] << 8) | lengthBytes[1];

    // Read encrypted header payload (with 16 bytes GCM tag)
    const encryptedHeader = new Uint8Array(buffer.slice(42, 42 + headerLength + 16));

    // Derive keys for payload decryption
    const payloadKey = (await kdf(authKey, [SALT_A3, authId, nonce])).slice(0, 16);

    const payloadIv = (await kdf(authKey, [SALT_A4, authId, nonce])).slice(0, 12);

    // Decrypt header payload (AAD is authId)
    const headerPayload = await aesGcmDecrypt(payloadKey, payloadIv, encryptedHeader, authId);

    // Debug logging
    console.log("Header payload length:", headerPayload.length);
    console.log("Header payload (hex):", arrayBufferToHex(headerPayload.buffer));

    // Parse decrypted header - following exact Rust implementation order
    const view = new DataView(headerPayload.buffer);
    let offset = 0;

    // Version (1 byte)
    const version = view.getUint8(offset);
    offset += 1;
    console.log("[0] Version:", version, "| offset now:", offset);
    if (version !== 1) {
      return { hasError: true, message: `Invalid protocol version: ${version}` };
    }

    // IV (16 bytes)
    const encIv = new Uint8Array(headerPayload.slice(offset, offset + 16));
    offset += 16;
    console.log("[1-16] IV read | offset now:", offset);

    // Key (16 bytes)
    const encKey = new Uint8Array(headerPayload.slice(offset, offset + 16));
    offset += 16;
    console.log("[17-32] Key read | offset now:", offset);

    // Options (4 bytes total - Rust reads as array)
    const options = new Uint8Array(headerPayload.slice(offset, offset + 4));
    offset += 4;
    console.log("[33-36] Options:", Array.from(options), "| offset now:", offset);

    // Command (1 byte)
    const cmd = view.getUint8(offset);
    offset += 1;
    console.log("[37] Command:", cmd, "| offset now:", offset);
    const isUDP = cmd !== 0x01;

    // Port (2 bytes, big-endian)
    const portRemote = view.getUint16(offset, false);
    offset += 2;
    console.log("[38-39] Port:", portRemote, "| offset now:", offset);

    // Address Type (1 byte)
    const addressType = view.getUint8(offset);
    offset += 1;
    console.log("[40] Address type:", addressType, "| offset now:", offset);
    let addressRemote = "";

    // Parse address following Rust implementation
    switch (addressType) {
      case 1: // IPv4
        addressRemote = `${view.getUint8(offset)}.${view.getUint8(offset + 1)}.${view.getUint8(offset + 2)}.${view.getUint8(offset + 3)}`;
        offset += 4;
        break;
      case 2: // Domain (same as case 3 in Rust)
      case 3: // Domain
        const domainLength = view.getUint8(offset);
        offset += 1;
        addressRemote = new TextDecoder().decode(headerPayload.slice(offset, offset + domainLength));
        offset += domainLength;
        break;
      case 4: // IPv6
        const ipv6Parts = [];
        for (let i = 0; i < 8; i++) {
          ipv6Parts.push(view.getUint16(offset + i * 2, false).toString(16));
        }
        addressRemote = ipv6Parts.join(":");
        offset += 16;
        break;
      default:
        console.log("ERROR: Invalid address type:", addressType, "at offset:", offset - 1);
        return { hasError: true, message: `Invalid address type: ${addressType} (hex: 0x${addressType.toString(16)})` };
    }

    console.log("Final parsed address:", addressRemote);

    // Calculate raw data index: authId (16) + encryptedLength (18) + nonce (8) + encrypted header payload (headerLength + 16 GCM tag)
    const rawDataIndex = 42 + headerLength + 16;

    return {
      hasError: false,
      addressRemote,
      addressType,
      portRemote,
      rawDataIndex,
      rawClientData: buffer.slice(rawDataIndex),
      version: new Uint8Array([options[0], 0]),
      isUDP,
      needsResponse: true,
      responseOptions: options,
      encKey: encKey,
      encIv: encIv,
    };
  } catch (e) {
    return {
      hasError: true,
      message: "Stream header parsing failed: " + e.message,
    };
  }
}

function readSsHeader(ssBuffer) {
  const view = new DataView(ssBuffer);

  const addressType = view.getUint8(0);
  let addressLength = 0;
  let addressValueIndex = 1;
  let addressValue = "";

  switch (addressType) {
    case 1:
      addressLength = 4;
      addressValue = new Uint8Array(ssBuffer.slice(addressValueIndex, addressValueIndex + addressLength)).join(".");
      break;
    case 3:
      addressLength = new Uint8Array(ssBuffer.slice(addressValueIndex, addressValueIndex + 1))[0];
      addressValueIndex += 1;
      addressValue = new TextDecoder().decode(ssBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
      break;
    case 4:
      addressLength = 16;
      const dataView = new DataView(ssBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
      const ipv6 = [];
      for (let i = 0; i < 8; i++) {
        ipv6.push(dataView.getUint16(i * 2).toString(16));
      }
      addressValue = ipv6.join(":");
      break;
    default:
      return {
        hasError: true,
        message: `Invalid addressType for SS: ${addressType}`,
      };
  }

  if (!addressValue) {
    return {
      hasError: true,
      message: `Destination address empty, address type is: ${addressType}`,
    };
  }

  const portIndex = addressValueIndex + addressLength;
  const portBuffer = ssBuffer.slice(portIndex, portIndex + 2);
  const portRemote = new DataView(portBuffer).getUint16(0);
  return {
    hasError: false,
    addressRemote: addressValue,
    addressType: addressType,
    portRemote: portRemote,
    rawDataIndex: portIndex + 2,
    rawClientData: ssBuffer.slice(portIndex + 2),
    version: null,
    isUDP: portRemote == 53,
  };
}

function readNekoHeader(buffer) {
  const version = new Uint8Array(buffer.slice(0, 1));
  let isUDP = false;

  const optLength = new Uint8Array(buffer.slice(17, 18))[0];

  const cmd = new Uint8Array(buffer.slice(18 + optLength, 18 + optLength + 1))[0];
  if (cmd === 1) {
  } else if (cmd === 2) {
    isUDP = true;
  } else {
    return {
      hasError: true,
      message: `command ${cmd} is not supported`,
    };
  }
  const portIndex = 18 + optLength + 1;
  const portBuffer = buffer.slice(portIndex, portIndex + 2);
  const portRemote = new DataView(portBuffer).getUint16(0);

  let addressIndex = portIndex + 2;
  const addressBuffer = new Uint8Array(buffer.slice(addressIndex, addressIndex + 1));

  const addressType = addressBuffer[0];
  let addressLength = 0;
  let addressValueIndex = addressIndex + 1;
  let addressValue = "";
  switch (addressType) {
    case 1: // For IPv4
      addressLength = 4;
      addressValue = new Uint8Array(buffer.slice(addressValueIndex, addressValueIndex + addressLength)).join(".");
      break;
    case 2: // For Domain
      addressLength = new Uint8Array(buffer.slice(addressValueIndex, addressValueIndex + 1))[0];
      addressValueIndex += 1;
      addressValue = new TextDecoder().decode(buffer.slice(addressValueIndex, addressValueIndex + addressLength));
      break;
    case 3: // For IPv6
      addressLength = 16;
      const dataView = new DataView(buffer.slice(addressValueIndex, addressValueIndex + addressLength));
      const ipv6 = [];
      for (let i = 0; i < 8; i++) {
        ipv6.push(dataView.getUint16(i * 2).toString(16));
      }
      addressValue = ipv6.join(":");
      break;
    default:
      return {
        hasError: true,
        message: `invild  addressType is ${addressType}`,
      };
  }
  if (!addressValue) {
    return {
      hasError: true,
      message: `addressValue is empty, addressType is ${addressType}`,
    };
  }

  return {
    hasError: false,
    addressRemote: addressValue,
    addressType: addressType,
    portRemote: portRemote,
    rawDataIndex: addressValueIndex + addressLength,
    rawClientData: buffer.slice(addressValueIndex + addressLength),
    version: new Uint8Array([version[0], 0]),
    isUDP: isUDP,
  };
}

function readHorseHeader(buffer) {
  const dataBuffer = buffer.slice(58);
  if (dataBuffer.byteLength < 6) {
    return {
      hasError: true,
      message: "invalid request data",
    };
  }

  let isUDP = false;
  const view = new DataView(dataBuffer);
  const cmd = view.getUint8(0);
  if (cmd == 3) {
    isUDP = true;
  } else if (cmd != 1) {
    throw new Error("Unsupported command type!");
  }

  let addressType = view.getUint8(1);
  let addressLength = 0;
  let addressValueIndex = 2;
  let addressValue = "";
  switch (addressType) {
    case 1: // For IPv4
      addressLength = 4;
      addressValue = new Uint8Array(dataBuffer.slice(addressValueIndex, addressValueIndex + addressLength)).join(".");
      break;
    case 3: // For Domain
      addressLength = new Uint8Array(dataBuffer.slice(addressValueIndex, addressValueIndex + 1))[0];
      addressValueIndex += 1;
      addressValue = new TextDecoder().decode(dataBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
      break;
    case 4: // For IPv6
      addressLength = 16;
      const dataView = new DataView(dataBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
      const ipv6 = [];
      for (let i = 0; i < 8; i++) {
        ipv6.push(dataView.getUint16(i * 2).toString(16));
      }
      addressValue = ipv6.join(":");
      break;
    default:
      return {
        hasError: true,
        message: `invalid addressType is ${addressType}`,
      };
  }

  if (!addressValue) {
    return {
      hasError: true,
      message: `address is empty, addressType is ${addressType}`,
    };
  }

  const portIndex = addressValueIndex + addressLength;
  const portBuffer = dataBuffer.slice(portIndex, portIndex + 2);
  const portRemote = new DataView(portBuffer).getUint16(0);
  return {
    hasError: false,
    addressRemote: addressValue,
    addressType: addressType,
    portRemote: portRemote,
    rawDataIndex: portIndex + 4,
    rawClientData: dataBuffer.slice(portIndex + 4),
    version: null,
    isUDP: isUDP,
  };
}

async function remoteSocketToWS(remoteSocket, webSocket, responseHeader, retry, log) {
  let header = responseHeader;
  let hasIncomingData = false;
  await remoteSocket.readable
    .pipeTo(
      new WritableStream({
        start() {},
        async write(chunk, controller) {
          hasIncomingData = true;
          if (webSocket.readyState !== WS_READY_STATE_OPEN) {
            controller.error("webSocket.readyState is not open, maybe close");
          }
          if (header) {
            webSocket.send(await new Blob([header, chunk]).arrayBuffer());
            header = null;
          } else {
            webSocket.send(chunk);
          }
        },
        close() {
          log(`remoteConnection!.readable is close with hasIncomingData is ${hasIncomingData}`);
        },
        abort(reason) {
          console.error(`remoteConnection!.readable abort`, reason);
        },
      }),
    )
    .catch((error) => {
      console.error(`remoteSocketToWS has exception `, error.stack || error);
      safeCloseWebSocket(webSocket);
    });
  if (hasIncomingData === false && retry) {
    log(`retry`);
    retry();
  }
}

function safeCloseWebSocket(socket) {
  try {
    if (socket.readyState === WS_READY_STATE_OPEN || socket.readyState === WS_READY_STATE_CLOSING) {
      socket.close();
    }
  } catch (error) {
    console.error("safeCloseWebSocket error", error);
  }
}

async function checkPrxHealth(prxIP, prxPort) {
  const req = await fetch(`${PRX_HEALTH_CHECK_API}?ip=${prxIP}:${prxPort}`);
  return await req.json();
}

// Helpers
function base64ToArrayBuffer(base64Str) {
  if (!base64Str) {
    return { error: null };
  }
  try {
    base64Str = base64Str.replace(/-/g, "+").replace(/_/g, "/");
    const decode = atob(base64Str);
    const arryBuffer = Uint8Array.from(decode, (c) => c.charCodeAt(0));
    return { earlyData: arryBuffer.buffer, error: null };
  } catch (error) {
    return { error };
  }
}

function arrayBufferToHex(buffer) {
  return [...new Uint8Array(buffer)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function shuffleArray(array) {
  let currentIndex = array.length;

  // While there remain elements to shuffle...
  while (currentIndex != 0) {
    // Pick a remaining element...
    let randomIndex = Math.floor(Math.random() * currentIndex);
    currentIndex--;

    // And swap it with the current element.
    [array[currentIndex], array[randomIndex]] = [array[randomIndex], array[currentIndex]];
  }
}

function reverse(s) {
  return s.split("").reverse().join("");
}

function getFlagEmoji(isoCode) {
  const codePoints = isoCode
    .toUpperCase()
    .split("")
    .map((char) => 127397 + char.charCodeAt(0));
  return String.fromCodePoint(...codePoints);
}
