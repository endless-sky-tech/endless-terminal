#!/usr/bin/env bash
# 在两个没有默认路由的网络命名空间运行 CLI 与离线 Terminal，不改动宿主机接口。
set -euo pipefail
cd "$(dirname "$0")/.."
unshare --user --map-root-user --net bash -eu -o pipefail <<'ISOLATED'
ip link set lo up
unshare -n sleep 600 & peer=$!
trap 'kill "$peer" 2>/dev/null || true' EXIT
ip link add terminal0 type veth peer name agent0
ip link set agent0 netns "$peer"
ip addr add 192.168.93.1/30 dev terminal0
ip link set terminal0 up
nsenter -t "$peer" -n ip link set lo up
nsenter -t "$peer" -n ip addr add 192.168.93.2/30 dev agent0
nsenter -t "$peer" -n ip link set agent0 up
ip route
nsenter -t "$peer" -n ip route
export ENDLESST_TEST_LAN_PID="$peer"
node_modules/.bin/vitest run --config test/regression/vitest.config.ts kvm
ip -s link show terminal0
ISOLATED
