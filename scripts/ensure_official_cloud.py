"""检查公开 CLI 构建中不含共享云凭据。"""
import argparse
from common import ROOT

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('target', choices=['cli', 'terminal', 'check'])
    args = parser.parse_args()
    if args.target == 'check':
        if (ROOT / 'dist/common/cloud/official.json').exists():
            parser.exit(1, 'Public package must not contain shared Cloud credentials. Rebuild it.\n')
        print('Public package contains no shared Cloud credential.')
    else:
        print('Cloud access uses guest device authorization or member login.')
