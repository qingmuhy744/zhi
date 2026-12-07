export interface RuntimeSecrets {
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FCM_PROJECT_ID?: string;
  FCM_CLIENT_EMAIL?: string;
  FCM_PRIVATE_KEY?: string;
  METRICS_TOKEN?: string;
}

export type AppEnv = Env & RuntimeSecrets;

export interface PushRequest {
  device_key?: string;
  topic?: string;
  title?: string;
  body?: string;
  group?: string;
  category?: string;
  icon?: string;
  image?: string;
  sound?: string;
  url?: string;
  copy?: string;
  badge?: number;
  level?: string;
  collapse_key?: string;
  ttl?: number;
  actions?: string;
  system_notify?: number;
  isArchive?: number;
  ciphertext?: string;
  iv?: string;
}

export interface DeviceRecord {
  key: string;
  fcm_token: string;
  device_name: string;
  created_at: string;
  updated_at: string;
}

export interface CommonResponse<T = unknown> {
  code: number;
  message: string;
  data?: T;
  timestamp: number;
}

export interface MetricsSnapshot {
  requests_total: number;
  in_flight: number;
  concurrency_waits_total: number;
  timeouts_total: number;
  duration_count: number;
  duration_sum_ms: number;
  duration_max_ms: number;
  status_total: Record<string, number>;
}

export function getEffectiveGroup(req: PushRequest): string {
  if (req.group && req.group.length > 0) {
    return req.group;
  }
  return req.category || "";
}
