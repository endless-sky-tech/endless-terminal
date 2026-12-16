#!/usr/bin/env python3
"""Cloud 入口检查使用的 STUN Binding 客户端。"""
import secrets
import socket
import struct

COOKIE = 0x2112A442


def attributes(message):
    values = {}
    size = struct.unpack_from("!H", message, 2)[0]
    if size % 4 or len(message) != size + 20:
        raise RuntimeError("Invalid STUN message length")
    offset = 20
    while offset < len(message):
        kind, length = struct.unpack_from("!HH", message, offset)
        if offset + 4 + length > len(message):
            raise RuntimeError("Truncated STUN attribute")
        values[kind] = message[offset + 4:offset + 4 + length]
        offset += 4 + (length + 3) // 4 * 4
    return values


class Stun:
    def __init__(self, host, port):
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.socket.connect((host, port))
        self.socket.settimeout(2)

    def binding(self):
        transaction = secrets.token_bytes(12)
        message = struct.pack("!HHI", 1, 0, COOKIE) + transaction
        for _ in range(3):
            self.socket.send(message)
            try:
                while True:
                    reply = self.socket.recv(65536)
                    if len(reply) >= 20 and reply[8:20] == transaction and struct.unpack_from("!I", reply, 4)[0] == COOKIE:
                        return struct.unpack_from("!H", reply)[0], attributes(reply)
            except socket.timeout:
                continue
        raise RuntimeError("STUN request timed out")

    def close(self):
        self.socket.close()
