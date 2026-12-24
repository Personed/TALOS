import { createHash, createHmac } from "node:crypto";
import { type BlobStore, badBlobRange, readableRange } from "./blob";

/** The HTTP transport (global `fetch` by default; a fake S3 server in tests). */
export type S3Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Settings of an S3-compatible bucket (R2, AWS S3, MinIO, Wasabi…). */
export interface S3Settings {
  /** `https://<account>.r2.cloudflarestorage.com`, `https://s3.us-east-1.amazonaws.com`… */
  endpoint: string;
  /** `auto` for R2. */
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** `https://endpoint/bucket/key` instead of `https://bucket.endpoint/key`. */
  pathStyle: boolean;
}

/** How long a streamed object may take: the whole read, at the pace of whoever receives it. */
const STREAM_TIMEOUT_MS = 10 * 60_000;
/** How long a file sent from disk may take: 2 GB at a little over 1 MB/s (a single PUT takes up to 5 GB). */
const PUT_FILE_TIMEOUT_MS = 30 * 60_000;

export type StorageErrorCode =
  | "auth"
  | "bucket_missing"
  | "region"
  | "permission"
  | "network"
  | "not_found"
  | "invalid_endpoint"
  /** The bucket refused the part a `Range` asked for (its `416`): the object is shorter than the caller believed. */
  | "range_not_satisfiable"
  | "other";

/** A storage failure with a code the app can explain ("The key was not accepted"…). */
export class StorageError extends Error {
  constructor(
    readonly code: StorageErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "StorageError";
  }
}

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding, as SigV4 wants it. */
const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (path: string) => path.split("/").map(enc).join("/");

function amzDates(now: Date) {
  const iso = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, ""); // 20261014T120000Z
  return { amzDate: iso, date: iso.slice(0, 8) };
}

function signingKey(secret: string, date: string, region: string) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), "s3"), "aws4_request");
}

/** SigV4 signature of a canonical request. */
function signature(settings: S3Settings, canonicalRequest: string, amzDate: string, date: string) {
  const scope = `${date}/${settings.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const key = signingKey(settings.secretAccessKey, date, settings.region);
  return createHmac("sha256", key).update(stringToSign).digest("hex");
}

const canonicalQuery = (query: Record<string, string>) =>
  Object.keys(query)
    .sort()
    .map((k) => `${enc(k)}=${enc(query[k] ?? "")}`)
    .join("&");

// Vertra requires an extension on each object. Keep the workspace prefix and the
// logical key in the database unchanged. Escape the suffix itself to avoid aliases.
const VERTRA_SUFFIX = ".talos.bin";
const VERTRA_PUT_LIMIT = 100_000_000;
const PART_BYTES = 8 * 1024 * 1024;
function vertraKey(key: string) {
  if (!key) return key;
  const name = key.slice(key.lastIndexOf("/") + 1);
  return !name.includes(".") || name.endsWith(VERTRA_SUFFIX) ? key + VERTRA_SUFFIX : key;
}
const logicalKey = (key: string) => (key.endsWith(VERTRA_SUFFIX) ? key.slice(0, -VERTRA_SUFFIX.length) : key);

/** Where a key lives: host and path, path-style or virtual-hosted. */
function locate(s: S3Settings, key: string) {
  const base = new URL(s.endpoint);
  const objectPath = key ? `/${encodePath(key)}` : "/";
  if (s.pathStyle) {
    const prefix = base.pathname.replace(/\/$/, "");
    return { origin: base.origin, host: base.host, path: `${prefix}/${enc(s.bucket)}${key ? objectPath : "/"}` };
  }
  const host = `${s.bucket}.${base.host}`;
  return { origin: `${base.protocol}//${host}`, host, path: objectPath };
}

function decodeXml(s: string) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const AUTH_CODES = ["InvalidAccessKeyId", "SignatureDoesNotMatch", "InvalidToken", "ExpiredToken"];
const REGION_CODES = ["AuthorizationHeaderMalformed", "PermanentRedirect", "IllegalLocationConstraintException"];

/** Turns an S3 error response into a StorageError with a clear code. */
export function s3Error(status: number, body: string): StorageError {
  const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1] ?? "";
  const message = decodeXml(/<Message>([^<]*)<\/Message>/.exec(body)?.[1] ?? "");
  const text = `${code || `HTTP ${status}`}${message ? `: ${message}` : ""}`;
  if (AUTH_CODES.includes(code) || status === 401) return new StorageError("auth", text, status);
  if (code === "NoSuchBucket") return new StorageError("bucket_missing", text, status);
  if (REGION_CODES.includes(code) || status === 301) return new StorageError("region", text, status);
  if (code === "AccessDenied" || status === 403) return new StorageError("permission", text, status);
  if (code === "NoSuchKey" || status === 404) return new StorageError("not_found", text, status);
  // A part past the object's end (`InvalidRange`): the caller's range, not a failure of the bucket, and it has to
  // come back as the `416` it is rather than as an unexpected error.
  if (code === "InvalidRange" || status === 416) {
    return new StorageError("range_not_satisfiable", text, 416);
  }
  return new StorageError("other", text, status);
}

/**
 * A minimal S3 client (SigV4 over `fetch`): put, get, delete, list and
 * presigned GET. No SDK, so the transport can be swapped in tests.
 */
export function createS3BlobStore(
  settings: S3Settings,
  options: { fetch?: S3Fetch; now?: () => Date; timeoutMs?: number } = {},
): BlobStore {
  const http: S3Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? (() => new Date());
  let endpoint: URL;
  try {
    endpoint = new URL(settings.endpoint);
  } catch {
    throw new StorageError("invalid_endpoint", "The endpoint is not a valid URL");
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:")
    throw new StorageError("invalid_endpoint", "The endpoint must be an https URL");

  const vertra = endpoint.origin === "https://s3.vertracloud.dev" && settings.bucket === "private";
  const address = (key: string) => locate(settings, vertra ? vertraKey(key) : key);

  async function send(
    method: "GET" | "PUT" | "DELETE" | "HEAD" | "POST",
    key: string,
    init: {
      query?: Record<string, string>;
      body?: Uint8Array | Blob;
      /** The body's SHA-256 (hex) when it was counted already: a file read from disk as it is sent. */
      payloadHash?: string;
      contentType?: string;
      timeoutMs?: number;
      /** Caller-managed abort signal (used by `get` so header timeout and body download timeout are separate). */
      signal?: AbortSignal;
      /** Extra request headers, signed on the request (S3's `Range`, for one). */
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const { origin, host, path } = address(key);
    const query = init.query ?? {};
    const { amzDate, date } = amzDates(now());
    const payloadHash = init.payloadHash ?? sha256Hex(init.body instanceof Uint8Array ? init.body : new Uint8Array());
    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...(init.contentType ? { "content-type": init.contentType } : {}),
      ...(init.headers ?? {}),
    };
    const names = Object.keys(headers).sort();
    const canonicalHeaders = names.map((n) => `${n}:${String(headers[n]).trim()}\n`).join("");
    const signedHeaders = names.join(";");
    const qs = canonicalQuery(query);
    const canonicalRequest = [method, path, qs, canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const credential = `${settings.accessKeyId}/${date}/${settings.region}/s3/aws4_request`;
    const signed = signature(settings, canonicalRequest, amzDate, date);
    const fields = [`Credential=${credential}`, `SignedHeaders=${signedHeaders}`, `Signature=${signed}`];
    const authorization = `AWS4-HMAC-SHA256 ${fields.join(", ")}`;
    // `host` is signed but set by the transport.
    const sendHeaders = Object.fromEntries(Object.entries(headers).filter(([n]) => n !== "host"));
    try {
      return await http(`${origin}${path}${qs ? `?${qs}` : ""}`, {
        method,
        headers: { ...sendHeaders, authorization },
        body: init.body,
        redirect: "manual",
        signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? options.timeoutMs ?? 15_000),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new StorageError("network", `Could not reach the storage endpoint: ${reason}`);
    }
  }

  const fail = async (res: Response) => s3Error(res.status, await res.text().catch(() => ""));

  // Only Vertra needs multipart below the existing 2 GiB file limit. Use
  // the same signed, guarded transport and keep at most one part in flight.
  async function multipart(key: string, source: Uint8Array | Blob, contentType: string, expectedHash?: string) {
    const created = await send("POST", key, { query: { uploads: "" }, contentType });
    if (!created.ok) throw await fail(created);
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(await created.text())?.[1];
    if (!id) throw new StorageError("other", "S3 did not return an upload ID");
    const uploadId = decodeXml(id);
    try {
      const parts: string[] = [];
      const size = source instanceof Uint8Array ? source.byteLength : source.size;
      const hash = expectedHash === undefined ? undefined : createHash("sha256");
      for (let at = 0; at < size; at += PART_BYTES) {
        const end = Math.min(size, at + PART_BYTES);
        const body =
          source instanceof Uint8Array
            ? source.subarray(at, end)
            : new Uint8Array(await source.slice(at, end).arrayBuffer());
        if (body.byteLength !== end - at) throw new StorageError("other", "Short read during multipart upload");
        hash?.update(body);
        const partNumber = String(parts.length + 1);
        const response = await send("PUT", key, {
          query: { partNumber, uploadId },
          body,
          timeoutMs: PUT_FILE_TIMEOUT_MS,
        });
        if (!response.ok) throw await fail(response);
        const tag = response.headers.get("etag");
        if (!tag) throw new StorageError("other", "S3 did not return a part ETag");
        const safe = tag.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        parts.push(`<Part><PartNumber>${partNumber}</PartNumber><ETag>${safe}</ETag></Part>`);
      }
      if (hash && hash.digest("hex") !== expectedHash)
        throw new StorageError("other", "File changed during multipart upload");
      const body = new TextEncoder().encode(`<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`);
      const result = await send("POST", key, {
        query: { uploadId },
        body,
        contentType: "application/xml",
        timeoutMs: PUT_FILE_TIMEOUT_MS,
      });
      const xml = await result.text();
      // S3 can report an error inside a 200 response during final assembly.
      if (!result.ok || /<Error[ >]/.test(xml) || !/<CompleteMultipartUploadResult[ >]/.test(xml)) {
        throw s3Error(result.status, xml);
      }
    } catch (error) {
      await send("DELETE", key, { query: { uploadId } }).catch(() => undefined);
      throw error;
    }
  }

  async function object(key: string, timeoutMs?: number, signal?: AbortSignal) {
    const res = await send("GET", key, { ...(timeoutMs ? { timeoutMs } : {}), ...(signal ? { signal } : {}) });
    if (res.status === 404) {
      const err = await fail(res);
      if (err.code === "not_found") return null;
      throw err;
    }
    if (!res.ok) throw await fail(res);
    return res;
  }

  return {
    kind: "s3",
    async put(key, body, { contentType }) {
      if (vertra && body.byteLength > VERTRA_PUT_LIMIT) return multipart(key, body, contentType);
      // 15 s is for a small object; a large one gets a second more for every 256 KB.
      const timeoutMs = (options.timeoutMs ?? 15_000) + Math.ceil(body.byteLength / (256 * 1024)) * 1000;
      const res = await send("PUT", key, { body, contentType, timeoutMs });
      if (!res.ok) throw await fail(res);
    },
    async putFile(key, path, { contentType, sha256, size }) {
      if (vertra && size > VERTRA_PUT_LIMIT) {
        const file = Bun.file(path);
        if (file.size !== size) throw new StorageError("other", "File size changed before multipart upload");
        return multipart(key, file, contentType, sha256);
      }
      const res = await send("PUT", key, {
        body: Bun.file(path),
        payloadHash: sha256,
        contentType,
        timeoutMs: PUT_FILE_TIMEOUT_MS,
      });
      if (!res.ok) throw await fail(res);
    },
    async get(key) {
      // Headers fail fast under the short request timeout; once headers arrive, reading a large body gets the full
      // stream timeout so a 200+ MB video isn't aborted mid-download.
      const headerMs = options.timeoutMs ?? 15_000;
      const bodyMs = Math.max(headerMs, STREAM_TIMEOUT_MS);
      const controller = new AbortController();
      let timer = setTimeout(
        () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
        headerMs,
      );
      try {
        const res = await object(key, undefined, controller.signal);
        if (!res) return null;
        clearTimeout(timer);
        timer = setTimeout(
          () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
          bodyMs,
        );
        try {
          return {
            body: new Uint8Array(await res.arrayBuffer()),
            contentType: res.headers.get("content-type") ?? "application/octet-stream",
          };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new StorageError("network", `Could not read the stored object: ${reason}`);
        }
      } finally {
        clearTimeout(timer);
      }
    },
    async stream(key) {
      return (await object(key, STREAM_TIMEOUT_MS))?.body ?? null;
    },
    async streamRange(key, start, end) {
      if (!readableRange(start, end)) throw badBlobRange(start, end);
      // The time limit is the whole transfer's: a long part of a large video comes over minutes on a slow phone.
      const res = await send("GET", key, { headers: { range: `bytes=${start}-${end}` }, timeoutMs: STREAM_TIMEOUT_MS });
      if (res.status === 404) {
        const err = await fail(res);
        if (err.code === "not_found") return null;
        throw err;
      }
      if (!res.ok) throw await fail(res);
      const total = Number(/\/\s*(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1]);
      // A store that ignored the `Range` (a whole `200`) is read by `getRange` instead, which cuts the part out.
      if (res.status !== 206 || !res.body || !Number.isFinite(total)) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      return { stream: res.body, contentType: res.headers.get("content-type") ?? "application/octet-stream", total };
    },
    async getRange(key, start, end) {
      if (!readableRange(start, end)) throw badBlobRange(start, end);
      // S3 answers a `Range` with just that part, so a player's jump reads a chunk and never the whole object.
      const res = await send("GET", key, { headers: { range: `bytes=${start}-${end}` } });
      if (res.status === 404) {
        const err = await fail(res);
        if (err.code === "not_found") return null;
        throw err;
      }
      if (!res.ok) throw await fail(res);
      // `Content-Range: bytes a-b/total` names the object's whole size; the part's length is its body.
      const total = Number(/\/\s*(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1]);
      const body = new Uint8Array(await res.arrayBuffer());
      // A bucket behind a proxy (or a store that ignores `Range`) may answer `200` with the whole object: the part is
      // cut out here, so every store's `getRange` always answers the bytes it was asked for.
      if (res.status !== 206) {
        return {
          body: body.subarray(start, end + 1),
          contentType: res.headers.get("content-type") ?? "application/octet-stream",
          total: body.length,
        };
      }
      return {
        body,
        contentType: res.headers.get("content-type") ?? "application/octet-stream",
        total: Number.isFinite(total) ? total : end + 1,
      };
    },
    async delete(key) {
      const res = await send("DELETE", key);
      if (!res.ok && res.status !== 404) throw await fail(res);
    },
    async list(prefix, limit = 1000) {
      const res = await send("GET", "", {
        query: { "list-type": "2", prefix, "max-keys": String(Math.min(1000, limit)) },
      });
      if (!res.ok) throw await fail(res);
      const xml = await res.text();
      return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)]
        .map((m) => decodeXml(m[1] ?? ""))
        .map((key) => (vertra ? logicalKey(key) : key))
        .filter((key) => !vertra || key.startsWith(prefix))
        .slice(0, limit);
    },
    async signedUrl(key, { expiresInSeconds, filename }) {
      const { origin, host, path } = address(key);
      const { amzDate, date } = amzDates(now());
      const expires = Math.max(1, Math.min(604_800, Math.round(expiresInSeconds)));
      const safeName = filename?.replace(/["\\\r\n]/g, "_");
      const query: Record<string, string> = {
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
        "X-Amz-Credential": `${settings.accessKeyId}/${date}/${settings.region}/s3/aws4_request`,
        "X-Amz-Date": amzDate,
        "X-Amz-Expires": String(expires),
        "X-Amz-SignedHeaders": "host",
        ...(safeName ? { "response-content-disposition": `attachment; filename="${safeName}"` } : {}),
      };
      const qs = canonicalQuery(query);
      const canonicalRequest = ["GET", path, qs, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
      return `${origin}${path}?${qs}&X-Amz-Signature=${signature(settings, canonicalRequest, amzDate, date)}`;
    },
  };
}
