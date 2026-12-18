"""在 Linux 临时副本中运行 Orca 日检，保留每轮的模拟截图和指标。"""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def snapshot(root, work):
    # 包含开发中的新增用例，排除被忽略的运行时配置和旧产物。
    files = subprocess.check_output([
        'git', 'ls-files', '-co', '--exclude-standard', '-z', '--',
        '.github', 'AGENTS.md', 'LICENSE', 'README*', 'SECURITY.md', 'build', 'docs',
        'package*.json', 'packages', 'protocol', 'scripts', 'skills', 'src', 'test',
        'tsconfig*.json', 'vitest.config.ts',
    ], cwd=root)
    for name in os.fsdecode(files).split('\0'):
        if not name:
            continue
        source = root / name
        if source.is_symlink():
            raise ValueError(f'日检不跟随源码链接 {name}')
        if source.is_file():
            (work / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, work / name)
    for modules in [root / 'node_modules', *root.glob('packages/*/node_modules')]:
        shutil.copytree(modules, work / modules.relative_to(root), symlinks=True)


def verify(report, seconds):
    for name in ('observe.png', 'comparison.png', 'performance.json', 'soak-progress.json', 'soak.json'):
        if not (report / name).is_file() or not (report / name).stat().st_size:
            raise ValueError(f'缺少本轮产物 {name}')
    for name, metrics in [('performance.json', ('coldStatusMs', 'warmHealthMs', 'reconnectMs', 'captureMs')),
                          ('soak.json', ('reconnectMs', 'captureMs', 'peakRssGrowthMiB'))]:
        data = json.loads((report / name).read_text(encoding='utf-8'))
        if data['exceeded'] != []:
            raise ValueError(f'{name} 超过预算 {data["exceeded"]}')
        for metric in metrics:
            value = data['results'][metric]
            if not 0 <= value['max' if metric == 'peakRssGrowthMiB' else 'p95'] <= value['limit']:
                raise ValueError(f'{name} 指标异常 {metric}')
        if name == 'soak.json' and (data['elapsedMs'] < seconds * 1000 or data['rounds'] < seconds * 5
                                    or data['reconnects'] < 1 or data['bytes'] != data['rounds'] * 1024):
            raise ValueError('持续测试时长、轮数、重连或字节数不符合要求')


def daily(seconds):
    base = ROOT / 'output/regression/orca'
    base.mkdir(parents=True, exist_ok=True)
    report = Path(tempfile.mkdtemp(prefix=datetime.now().strftime('%Y%m%d-%H%M%S-'), dir=base))
    print(f'report={report}', flush=True)
    with tempfile.TemporaryDirectory(prefix='endlesst-daily-') as directory:
        tmp = Path(directory)
        work = tmp / 'work'
        (tmp / 'home').mkdir()
        (tmp / 'temp').mkdir()
        snapshot(ROOT, work)
        (work / 'output').mkdir()
        (work / 'output/regression').symlink_to(report, target_is_directory=True)
        env = dict(PATH=os.environ['PATH'], HOME=str(tmp / 'home'), TMPDIR=str(tmp / 'temp'),
                   LANG='C.UTF-8', CI='true', npm_config_offline='true', ENDLESST_NO_UPDATE_CHECK='1',
                   PLAYWRIGHT_BROWSERS_PATH=os.getenv('PLAYWRIGHT_BROWSERS_PATH') or str(Path.home() / '.cache/ms-playwright'))
        if Path('/opt/google/chrome/chrome').is_file() and not os.getenv('PLAYWRIGHT_BROWSERS_PATH'):
            env['ENDLESST_TEST_CHROME_FALLBACK'] = '1'
        # 库路径只由 coturn 测试夹具传给回环服务进程。
        turn = ROOT / 'output/regression/tools/coturn'
        if (turn / 'turnserver').is_file():
            env.update(ENDLESST_TEST_TURNSERVER=str(turn / 'turnserver'), ENDLESST_TEST_TURN_LIBRARY_PATH=str(turn))
        elif binary := shutil.which('turnserver'):
            env['ENDLESST_TEST_TURNSERVER'] = binary
        else:
            print('未找到 turnserver，真实 coturn 用例将跳过', flush=True)
        steps = [
            ('5m', ['npm', 'run', 'build']),
            ('2m', ['npm', 'run', 'protocol:check']),
            ('2m', ['python', '-m', 'unittest', 'discover', '-s', 'test/scripts']),
            ('12m', ['npm', 'test', '--', '--silent']),
            ('3m', ['npm', 'run', 'test:self-hosted']),
            ('4m', ['npm', 'run', 'test:regression']),
            (str(seconds + 180), ['npm', 'run', 'test:soak']),
        ]
        statuses = {}
        for limit, command in steps:
            if command[-1] == 'test:soak':
                env['ENDLESST_SOAK_SECONDS'] = str(seconds)
            result = subprocess.run(['timeout', '-k', '15s', limit, *command], env=env, cwd=work)
            name = ' '.join(command)
            print(f'[{result.returncode}] {name}', flush=True)
            statuses[name] = result.returncode
            (report / 'steps.json').write_text(json.dumps(statuses, indent=2) + '\n', encoding='utf-8')
            if result.returncode and command[-1] == 'build':
                raise SystemExit('构建失败，后续测试未执行')
        failed = [name for name, status in statuses.items() if status]
        if failed:
            raise SystemExit('日检失败 ' + ', '.join(failed))
        verify(report, seconds)
        print('日检通过')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--soak-seconds', type=int, default=1800)
    args = parser.parse_args()
    if not 5 <= args.soak_seconds <= 86400:
        parser.error('持续测试秒数需在 5 到 86400 之间')
    daily(args.soak_seconds)
