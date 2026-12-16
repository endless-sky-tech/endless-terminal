"""云助手执行的远程 Python 载荷；只处理已确认的 Cloud 服务目录。"""
import base64
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import sqlite3
import subprocess
import tarfile
import time
import urllib.request

state = json.loads(base64.b64decode('__DEPLOYMENT_STATE__'))
root = Path(state['root']).resolve()
service = state['service']
node = state['node']
current = (root / 'current').resolve()
assert current.is_relative_to(root / '.releases')
assert json.loads((current / 'package.json').read_text())['name'] == 'endlesst-cloud'
unit = Path('/etc/systemd/system') / service
assert unit.exists() and str(root / 'current') in unit.read_text()
env = dict(os.environ)
for path in [unit, *sorted(Path(str(unit) + '.d').glob('*.conf'))]:
    for line in path.read_text().splitlines():
        if line.startswith('Environment='):
            for pair in shlex.split(line.split('=', 1)[1]):
                key, value = pair.split('=', 1)
                env[key] = value
        elif line.startswith('EnvironmentFile='):
            file = Path(line.split('=', 1)[1].lstrip('-'))
            if file.exists():
                for entry in file.read_text().splitlines():
                    if entry.strip() and not entry.startswith('#') and '=' in entry:
                        key, value = entry.split('=', 1)
                        values = shlex.split(value)
                        env[key] = values[0] if values else ''

backup = root / '.backups' / ('deploy-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()))
backup.mkdir(mode=0o700, parents=True)
shutil.copytree(root / 'config', backup / 'config', ignore=shutil.ignore_patterns('cloud.db', 'cloud.db-wal', 'cloud.db-shm'))
source = sqlite3.connect(f'file:{root}/config/cloud.db?mode=ro', uri=True)
target = sqlite3.connect(backup / 'cloud.db')
source.backup(target)
target.close()
source.close()
shutil.copy2(unit, backup / service)
if (root / 'deployment.json').exists():
    shutil.copy2(root / 'deployment.json', backup / 'previous-deployment.json')
original_config = (backup / 'config/config.json').read_bytes()
release_config = upgrade_cloud_config(json.loads(original_config))

if state['rollback']:
    previous = root / 'previous'
    release = previous.resolve() if previous.is_symlink() else Path(json.loads((root / 'deployment.json').read_text())['previousRelease'])
    assert release.is_relative_to(root / '.releases') and release.is_dir()
    state['release'] = str(release)
    state['version'] = json.loads((release / 'package.json').read_text())['version']
    # 回退旧程序时采用该次升级前的配置，避免把新配置交给旧的严格校验器。
    previous_deployment = json.loads((backup / 'previous-deployment.json').read_text())
    assert previous_deployment['previousRelease'] == str(release)
    prior_backup = Path(previous_deployment['backup']).resolve()
    assert prior_backup.is_relative_to(root / '.backups')
    release_config = json.loads((prior_backup / 'config/config.json').read_text())
else:
    archive = Path(state['archive'])
    assert archive.is_relative_to(root / '.incoming') and hashlib.sha256(archive.read_bytes()).hexdigest() == state['sha256']
    release = Path(state['release'])
    assert release.is_relative_to(root / '.releases')
    release.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tarfile.open(archive) as package:
        package.extractall(release, filter='data')
    metadata = json.loads((release / 'package.json').read_text())
    assert metadata['name'] == 'endlesst-cloud' and metadata['version'] == state['version']
    if not (release / 'node_modules').exists():
        if metadata['dependencies'] == json.loads((current / 'package.json').read_text())['dependencies']:
            shutil.copytree(current / 'node_modules', release / 'node_modules', symlinks=True)
        else:
            npm = Path(node).parent.parent / 'lib/node_modules/npm/bin/npm-cli.js'
            subprocess.run([node, str(npm), 'install', '--omit=dev', '--no-audit', '--no-fund'], cwd=release, check=True, timeout=300)

# 使用复制的配置与数据库在回环临时端口启动真实入口，日志只写到受保护备份目录。
preflight = backup / 'preflight'
shutil.copytree(backup / 'config', preflight)
shutil.copy2(backup / 'cloud.db', preflight / 'cloud.db')
config = json.loads(json.dumps(release_config))
config.pop('turn', None)
(preflight / 'config.json').write_text(json.dumps(config, indent=2))
with socket.socket() as listener:
    listener.bind(('127.0.0.1', 0))
    port = listener.getsockname()[1]
preflight_env = {**env, 'ENDLESS_CLOUD_PORT': str(port)}
with (backup / 'preflight.log').open('wb') as log:
    child = subprocess.Popen([node, str(release / 'dist/cloud/index.js'), '--port', str(port), '--host', '127.0.0.1', '--config-dir', str(preflight)], env=preflight_env, stdout=log, stderr=log)
    try:
        for attempt in range(40):
            if child.poll() is not None:
                raise RuntimeError('Cloud preflight stopped; inspect protected preflight.log.')
            try:
                info = json.load(urllib.request.urlopen(f'http://127.0.0.1:{port}/api/cloud/info', timeout=2))
                assert info['version'] == state['version'] and info['protocol'] == state['protocol']
                break
            except Exception:
                if attempt == 39:
                    raise
                time.sleep(0.25)
    finally:
        child.terminate()
        child.wait(timeout=20)

assert (root / 'config/config.json').read_bytes() == original_config, 'Cloud configuration changed during preflight.'
subprocess.run(['systemctl', 'stop', service], check=True)
try:
    source = sqlite3.connect(f'file:{root}/config/cloud.db?mode=ro', uri=True)
    target = sqlite3.connect(backup / 'cloud-final.db')
    source.backup(target)
    target.close()
    identities = ['credentials', 'device_owners', 'bans', 'account_clients', 'kv']
    def hashes(connection):
        return {name: hashlib.sha256(repr(connection.execute('select * from ' + name + ' order by rowid').fetchall()).encode()).hexdigest() for name in identities}
    before = hashes(source)
    source.close()
    next_config = root / 'config/config-deploy-next.json'
    assert not next_config.exists()
    shutil.copy2(backup / 'config/config.json', next_config)
    next_config.write_text(json.dumps(release_config, indent=2) + '\n')
    next_config.replace(root / 'config/config.json')
    next_link = root / 'current-next'
    assert not next_link.exists() and not next_link.is_symlink()
    next_link.symlink_to(release, target_is_directory=True)
    next_link.replace(root / 'current')
    subprocess.run(['systemctl', 'start', service], check=True)
    for attempt in range(40):
        try:
            info = json.load(urllib.request.urlopen('http://127.0.0.1:38767/api/cloud/info', timeout=2))
            assert info['version'] == state['version'] and info['protocol'] == state['protocol']
            break
        except Exception:
            if attempt == 39:
                raise
            time.sleep(0.25)
    db = sqlite3.connect(f'file:{root}/config/cloud.db?mode=ro', uri=True)
    assert db.execute('pragma integrity_check').fetchone()[0] == 'ok'
    assert before == hashes(db)
    db.close()
    subprocess.run(['nginx', '-t'], check=True)
    previous = root / 'previous-next'
    previous.symlink_to(current, target_is_directory=True)
    previous.replace(root / 'previous')
    state.update(previousRelease=str(current), backup=str(backup), identitiesPreserved=True, configurationMigrated=release_config != json.loads(original_config))
    (root / 'deployment.json').write_text(json.dumps(state, indent=2))
    print('Deployment verified: ' + json.dumps(state))
except Exception:
    subprocess.run(['systemctl', 'stop', service], check=False)
    rollback = root / 'current-rollback'
    rollback.symlink_to(current, target_is_directory=True)
    rollback.replace(root / 'current')
    # 新版本如果执行了数据库迁移，回滚恢复本次停机快照。
    for name in ['cloud.db-wal', 'cloud.db-shm']:
        (root / 'config' / name).unlink(missing_ok=True)
    shutil.copy2(backup / 'cloud-final.db', root / 'config/cloud.db')
    shutil.copy2(backup / 'config/config.json', root / 'config/config.json')
    subprocess.run(['systemctl', 'start', service], check=True)
    raise
