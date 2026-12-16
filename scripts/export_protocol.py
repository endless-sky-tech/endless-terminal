"""调用 Zod 运行时读取契约，由 Python 生成或核对 JSON 离线契约。"""
import argparse
import json
from common import ROOT, node_binary, run


def export_protocol(check=False):
    contract = json.loads(run(node_binary(), ['--import', 'tsx', 'scripts/node/read-protocol.ts'], capture=True)['stdout'])
    text = json.dumps(contract, ensure_ascii=False, indent=2) + '\n'
    file = ROOT / 'protocol/device.json'
    if check:
        if file.read_text(encoding='utf-8') != text:
            raise ValueError('Generated contract is stale: protocol/device.json')
    else:
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding='utf-8', newline='\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=None)
    parser.add_argument('--check', action='store_true')
    export_protocol(parser.parse_args().check)
