"""将 Web 资源与安装依赖中的浏览器库复制到对应构建目录。"""
import argparse
import shutil
from common import ROOT, remove


def copy_assets(target):
    if target == 'media':
        destination = ROOT / 'dist/cli/media'
        destination.mkdir(parents=True, exist_ok=True)
        for name in ['media.html', 'media-viewer.js', 'media-client.js', 'device-rpc.js', 'i18n.js', 'locales.js']:
            shutil.copy2(ROOT / 'src/terminal/web' / name, destination / name)
        return
    source = ROOT / f'src/{target}/web'
    destination = ROOT / f'packages/{target}/dist/{target}/web'
    remove(destination)
    shutil.copytree(source, destination)
    if target == 'cloud':
        return
    desktop = destination.parent / 'windows-desktop'
    desktop.mkdir(parents=True, exist_ok=True)
    for file in ('worker.cs', 'capture.cs'):
        shutil.copy2(ROOT / 'src/terminal/windows-desktop' / file, desktop / file)
    vendor = destination / 'vendor'
    vendor.mkdir(exist_ok=True)
    shutil.copy2(ROOT / 'build/icon.png', destination / 'app-icon.png')
    for source, name in [('@xterm/xterm/css/xterm.css', 'xterm.css'), ('@xterm/xterm/lib/xterm.js', 'xterm.js'),
                         ('@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'), ('split.js/dist/split.min.js', 'split.min.js'),
                         ('@xterm/xterm/LICENSE', 'LICENSE-xterm.txt'), ('@xterm/addon-fit/LICENSE', 'LICENSE-addon-fit.txt'),
                         ('split.js/LICENSE.txt', 'LICENSE-splitjs.txt')]:
        shutil.copy2(ROOT / 'node_modules' / source, vendor / name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('target', choices=['terminal', 'cloud', 'media'])
    copy_assets(parser.parse_args().target)
