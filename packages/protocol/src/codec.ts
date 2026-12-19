import type { z } from 'zod';
import {
  type GatewayMessage,
  gatewayMessageSchema,
  type HostMessage,
  hostMessageSchema,
  PROTOCOL_VERSION,
  type WithoutVersion,
} from './messages';

/** Largest frame a host may send (screenshots travel in action_result). */
export const MAX_HOST_FRAME_BYTES = 8 * 1024 * 1024;
/** Largest frame the gateway may send (write_file content is capped at 1 MiB of text). */
export const MAX_GATEWAY_FRAME_BYTES = 2 * 1024 * 1024;

export type DecodeResult<T> = { ok: true; msg: T } | { ok: false; error: string };

export class FrameTooLargeError extends Error {
  constructor(
    public size: number,
    public limit: number,
  ) {
    super(`frame of ${size} bytes exceeds limit of ${limit} bytes`);
    this.name = 'FrameTooLargeError';
  }
}

function byteLength(raw: string | Buffer | ArrayBuffer | Buffer[]): number {
  if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
  if (Array.isArray(raw)) return raw.reduce((n, b) => n + b.length, 0);
  return raw instanceof ArrayBuffer ? raw.byteLength : raw.length;
}

function toText(raw: string | Buffer | ArrayBuffer | Buffer[]): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return (raw instanceof ArrayBuffer ? Buffer.from(raw) : raw).toString('utf8');
}

function decodeWith<T>(
  schema: z.ZodType<T>,
  raw: string | Buffer | ArrayBuffer | Buffer[],
  limit: number,
): DecodeResult<T> {
  const size = byteLength(raw);
  if (size > limit) return { ok: false, error: `frame too large (${size} > ${limit})` };
  let json: unknown;
  try {
    json = JSON.parse(toText(raw));
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, error: 'not an object' };
  const v = (json as { v?: unknown }).v;
  if (v !== PROTOCOL_VERSION) return { ok: false, error: `unsupported protocol version ${String(v)}` };
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      error: `invalid message: ${first ? `${first.path.join('.') || '(root)'} ${first.message}` : 'unknown'}`,
    };
  }
  return { ok: true, msg: parsed.data };
}

function encodeWith(msg: object, limit: number): string {
  const text = JSON.stringify({ v: PROTOCOL_VERSION, ...msg });
  const size = Buffer.byteLength(text, 'utf8');
  if (size > limit) throw new FrameTooLargeError(size, limit);
  return text;
}

/** Gateway side: parse a frame received from a host agent. */
export function decodeHostMessage(raw: string | Buffer | ArrayBuffer | Buffer[]): DecodeResult<HostMessage> {
  return decodeWith(hostMessageSchema as z.ZodType<HostMessage>, raw, MAX_HOST_FRAME_BYTES);
}

/** Host side: parse a frame received from the gateway. */
export function decodeGatewayMessage(raw: string | Buffer | ArrayBuffer | Buffer[]): DecodeResult<GatewayMessage> {
  return decodeWith(gatewayMessageSchema as z.ZodType<GatewayMessage>, raw, MAX_GATEWAY_FRAME_BYTES);
}

/** Host side: serialise a message for the gateway. Throws FrameTooLargeError above the limit. */
export function encodeHostMessage(msg: WithoutVersion<HostMessage>): string {
  return encodeWith(msg, MAX_HOST_FRAME_BYTES);
}

/** Gateway side: serialise a message for a host. Throws FrameTooLargeError above the limit. */
export function encodeGatewayMessage(msg: WithoutVersion<GatewayMessage>): string {
  return encodeWith(msg, MAX_GATEWAY_FRAME_BYTES);
}
