/**
 * Several gateways behind one load balancer. A server's agent is connected to one of them; whatever needs that server
 * (an AI agent's call, a screen, browsing a backup) may arrive at any. The database says which gateway has it, and
 * the request is passed on there as it came: that gateway checks it as if it had received it first.
 *
 * Every gateway needs GATEWAY_NODE_URL, its address on the private network between them. Without it there is only one
 * and nothing here does anything.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { CoreAdapter } from './core-adapter';
import type { Hub } from './hub';
import { errInfo, type Log } from './log';

/** Set on a request that was passed on, so that it is never passed on twice. */
const VIA = 'x-pc-via';

export class Peers {
  constructor(private readonly o: { self: string | null; core: CoreAdapter; hub: Hub; log: Log }) {}

  /** This gateway has the host's connection from now on. */
  async claim(hostId: string): Promise<void> {
    if (this.o.self) await this.o.core.setHostGateway(hostId, this.o.self);
  }

  /** The connection ended. When the host is already connected to another gateway, that stays. */
  async release(hostId: string): Promise<void> {
    if (this.o.self) await this.o.core.clearHostGateway(hostId, this.o.self);
  }

  /** The other gateway that can serve this request, or null to serve it here. */
  async other(req: IncomingMessage, of: { hostId: string } | { agentId: string }): Promise<string | null> {
    if (!this.o.self || req.headers[VIA]) return null;
    if ('hostId' in of && this.o.hub.get(of.hostId)?.ready) return null;
    const holder = await this.o.core.hostGateway(of);
    return holder && holder !== this.o.self ? holder : null;
  }

  private headers(req: IncomingMessage) {
    const from = req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '';
    return { ...req.headers, 'x-forwarded-for': from, [VIA]: this.o.self ?? '' };
  }

  /** A route's onRequest hook: before the body is read, so that it can be passed on untouched. */
  async passOn(of: { hostId: string } | { agentId: string }, req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const node = await this.other(req.raw, of);
    if (!node) return;
    reply.hijack();
    this.pass(node, req.raw, reply.raw);
  }

  private pass(node: string, req: IncomingMessage, res: ServerResponse): void {
    const out = http.request(new URL(req.url ?? '/', node), { method: req.method, headers: this.headers(req) });
    out.on('response', (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    out.on('error', (e) => {
      this.o.log.warn({ ...errInfo(e), node }, 'the gateway that has this server did not answer');
      if (res.headersSent) res.destroy();
      else
        res
          .writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' })
          .end('{"error":{"code":"UNAVAILABLE"}}');
    });
    res.on('close', () => out.destroy());
    req.pipe(out);
  }

  passUpgrade(node: string, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const out = http.request(new URL(req.url ?? '/', node), { headers: this.headers(req) });
    const answer = (r: IncomingMessage) => {
      const lines = r.rawHeaders.flatMap((h, i) => (i % 2 ? [] : [`${h}: ${r.rawHeaders[i + 1]}`]));
      socket.write(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\n${lines.join('\r\n')}\r\n\r\n`);
    };
    out.on('upgrade', (r, peer, first) => {
      answer(r);
      if (first.length) socket.write(first);
      if (head.length) peer.write(head);
      peer.on('error', () => socket.destroy());
      peer.on('close', () => socket.destroy());
      socket.on('close', () => peer.destroy());
      peer.pipe(socket);
      socket.pipe(peer);
    });
    out.on('response', (r) => {
      answer(r); // refused there: the reason goes to whoever asked
      r.pipe(socket);
    });
    out.on('error', (e) => {
      this.o.log.warn({ ...errInfo(e), node }, 'the gateway that has this server did not answer');
      socket.destroy();
    });
    out.end();
  }
}
