import type { Server } from 'node:http';
import { isIP } from 'node:net';
import type express from 'express';
import { SignalResponse } from '@livekit/protocol';
import WebSocket, { WebSocketServer, type RawData } from 'ws';

// Rewrite only the address field of server ICE candidates, not arbitrary SDP text.
export function localCandidate(candidate: string, publicIp: string, localIp: string): string {
  const parts = candidate.split(/\s+/);
  if (!/^candidate:/.test(parts[0] ?? '') || parts.length < 8 || parts[4] !== publicIp) return candidate;
  // ICE/TCP is intentionally not published at home; only the working UDP mux is mapped.
  if (parts[2].toLowerCase() !== 'udp') return candidate;
  parts[4] = localIp;
  return parts.join(' ');
}

export function localSignalResponse(bytes: Uint8Array, publicIp: string, localIp: string): Uint8Array {
  const response = SignalResponse.fromBinary(bytes);
  if (response.message.case === 'trickle' && response.message.value.candidateInit) {
    const init = JSON.parse(response.message.value.candidateInit) as { candidate?: string };
    if (typeof init.candidate === 'string') {
      init.candidate = localCandidate(init.candidate, publicIp, localIp);
      response.message.value.candidateInit = JSON.stringify(init);
    }
  } else if (response.message.case === 'offer' || response.message.case === 'answer') {
    response.message.value.sdp = response.message.value.sdp.replace(/^a=(candidate:[^\r\n]+)$/gm,
      (_line, candidate: string) => `a=${localCandidate(candidate, publicIp, localIp)}`);
  }
  return response.toBinary();
}

export function installLocalSignaling(app: express.Express, server: Server, configuration: {
  hostname: string; publicIp: string; localIp: string; upstream: string;
}) {
  const { hostname, publicIp, localIp, upstream } = configuration;
  if (isIP(publicIp) !== 4 || isIP(localIp) !== 4) throw new Error('Local signaling requires explicit IPv4 addresses.');
  const base = new URL(upstream);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error('Invalid internal LiveKit URL.');
  const isLocal = (host: string | undefined) => host?.split(':')[0].toLowerCase() === hostname;
  // Validation is the only non-WebSocket client endpoint needed on the local host.
  app.get(['/rtc/validate', '/rtc/v1/validate'], async (request, response) => {
    if (!isLocal(request.headers.host)) { response.sendStatus(404); return; }
    try {
      const result = await fetch(new URL(request.originalUrl, base), { signal: AbortSignal.timeout(10_000) });
      response.status(result.status).type(result.headers.get('content-type') ?? 'text/plain').send(await result.text());
    } catch { response.sendStatus(502); }
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    const path = request.url?.split('?')[0];
    if (!isLocal(request.headers.host) || !['/rtc', '/rtc/v1'].includes(path ?? '')) {
      socket.destroy(); return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      const target = new URL(request.url!, base);
      target.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
      const backend = new WebSocket(target, { handshakeTimeout: 10_000, maxPayload: 2 * 1024 * 1024 });
      const pending: { data: RawData; binary: boolean }[] = [];
      let pendingBytes = 0;
      const finish = () => {
        if (client.readyState === WebSocket.OPEN) client.close(1011, 'Signaling connection closed');
        if (backend.readyState === WebSocket.OPEN) backend.close();
        else if (backend.readyState === WebSocket.CONNECTING) backend.terminate();
      };
      client.on('message', (data, binary) => {
        if (backend.readyState === WebSocket.OPEN) {
          if (backend.bufferedAmount > 4 * 1024 * 1024) { finish(); return; }
          backend.send(data, { binary });
        } else if (backend.readyState === WebSocket.CONNECTING) {
          pendingBytes += Array.isArray(data) ? data.reduce((sum, part) => sum + part.byteLength, 0) : data.byteLength;
          if (pendingBytes > 2 * 1024 * 1024 || pending.length >= 128) { finish(); return; }
          pending.push({ data, binary });
        }
      });
      backend.on('open', () => {
        for (const message of pending) backend.send(message.data, { binary: message.binary });
        pending.length = 0;
      });
      backend.on('message', (data, binary) => {
        if (client.readyState !== WebSocket.OPEN) return;
        if (!binary || client.bufferedAmount > 4 * 1024 * 1024) { finish(); return; }
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        try { client.send(localSignalResponse(bytes, publicIp, localIp), { binary: true }); }
        catch { console.warn('Local signaling: invalid server response'); finish(); }
      });
      backend.on('close', finish);
      backend.on('error', () => { console.warn('Local signaling: upstream connection failed'); finish(); });
      client.on('close', () => { if (backend.readyState !== WebSocket.CLOSED) backend.terminate(); });
      client.on('error', finish);
    });
  });
}
