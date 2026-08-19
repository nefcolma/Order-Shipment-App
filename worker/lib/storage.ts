export interface StoredFileMeta {
  key: string;
  size: number;
}

export async function uploadFile(
  bucket: R2Bucket,
  key: string,
  data: ArrayBuffer | Uint8Array | ReadableStream,
  contentType?: string,
): Promise<StoredFileMeta> {
  const obj = await bucket.put(key, data, contentType ? { httpMetadata: { contentType } } : undefined);
  return { key, size: obj?.size ?? 0 };
}

export function downloadFile(bucket: R2Bucket, key: string): Promise<R2ObjectBody | null> {
  return bucket.get(key);
}

export function deleteFile(bucket: R2Bucket, key: string): Promise<void> {
  return bucket.delete(key);
}

/** Joins path segments and strips leading/trailing slashes from each. */
export function buildStorageKey(...parts: string[]): string {
  return parts
    .map((p) => p.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/");
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Buffer.from(digest).toString("hex");
}
