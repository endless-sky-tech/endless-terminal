"""用云助手部署 Cloud：隔离预检、SQLite 备份、原子切换、失败回滚和公网验证。"""
import argparse
import base64
import hashlib
from datetime import datetime, timezone
import json
import re
from pathlib import Path, PurePosixPath
import tarfile
from common import ROOT, digest, read_json, run, write_json
from ecs import Ecs, aliyun
from probe_cloud import verify_cloud


def source_info():
    def git(*args):
        return run('git', ['-C', str(ROOT), *args], capture=True)['stdout']
    commit = git('rev-parse', 'HEAD')
    status = git('status', '--porcelain', '--untracked-files=all')
    changes = git('diff', 'HEAD', '--binary')
    return {'commit': commit, 'dirty': bool(status),
            'changesSha256': hashlib.sha256((status + '\n' + changes).encode()).hexdigest()}


def main():
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('--instance', required=True)
    parser.add_argument('--region', required=True)
    parser.add_argument('--root', default='/opt/endlesst-cloud')
    parser.add_argument('--service', default='endlesst-cloud.service')
    parser.add_argument('--node-runtime', required=True)
    parser.add_argument('--public-origin', required=True)
    parser.add_argument('--rollback', action='store_true')
    parser.add_argument('--verify-only', action='store_true')
    parser.add_argument('--no-build', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    from urllib.parse import urlsplit
    origin = urlsplit(args.public_origin)
    if origin.scheme != 'https' or not origin.hostname or origin.username or origin.password or origin.path not in ('', '/') or origin.query or origin.fragment:
        parser.error('Expected an HTTPS origin without credentials or path.')
    if not PurePosixPath(args.node_runtime).is_absolute():
        parser.error('Expected the absolute path to the remote Node executable.')
    destination = PurePosixPath(args.root)
    if not destination.is_absolute() or str(destination) in ['/', '/opt', '/etc', '/var', '/usr', '/root', '/home', '/tmp'] or '..' in destination.parts:
        parser.error('Cloud root must name an explicit project directory.')
    if not re.fullmatch(r'[A-Za-z0-9_.-]+\.service', args.service):
        parser.error('Invalid service name.')
    version = read_json(ROOT / 'packages/cloud/package.json')['version']
    protocol = read_json(ROOT / 'protocol/device.json')['cloudVersion']
    if args.verify_only:
        verify_cloud(args.public_origin, version, protocol)
        return
    output = ROOT / 'output/deployment' / (datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-cloud-' + version)
    output.mkdir(parents=True, exist_ok=True)
    state = {'root': args.root, 'service': args.service, 'node': args.node_runtime,
             'version': version, 'protocol': protocol, 'rollback': args.rollback}
    if not args.rollback:
        source = source_info()
        if source['dirty'] and not args.dry_run:
            parser.error('Commit Cloud source before deploying to ECS.')
        if args.no_build and not args.dry_run:
            parser.error('--no-build is only allowed for dry-run; production requires a fresh build.')
        if not args.no_build:
            run('npm', ['run', 'build:cloud'])
        if source_info() != source:
            raise RuntimeError('Source changed during Cloud build.')
        archive = output / ('cloud-' + version + '.tar.gz')
        with tarfile.open(archive, 'w:gz') as target:
            target.add(ROOT / 'packages/cloud/dist', arcname='dist')
            target.add(ROOT / 'packages/cloud/package.json', arcname='package.json')
        state.update(sha256=digest(archive)['sha256'], source=source['commit'], sourceDirty=source['dirty'], sourceChangesSha256=source['changesSha256'])
        state['archive'] = args.root + '/.incoming/cloud-' + state['sha256'][:16] + '.tar.gz'
        state['release'] = args.root + '/.releases/' + version + '-' + state['sha256'][:16]
    write_json(output / 'deployment-plan.json', state)
    if args.dry_run:
        print(json.dumps(state, indent=2))
        print('Dry run: no ECS, service or security group changes.')
        return
    instance = aliyun('DescribeInstances', RegionId=args.region, InstanceIds=[args.instance])['Instances']['Instance'][0]
    groups = instance['SecurityGroupIds']['SecurityGroupId']
    before = {group: aliyun('DescribeSecurityGroupAttribute', RegionId=args.region, SecurityGroupId=group, Direction='ingress')['Permissions'] for group in groups}
    write_json(output / 'security-before.json', before)
    ecs = Ecs(args.instance, args.region, output)
    remote = (ROOT / 'scripts/cloud_config.py').read_text(encoding='utf-8') + '\n' + (ROOT / 'scripts/ecs/cloud_deploy.py').read_text(encoding='utf-8')
    encoded = base64.b64encode(json.dumps(state).encode()).decode()
    remote = remote.replace('__DEPLOYMENT_STATE__', encoded)
    try:
        if not args.rollback:
            ecs.upload(archive, state['archive'])
        result = ecs.run_python(remote, 'deploy' if not args.rollback else 'rollback', timeout=600)
        final = next(json.loads(line.removeprefix('Deployment verified: ')) for line in result.splitlines() if line.startswith('Deployment verified: '))
        verify_cloud(args.public_origin, final['version'], final['protocol'])
        write_json(output / 'deployment-result.json', final)
    finally:
        after = {group: aliyun('DescribeSecurityGroupAttribute', RegionId=args.region, SecurityGroupId=group, Direction='ingress')['Permissions'] for group in groups}
        write_json(output / 'security-after.json', after)
        if before != after:
            raise RuntimeError('Security group rules changed during maintenance; compare saved inventories.')


if __name__ == '__main__':
    main()
