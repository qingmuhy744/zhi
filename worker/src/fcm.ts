import { fcmMetrics, type MetricsCollector } from "./metrics";
import { getEffectiveGroup, type PushRequest, type RuntimeSecrets } from "./types";

// Keep channel IDs in sync with server/internal/push/fcm.go and
// android/app/src/main/java/com/zhi/app/service/ZhiFirebaseMessagingService.kt.
export const DEFAULT_NOTIFICATION_CHANNEL_ID = "zhi_channel_default_v4";
export const URGENT_NOTIFICATION_CHANNEL_ID = "zhi_channel_urgent_v4";
export const GROUP_NOTIFICATION_CHANNEL_PREFIX = "zhi_group_";

const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const OAUTH_TIMEOUT_MS = 10_000;
const FCM_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_BUFFER_MS = 300_000;

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri: string;
}

export type ServiceAccountResolution =
  | { status: "unconfigured" }
  | { status: "configured"; account: ServiceAccount }
  | { status: "invalid"; reason: string };

interface CachedAccessToken {
  cacheKey: string;
  accessToken: string;
  expiresAtMs: number;
}

// Isolate-local plain-value cache (never stores in-flight Promises or I/O handles).
let cachedAccessToken: CachedAccessToken | null = null;

export function clearTokenCache(): void {
  cachedAccessToken = null;
}

export function systemNotificationChannelId(req: PushRequest): string {
  if (req.level === "timeSensitive") {
    return URGENT_NOTIFICATION_CHANNEL_ID;
  }
  const group = getEffectiveGroup(req);
  if (group) {
    return `${GROUP_NOTIFICATION_CHANNEL_PREFIX}${group}`;
  }
  return DEFAULT_NOTIFICATION_CHANNEL_ID;
}

function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, "\n").trim();
}

export function resolveServiceAccount(env: RuntimeSecrets): ServiceAccountResolution {
  const rawJson = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return { status: "invalid", reason: "FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "invalid", reason: "FIREBASE_SERVICE_ACCOUNT_JSON must be a JSON object" };
    }
    const obj = parsed as Record<string, unknown>;
    const projectId = typeof obj.project_id === "string" ? obj.project_id.trim() : "";
    const clientEmail = typeof obj.client_email === "string" ? obj.client_email.trim() : "";
    const privateKey = typeof obj.private_key === "string" ? normalizePem(obj.private_key) : "";
    const tokenUri =
      typeof obj.token_uri === "string" && obj.token_uri.trim()
        ? obj.token_uri.trim()
        : DEFAULT_TOKEN_URI;

    if (!projectId || !clientEmail || !privateKey) {
      return {
        status: "invalid",
        reason: "FIREBASE_SERVICE_ACCOUNT_JSON must include project_id, client_email, and private_key",
      };
    }

    return {
      status: "configured",
      account: {
        project_id: projectId,
        client_email: clientEmail,
        private_key: privateKey,
        token_uri: tokenUri,
      },
    };
  }

  const projectId = env.FCM_PROJECT_ID?.trim() || "";
  const clientEmail = env.FCM_CLIENT_EMAIL?.trim() || "";
  const privateKey = env.FCM_PRIVATE_KEY ? normalizePem(env.FCM_PRIVATE_KEY) : "";

  if (!projectId && !clientEmail && !privateKey) {
    return { status: "unconfigured" };
  }

  if (!projectId || !clientEmail || !privateKey) {
    return {
      status: "invalid",
      reason: "FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY must all be set together",
    };
  }

  return {
    status: "configured",
    account: {
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKey,
      token_uri: DEFAULT_TOKEN_URI,
    },
  };
}

export function isFcmConfigured(env: RuntimeSecrets): boolean {
  return resolveServiceAccount(env).status === "configured";
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeString(str: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function pemToPkcs8Bytes(pem: string): ArrayBuffer {
  const b64 = normalizePem(pem)
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!b64) {
    throw new Error("empty PKCS#8 private key");
  }
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function createSignedJwt(
  sa: ServiceAccount,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const header = base64UrlEncodeString(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncodeString(
    JSON.stringify({
      iss: sa.client_email,
      scope: FCM_SCOPE,
      aud: sa.token_uri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );

  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8Bytes(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );

  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;
}

export function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = "name" in err ? String(err.name) : "";
  return name === "TimeoutError" || name === "AbortError";
}

export async function getAccessToken(
  sa: ServiceAccount,
  options?: { forceRefresh?: boolean; fetchImpl?: typeof fetch },
): Promise<string> {
  const forceRefresh = options?.forceRefresh ?? false;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const cacheKey = `${sa.project_id}:${sa.client_email}`;
  const nowMs = Date.now();

  if (
    !forceRefresh &&
    cachedAccessToken &&
    cachedAccessToken.cacheKey === cacheKey &&
    cachedAccessToken.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > nowMs
  ) {
    return cachedAccessToken.accessToken;
  }

  const assertion = await createSignedJwt(sa, Math.floor(nowMs / 1000));
  const resp = await fetchImpl(sa.token_uri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const errText = (await resp.text()).slice(0, 512);
    throw new Error(`failed to obtain FCM access token (${resp.status}): ${errText}`);
  }

  const data = (await resp.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error("OAuth2 response missing access_token");
  }

  const expiresInSec =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : 3600;

  cachedAccessToken = {
    cacheKey,
    accessToken: data.access_token,
    expiresAtMs: nowMs + expiresInSec * 1000,
  };

  return data.access_token;
}

export function buildFcmPayload(
  targetKey: "token" | "topic",
  targetVal: string,
  req: PushRequest,
  nowMs: number = Date.now(),
): Record<string, unknown> {
  const title = req.title || "Zhi";
  const group = getEffectiveGroup(req);

  const dataPayload: Record<string, string> = {
    title,
    body: req.body || "",
    group,
    icon: req.icon || "",
    image: req.image || "",
    sound: req.sound || "",
    url: req.url || "",
    copy: req.copy || "",
    badge: String(req.badge ?? 0),
    level: req.level || "",
    timestamp: String(nowMs),
  };

  if (req.collapse_key) {
    dataPayload.collapse_key = req.collapse_key;
  }
  if (req.actions) {
    dataPayload.actions = req.actions;
  }
  if (req.isArchive !== undefined) {
    dataPayload.isArchive = String(req.isArchive);
  }
  if (req.ciphertext) {
    dataPayload.ciphertext = req.ciphertext;
  }
  if (req.iv) {
    dataPayload.iv = req.iv;
  }

  const androidConfig: Record<string, unknown> = {
    priority: "HIGH",
  };
  if (req.collapse_key) {
    androidConfig.collapse_key = req.collapse_key;
  }
  if (req.ttl !== undefined && req.ttl >= 0) {
    androidConfig.ttl = `${req.ttl}s`;
  }

  const msgPayload: Record<string, unknown> = {
    [targetKey]: targetVal,
    data: dataPayload,
    android: androidConfig,
  };

  if (req.system_notify === 1) {
    const channelId = systemNotificationChannelId(req);

    let notificationTitle = title;
    let notificationBody = req.body || "";
    if (req.ciphertext) {
      if (!req.title) {
        notificationTitle = "Zhi";
      }
      notificationBody = "收到一条端到端加密消息";
    }

    const androidNotification: Record<string, unknown> = {
      channel_id: channelId,
      sound: "default",
      default_vibrate_timings: true,
    };
    if (req.image) {
      androidNotification.image = req.image;
    }
    androidConfig.notification = androidNotification;

    const notificationMap: Record<string, string> = {
      title: notificationTitle,
      body: notificationBody,
    };
    if (req.image) {
      notificationMap.image = req.image;
    }
    msgPayload.notification = notificationMap;
  }

  return { message: msgPayload };
}

export interface DispatchOptions {
  metrics?: MetricsCollector;
  fetchImpl?: typeof fetch;
}

export async function dispatchPush(
  env: RuntimeSecrets,
  targetKey: "token" | "topic",
  targetVal: string,
  req: PushRequest,
  options?: DispatchOptions,
): Promise<{ mode: "fcm" | "mock" }> {
  const metrics = options?.metrics ?? fcmMetrics;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const finish = metrics.begin();

  let status = "transport_error";
  let timedOut = false;

  try {
    const resolved = resolveServiceAccount(env);

    if (resolved.status === "unconfigured") {
      console.log(
        JSON.stringify({
          level: "info",
          event: "fcm_mock_push",
          target_type: targetKey,
          encrypted: Boolean(req.ciphertext),
          has_image: Boolean(req.image),
          ttl: req.ttl ?? null,
          system_notify: req.system_notify ?? 0,
        }),
      );
      status = "mock";
      return { mode: "mock" };
    }

    if (resolved.status === "invalid") {
      status = "auth_error";
      throw new Error(`Invalid Firebase service account configuration: ${resolved.reason}`);
    }

    const sa = resolved.account;

    let accessToken: string;
    try {
      accessToken = await getAccessToken(sa, { forceRefresh: false, fetchImpl });
    } catch (err) {
      status = "auth_error";
      timedOut = isTimeoutError(err);
      throw err;
    }

    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;
    const body = JSON.stringify(buildFcmPayload(targetKey, targetVal, req));

    const sendOnce = (token: string): Promise<Response> =>
      fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(FCM_TIMEOUT_MS),
      });

    let resp: Response;
    try {
      resp = await sendOnce(accessToken);
      if (resp.status === 401) {
        // Consume/cancel the first body so no stream stays dangling, then refresh once.
        await resp.body?.cancel();
        try {
          accessToken = await getAccessToken(sa, { forceRefresh: true, fetchImpl });
        } catch (err) {
          status = "auth_error";
          timedOut = isTimeoutError(err);
          throw err;
        }
        resp = await sendOnce(accessToken);
      }
    } catch (err) {
      if (status !== "auth_error") {
        timedOut = isTimeoutError(err);
      }
      throw err;
    }

    status = String(resp.status);
    if (!resp.ok) {
      const respText = (await resp.text()).slice(0, 1024);
      throw new Error(`FCM server responded with ${resp.status}: ${respText}`);
    }

    // Drain body cleanly to reuse connection pool
    await resp.body?.cancel();

    console.log(
      JSON.stringify({
        level: "info",
        event: "fcm_push_succeeded",
        target_type: targetKey,
        encrypted: Boolean(req.ciphertext),
        system_notify: req.system_notify ?? 0,
      }),
    );

    return { mode: "fcm" };
  } finally {
    finish(status, timedOut);
  }
}
