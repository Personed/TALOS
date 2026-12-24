import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createS3BlobStore, type S3Fetch } from "../src/s3";
import { createFakeS3 } from "../src/s3-fake";

const host = "s3.vertracloud.dev";
const settings = {
  endpoint: "https://" + host,
  bucket: "private",
  region: "auto",
  accessKeyId: "test",
  secretAccessKey: "test-fixture",
  pathStyle: true,
};
const file = "talos/team/artifacts/a/v1";
const mime = "application/octet-stream";

test("Vertra names round trip on reads, ranges, listings and deletion without aliases", async () => {
  const fake = createFakeS3({ ...settings, host, buckets: ["private"] });
  const store = createS3BlobStore(settings, { fetch: fake.fetch });
  const keys = [file, file + ".bin", file + ".talos.bin", file + ".light.mp4"];
  for (const [i, key] of keys.entries()) await store.put(key, new Uint8Array([0, i]), { contentType: mime });
  expect([...(fake.buckets.get("private")?.keys() ?? [])]).toEqual([
    file + ".talos.bin",
    file + ".bin",
    file + ".talos.bin.talos.bin",
    file + ".light.mp4",
  ]);
  expect(await store.list("talos/team/")).toEqual(keys);
  expect(await store.list(file + ".")).toEqual(keys.slice(1));
  for (const [i, key] of keys.entries()) {
    expect((await store.getRange?.(key, 1, 1))?.body[0]).toBe(i);
    expect(new Uint8Array(await new Response(await store.stream?.(key)).arrayBuffer())[1]).toBe(i);
    await store.delete(key);
  }
  expect(await store.list("talos/team/")).toEqual([]);
});

test("other S3 endpoints keep extensionless keys", async () => {
  const other = "s3.example.org";
  const fake = createFakeS3({ ...settings, host: other, buckets: ["private"] });
  const store = createS3BlobStore({ ...settings, endpoint: "https://" + other }, { fetch: fake.fetch });
  await store.put(file, new Uint8Array([1]), { contentType: mime });
  expect(fake.buckets.get("private")?.has(file)).toBe(true);
});

function multipart(failAt: "part" | "complete" | "none") {
  let initiated = false;
  let aborted = false;
  let completed = false;
  let sent = 0;
  let part = 0;
  const fetch: S3Fetch = async (input, init) => {
    const url = new URL(input);
    expect(url.pathname).toBe("/private/" + file + ".talos.bin");
    expect(init.redirect).toBe("manual");
    if (url.searchParams.has("uploads") && init.method === "POST") {
      initiated = true;
      return new Response(
        "<InitiateMultipartUploadResult><UploadId>id+1/2=</UploadId></InitiateMultipartUploadResult>",
      );
    }
    expect(initiated).toBe(true);
    expect(url.searchParams.get("uploadId")).toBe("id+1/2=");
    if (init.method === "DELETE") {
      aborted = true;
      return new Response(null, { status: 204 });
    }
    if (init.method === "PUT") {
      part++;
      expect(url.searchParams.get("partNumber")).toBe(String(part));
      if (part === 2 && failAt === "part")
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      const body = init.body as Uint8Array;
      expect(body.length).toBeLessThanOrEqual(16 * 1024 * 1024);
      expect(new Headers(init.headers).get("x-amz-content-sha256")).toBe(
        createHash("sha256").update(body).digest("hex"),
      );
      sent += body.length;
      return new Response(null, { headers: { etag: '"part-' + part + '"' } });
    }
    const xml = await new Response(init.body).text();
    expect(xml).toContain("<PartNumber>1</PartNumber>");
    expect(xml).toContain("part-" + part);
    if (failAt === "complete") return new Response("<Error><Code>InternalError</Code></Error>");
    completed = true;
    return new Response("<CompleteMultipartUploadResult><ETag>ok</ETag></CompleteMultipartUploadResult>");
  };
  return { fetch, status: () => ({ initiated, aborted, completed, sent }) };
}

test("large private objects use multipart uploads and abort failed parts and embedded completion errors", async () => {
  const size = 100_000_001;
  const data = new Uint8Array(size);
  const ok = multipart("none");
  await createS3BlobStore(settings, { fetch: ok.fetch }).put(file, data, { contentType: mime });
  expect(ok.status()).toEqual({ initiated: true, completed: true, aborted: false, sent: size });
  for (const failAt of ["part", "complete"] as const) {
    const m = multipart(failAt);
    await expect(
      createS3BlobStore(settings, { fetch: m.fetch }).put(file, data, { contentType: mime }),
    ).rejects.toThrow();
    expect(m.status()).toMatchObject({ completed: false, aborted: true });
  }
});

test("large spooled objects check the complete input hash before committing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "talos-multipart-"));
  try {
    const path = join(dir, "sample");
    const size = 100_000_001;
    await Bun.write(path, "");
    await truncate(path, size);
    const m = multipart("none");
    const store = createS3BlobStore(settings, { fetch: m.fetch });
    await expect(store.putFile?.(file, path, { contentType: mime, size, sha256: "0".repeat(64) })).rejects.toThrow();
    expect(m.status()).toEqual({ initiated: true, completed: false, aborted: true, sent: size });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
