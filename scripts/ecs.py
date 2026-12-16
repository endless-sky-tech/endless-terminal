"""通过阿里云云助手运行远程 Python；不创建 SSH 临时规则或改动安全组。"""
import base64
import json
from pathlib import Path
import subprocess
import time
import uuid


def aliyun(action, **parameters):
    args = ['aliyun', 'ecs', action]
    for key, value in parameters.items():
        args += ['--' + key, json.dumps(value) if isinstance(value, (dict, list)) else str(value)]
    return json.loads(subprocess.check_output(args, encoding='utf-8', timeout=90))


class Ecs:
    def __init__(self, instance, region, output):
        self.instance, self.region = instance, region
        self.output = Path(output)
        self.output.mkdir(parents=True, exist_ok=True)

    def run_python(self, code, name, timeout=180):
        marker = 'ENDLESST_' + uuid.uuid4().hex
        script = "set -eu\numask 077\npython3 - <<'" + marker + "'\n" + code + '\n' + marker + '\n'
        if len(script.encode()) > 24000:
            raise ValueError('Cloud Assistant script is too large.')
        result = aliyun('RunCommand', **{'RegionId': self.region, 'InstanceId.1': self.instance, 'Type': 'RunShellScript',
            'ContentEncoding': 'Base64', 'CommandContent': base64.b64encode(script.encode()).decode(), 'Timeout': timeout,
            'Name': 'endlesst-cloud-' + name, 'KeepCommand': 'false'})
        (self.output / (name + '-invocation.json')).write_text(json.dumps(result, indent=2), encoding='utf-8')
        deadline = time.monotonic() + timeout + 60
        while time.monotonic() < deadline:
            status = aliyun('DescribeInvocationResults', RegionId=self.region, InvokeId=result['InvokeId'])
            entries = status.get('Invocation', {}).get('InvocationResults', {}).get('InvocationResult', [])
            if entries and entries[0].get('InvocationStatus') not in ['Pending', 'Running', 'Scheduled']:
                entry = entries[0]
                output = base64.b64decode(entry.get('Output', '')).decode(errors='replace')
                (self.output / (name + '.log')).write_text(output, encoding='utf-8')
                if entry.get('InvocationStatus') != 'Success' or entry.get('ExitCode') != 0:
                    raise RuntimeError(f'Cloud command failed: {name}; see {self.output / (name + ".log")}')
                print(output, flush=True)
                return output
            time.sleep(2)
        raise TimeoutError(f'Cloud command timed out: {name}')

    def upload(self, file, destination):
        file = Path(file)
        with file.open('rb') as source:
            offset = 0
            for data in iter(lambda: source.read(11000), b''):
                chunk = base64.b64encode(data).decode()
                code = 'from pathlib import Path\nimport base64\np=Path(' + repr(str(destination)) + ')\np.parent.mkdir(parents=True,exist_ok=True)\n'
                code += 'with p.open(' + repr('wb' if offset == 0 else 'ab') + ') as output:output.write(base64.b64decode(' + repr(chunk) + '))\n'
                self.run_python(code, 'upload-' + str(offset), timeout=60)
                offset += len(data)
