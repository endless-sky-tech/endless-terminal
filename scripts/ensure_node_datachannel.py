"""Electron 交叉打包前检查并安装匹配目标的官方预编译 Node 原生包。"""
import argparse
import shutil
from common import ROOT, read_json, remove, run

TARGETS = {'win32': {1: 'win32-x64-msvc', 3: 'win32-arm64-msvc'}, 'linux': {1: 'linux-x64-gnu', 3: 'linux-arm64-gnu'},
           'darwin': {1: 'darwin-x64', 3: 'darwin-arm64'}}


def ensure_native(platform, arch):
    variant = TARGETS.get(platform, {}).get(arch)
    if not variant:
        raise ValueError(f'Unsupported node-datachannel target: {platform}/{arch}')
    ensure_package('node-datachannel', '@node-datachannel/' + variant, ['node_datachannel.node'])
    if platform == 'win32':
        ensure_package('@trycua/cua-driver', '@trycua/cua-driver-' + variant,
                       ['cua_driver_node_runtime.node', 'cua_driver_sdk.dll'])
        ensure_package('@ubjs/node', '@ubjs/node-' + variant, ['uniffi-runtime-napi.' + variant + '.node'])


def ensure_package(parent, package, binaries):
    modules = ROOT / 'node_modules'
    version = read_json(modules / parent / 'package.json').get('optionalDependencies', {}).get(package)
    if not version:
        raise ValueError(f'Missing optional native package: {package}')
    target = modules / package
    if ((target / 'package.json').exists() and read_json(target / 'package.json')['version'] == version
            and all((target / name).is_file() for name in binaries)):
        return
    stage = ROOT / 'output/tmp/native-stage'
    remove(stage)
    stage.mkdir(parents=True)
    try:
        run('npm', ['install', '--prefix', str(stage), '--no-save', '--force', '--ignore-scripts', '--no-audit', '--no-fund', package + '@' + version])
        source = stage / 'node_modules' / package
        if not all((source / name).is_file() for name in binaries):
            raise ValueError(f'Native binary missing after install: {package}')
        remove(target)
        shutil.copytree(source, target)
    finally:
        remove(stage)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('--platform', required=True, choices=TARGETS)
    parser.add_argument('--arch', required=True, type=int)
    args = parser.parse_args()
    ensure_native(args.platform, args.arch)
