export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function errorJson(message: string, status = 400, extra: Record<string, unknown> = {}): Response {
  return json({ ok: false, error: message, ...extra }, { status });
}

export function isHttpsRequest(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}

/**
 * 写接口的同源校验。浏览器对 POST/PUT/DELETE 的 fetch 一定会带 Origin，
 * 两个头都缺失时按跨站处理（本站没有非浏览器客户端）。
 */
export function verifySameOriginCsrf(request: Request): string | null {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;

  const expectedOrigin = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin) {
    return origin === expectedOrigin ? null : "跨站请求已被拒绝（Origin 不匹配）。";
  }

  const referer = request.headers.get("Referer");
  if (!referer) return "跨站请求已被拒绝（缺少 Origin / Referer）。";
  try {
    return new URL(referer).origin === expectedOrigin ? null : "跨站请求已被拒绝（Referer 不匹配）。";
  } catch {
    return "跨站请求已被拒绝。";
  }
}

/** 单张照片压缩后的上限（字节）。前端压到 ≤ 320KB，服务端留余量。 */
export const MAX_IMAGE_BYTES = 520 * 1024;
/** 单次提交最多附带的新照片数。 */
export const MAX_PENDING_PHOTOS = 6;
/**
 * 事件写接口的请求体上限：照片以 base64 data URL 传输（体积 ×4/3），
 * 再给事件正文留 256KB。
 */
export const MAX_EVENT_BODY_BYTES =
  MAX_PENDING_PHOTOS * Math.ceil((MAX_IMAGE_BYTES * 4) / 3 + 64) + 256 * 1024;
/** 不带照片的写接口（分支、元信息）上限。 */
export const MAX_SMALL_BODY_BYTES = 256 * 1024;

export async function readJsonBody<T>(request: Request, maxBytes: number = MAX_SMALL_BODY_BYTES): Promise<T> {
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!contentType.includes("application/json")) {
    throw new HttpError(415, "请求体需为 JSON（Content-Type: application/json）。");
  }

  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "请求体过大，请减少照片数量或压缩后再提交。");
  }

  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new HttpError(413, "请求体过大，请减少照片数量或压缩后再提交。");
  }
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T;
  } catch {
    throw new HttpError(400, "请求体不是合法的 JSON。");
  }
}

export class HttpError extends Error {
  status: number;
  extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function handleApiError(err: unknown): Response {
  if (err instanceof HttpError) {
    return errorJson(err.message, err.status, err.extra);
  }
  // 非预期异常只写日志，不把内部细节返回给前端
  console.error("Unhandled API error:", err);
  return errorJson("服务器内部错误，请稍后重试。", 500);
}
