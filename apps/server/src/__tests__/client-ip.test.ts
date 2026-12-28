import { describe, it, expect, afterEach, vi } from "vitest";
import type { FastifyRequest } from "fastify";
import {
  ALLOWED_CLIENT_IP_HEADERS,
  DEFAULT_TRUSTED_PROXY_PEERS,
  loadClientIpConfig,
  normalizeIpForBucket,
  resolveClientIp,
} from "../utils/client-ip.js";

const CF = loadClientIpConfig({ CLIENT_IP_HEADER: "cf-connecting-ip" });

function request(headers: Record<string, string | string[]>, remoteAddress: string | undefined = "127.0.0.1") {
  return { headers, socket: { remoteAddress } } as unknown as FastifyRequest;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loadClientIpConfig", () => {
  it("trusts no header by default", () => {
    for (const env of [{}, { CLIENT_IP_HEADER: "", TRUSTED_PROXY_PEERS: " , " }]) {
      expect(loadClientIpConfig(env)).toEqual({ header: null, trustedPeers: DEFAULT_TRUSTED_PROXY_PEERS });
    }
  });

  it.each(ALLOWED_CLIENT_IP_HEADERS)("accepts %s in any case", (header) => {
    expect(loadClientIpConfig({ CLIENT_IP_HEADER: ` ${header.toUpperCase()} ` }).header).toBe(header);
  });

  it("reads the trusted peers from a comma list, in place of the default", () => {
    expect(loadClientIpConfig({ TRUSTED_PROXY_PEERS: "10.0.0.5, 10.0.0.6," }).trustedPeers).toEqual(["10.0.0.5", "10.0.0.6"]);
  });

  it.each(["x-forwarded-for", "forwarded", "x-my-proxy"])("refuses %s with one error and does not throw", (header) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(loadClientIpConfig({ CLIENT_IP_HEADER: header }).header).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("resolveClientIp", () => {
  it("returns null without a configured header", () => {
    expect(resolveClientIp(request({ "cf-connecting-ip": "203.0.113.7" }), loadClientIpConfig({}))).toBeNull();
  });

  it.each(DEFAULT_TRUSTED_PROXY_PEERS)("accepts the header from the loopback peer %s", (peer) => {
    expect(resolveClientIp(request({ "cf-connecting-ip": "203.0.113.7" }, peer), CF)).toBe("203.0.113.7");
  });

  it.each(["198.51.100.1", "10.0.0.5", "::ffff:198.51.100.1", "127.0.0.2", ""])(
    "ignores the header from the untrusted peer '%s'",
    (peer) => {
      expect(resolveClientIp(request({ "cf-connecting-ip": "203.0.113.7" }, peer), CF)).toBeNull();
    },
  );

  it("does not trust loopback when other peers are configured", () => {
    const cfg = loadClientIpConfig({ CLIENT_IP_HEADER: "x-real-ip", TRUSTED_PROXY_PEERS: "10.0.0.5" });
    const headers = { "x-real-ip": "203.0.113.7" };
    expect(resolveClientIp(request(headers, "10.0.0.5"), cfg)).toBe("203.0.113.7");
    expect(resolveClientIp(request(headers, "127.0.0.1"), cfg)).toBeNull();
  });

  it("reads only the configured header", () => {
    expect(resolveClientIp(request({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7" }), CF)).toBeNull();
  });

  it.each([
    ["a comma list", "203.0.113.7, 198.51.100.1"],
    ["an array", ["203.0.113.7"]],
    ["a non-IP", "example.com"],
    ["an address with a port", "203.0.113.7:443"],
    ["an empty value", ""],
  ])("rejects %s", (_name, value) => {
    expect(resolveClientIp(request({ "cf-connecting-ip": value }), CF)).toBeNull();
  });
});

describe("normalizeIpForBucket", () => {
  it("keeps IPv4 and unwraps IPv4-mapped IPv6", () => {
    expect(normalizeIpForBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeIpForBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeIpForBucket("0:0:0:0:0:FFFF:CB00:7107")).toBe("203.0.113.7");
  });

  it("two /64 of one /56 share a bucket", () => {
    const bucket = normalizeIpForBucket("2001:db8:1:ab00::1");
    expect(bucket).toBe("2001:db8:1:ab00::/56");
    expect(normalizeIpForBucket("2001:db8:1:abff:1:2:3:4")).toBe(bucket);
    expect(normalizeIpForBucket("2001:0DB8:0001:AB42::")).toBe(bucket);
  });

  it("two /56 differ", () => {
    expect(normalizeIpForBucket("2001:db8:1:ab00::1")).not.toBe(normalizeIpForBucket("2001:db8:1:ac00::1"));
  });

  it("expands a compressed prefix", () => {
    expect(normalizeIpForBucket("2001:db8::1")).toBe("2001:db8:0:0::/56");
    expect(normalizeIpForBucket("::1")).toBe("0:0:0:0::/56");
  });

  it("rejects values that are not a client address", () => {
    expect(normalizeIpForBucket("fe80::1%eth0")).toBeNull();
    expect(normalizeIpForBucket("not-an-ip")).toBeNull();
  });
});
