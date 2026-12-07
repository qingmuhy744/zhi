import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";
import {
  DEFAULT_NOTIFICATION_CHANNEL_ID,
  URGENT_NOTIFICATION_CHANNEL_ID,
  buildFcmPayload,
  clearTokenCache,
  createSignedJwt,
  resolveServiceAccount,
  systemNotificationChannelId,
  type ServiceAccount,
} from "../src/fcm";
import { MetricsCollector, fcmMetrics } from "../src/metrics";
import { MAX_BODY_BYTES, handleRequest } from "../src/router";
import type { AppEnv, CommonResponse, DeviceRecord, MetricsSnapshot } from "../src/types";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64UrlToUint8Array(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

async function generateTestRsaServiceAccount(): Promise<{
  serviceAccount: ServiceAccount;
  publicKey: CryptoKey;
}> {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
  if (!(pkcs8 instanceof ArrayBuffer)) {
    throw new Error("expected ArrayBuffer from PKCS#8 exportKey");
  }
  const b64 = bytesToBase64(new Uint8Array(pkcs8));
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  const pem = `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`;

  return {
    serviceAccount: {
      project_id: "zhi-test-project",
      client_email: "zhi-test@zhi-test-project.iam.gserviceaccount.com",
      private_key: pem,
      token_uri: "https://oauth2.googleapis.com/token",
    },
    publicKey: keyPair.publicKey,
  };
}

describe("Zhi Cloudflare Worker", () => {
  beforeEach(async () => {
    clearTokenCache();
    fcmMetrics.reset();
    await env.DB.prepare("DELETE FROM devices").run();
  });

  afterEach(() => {
    clearTokenCache();
  });

  describe("Base endpoints & CORS", () => {
    it("returns exact plain-text index on GET /", async () => {
      const resp = await exports.default.fetch("https://push.example.com/");
      expect(resp.status).toBe(200);
      expect(resp.headers.get("Content-Type")).toContain("text/plain");
      expect(resp.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const text = await resp.text();
      expect(text).toContain("Zhi / 吱");
      expect(text).toContain("安卓 Bark 兼容推送。");
      expect(text).toContain("https://github.com/qingmuhy744/zhi");
      expect(text).toContain("docs/API.md");
      expect(text).toContain("docs/DEPLOY.md");
      expect(text).not.toContain("<");
    });

    it("handles CORS preflight OPTIONS requests", async () => {
      const resp = await exports.default.fetch("https://push.example.com/push", {
        method: "OPTIONS",
      });
      expect(resp.status).toBe(204);
      expect(resp.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(resp.headers.get("Access-Control-Allow-Methods")).toContain("POST");
    });

    it("returns pong on GET /ping", async () => {
      const resp = await exports.default.fetch("https://push.example.com/ping");
      expect(resp.status).toBe(200);
      const data = (await resp.json()) as CommonResponse;
      expect(data.code).toBe(200);
      expect(data.message).toBe("pong");
      expect(typeof data.timestamp).toBe("number");
    });

    it("returns runtime metadata and device count on GET /info", async () => {
      const resp = await exports.default.fetch("https://push.example.com/info");
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as CommonResponse<{
        version: string;
        runtime: string;
        fcm_configured: boolean;
        device_count: number;
        name: string;
      }>;
      expect(body.code).toBe(200);
      expect(body.data?.version).toBe("1.0.0");
      expect(body.data?.runtime).toBe("cloudflare-workers");
      expect(body.data?.fcm_configured).toBe(false);
      expect(body.data?.device_count).toBe(0);
    });
  });

  describe("Device registration (D1 storage)", () => {
    it("registers and upserts a device via JSON and updates device_count", async () => {
      const first = await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_key: "  dev_key_1  ",
          fcm_token: "  fcm_token_v1  ",
          device_name: "Pixel 9 Pro",
        }),
      });
      expect(first.status).toBe(200);
      const firstJson = (await first.json()) as CommonResponse<DeviceRecord>;
      expect(firstJson.code).toBe(200);
      expect(firstJson.data?.key).toBe("dev_key_1");
      expect(firstJson.data?.fcm_token).toBe("fcm_token_v1");
      expect(firstJson.data?.device_name).toBe("Pixel 9 Pro");

      const second = await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_key: "dev_key_1",
          fcm_token: "fcm_token_v2",
          device_name: "Pixel 9 Pro XL",
        }),
      });
      expect(second.status).toBe(200);
      const secondJson = (await second.json()) as CommonResponse<DeviceRecord>;
      expect(secondJson.data?.fcm_token).toBe("fcm_token_v2");
      expect(secondJson.data?.created_at).toBe(firstJson.data?.created_at);

      const info = (await (
        await exports.default.fetch("https://push.example.com/info")
      ).json()) as CommonResponse<{ device_count: number }>;
      expect(info.data?.device_count).toBe(1);
    });

    it("supports form-urlencoded and multipart/form-data registration", async () => {
      const formResp = await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          device_key: "form_key",
          fcm_token: "form_token",
          device_name: "OnePlus 13",
        }),
      });
      expect(formResp.status).toBe(200);

      const multipart = new FormData();
      multipart.append("device_key", "multi_key");
      multipart.append("fcm_token", "multi_token");
      multipart.append("device_name", "Xiaomi 15");
      const mpResp = await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        body: multipart,
      });
      expect(mpResp.status).toBe(200);

      const info = (await (
        await exports.default.fetch("https://push.example.com/info")
      ).json()) as CommonResponse<{ device_count: number }>;
      expect(info.data?.device_count).toBe(2);
    });

    it("rejects empty credentials, invalid JSON, and oversized bodies", async () => {
      const emptyResp = await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_key: "  ", fcm_token: "tok" }),
      });
      expect(emptyResp.status).toBe(400);

      const badJsonResp = await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad json",
      });
      expect(badJsonResp.status).toBe(400);

      const tooLargeResp = await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_key: "big",
          fcm_token: "x".repeat(MAX_BODY_BYTES + 1024),
        }),
      });
      expect(tooLargeResp.status).toBe(413);
    });
  });

  describe("Bark push routes, MOCK mode, and edge cases", () => {
    beforeEach(async () => {
      await exports.default.fetch("https://push.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_key: "my_device_key",
          fcm_token: "fcm_device_token_123",
          device_name: "Test Phone",
        }),
      });
    });

    it("handles GET /:key/:body, /:key/:title/:body, /:key/:category/:title/:body in MOCK mode", async () => {
      const r1 = await exports.default.fetch(
        "https://push.example.com/my_device_key/hello%2Fworld%20%E5%90%B1",
      );
      expect(r1.status).toBe(200);

      const r2 = await exports.default.fetch(
        "https://push.example.com/my_device_key/%E5%91%8A%E8%AD%A6/CPU%2095%25?group=ops&ttl=0&isArchive=0",
      );
      expect(r2.status).toBe(200);

      const r3 = await exports.default.fetch(
        "https://push.example.com/my_device_key/ops/DB/backup%20done",
      );
      expect(r3.status).toBe(200);
    });

    it("handles POST /push and POST /:key and rejects reserved POST paths", async () => {
      const pushResp = await exports.default.fetch("https://push.example.com/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_key: "my_device_key",
          title: "Deploy",
          body: "Done",
          actions: [{ title: "Open", url: "https://example.com", method: "GET" }],
        }),
      });
      expect(pushResp.status).toBe(200);

      const keyPost = await exports.default.fetch(
        "https://push.example.com/my_device_key?body=from_query",
        { method: "POST" },
      );
      expect(keyPost.status).toBe(200);

      const reserved = await exports.default.fetch("https://push.example.com/metrics", {
        method: "POST",
      });
      expect(reserved.status).toBe(404);

      const formPush = await exports.default.fetch("https://push.example.com/push", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          device_key: "nonexistent_should_be_ignored",
          topic: "topic_override_1234",
          title: "Form Topic",
          body: "Topic takes precedence over device_key",
        }),
      });
      expect(formPush.status).toBe(200);
      const formBody = (await formPush.json()) as CommonResponse;
      expect(formBody.message).toContain("topic_override_1234");

      const keyJsonPost = await exports.default.fetch("https://push.example.com/my_device_key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Key Post", body: "JSON body" }),
      });
      expect(keyJsonPost.status).toBe(200);
    });

    it("enforces topic routing and 8-char minimum length without DB lookup", async () => {
      const shortTopic = await exports.default.fetch(
        "https://push.example.com/topic_1/hello",
      );
      expect(shortTopic.status).toBe(400);

      const validTopic = await exports.default.fetch(
        "https://push.example.com/topic_secret_12345/Alert/All%20systems%20go",
      );
      expect(validTopic.status).toBe(200);
      const body = (await validTopic.json()) as CommonResponse;
      expect(body.message).toContain("topic_secret_12345");

      const groupPrefix = await exports.default.fetch(
        "https://push.example.com/group_ops_team99/Notice",
      );
      expect(groupPrefix.status).toBe(200);
    });

    it("returns 404 for unknown device key and 400 for malformed URL encoding or empty content", async () => {
      const missing = await exports.default.fetch(
        "https://push.example.com/nonexistent_key/hello",
      );
      expect(missing.status).toBe(404);

      const badEncoding = await exports.default.fetch(
        "https://push.example.com/my_device_key/%E0%A4%A",
      );
      expect(badEncoding.status).toBe(400);

      const emptyContent = await exports.default.fetch("https://push.example.com/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_key: "my_device_key" }),
      });
      expect(emptyContent.status).toBe(400);
    });
  });

  describe("FCM v0.1.4 notification channels, payload contract, RS256 JWT & OAuth2 retry", () => {
    it("matches Android v0.1.4 notification channel IDs", () => {
      expect(systemNotificationChannelId({})).toBe(DEFAULT_NOTIFICATION_CHANNEL_ID);
      expect(systemNotificationChannelId({ level: "timeSensitive" })).toBe(
        URGENT_NOTIFICATION_CHANNEL_ID,
      );
      expect(systemNotificationChannelId({ group: "ops" })).toBe("zhi_group_ops");
      expect(systemNotificationChannelId({ category: "ci" })).toBe("zhi_group_ci");
      expect(
        systemNotificationChannelId({ group: "ops", level: "timeSensitive" }),
      ).toBe(URGENT_NOTIFICATION_CHANNEL_ID);
    });

    it("builds pure-data payload by default and E2EE fallback block when system_notify=1", () => {
      const pureData = buildFcmPayload(
        "token",
        "tok_1",
        {
          title: "Build",
          body: "Green",
          ttl: 0,
          isArchive: 0,
          collapse_key: "ci_42",
          actions: '[{"title":"Retry","url":"https://example.com","method":"POST"}]',
        },
        1700000000000,
      ) as { message: Record<string, unknown> };

      expect(pureData.message.notification).toBeUndefined();
      expect(pureData.message.android).toEqual({
        priority: "HIGH",
        collapse_key: "ci_42",
        ttl: "0s",
      });
      const dataMap = pureData.message.data as Record<string, string>;
      expect(dataMap.isArchive).toBe("0");
      expect(dataMap.collapse_key).toBe("ci_42");
      expect(dataMap.timestamp).toBe("1700000000000");

      const e2eeFallback = buildFcmPayload("token", "tok_2", {
        ciphertext: "BASE64_CIPHER",
        iv: "CUSTOM_IV",
        system_notify: 1,
        level: "timeSensitive",
        image: "https://example.com/pic.png",
      }) as {
        message: {
          notification?: Record<string, string>;
          android: { notification?: Record<string, unknown> };
          data: Record<string, string>;
        };
      };

      expect(e2eeFallback.message.notification).toEqual({
        title: "Zhi",
        body: "收到一条端到端加密消息",
        image: "https://example.com/pic.png",
      });
      expect(e2eeFallback.message.android.notification).toEqual({
        channel_id: URGENT_NOTIFICATION_CHANNEL_ID,
        sound: "default",
        default_vibrate_timings: true,
        image: "https://example.com/pic.png",
      });
      expect(e2eeFallback.message.data.ciphertext).toBe("BASE64_CIPHER");
      expect(e2eeFallback.message.data.iv).toBe("CUSTOM_IV");
    });

    it("signs verifiable RS256 JWTs with Web Crypto API", async () => {
      const { serviceAccount, publicKey } = await generateTestRsaServiceAccount();
      const jwt = await createSignedJwt(serviceAccount, 1_700_000_000);
      const parts = jwt.split(".");
      expect(parts).toHaveLength(3);

      const header = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[0]!))) as {
        alg: string;
        typ: string;
      };
      const claims = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[1]!))) as {
        iss: string;
        scope: string;
        aud: string;
        iat: number;
        exp: number;
      };
      expect(header).toEqual({ alg: "RS256", typ: "JWT" });
      expect(claims.iss).toBe(serviceAccount.client_email);
      expect(claims.scope).toBe("https://www.googleapis.com/auth/firebase.messaging");
      expect(claims.aud).toBe("https://oauth2.googleapis.com/token");
      expect(claims.exp - claims.iat).toBe(3600);

      const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        publicKey,
        base64UrlToUint8Array(parts[2]!),
        new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
      );
      expect(valid).toBe(true);
    });

    it("caches OAuth2 access token across pushes and refreshes once on FCM 401", async () => {
      const { serviceAccount } = await generateTestRsaServiceAccount();
      const testEnv: AppEnv = {
        ...env,
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount),
      };

      await handleRequest(
        new Request("https://push.example.com/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            device_key: "live_dev",
            fcm_token: "live_fcm_tok",
            device_name: "Pixel",
          }),
        }),
        testEnv,
      );

      let oauthCalls = 0;
      let fcmCalls = 0;
      const seenAuthHeaders: string[] = [];
      let shouldFailNextWith401 = false;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://oauth2.googleapis.com/token") {
          oauthCalls += 1;
          return Response.json({
            access_token: `access_tok_${oauthCalls}`,
            expires_in: 3600,
          });
        }
        if (url === "https://fcm.googleapis.com/v1/projects/zhi-test-project/messages:send") {
          fcmCalls += 1;
          const headers = new Headers(init?.headers);
          seenAuthHeaders.push(headers.get("Authorization") || "");
          if (shouldFailNextWith401) {
            shouldFailNextWith401 = false;
            return new Response("unauthorized", { status: 401 });
          }
          const payload = JSON.parse(String(init?.body)) as {
            message: { token: string; data: { title: string; body: string } };
          };
          expect(payload.message.token).toBe("live_fcm_tok");
          expect(payload.message.data.title).toBe("Alert");
          return Response.json({ name: "projects/zhi-test-project/messages/1" });
        }
        throw new Error(`unexpected fetch URL: ${url}`);
      };

      const metrics = new MetricsCollector();

      // 1st push: exchanges token + sends FCM
      const r1 = await handleRequest(
        new Request("https://push.example.com/live_dev/Alert/First"),
        testEnv,
        undefined,
        { fetchImpl: mockFetch, metrics },
      );
      expect(r1.status).toBe(200);
      expect(oauthCalls).toBe(1);
      expect(fcmCalls).toBe(1);

      // 2nd push: reuses cached token
      const r2 = await handleRequest(
        new Request("https://push.example.com/live_dev/Alert/Second"),
        testEnv,
        undefined,
        { fetchImpl: mockFetch, metrics },
      );
      expect(r2.status).toBe(200);
      expect(oauthCalls).toBe(1);
      expect(fcmCalls).toBe(2);

      // 3rd push: FCM returns 401 once -> refreshes token and retries
      shouldFailNextWith401 = true;
      const r3 = await handleRequest(
        new Request("https://push.example.com/live_dev/Alert/Third"),
        testEnv,
        undefined,
        { fetchImpl: mockFetch, metrics },
      );
      expect(r3.status).toBe(200);
      expect(oauthCalls).toBe(2);
      expect(fcmCalls).toBe(4);
      expect(seenAuthHeaders).toEqual([
        "Bearer access_tok_1",
        "Bearer access_tok_1",
        "Bearer access_tok_1",
        "Bearer access_tok_2",
      ]);

      const snap = metrics.snapshot();
      expect(snap.requests_total).toBe(3);
      expect(snap.in_flight).toBe(0);
      expect(snap.status_total["200"]).toBe(3);
    });

    it("supports split FCM_* secrets and rejects malformed service account JSON", async () => {
      const { serviceAccount } = await generateTestRsaServiceAccount();
      const splitResolution = resolveServiceAccount({
        FCM_PROJECT_ID: serviceAccount.project_id,
        FCM_CLIENT_EMAIL: serviceAccount.client_email,
        FCM_PRIVATE_KEY: serviceAccount.private_key.replace(/\n/g, "\\n"),
      });
      expect(splitResolution.status).toBe("configured");

      const badEnv: AppEnv = {
        ...env,
        FIREBASE_SERVICE_ACCOUNT_JSON: "{invalid-json",
      };
      const resp = await handleRequest(
        new Request("https://push.example.com/topic_valid_secret/hello"),
        badEnv,
      );
      expect(resp.status).toBe(500);
      const body = (await resp.json()) as CommonResponse;
      expect(body.message).toContain("Invalid Firebase service account configuration");
    });
  });

  describe("Metrics endpoint & optional METRICS_TOKEN auth", () => {
    it("exposes MetricsSnapshot publicly when METRICS_TOKEN is unset", async () => {
      const metrics = new MetricsCollector();
      await handleRequest(
        new Request("https://push.example.com/topic_metrics_test/hello"),
        env,
        undefined,
        { metrics },
      );

      const resp = await handleRequest(
        new Request("https://push.example.com/metrics"),
        env,
        undefined,
        { metrics },
      );
      expect(resp.status).toBe(200);
      const snap = (await resp.json()) as MetricsSnapshot;
      expect(snap.requests_total).toBe(1);
      expect(snap.in_flight).toBe(0);
      expect(snap.status_total.mock).toBe(1);
    });

    it("protects GET /metrics with constant-time Bearer token when METRICS_TOKEN is set", async () => {
      const securedEnv: AppEnv = { ...env, METRICS_TOKEN: "super-secret-metrics-token" };

      const noAuth = await handleRequest(
        new Request("https://push.example.com/metrics"),
        securedEnv,
      );
      expect(noAuth.status).toBe(401);

      const wrongAuth = await handleRequest(
        new Request("https://push.example.com/metrics", {
          headers: { Authorization: "Bearer wrong-token" },
        }),
        securedEnv,
      );
      expect(wrongAuth.status).toBe(401);

      const validAuth = await handleRequest(
        new Request("https://push.example.com/metrics", {
          headers: { Authorization: "Bearer super-secret-metrics-token" },
        }),
        securedEnv,
      );
      expect(validAuth.status).toBe(200);
    });

    it("records transport timeouts in metrics snapshot", async () => {
      const { serviceAccount } = await generateTestRsaServiceAccount();
      const testEnv: AppEnv = {
        ...env,
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount),
      };
      const metrics = new MetricsCollector();

      const timeoutFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://oauth2.googleapis.com/token") {
          return Response.json({ access_token: "tok_timeout_test", expires_in: 3600 });
        }
        const err = new Error("The operation timed out");
        err.name = "TimeoutError";
        throw err;
      };

      const resp = await handleRequest(
        new Request("https://push.example.com/topic_timeout_check/hello"),
        testEnv,
        undefined,
        { metrics, fetchImpl: timeoutFetch },
      );
      expect(resp.status).toBe(500);

      const snap = metrics.snapshot();
      expect(snap.requests_total).toBe(1);
      expect(snap.in_flight).toBe(0);
      expect(snap.timeouts_total).toBe(1);
      expect(snap.status_total.transport_error).toBe(1);
    });
  });
});
