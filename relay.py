#!/usr/bin/env python3
import asyncio
import contextlib
import struct

LISTEN_HOST = "0.0.0.0"
LISTEN_PORT = 7300
REQUEST_MAGIC = b"UDP1"
RESPONSE_MAGIC = b"UDR1"
HEADER_SIZE = 12
MAX_HOST_LENGTH = 1024
MAX_PAYLOAD_LENGTH = 65535


def log(message):
    print(message, flush=True)


def encode_frame(magic, host, port, payload):
    host_bytes = host.encode("utf-8")
    if not 0 < len(host_bytes) <= MAX_HOST_LENGTH:
        raise ValueError("invalid host length")
    if not 0 <= port <= 65535:
        raise ValueError("invalid port")
    if len(payload) > MAX_PAYLOAD_LENGTH:
        raise ValueError("payload too large")
    return magic + struct.pack("!HHI", len(host_bytes), port, len(payload)) + host_bytes + payload


def parse_frame(buffer):
    if len(buffer) < 4:
        return None
    if buffer[:4] != REQUEST_MAGIC:
        raise ValueError("invalid request magic")
    if len(buffer) < HEADER_SIZE:
        return None
    host_length, port, payload_length = struct.unpack("!HHI", buffer[4:HEADER_SIZE])
    if not 0 < host_length <= MAX_HOST_LENGTH or payload_length > MAX_PAYLOAD_LENGTH:
        raise ValueError("invalid frame length")
    frame_length = HEADER_SIZE + host_length + payload_length
    if len(buffer) < frame_length:
        return None
    host_start = HEADER_SIZE
    payload_start = host_start + host_length
    host = bytes(buffer[host_start:payload_start]).decode("utf-8")
    payload = bytes(buffer[payload_start:frame_length])
    return frame_length, host, port, payload


class RelaySession:
    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer
        self.udp_socks = {}
        self.responses = asyncio.Queue()
        self.buffer = bytearray()
        self.reply_task = None

    async def run(self):
        peer = self.writer.get_extra_info("peername")
        log(f"client connected from {peer}")
        self.reply_task = asyncio.create_task(self._reply_pump(peer))
        try:
            while True:
                chunk = await self.reader.read(65536)
                if not chunk:
                    break
                self.buffer.extend(chunk)
                await self._process_buffer(peer)
        except (ConnectionResetError, BrokenPipeError, asyncio.IncompleteReadError):
            pass
        except Exception as error:
            log(f"error: {error!r}")
        finally:
            if self.reply_task is not None:
                self.reply_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await self.reply_task
            for transport in self.udp_socks.values():
                transport.close()
            self.writer.close()
            with contextlib.suppress(Exception):
                await self.writer.wait_closed()
            log(f"client {peer} disconnected")

    async def _process_buffer(self, peer):
        while True:
            parsed = parse_frame(self.buffer)
            if parsed is None:
                return
            frame_length, host, port, payload = parsed
            del self.buffer[:frame_length]
            key = (host, port)
            if key not in self.udp_socks:
                await self._open_udp_channel(key, peer)
            self.udp_socks[key].sendto(payload)
            log(f"{peer} -> {host}:{port} sent {len(payload)} bytes")

    async def _open_udp_channel(self, key, peer):
        session = self

        class ReplyProto(asyncio.DatagramProtocol):
            def connection_made(self, transport):
                self.transport = transport

            def datagram_received(self, dgram, addr):
                session.responses.put_nowait((addr, dgram))
                log(f"{peer} <- {addr[0]}:{addr[1]} received {len(dgram)} bytes")

            def error_received(self, exc):
                log(f"UDP error {key}: {exc!r}")

        loop = asyncio.get_running_loop()
        transport, _ = await loop.create_datagram_endpoint(ReplyProto, remote_addr=key)
        self.udp_socks[key] = transport
        log(f"new UDP channel {peer} <-> {key[0]}:{key[1]}")

    async def _reply_pump(self, peer):
        try:
            while True:
                addr, dgram = await self.responses.get()
                if self.writer.is_closing():
                    return
                host, port = addr[0], addr[1]
                self.writer.write(encode_frame(RESPONSE_MAGIC, host, port, dgram))
                await self.writer.drain()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log(f"reply pump error for {peer}: {error!r}")


async def handle_client(reader, writer):
    await RelaySession(reader, writer).run()


async def main():
    server = await asyncio.start_server(handle_client, LISTEN_HOST, LISTEN_PORT)
    log(f"UDP relay listening on {LISTEN_HOST}:{LISTEN_PORT}")
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
