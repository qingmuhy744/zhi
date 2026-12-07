import { dispatchPush, isFcmConfigured } from "./fcm";
import { fcmMetrics, type MetricsCollector } from "./metrics";
import { countDevices, getDevice, saveDevice } from "./storage";
import type { AppEnv, CommonResponse, PushRequest } from "./types";

export const MAX_BODY_BYTES = 64 * 1024;

export const INDEX_BODY = `Zhi / 吱
Android Bark-compatible push.
安卓 Bark 兼容推送。

GitHub  https://github.com/qingmuhy744/zhi
README  https://github.com/qingmuhy744/zhi/blob/main/README.md
API     https://github.com/qingmuhy744/zhi/blob/main/docs/API.md
Deploy  https://github.com/qingmuhy744/zhi/blob/main/docs/DEPLOY.md

GET /:device_key/:body
POST /push
`;

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS, PUT, DELETE",
  "Access-Control-Allow-Headers":
    "Content-Type, Content-Length, Accept-Encoding, X-CSRF-Token, Authorization",
};

const RESERVED_KEYS = new Set(["register", "ping", "info", "push", "metrics"]);

class PayloadTooLargeError extends Error {
  constructor() {
    super(`request body exceeds maximum allowed size of ${MAX_BODY_BYTES} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

function jsonResponse(status: number, body: CommonResponse): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function rawJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function toInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) {
    return Math.trunc(val);
  }
  if (typeof val === "string" && val.trim() !== "") {
    const trimmed = val.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) {
        return n;
      }
    }
  }
  return undefined;
}

function toStr(val: unknown): string | undefined {
  return typeof val === "string" ? val : undefined;
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new PayloadTooLargeError();
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function parseBodyParams(request: Request): Promise<Record<string, unknown>> {
  const ct = (request.headers.get("Content-Type") || "").toLowerCase();

  if (ct.includes("multipart/form-data")) {
    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader !== null) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        throw new PayloadTooLargeError();
      }
    }
    const bytes = await readBoundedBytes(request, MAX_BODY_BYTES);
    const boundedReq = new Request(request.url, {
      method: "POST",
      headers: { "Content-Type": request.headers.get("Content-Type") || "multipart/form-data" },
      body: bytes,
    });
    const form = await boundedReq.formData();
    const out: Record<string, unknown> = {};
    for (const [k, v] of form.entries()) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  }

  const bytes = await readBoundedBytes(request, MAX_BODY_BYTES);
  const text = new TextDecoder().decode(bytes);

  if (ct.includes("application/json")) {
    if (!text.trim()) {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new BadRequestError("invalid JSON body");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BadRequestError("JSON body must be an object");
    }
    return parsed as Record<string, unknown>;
  }

  if (ct.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(text);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return out;
  }

  if (!text.trim()) {
    return {};
  }

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to URL-encoded form parsing
  }

  const params = new URLSearchParams(text);
  const out: Record<string, unknown> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function normalizePushBody(raw: Record<string, unknown>): PushRequest {
  const req: PushRequest = {};

  if (toStr(raw.device_key) !== undefined) req.device_key = toStr(raw.device_key);
  if (toStr(raw.topic) !== undefined) req.topic = toStr(raw.topic);
  if (toStr(raw.title) !== undefined) req.title = toStr(raw.title);
  if (toStr(raw.body) !== undefined) req.body = toStr(raw.body);
  if (toStr(raw.group) !== undefined) req.group = toStr(raw.group);
  if (toStr(raw.category) !== undefined) req.category = toStr(raw.category);
  if (toStr(raw.icon) !== undefined) req.icon = toStr(raw.icon);
  if (toStr(raw.image) !== undefined) req.image = toStr(raw.image);
  if (toStr(raw.sound) !== undefined) req.sound = toStr(raw.sound);
  if (toStr(raw.url) !== undefined) req.url = toStr(raw.url);
  if (toStr(raw.copy) !== undefined) req.copy = toStr(raw.copy);
  if (toStr(raw.level) !== undefined) req.level = toStr(raw.level);
  if (toStr(raw.collapse_key) !== undefined) req.collapse_key = toStr(raw.collapse_key);
  else if (toStr(raw.collapseKey) !== undefined) req.collapse_key = toStr(raw.collapseKey);
  if (toStr(raw.ciphertext) !== undefined) req.ciphertext = toStr(raw.ciphertext);
  if (toStr(raw.iv) !== undefined) req.iv = toStr(raw.iv);

  if (typeof raw.actions === "string") {
    req.actions = raw.actions;
  } else if (Array.isArray(raw.actions)) {
    req.actions = JSON.stringify(raw.actions);
  }

  const badge = toInt(raw.badge);
  if (badge !== undefined) req.badge = badge;
  const ttl = toInt(raw.ttl);
  if (ttl !== undefined) req.ttl = ttl;
  const systemNotify = toInt(raw.system_notify);
  if (systemNotify !== undefined) req.system_notify = systemNotify;
  const isArchive = toInt(raw.isArchive);
  if (isArchive !== undefined) req.isArchive = isArchive;

  return req;
}

function enrichFromQueryParams(url: URL, req: PushRequest): void {
  const q = url.searchParams;
  const setIfNonEmpty = (param: string, apply: (value: string) => void): void => {
    const val = q.get(param);
    if (val !== null && val !== "") {
      apply(val);
    }
  };

  setIfNonEmpty("title", (v) => { req.title = v; });
  setIfNonEmpty("body", (v) => { req.body = v; });
  setIfNonEmpty("group", (v) => { req.group = v; });
  setIfNonEmpty("category", (v) => { req.category = v; });
  setIfNonEmpty("icon", (v) => { req.icon = v; });
  setIfNonEmpty("image", (v) => { req.image = v; });
  setIfNonEmpty("sound", (v) => { req.sound = v; });
  setIfNonEmpty("url", (v) => { req.url = v; });
  setIfNonEmpty("copy", (v) => { req.copy = v; });
  setIfNonEmpty("topic", (v) => { req.topic = v; });
  setIfNonEmpty("actions", (v) => { req.actions = v; });
  setIfNonEmpty("level", (v) => { req.level = v; });
  setIfNonEmpty("ciphertext", (v) => { req.ciphertext = v; });
  setIfNonEmpty("iv", (v) => { req.iv = v; });

  const collapseKey = q.get("collapse_key") || q.get("collapseKey");
  if (collapseKey) {
    req.collapse_key = collapseKey;
  }

  const ttl = toInt(q.get("ttl"));
  if (ttl !== undefined) req.ttl = ttl;
  const systemNotify = toInt(q.get("system_notify"));
  if (systemNotify !== undefined) req.system_notify = systemNotify;
  const badge = toInt(q.get("badge"));
  if (badge !== undefined) req.badge = badge;
  const isArchive = toInt(q.get("isArchive"));
  if (isArchive !== undefined) req.isArchive = isArchive;
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    throw new BadRequestError("malformed URL path encoding");
  }
}

async function verifyBearerToken(providedHeader: string | null, expectedToken: string): Promise<boolean> {
  if (!providedHeader || !providedHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = providedHeader.slice("Bearer ".length);
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedToken)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

async function handleRegister(request: Request, env: AppEnv): Promise<Response> {
  let raw: Record<string, unknown>;
  try {
    raw = await parseBodyParams(request);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse(413, {
        code: 413,
        message: err.message,
        timestamp: nowUnix(),
      });
    }
    return jsonResponse(400, {
      code: 400,
      message: `Invalid parameters: ${err instanceof Error ? err.message : String(err)}`,
      timestamp: nowUnix(),
    });
  }

  const deviceKey = (toStr(raw.device_key) || "").trim();
  const fcmToken = (toStr(raw.fcm_token) || "").trim();
  const deviceName = toStr(raw.device_name) || "";

  if (!deviceKey || !fcmToken) {
    return jsonResponse(400, {
      code: 400,
      message: "device_key and fcm_token cannot be empty",
      timestamp: nowUnix(),
    });
  }

  try {
    const dev = await saveDevice(env.DB, {
      key: deviceKey,
      fcmToken,
      deviceName,
    });
    return jsonResponse(200, {
      code: 200,
      message: "Device registered successfully",
      data: dev,
      timestamp: nowUnix(),
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "register_failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return jsonResponse(500, {
      code: 500,
      message: `Failed to save device: ${err instanceof Error ? err.message : String(err)}`,
      timestamp: nowUnix(),
    });
  }
}

export interface RequestHandlerOptions {
  metrics?: MetricsCollector;
  fetchImpl?: typeof fetch;
}

async function executePush(
  env: AppEnv,
  req: PushRequest,
  options?: RequestHandlerOptions,
): Promise<Response> {
  const deviceKey = req.device_key || "";
  let targetTopic = req.topic || "";
  if (!targetTopic && (deviceKey.startsWith("topic_") || deviceKey.startsWith("group_"))) {
    targetTopic = deviceKey;
  }

  if (!targetTopic && !deviceKey) {
    return jsonResponse(400, {
      code: 400,
      message: "device_key or topic secret is required",
      timestamp: nowUnix(),
    });
  }

  if (!req.body && !req.title && !req.ciphertext) {
    return jsonResponse(400, {
      code: 400,
      message: "notification content (body, title, or ciphertext) cannot be empty",
      timestamp: nowUnix(),
    });
  }

  if (targetTopic) {
    if (targetTopic.length < 8) {
      return jsonResponse(400, {
        code: 400,
        message: "Topic secret must be at least 8 characters long for security",
        timestamp: nowUnix(),
      });
    }

    try {
      await dispatchPush(env, "topic", targetTopic, req, options);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "topic_push_failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return jsonResponse(500, {
        code: 500,
        message: `Failed to broadcast topic message: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: nowUnix(),
      });
    }

    return jsonResponse(200, {
      code: 200,
      message: `Topic broadcast succeeded for [${targetTopic}]`,
      timestamp: nowUnix(),
    });
  }

  let device;
  try {
    device = await getDevice(env.DB, deviceKey);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "device_lookup_failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return jsonResponse(500, {
      code: 500,
      message: `Database error: ${err instanceof Error ? err.message : String(err)}`,
      timestamp: nowUnix(),
    });
  }

  if (!device) {
    return jsonResponse(404, {
      code: 404,
      message: `Device key '${deviceKey}' not found. Please register first.`,
      timestamp: nowUnix(),
    });
  }

  try {
    await dispatchPush(env, "token", device.fcm_token, req, options);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "device_push_failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return jsonResponse(500, {
      code: 500,
      message: `Failed to push message: ${err instanceof Error ? err.message : String(err)}`,
      timestamp: nowUnix(),
    });
  }

  return jsonResponse(200, {
    code: 200,
    message: "success",
    timestamp: nowUnix(),
  });
}

export async function handleRequest(
  request: Request,
  env: AppEnv,
  _ctx?: ExecutionContext,
  options?: RequestHandlerOptions,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const pathname = url.pathname;
  const trimmedPath = pathname.replace(/^\/+|\/+$/g, "");
  const segments = trimmedPath === "" ? [] : trimmedPath.split("/");
  const metrics = options?.metrics ?? fcmMetrics;

  try {
    if (request.method === "GET") {
      if (pathname === "/") {
        return new Response(INDEX_BODY, {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            ...CORS_HEADERS,
          },
        });
      }

      if (pathname === "/ping") {
        return jsonResponse(200, {
          code: 200,
          message: "pong",
          timestamp: nowUnix(),
        });
      }

      if (pathname === "/info") {
        const deviceCount = await countDevices(env.DB);
        return jsonResponse(200, {
          code: 200,
          message: "Zhi Push Server is running",
          data: {
            version: "1.0.0",
            runtime: "cloudflare-workers",
            fcm_configured: isFcmConfigured(env),
            device_count: deviceCount,
            name: "Zhi Push Server",
            description: "Bark-compatible Android push notification service powered by FCM",
          },
          timestamp: nowUnix(),
        });
      }

      if (pathname === "/metrics") {
        const expectedToken = env.METRICS_TOKEN?.trim();
        if (expectedToken) {
          const ok = await verifyBearerToken(request.headers.get("Authorization"), expectedToken);
          if (!ok) {
            return jsonResponse(401, {
              code: 401,
              message: "Unauthorized",
              timestamp: nowUnix(),
            });
          }
        }
        return rawJsonResponse(200, metrics.snapshot());
      }

      if (segments.length === 2) {
        const req: PushRequest = {
          device_key: decodeSegment(segments[0]!),
          body: decodeSegment(segments[1]!),
        };
        enrichFromQueryParams(url, req);
        return await executePush(env, req, options);
      }

      if (segments.length === 3) {
        const req: PushRequest = {
          device_key: decodeSegment(segments[0]!),
          title: decodeSegment(segments[1]!),
          body: decodeSegment(segments[2]!),
        };
        enrichFromQueryParams(url, req);
        return await executePush(env, req, options);
      }

      if (segments.length === 4) {
        const req: PushRequest = {
          device_key: decodeSegment(segments[0]!),
          category: decodeSegment(segments[1]!),
          title: decodeSegment(segments[2]!),
          body: decodeSegment(segments[3]!),
        };
        enrichFromQueryParams(url, req);
        return await executePush(env, req, options);
      }
    }

    if (request.method === "POST") {
      if (pathname === "/register") {
        return await handleRegister(request, env);
      }

      if (pathname === "/push") {
        let raw: Record<string, unknown>;
        try {
          raw = await parseBodyParams(request);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            return jsonResponse(413, {
              code: 413,
              message: err.message,
              timestamp: nowUnix(),
            });
          }
          return jsonResponse(400, {
            code: 400,
            message: `Invalid push request: ${err instanceof Error ? err.message : String(err)}`,
            timestamp: nowUnix(),
          });
        }
        const req = normalizePushBody(raw);
        enrichFromQueryParams(url, req);
        return await executePush(env, req, options);
      }

      if (segments.length === 1) {
        const key = decodeSegment(segments[0]!);
        if (RESERVED_KEYS.has(key)) {
          return new Response("404 page not found", { status: 404, headers: CORS_HEADERS });
        }

        let raw: Record<string, unknown> = {};
        try {
          raw = await parseBodyParams(request);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            return jsonResponse(413, {
              code: 413,
              message: err.message,
              timestamp: nowUnix(),
            });
          }
          // Match Go server's `_ = c.ShouldBind(&req)` on POST /:key
          raw = {};
        }

        const req = normalizePushBody(raw);
        req.device_key = key;
        enrichFromQueryParams(url, req);
        return await executePush(env, req, options);
      }
    }

    return new Response("404 page not found", { status: 404, headers: CORS_HEADERS });
  } catch (err) {
    if (err instanceof BadRequestError) {
      return jsonResponse(400, {
        code: 400,
        message: err.message,
        timestamp: nowUnix(),
      });
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: "unhandled_error",
        method: request.method,
        path: pathname,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return jsonResponse(500, {
      code: 500,
      message: "Internal server error",
      timestamp: nowUnix(),
    });
  }
}
