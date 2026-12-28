import type { FastifyRequest } from "fastify";
import type { FastifyCorsOptions } from "@fastify/cors";

/**
 * CORS policy of the API. The dashboard origins get credentialed access to every
 * route. Any other origin gets access without credentials, and only to the
 * routes that the browser SDK calls.
 */
export interface CorsPolicyConfig {
  corsOrigins: readonly string[];
  browserSdkCors: boolean;
}

export const SDK_CORS_MAX_AGE_SECONDS = 86_400;
export const SDK_CORS_ALLOWED_HEADERS = ["Authorization", "Content-Type", "Content-Encoding", "X-Owl-User-Id"] as const;
export const CORS_EXPOSED_HEADERS = ["Retry-After", "Date"] as const;
export const DASHBOARD_CORS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

export interface SdkCorsRoute {
  method: "GET" | "POST" | "PUT";
  /** The route as Fastify knows it. A test checks that it is registered. */
  fastifyUrl: string;
  /** Accepts only characters that have no percent-encoded form in a valid slug or id. */
  pattern: RegExp;
}

/** `GET /v1/questionnaires/count` is a dashboard route, so the slug pattern leaves it out. */
export const SDK_CORS_ROUTES: readonly SdkCorsRoute[] = [
  { method: "POST", fastifyUrl: "/v1/ingest", pattern: /^\/v1\/ingest$/ },
  { method: "POST", fastifyUrl: "/v1/identity/claim", pattern: /^\/v1\/identity\/claim$/ },
  { method: "POST", fastifyUrl: "/v1/identity/properties", pattern: /^\/v1\/identity\/properties$/ },
  { method: "POST", fastifyUrl: "/v1/feedback", pattern: /^\/v1\/feedback$/ },
  { method: "POST", fastifyUrl: "/v1/questionnaires/dismiss", pattern: /^\/v1\/questionnaires\/dismiss$/ },
  { method: "GET", fastifyUrl: "/v1/questionnaires/:slug", pattern: /^\/v1\/questionnaires\/(?!count$)[a-z0-9-]{1,64}$/ },
  { method: "POST", fastifyUrl: "/v1/questionnaires/:slug/responses", pattern: /^\/v1\/questionnaires\/[a-z0-9-]{1,64}\/responses$/ },
  { method: "POST", fastifyUrl: "/v1/ingest/attachment", pattern: /^\/v1\/ingest\/attachment$/ },
  { method: "PUT", fastifyUrl: "/v1/ingest/attachment/:id", pattern: /^\/v1\/ingest\/attachment\/[0-9a-fA-F-]{36}$/ },
];

/**
 * Parses CORS_ORIGINS. "*" is dropped: these origins get credentialed access.
 * A value that names no origin gives an empty list, not the default.
 */
export function normalizeCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined) return ["http://localhost:3000"];
  return raw
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter((origin) => origin !== "" && origin !== "*");
}

export function isSdkCorsRoute(method: string, path: string): boolean {
  return SDK_CORS_ROUTES.some((route) => route.method === method && route.pattern.test(path));
}

export type CorsDecision = "dashboard" | "sdk";

export interface CorsRequest {
  origin: string | undefined;
  method: string;
  accessControlRequestMethod: string | undefined;
  url: string;
}

/** The method the browser wants to use: for a preflight, the one that it announces. */
function effectiveMethod(input: Pick<CorsRequest, "method" | "accessControlRequestMethod">): string {
  return input.method === "OPTIONS" ? (input.accessControlRequestMethod ?? "") : input.method;
}

/** "dashboard" is also the answer for a denied origin: it is not in the list, so it gets no Access-Control-Allow-Origin. */
export function decideCors(input: CorsRequest, cfg: CorsPolicyConfig): CorsDecision {
  if (!input.origin || cfg.corsOrigins.includes(input.origin) || !cfg.browserSdkCors) return "dashboard";

  const path = input.url.split("?", 1)[0];
  // The router percent-decodes the path and cuts it at "#", so "/v1/questionnaires/coun%74" reaches a
  // dashboard route. A path that the router can read differently from this policy is never an SDK route.
  if (/[%#;\\]/.test(path)) return "dashboard";

  return isSdkCorsRoute(effectiveMethod(input), path) ? "sdk" : "dashboard";
}

export function corsOptionsFor(
  decision: CorsDecision,
  method: string,
  cfg: Pick<CorsPolicyConfig, "corsOrigins">,
): FastifyCorsOptions {
  if (decision === "sdk") {
    return {
      origin: "*",
      credentials: false,
      methods: [method],
      allowedHeaders: [...SDK_CORS_ALLOWED_HEADERS],
      exposedHeaders: [...CORS_EXPOSED_HEADERS],
      maxAge: SDK_CORS_MAX_AGE_SECONDS,
    };
  }
  return {
    origin: [...cfg.corsOrigins],
    credentials: true,
    methods: [...DASHBOARD_CORS_METHODS],
    exposedHeaders: [...CORS_EXPOSED_HEADERS],
  };
}

/** Delegator for @fastify/cors. The plugin counts the parameters: two means the callback form. */
export function createCorsDelegator(cfg: CorsPolicyConfig) {
  return (req: FastifyRequest, cb: (err: Error | null, opts?: FastifyCorsOptions) => void): void => {
    const input: CorsRequest = {
      origin: req.headers.origin,
      method: req.method,
      accessControlRequestMethod: req.headers["access-control-request-method"],
      url: req.url,
    };
    cb(null, corsOptionsFor(decideCors(input, cfg), effectiveMethod(input), cfg));
  };
}
