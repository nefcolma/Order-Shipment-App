const BASE = "/api/v1";

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    const b = body as { message?: unknown; error?: unknown } | null;
    const message =
      typeof b?.message === "string" ? b.message : typeof b?.error === "string" ? b.error : `Request failed (${status})`;
    super(message);
    this.status = status;
    this.body = body;
  }
}

export interface RequestOptions {
  /** Abort and throw a clear ApiError if the server hasn't answered by then (never leave a button hanging). */
  timeoutMs?: number;
}

async function request<T>(path: string, options: RequestInit = {}, extra: RequestOptions = {}): Promise<T> {
  const isForm = options.body instanceof FormData;
  const controller = extra.timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), extra.timeoutMs) : null;
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...options,
      credentials: "include",
      signal: controller?.signal,
      headers: isForm ? options.headers : { "Content-Type": "application/json", ...(options.headers ?? {}) },
    });
  } catch (err) {
    if (controller?.signal.aborted) {
      throw new ApiError(0, { message: `The server didn't answer within ${Math.round((extra.timeoutMs ?? 0) / 1000)} seconds.` });
    }
    throw new ApiError(0, { message: err instanceof Error && err.message ? `Network problem: ${err.message}` : "Network problem." });
  } finally {
    if (timer) clearTimeout(timer);
  }

  const contentType = res.headers.get("content-type") ?? "";
  const body = contentType.includes("application/json") ? await res.json().catch(() => null) : null;

  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, data?: unknown, extra?: RequestOptions) =>
    request<T>(path, { method: "POST", body: data !== undefined ? JSON.stringify(data) : undefined }, extra),
  postForm: <T>(path: string, form: FormData) => request<T>(path, { method: "POST", body: form }),
  patch: <T>(path: string, data?: unknown) => request<T>(path, { method: "PATCH", body: data !== undefined ? JSON.stringify(data) : undefined }),
  delete: <T>(path: string, data?: unknown) => request<T>(path, { method: "DELETE", body: data !== undefined ? JSON.stringify(data) : undefined }),
};
