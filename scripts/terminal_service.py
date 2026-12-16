"""为当前用户配置独立 Linux Terminal Server，默认仅在回环运行。"""
import argparse
import ipaddress
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")).resolve()
UNIT = CONFIG / "systemd/user/endless-terminal.service"
DATA = CONFIG / "endlesst-terminal-source"


def quote(value):
    text = str(value)
    if any(ord(ch) < 32 for ch in text):
        raise ValueError("服务路径包含控制字符")
    return '"' + text.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%').replace('$', '$$') + '"'


def unit(args):
    node = shutil.which("node")
    entry = ROOT / "packages/terminal/dist/terminal/index.js"
    if not node or not entry.is_file():
        raise SystemExit("请先安装 Node 并运行 npm run build")
    address = ipaddress.IPv4Address(args.ip)
    if not any(address in ipaddress.IPv4Network(net) for net in
               ("127.0.0.0/8", "10.0.0.0/8", "192.168.0.0/16", "172.16.0.0/12", "100.64.0.0/10")):
        raise SystemExit("请指定回环或私网 IPv4 地址")
    if not 1 <= args.port <= 65535:
        raise SystemExit("端口无效")
    cert, key = DATA / "direct.pem", DATA / "direct.key"
    cmd = [node, entry, "--direct", f"https://{address}:{args.port}" if args.port != 443 else f"https://{address}",
           "--cert", cert, "--key", key]
    if not args.cloud:
        cmd.append("--offline")
    if args.monitor:
        cmd.extend(["--monitor", args.monitor])
    if args.action == "install":
        DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not cert.exists() and not key.exists():
            with tempfile.TemporaryDirectory(dir=DATA) as tmp:
                subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
                                "-nodes", "-days", "365", "-subj", "/CN=Terminal", "-addext", f"subjectAltName=IP:{address}",
                                "-out", str(Path(tmp) / "cert"), "-keyout", str(Path(tmp) / "key")], check=True)
                # 不覆盖已有密钥，证书变更后须重新发邀请。
                os.link(Path(tmp) / "key", key)
                os.link(Path(tmp) / "cert", cert)
        if not cert.is_file() or not key.is_file():
            raise SystemExit("直连证书或私钥缺失，请先核对服务配置")
        subprocess.run(["openssl", "x509", "-in", cert, "-noout", "-checkend", "0"], check=True)
        if "does match" not in subprocess.check_output(["openssl", "x509", "-in", cert, "-noout", "-checkip", str(address)], text=True):
            raise SystemExit("现有证书与直连地址不匹配，请先核对配置")
    return f"""[Unit]
Description=Endless Terminal Server
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
UMask=0077
WorkingDirectory={str(DATA).replace('%', '%%')}
Environment={quote('ENDLESS_TERMINAL_CONFIG_DIR=' + str(DATA))}
ExecStart={' '.join(map(quote, cmd))}
Restart=on-failure
RestartSec=10
TimeoutStopSec=30
NoNewPrivileges=true

[Install]
WantedBy=default.target
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["preview", "install", "start", "stop", "restart", "status", "logs", "disable"])
    parser.add_argument("--ip", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9443)
    parser.add_argument("--monitor", help="冷启动后打开此档案的串口，要求唯一序列号")
    parser.add_argument("--cloud", action="store_true", help="沿用 Terminal 已保存的 Cloud 配置")
    args = parser.parse_args()
    if args.action == "preview":
        print(unit(args), end="")
        return
    if args.action == "logs":
        raise SystemExit(subprocess.call(["journalctl", "--user", "-u", UNIT.name, "-n", "60", "--no-pager"]))
    ctl = ["systemctl", "--user"]
    if args.action == "install":
        content = unit(args)
        UNIT.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", dir=UNIT.parent, delete=False) as tmp:
            tmp.write(content)
        os.replace(tmp.name, UNIT)
        subprocess.run(ctl + ["daemon-reload"], check=True)
        subprocess.run(ctl + ["enable", UNIT.name], check=True)
        args.action = "restart"
    raise SystemExit(subprocess.call(ctl + [args.action, UNIT.name]))


if __name__ == "__main__":
    os.umask(0o077)
    main()
