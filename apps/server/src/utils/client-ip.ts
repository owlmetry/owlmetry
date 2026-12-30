import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";

/**
 * Finds the client address behind a reverse proxy, for rate-limit buckets only.
 * A header names the client only when the direct peer is a trusted proxy;
 * Fastify's `trustProxy` stays off. The addresses are never stored or logged.
 */
export interface ClientIpConfig {
  header: string | null;
  trustedPeers: readonly string[];
}

/** Headers that carry exactly one address. X-Forwarded-For is a list that the caller can prepend to, so it is refused. */
export const ALLOWED_CLIENT_IP_HEADERS = ["cf-connecting-ip", "x-real-ip", "true-client-ip", "fly-client-ip"] as const;
export const DEFAULT_TRUSTED_PROXY_PEERS = ["127.0.0.1", "::1", "::ffff:127.0.0.1"] as const;

export function loadClientIpConfig(env: NodeJS.ProcessEnv): ClientIpConfig {
  const peers = (env.TRUSTED_PROXY_PEERS ?? "")
    .split(",")
    .map((peer) => peer.trim())
    .filter(Boolean);
  const trustedPeers = peers.length > 0 ? peers : DEFAULT_TRUSTED_PROXY_PEERS;

  const header = env.CLIENT_IP_HEADER?.trim().toLowerCase() || null;
  if (header && !(ALLOWED_CLIENT_IP_HEADERS as readonly string[]).includes(header)) {
    // Runs while config.ts loads, before the application logger exists.
    console.error(
      `CLIENT_IP_HEADER "${header}" is not supported and is ignored (supported: ${ALLOWED_CLIENT_IP_HEADERS.join(", ")})`,
    );
    return { header: null, trustedPeers };
  }
  return { header, trustedPeers };
}

/** A bucket-safe client address, or null when it cannot be trusted. */
export function resolveClientIp(request: FastifyRequest, cfg: ClientIpConfig): string | null {
  if (!cfg.header) return null;
  const peer = request.socket.remoteAddress;
  if (!peer || !cfg.trustedPeers.includes(peer)) return null;

  const value = request.headers[cfg.header];
  // Node joins repeated headers with a comma: more than one address means that the value is not the proxy's own.
  if (typeof value !== "string" || value.includes(",")) return null;
  return normalizeIpForBucket(value);
}

/**
 * IPv4 -> itself; IPv4-mapped IPv6 -> the IPv4; IPv6 -> its /56 prefix. Home
 * lines commonly get a /56, so a /64 would give one subscriber 256 buckets.
 */
export function normalizeIpForBucket(ip: string): string | null {
  const version = isIP(ip);
  if (version === 4) return ip;
  // A zone id ("fe80::1%eth0") never belongs to a remote client.
  if (version === 0 || ip.includes("%")) return null;

  const groups = parseIpv6Groups(ip);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  }
  const prefix = [groups[0], groups[1], groups[2], groups[3] & 0xff00];
  return `${prefix.map((group) => group.toString(16)).join(":")}::/56`;
}

/** The eight 16-bit groups of a valid IPv6 address. */
function parseIpv6Groups(ip: string): number[] {
  // The URL parser writes every spelling in one form: lower case, and an embedded IPv4 as two hex groups.
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const [head, tail] = canonical
    .split("::")
    .map((part) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []));
  if (!tail) return head;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}
