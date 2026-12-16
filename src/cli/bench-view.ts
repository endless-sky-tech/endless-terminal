import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { collectRun, type BenchRun } from './bench.js';
import type { DeviceClient } from './client.js';

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function panel(run: BenchRun, title: string) {
  const image = run.frame ? '<img alt="Captured frame" src="data:' + run.frame.mime + ';base64,' + run.frame.data + '">' : '<p>No frame</p>';
  return '<article><h2>' + title + ' · ' + escape(run.firmware) + '</h2><time>' + escape(run.at) + '</time>' + image +
    '<h3>Serial RX</h3>' + (run.serial?.gap ? '<strong>Gap · ' + escape(run.serial.gap) + '</strong>' : '') +
    '<pre>' + escape(run.serial?.data || 'No serial data') + '</pre></article>';
}

/** 浏览器只取得固定工位的只读快照。禁止转发任意 RPC、路径和凭据。 */
export async function startBenchView(client: DeviceClient, targetId: string, baseline?: BenchRun) {
  const path = '/' + randomBytes(24).toString('hex') + '/';
  let host = '', busy = false;
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (request.headers.host !== host || request.url !== path || request.method !== 'GET' ||
        request.headers['sec-fetch-site'] === 'cross-site') { response.writeHead(404).end(); return; }
    if (busy) { response.writeHead(429).end(); return; }
    busy = true;
    try {
      const current = await collectRun(client, targetId, baseline);
      const { resources } = await client.call<{ resources: {kind: string; owner?: string}[] }>('bench.control', { action: 'status', targetId });
      const control = resources.map(item => escape(item.kind + ' · ' + (item.owner?.slice(0, 8) || 'idle'))).join(' / ');
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Endless Terminal · Bench</title>
<style>
body{background:#10161c;color:#e5edf3;margin:4vw;font:16px system-ui}header{display:flex;align-items:center;gap:1rem;flex-wrap:wrap}
a{margin-left:auto;border:1px solid;padding:9px 16px;border-radius:8px;text-decoration:none}a,time,small{color:#60e0be}
h1,h2{overflow-wrap:anywhere}h2{font-size:18px}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,430px),1fr));gap:20px}
article{border:1px solid #324047;background:#19242c;padding:20px;border-radius:12px;min-width:0}
img{display:block;margin:18px auto;max-width:100%;max-height:45vh}strong{color:#ffbf6b}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:42vh;overflow:auto}
</style><header><small>ENDLESS TERMINAL / READ ONLY</small><a href="./">Refresh snapshot</a></header>
<h1>${escape(current.board)}</h1><p>${control}</p><main>${baseline ? panel(baseline, 'Baseline') : ''}${panel(current, 'Current')}</main></html>`);
    } catch { response.writeHead(503).end('Snapshot unavailable. Check the grant, board binding and connection.'); }
    finally { busy = false; }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject); server.listen(0, '127.0.0.1', resolve);
  });
  host = '127.0.0.1:' + (server.address() as { port: number }).port;
  return { url: 'http://' + host + path, close() { server.close(); server.closeAllConnections(); } };
}
