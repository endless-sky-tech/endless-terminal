# Endless Terminal

**English** · [简体中文](README.zh-CN.md)

**Debug real hardware with Codex, locally or remotely.** When a board stops booting before SSH starts, Codex can still read its serial console and inspect frames from a video capture card. With access to the firmware source, Codex can trace a boot error to a recent change and compare results on the same board before and after a fix.

[Website](https://www.endless-sky-tech.com/) · [Terminal account](https://terminal.endless-sky-tech.com/account/) · [Quick start](#quick-start) · [Build from source](#build-from-source) · [Self-host Cloud](docs/运维/self-hosting.md) · [CLI reference](skills/endlesst-cli/references/commands.md) · [MIT](LICENSE)

## Debug a board with Codex

Run Terminal on the computer connected to the board. Install `endlesst-cli` on the computer running Codex and ask Codex to read the [endlesst-cli skill](skills/endlesst-cli/SKILL.md). Follow the [quick start](#quick-start) to pair the CLI. Enable only the capabilities you need.

| Setup | Hardware and software | What Codex can do |
| --- | --- | --- |
| Local | Connect the board’s serial port and video capture card to the computer running Terminal, the CLI, and Codex. | Compare errors in the boot log with driver and configuration changes in your working tree. |
| Remote | Leave the board connected to the lab computer. A colleague selects **Let Agent connect** in Terminal to authorize your development computer. | Use the same CLI to collect logs and frames, then repeat the checks without asking someone in the lab to copy logs or send screenshots. |

Suppose the display goes blank after a firmware update. The serial log tells you how far the board booted. A captured frame shows what reached the display. Try this prompt in Codex with the firmware repository open.

> Confirm which board is paired and which serial ports are available. Read the latest boot log and capture one video frame. Find the first error related to display initialization and compare it with recent code changes. Suggest a cause I can test and the smallest fix. If the evidence is inconclusive, tell me what’s missing. Keep the investigation read-only. Do not flash firmware or reboot the board.

After you deploy the fix to the same board, ask Codex to repeat the checks. Have it report separately whether the error disappeared and whether video output returned. When the remote session is over, revoke access under **Authorized clients**.

## Components

| Component | Purpose |
| --- | --- |
| [Terminal](src/terminal/) | Electron desktop app and web service for serial, SSH, Telnet, local shell, and video sessions. |
| [endlesst-cli](src/cli/) | Command discovery, structured input, and JSON output for developers, scripts, and [coding agents](skills/endlesst-cli/SKILL.md). |
| [Terminal Cloud](src/cloud/) | Device registration, authorization, connection negotiation, and relay. You can host it yourself. |
| [Device protocol](protocol/device.json) | Device RPC over WebSocket. The [TypeScript contracts](src/common/device/) define methods, arguments, and return values. |

## Offline and shared lab access

The [source build](#build-from-source) includes an optional [Terminal Server](docs/运维/terminal-server.md) for Linux. Run it on the computer attached to the board. Use a certificate-bound invitation for a loopback, LAN or VPN connection without Cloud. The management interface stays on loopback. Preview a user service with `python scripts/terminal_service.py preview` after building.

For a scoped invitation, select **Observe board** or **Debug board**, a saved profile and a time limit. Use `bench capture` to collect serial RX and a frame, `bench compare` to check for an error string, and `bench view` to inspect both images in a local browser. Scoped writers must use `bench claim` before sending serial input or switching power. Run `node dist/cli/index.js schema bench` for options. Use version 0.2.15 on both ends. The Linux service runs from the source build.

## Quick start

Download **v0.2.15** from [AtomGit](https://atomgit.com/endless-sky-tech/endlesst-releases/releases/v0.2.15) or [GitHub](https://github.com/endless-sky-tech/endlesst-releases/releases/tag/v0.2.15), or [build from source](#build-from-source). On Windows x64, choose [Setup](https://github.com/endless-sky-tech/endlesst-releases/releases/download/v0.2.15/Endless.Terminal-Setup-0.2.15-x64.exe) for in-app updates or [Portable](https://github.com/endless-sky-tech/endlesst-releases/releases/download/v0.2.15/Endless.Terminal-Portable-0.2.15-x64.exe) for manual updates. The standalone CLI runs on Windows x64 and Linux x64 (glibc). This development release has no native ARM package.

To upgrade an existing standalone CLI to this version, run `endlesst-cli update --to 0.2.15`. If AtomGit is unavailable, you can use GitHub for this update on Linux.

```sh
ENDLESST_RELEASE_BASE=https://github.com/endless-sky-tech/endlesst-releases/releases endlesst-cli update --to 0.2.15
```

For Windows background controls and USB KVM, upgrade both the CLI and Terminal. See the [computer commands](skills/endlesst-cli/references/commands.md) and [verification limits](docs/测试/Windows与KVM局域网验证.md).

1. Start Terminal on the Windows computer connected to the board. On first launch, Terminal connects to the official Cloud by default. To disable registration or use your own Cloud, open **Settings → Advanced connection settings**.
2. Under **Settings → Permissions**, disable any capabilities you do not need. **Host commands are enabled by default.** Clients with this permission can access files, networks, and hardware available to the Terminal process.
3. Select **Let Agent connect** and choose **This assistance session** or **Long-term debugging**. Share the single-use invitation only with someone you trust. It expires after 10 minutes. Once accepted, access continues until you end the session or revoke it.
4. On the computer running the CLI, run the first command below. Paste the invitation into standard input and signal end-of-file. Run the second command to check the device ID and the connection type.

```sh
endlesst-cli device connect --invite-stdin
endlesst-cli device status --json
```

Guests can use direct peer-to-peer connections on the official Cloud. Relay requires a device linked to an account. The default pairing flow uses Cloud for discovery even on the same computer. You can use Terminal’s local serial console and shell without signing in.

### Use an official account

Terminal defaults to `wss://terminal.endless-sky-tech.com` on first launch, including when you run it from source or package it yourself. To use relay or see your account’s devices, [create an account](https://terminal.endless-sky-tech.com/account/?register=1), then sign in under **Settings → Platform → Account** in Terminal to link the device. Run these commands on your development computer and follow the browser prompt to authorize the CLI.

```sh
endlesst-cli cloud login
endlesst-cli device connect
endlesst-cli device status --json
```

## Build from source

We recommend Node.js 24, npm, and Python 3.12 or later. Make sure `python` is on your path. Installation downloads npm packages and FFmpeg. Some platforms also require native build tools.

```sh
npm ci
npm run build
npm run test:self-hosted
```

Look for `relay RPC passed`. The test starts isolated Cloud and Terminal processes on your machine, changes the initial admin password, approves a device, pairs the CLI, and sends an RPC through the relay. It cleans up the temporary configuration afterward. No external account or hardware is required.

**For local use only**, set `ENDLESS_TERMINAL_AUTO_REGISTER=0` before the first launch. For an existing installation, use **Advanced connection settings**. To connect directly to your own Cloud, follow the [self-hosting guide](docs/运维/self-hosting.md).

To launch the desktop app, run both commands below.

```sh
npx --no-install install-electron
npm run app:dev
```

To use a browser, run `npm start -- --port 3000` and open <http://127.0.0.1:3000/>. When you run from source, the desktop app and web service each store device settings separately from each other and from the standalone release.

You can replace `endlesst-cli` in the examples with `node dist/cli/index.js`. To list available operations and inspect the arguments for reading a serial port, run the following commands.

```sh
node dist/cli/index.js schema
node dist/cli/index.js schema serial read
```

## Development and testing

- Run `npm run protocol:check` to validate the protocol. After changing a contract, regenerate the schema with `npm run protocol:export`.
- After building, run `npm run test:regression` for browser, collaboration and latency checks, and `npm run test:soak` for continuous capture and reconnection. See the [regression guide](docs/测试/回归验证.md) for Chromium setup and test budgets.
- Run `npm test` for unit and integration tests. On Linux, set `ENDLESST_TEST_TURNSERVER` to the path of coturn’s `turnserver` executable to include live TURN tests.
- Use `npm run build:cli:executable` for a standalone Linux x64 (glibc) or Windows x64 CLI. Use `npm run app:pack` for an unpacked desktop app. On Windows, `npm run app:windows` builds the installer and portable application. Both use the existing desktop profile. The standalone CLI also reuses its installed profile.
- Use Windows to test application window controls and DirectShow capture. The Linux desktop app is in preview. The embedded C++ implementation, cross-compilation SDKs, and system images are outside this repository.

When reporting an issue, include your OS version, steps to reproduce, and expected behavior. Remove secrets, invitations, device identifiers, and sensitive details from screenshots. Report security concerns [privately](SECURITY.md). The [documentation index](docs/README.md) links to additional guides in Chinese.

## License

Endless Terminal’s own code is available under the [MIT License](LICENSE). Dependencies and runtimes retain their respective licenses. See [package-lock.json](package-lock.json) for exact versions. Before redistributing a build, check the license files for the versions of Electron, FFmpeg, and native modules you include.
