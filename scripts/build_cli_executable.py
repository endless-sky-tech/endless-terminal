"""用工具链 CLI 构建 Node SEA 独立程序，资源和 PE 处理由 Python 执行。"""
import argparse
import re
import json
from pathlib import Path
import shutil
import struct
import tempfile
from common import ARCH, PLATFORM, ROOT, digest, node_binary, read_json, remove, run, write_json

VERSION_PATTERN = re.compile(r'^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$')

TARGETS = {'linux': ('@node-datachannel/linux-x64-gnu', ''), 'win32': ('@node-datachannel/win32-x64-msvc', '.exe')}


def strip_certificate(path):
    pe = bytearray(Path(path).read_bytes())
    try:
        header = struct.unpack_from('<I', pe, 0x3c)[0]
        optional = header + 24
        if pe[:2] != b'MZ' or pe[header:header+4] != b'PE\0\0' or struct.unpack_from('<H', pe, optional)[0] != 0x20b or struct.unpack_from('<H', pe, header+4)[0] != 0x8664:
            raise ValueError('Target runtime must be a Windows x64 PE executable.')
        directory = optional + 112 + 8 * 4
        offset, size = struct.unpack_from('<II', pe, directory)
        struct.pack_into('<II', pe, directory, 0, 0)
        if offset and offset + size == len(pe):
            del pe[offset:]
    except struct.error as error:
        raise ValueError('Invalid Windows PE executable.') from error
    Path(path).write_bytes(pe)


def build_executable(destination=None, version=None, platform=PLATFORM, arch=ARCH, node_runtime=None, native_binding=None, *, root=ROOT):
    if platform not in TARGETS or arch != 'x64':
        raise ValueError('Standalone CLI supports Linux glibc x64 and Windows x64.')
    node = node_binary()
    node_version = run(node, ['-p', 'process.version'], capture=True)['stdout']
    if int(node_version.removeprefix('v').split('.')[0]) < 22:
        raise ValueError('Build with Node.js 22 or newer.')
    if platform != PLATFORM and not node_runtime:
        raise ValueError('Cross-build requires the matching target Node binary.')
    version = version or read_json(root / 'package.json')['version']
    if not VERSION_PATTERN.fullmatch(version):
        raise ValueError('Invalid CLI version.')
    package, extension = TARGETS[platform]
    destination = Path(destination or root / 'output/cli' / f'endlesst-cli-{version}-{"windows" if platform == "win32" else platform}-{arch}{extension}').resolve()
    if not destination.is_relative_to(root.resolve()):
        raise ValueError('Build output must stay inside the project.')
    work = root / 'output/cli'
    work.mkdir(parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(prefix='sea-', dir=work))
    try:
        bundle = temporary / 'main.cjs'
        esbuild = root / 'node_modules/esbuild/bin/esbuild'
        # 安装后的 Linux 入口可能已被 esbuild 替换为 ELF，Windows 通常保留 JS 启动器。
        header = esbuild.read_bytes()[:4]
        command, prefix = (str(esbuild), []) if header.startswith((b'\x7fELF', b'MZ')) else (node, [str(esbuild)])
        run(command, [*prefix, str(root / 'src/cli/index.ts'), f'--outfile={bundle}',
                   '--bundle', '--platform=node', '--format=cjs', '--target=node22', '--minify',
                   '--external:bufferutil', '--external:utf-8-validate',
                   '--define:import.meta.url="file:///endlesst-cli.cjs"', '--define:process.env.WS_NO_BUFFER_UTIL="1"',
                   '--define:process.env.WS_NO_UTF_8_VALIDATE="1"', f'--alias:node-datachannel={root / "src/cli/sea-native.ts"}'], root=root)
        native_package = root / 'node_modules' / package
        native = Path(native_binding) if native_binding else native_package / read_json(native_package / 'package.json')['main']
        metadata = temporary / 'metadata.json'
        write_json(metadata, {'version': version, 'platform': platform, 'arch': arch, 'nodeVersion': node_version})
        assets = {'metadata': str(metadata), 'node_datachannel.node': str(native)}
        for name in ['media.html', 'media-viewer.js', 'media-client.js', 'device-rpc.js', 'i18n.js', 'locales.js']:
            assets['media/' + name] = str(root / 'src/terminal/web' / name)
        for name in ['SKILL.md', 'agents/openai.yaml', 'references/commands.md']:
            assets['skill/' + name] = str(root / 'skills/endlesst-cli' / name)
        blob = temporary / 'sea.blob'
        config = temporary / 'sea.json'
        write_json(config, {'main': str(bundle), 'output': str(blob), 'assets': assets,
                            'disableExperimentalSEAWarning': True, 'useSnapshot': False, 'useCodeCache': False})
        run(node, ['--experimental-sea-config', str(config)], root=root)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(node_runtime or node, destination)
        destination.chmod(0o755)
        if platform == 'win32':
            strip_certificate(destination)
        run(node, [str(root / 'node_modules/postject/dist/cli.js'), str(destination), 'NODE_SEA_BLOB', str(blob),
                   '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], root=root)
        return {'file': str(destination), 'version': version, 'platform': platform, 'arch': arch, **digest(destination)}
    except Exception:
        remove(destination, root=root)
        raise
    finally:
        remove(temporary, root=root)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('--output', dest='destination')
    parser.add_argument('--version')
    parser.add_argument('--platform', choices=TARGETS, default=PLATFORM)
    parser.add_argument('--node-binary', dest='node_runtime')
    parser.add_argument('--native-binding')
    args = parser.parse_args()
    print(json.dumps(build_executable(**vars(args))))
