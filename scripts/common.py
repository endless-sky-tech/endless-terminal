"""仓库脚本共用的路径、进程、摘要与安全清理；只依赖 Python 标准库。"""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
PLATFORM = sys.platform
for stream in [sys.stdout, sys.stderr]:
    if hasattr(stream, 'reconfigure'):
        stream.reconfigure(encoding='utf-8', errors='replace')
ARCH = {'amd64': 'x64', 'x86_64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64', 'i386': 'ia32', 'i686': 'ia32'}.get(platform.machine().lower(), platform.machine().lower())


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def write_json(path, value):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')


def node_binary():
    value = os.environ.get('npm_node_execpath') or shutil.which('node')
    if not value:
        raise RuntimeError('Node.js 22 or newer is required for the project toolchain.')
    return str(Path(value).resolve())


def command_args(command, args):
    if command == 'npm':
        entry = os.environ.get('npm_execpath')
        if not entry:
            npm = shutil.which('npm.cmd' if PLATFORM == 'win32' else 'npm')
            if not npm:
                raise RuntimeError('npm is required for the project toolchain.')
            entry = str(Path(npm).resolve()) if PLATFORM != 'win32' else str(Path(npm).parent / 'node_modules/npm/bin/npm-cli.js')
        return [node_binary(), entry, *map(str, args)]
    return [str(command), *map(str, args)]


def run(command, args, *, root=ROOT, capture=False, allow_failure=False, env=None, timeout=None):
    result = subprocess.run(command_args(command, args), cwd=root, env=env, text=True, encoding='utf-8', errors='replace',
                            capture_output=capture, timeout=timeout, **({} if capture else {'stdout': sys.stdout, 'stderr': sys.stderr}),
                            **({'creationflags': subprocess.CREATE_NO_WINDOW} if PLATFORM == 'win32' else {}))
    if result.returncode and not allow_failure:
        raise RuntimeError(f'{command} failed ({result.returncode}): {(result.stderr or result.stdout or "").strip()}')
    return {'status': result.returncode, 'stdout': (result.stdout or '').strip(), 'stderr': (result.stderr or '').strip()}


def digest(path):
    sha = hashlib.sha256()
    size = 0
    with Path(path).open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            sha.update(chunk)
            size += len(chunk)
    return {'sha256': sha.hexdigest(), 'size': size}


def remove(path, *, root=ROOT):
    path = Path(path).absolute()
    # 不跟随符号链接删除目标；普通目录先检查最终绝对位置。
    linked = path.is_symlink() or path.is_junction()
    resolved = path.parent.resolve() / path.name if linked else path.resolve()
    boundary = Path(root).resolve()
    if resolved == boundary or not resolved.is_relative_to(boundary):
        raise ValueError(f'Refusing to delete outside project: {resolved}')
    if path.is_junction():
        os.rmdir(path)
    elif path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    elif path.exists():
        shutil.rmtree(path)
