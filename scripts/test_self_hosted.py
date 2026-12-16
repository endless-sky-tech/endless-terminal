"""用独立配置和真实进程验证本机 Cloud 审批、设备接入与 CLI 中继。"""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

from common import ROOT, node_binary


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def wait_for(process, check, label):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f'{label}: service exited with status {process.returncode}')
        try:
            if result := check():
                return result
        except (FileNotFoundError, ConnectionRefusedError, urllib.error.URLError):
            pass
        time.sleep(0.1)
    raise TimeoutError(label)


def verify(executable=None):
    node = node_binary()
    with ExitStack() as stack:
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=ROOT / 'test', prefix='.tmp-cloud-')))
        cloud, terminal = work / 'cloud', work / 'terminal'
        env = {k: v for k, v in os.environ.items() if not k.startswith(('ENDLESS_', 'ENDLESST_'))}
        env.update(ENDLESST_NO_UPDATE_CHECK='1', ENDLESS_TERMINAL_CONFIG_DIR=str(terminal), ENDLESS_CLOUD_CONFIG_DIR=str(cloud))
        http = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor())
        port = free_port()
        origin = f'http://127.0.0.1:{port}'
        url = f'ws://127.0.0.1:{port}'

        def start(script, *args):
            if not (ROOT / script).is_file():
                raise RuntimeError('Run npm run build first.')
            process = subprocess.Popen([node, script, *args], env=env, cwd=ROOT, stdin=subprocess.DEVNULL,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            stack.callback(stop, process)
            return process

        def admin(route, body=None, csrf=None):
            headers = {'Origin': origin, 'Content-Type': 'application/json'}
            if csrf:
                headers['X-CSRF-Token'] = csrf
            request = urllib.request.Request(origin + '/api/admin/' + route, headers=headers,
                                             data=json.dumps(body).encode() if body is not None else None)
            with http.open(request, timeout=3) as response:
                return json.load(response)

        def cli(*args, token=None):
            command = [str(executable)] if executable else [node, 'dist/cli/index.js']
            result = subprocess.run([*command, *args, '--json'], env=env, cwd=ROOT,
                                    input=(token or '') + '\n', capture_output=True, text=True, encoding='utf-8', timeout=20)
            if result.returncode:
                raise RuntimeError(f'CLI {args[0]} {args[1]} failed ({result.returncode})')
            return json.loads(result.stdout)

        service = start('packages/cloud/dist/cloud/index.js', '--port', str(port))
        wait_for(service, lambda: admin('session'), 'Cloud startup')
        initial = (cloud / 'initial-admin-password').read_text().strip()
        session = admin('login', {'username': 'admin', 'password': initial})
        if not session.get('mustChangePassword'):
            raise RuntimeError('Expected initial password change')
        session = admin('password', {'currentPassword': initial, 'newPassword': secrets.token_urlsafe(24)}, session['csrfToken'])
        if (cloud / 'initial-admin-password').exists():
            raise RuntimeError('Bootstrap password still present')
        device = start('packages/terminal/dist/terminal/index.js', '--agent-url', url)
        pending = wait_for(device, lambda: admin('overview')['enrollments'], 'Device enrollment')
        endpoint = json.loads((terminal / 'svr-runtime.json').read_bytes())
        if len(pending) != 1 or pending[0]['deviceId'] != endpoint['deviceId']:
            raise RuntimeError('Unexpected enrollment')
        admin('enrollments/' + pending[0]['requestId'] + '/approve', {}, session['csrfToken'])
        wait_for(device, lambda: admin('overview')['onlineDevices'] == 1, 'Device registration')
        cli('cloud', 'add', '--name', 'local', '--url', url, '--token-stdin',
            token=json.loads((cloud / 'config.json').read_bytes())['token'])
        cli('device', 'connect', '--cloud', 'local', '--device', endpoint['deviceId'], '--transport', 'relay',
            '--token-stdin', token=json.loads((terminal / 'svr-auth.json').read_bytes())['token'])
        status = cli('device', 'status')
        if status.get('transport') != 'relay' or status.get('deviceId') != endpoint['deviceId']:
            raise RuntimeError('Unexpected device or transport')
    print('Self-hosted Cloud: password change, enrollment approval, CLI pairing and relay RPC passed.')


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--cli', type=Path)
    verify(parser.parse_args().cli)
