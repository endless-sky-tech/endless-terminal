"""清理仓库中的指定构建目录，不删除项目外文件。"""
import argparse
from common import ROOT, remove

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('target', choices=['all', 'cloud'])
    args = parser.parse_args()
    for name in ['packages/cloud/dist'] if args.target == 'cloud' else ['dist', 'packages/terminal/dist', 'packages/cloud/dist']:
        remove(ROOT / name)
