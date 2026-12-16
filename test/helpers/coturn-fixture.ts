import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';

/** 本机真实 coturn；只启动和回收本 fixture 的进程、数据库及目录。 */
export async function startCoturnFixture() {
  const binary = process.env.ENDLESST_TEST_TURNSERVER;
  if (!binary) throw new Error('ENDLESST_TEST_TURNSERVER is required');
  const directory = mkdtempSync('test/.tmp-coturn-');
  const userdb = join(directory, 'turndb');
  const db = new DatabaseSync(userdb);
  db.exec('CREATE TABLE turnusers_lt(realm TEXT,name TEXT,hmackey TEXT,PRIMARY KEY(realm,name))'); db.close();
  const socket = createSocket('udp4');
  await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise<void>(resolve => socket.close(resolve));
  const child = spawn(binary, ['-n', '--listening-ip', '127.0.0.1', '--relay-ip', '127.0.0.2', '--listening-port', String(port),
    '--no-tcp', '--no-tcp-relay', '--no-tls', '--no-dtls', '--no-cli', '--no-rfc5780', '--allow-loopback-peers', '--no-multicast-peers',
    '--lt-cred-mech', '--realm', 'control-fixture', '--userdb', userdb, '--relay-threads', '1',
    '--pidfile', join(directory, 'turn.pid'), '--log-file', join(directory, 'turn.log')], {
    stdio: 'ignore', env: { ...process.env, ...(process.env.ENDLESST_TEST_TURN_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.ENDLESST_TEST_TURN_LIBRARY_PATH } : {}) },
  });
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
  const close = async () => {
    if (child.exitCode === null) { child.kill('SIGCONT'); child.kill('SIGTERM'); }
    await exited; rmSync(directory, { recursive: true, force: true });
  };
  for (let attempt = 0; attempt < 40 && child.exitCode === null; attempt++) {
    const probe = createSocket('udp4'), request = Buffer.alloc(20);
    request.writeUInt16BE(1); request.writeUInt32BE(0x2112a442, 4); randomBytes(12).copy(request, 8);
    const ready = await new Promise<boolean>(resolve => {
      const finish = (ok: boolean) => { clearTimeout(timer); probe.close(); resolve(ok); };
      const timer = setTimeout(() => finish(false), 200);
      probe.once('message', response => finish(response.length >= 20 && response.readUInt16BE(0) === 0x101 && response.subarray(8, 20).equals(request.subarray(8, 20))));
      probe.once('error', () => finish(false)); probe.send(request, port, '127.0.0.1');
    });
    if (ready) return { directory, child, close, config: { url: `turn:127.0.0.1:${port}?transport=udp`, realm: 'control-fixture', userdb }, stunPort: port };
  }
  await close(); throw new Error('Local coturn did not respond to STUN');
}
