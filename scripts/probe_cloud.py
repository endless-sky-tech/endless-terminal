"""以 Python 标准库核对公网 HTTPS、WSS 入站握手与双 STUN UDP 端口。"""
import argparse
import base64
import hashlib
import json
import os
import socket
import ssl
import struct
import urllib.parse
import urllib.request
from stun import Stun


def read_exact(stream, length):
    chunks = bytearray()
    while len(chunks) < length:
        chunk = stream.read(length - len(chunks))
        if not chunk:
            raise ValueError('WebSocket response ended early.')
        chunks.extend(chunk)
    return bytes(chunks)


def send_frame(connection, payload, opcode=1):
    mask = os.urandom(4)
    if len(payload) < 126:
        header = bytes([0x80 | opcode, 0x80 | len(payload)])
    else:
        header = bytes([0x80 | opcode, 0x80 | 126]) + struct.pack('!H', len(payload))
    connection.sendall(header + mask + bytes(value ^ mask[index % 4] for index, value in enumerate(payload)))


def verify_wss(origin, version, protocol):
    parsed = urllib.parse.urlparse(origin)
    if parsed.scheme != 'https' or parsed.username or parsed.password:
        raise ValueError('Public Cloud probe requires HTTPS without credentials.')
    host = parsed.hostname
    port = parsed.port or 443
    key = base64.b64encode(os.urandom(16)).decode()
    with socket.create_connection((host, port), timeout=20) as raw:
        with ssl.create_default_context().wrap_socket(raw, server_hostname=host) as connection:
            authority = parsed.netloc
            request = f'GET /cloud HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n'
            connection.sendall(request.encode('ascii'))
            with connection.makefile('rb') as stream:
                if not stream.readline(8192).startswith(b'HTTP/1.1 101 '):
                    raise ValueError('Cloud WebSocket upgrade failed.')
                headers = {}
                for _ in range(64):
                    line = stream.readline(8192)
                    if line == b'\r\n':
                        break
                    name, value = line.decode('ascii').split(':', 1)
                    headers[name.lower()] = value.strip()
                expected = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
                if headers.get('sec-websocket-accept') != expected:
                    raise ValueError('Invalid WebSocket upgrade proof.')
                send_frame(connection, json.dumps({'type': 'hello', 'v': protocol, 'role': 'enroll'}).encode())
                for _ in range(8):
                    first, second = read_exact(stream, 2)
                    length = second & 0x7f
                    if length == 126:
                        length = struct.unpack('!H', read_exact(stream, 2))[0]
                    elif length == 127:
                        length = struct.unpack('!Q', read_exact(stream, 8))[0]
                    if length > 65536 or second & 0x80:
                        raise ValueError('Invalid Cloud WebSocket frame.')
                    payload = read_exact(stream, length)
                    if first & 0x0f == 9:
                        send_frame(connection, payload, 10)
                        continue
                    if first & 0x0f != 1 or not first & 0x80:
                        raise ValueError('Expected a complete Cloud hello response.')
                    value = json.loads(payload)
                    if value.get('type') != 'helloAck' or value.get('ok') is not True or value.get('protocol') != protocol or value.get('cloudVersion') != version:
                        raise ValueError('Cloud handshake does not match the expected version/protocol.')
                    send_frame(connection, b'', 8)
                    return
                raise ValueError('No Cloud hello response received.')


def verify_cloud(origin, version, protocol=8, casdoor_port=8443, stun_ports=(3478, 3479)):
    origin = origin.rstrip('/')
    parsed = urllib.parse.urlparse(origin)
    if parsed.scheme != 'https' or parsed.path not in ['', '/'] or parsed.query or parsed.fragment:
        raise ValueError('Public Cloud origin must be an HTTPS origin.')
    for address in [origin + '/account/', origin + '/admin', f'https://{parsed.hostname}:{casdoor_port}/login']:
        with urllib.request.urlopen(address, timeout=30) as response:
            if response.status != 200:
                raise ValueError(f'HTTPS probe failed: {address}')
    with urllib.request.urlopen(origin + '/api/cloud/info', timeout=30) as response:
        info = json.load(response)
    if info.get('version') != version or info.get('protocol') != protocol:
        raise ValueError('Public Cloud info does not match the expected version/protocol.')
    verify_wss(origin, version, protocol)
    for port in stun_ports:
        stun = Stun(parsed.hostname, port)
        try:
            kind, values = stun.binding()
            if kind != 0x101 or 0x20 not in values:
                raise ValueError(f'STUN Binding failed: UDP {port}')
        finally:
            stun.close()
    print(f'Public Cloud verified: {version}, HTTPS/WSS, STUN UDP {"/".join(map(str, stun_ports))}')
    return info


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('--origin', required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--protocol', type=int, default=8)
    args = parser.parse_args()
    verify_cloud(args.origin, args.version, args.protocol)
