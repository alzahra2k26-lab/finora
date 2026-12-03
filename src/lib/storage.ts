import fs from "node:fs/promises";
import path from "node:path";
import { AwsClient } from "aws4fetch";

/*
 * Where NEW issued PDFs are stored, picked by environment variables (first match wins):
 *   1. Cloudflare R2 (private bucket)     R2_ACCOUNT_ID + R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY + R2_BUCKET
 *   2. Supabase Storage (private bucket)  SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY + SUPABASE_BUCKET
 *   3. Local disk ./data/files            (development)
 * file_ref in the database is "supabase:<key>", "r2:<key>" or "local:<file>". Reading follows the prefix, so
 * keep the Supabase variables set after switching to R2: older documents are still read from Supabase.
 *
 * With R2 the browser uploads the original PDF straight to the bucket (presigned URL), so it never passes
 * through Vercel and its ~4.5 MB request limit. The bucket needs a CORS rule allowing PUT from the site.
 */

const localDir = () => path.join(process.cwd(), "data", "files");

function supabase() {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_BUCKET;
  if (!url || !key || !bucket) return null;
  const encode = (k: string) => k.split("/").map(encodeURIComponent).join("/");
  return {
    objectUrl: (k: string) => `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encode(k)}`,
    headers: { Authorization: `Bearer ${key}`, apikey: key },
  };
}

function r2() {
  const { R2_ACCOUNT_ID: account, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey, R2_BUCKET: bucket } = process.env;
  if (!account || !accessKeyId || !secretAccessKey || !bucket) return null;
  return {
    client: new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" }),
    url: (key: string) => `https://${account}.r2.cloudflarestorage.com/${bucket}/${key}`,
  };
}

/** True when the browser can upload the PDF straight to R2. */
export const directUploadEnabled = () => r2() !== null;

/** Largest stored PDF: Supabase's bucket caps files at 5 MB, R2 has no practical cap for our use. */
export const maxStoredBytes = () => (r2() ? Number.POSITIVE_INFINITY : 5 * 1024 * 1024);

/** Temporary uploads live under uploads/<uuid>.pdf; anything else is rejected. */
export const UPLOAD_KEY_RE = /^uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;

/** A short-lived URL the browser can PUT the PDF to. Returns null when R2 is not configured. */
export async function presignUpload(key: string): Promise<string | null> {
  const store = r2();
  if (!store || !UPLOAD_KEY_RE.test(key)) return null;
  const target = new URL(store.url(key));
  target.searchParams.set("X-Amz-Expires", "900"); // valid for 15 minutes
  const signed = await store.client.sign(new Request(target, { method: "PUT" }), { aws: { signQuery: true } });
  return signed.url;
}

/** Reads a temporary upload. Throws a message safe to show if it is missing or larger than maxBytes. */
export async function readUpload(key: string, maxBytes: number): Promise<Uint8Array> {
  const store = r2();
  if (!store || !UPLOAD_KEY_RE.test(key)) throw new Error("Invalid upload");
  const head = await store.client.fetch(store.url(key), { method: "HEAD", cache: "no-store" });
  if (head.status === 404) throw new Error("The uploaded file was not found. Upload it again.");
  if (!head.ok) throw new Error(`R2 check failed: ${head.status}`);
  const size = Number(head.headers.get("content-length") ?? 0);
  if (size > maxBytes) throw new Error("TOO_LARGE");
  const res = await store.client.fetch(store.url(key), { method: "GET", cache: "no-store" });
  if (!res.ok) throw new Error(`R2 download failed: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Removes a temporary upload. Never throws: a leftover temp file is harmless. */
export async function deleteUpload(key: string): Promise<void> {
  const store = r2();
  if (!store || !UPLOAD_KEY_RE.test(key)) return;
  await store.client.fetch(store.url(key), { method: "DELETE" }).catch(() => undefined);
}

export async function savePdf(id: string, bytes: Uint8Array): Promise<string> {
  const key = `documents/${id}.pdf`;

  const store = r2();
  if (store) {
    const res = await store.client.fetch(store.url(key), {
      method: "PUT",
      // R2 rejects uploads without a Content-Length (411), and some runtimes send the body chunked unless it is explicit
      headers: { "Content-Type": "application/pdf", "Content-Length": String(bytes.byteLength) },
      body: Buffer.from(bytes),
    });
    if (!res.ok) {
      // S3-style error bodies carry a short <Code> such as AccessDenied or NoSuchBucket; it holds no secrets
      const code = /<Code>([^<]{1,60})<\/Code>/.exec(await res.text().catch(() => ""))?.[1];
      throw new Error(`R2 upload failed: ${res.status}${code ? ` ${code}` : ""}`);
    }
    return `r2:${key}`;
  }

  const sb = supabase();
  if (sb) {
    const res = await fetch(sb.objectUrl(key), {
      method: "POST",
      headers: { ...sb.headers, "Content-Type": "application/pdf", "x-upsert": "true" },
      body: Buffer.from(bytes),
    });
    if (!res.ok) throw new Error(`Supabase upload failed: ${res.status} ${await res.text().catch(() => "")}`);
    return `supabase:${key}`;
  }

  await fs.mkdir(localDir(), { recursive: true });
  await fs.writeFile(path.join(localDir(), `${id}.pdf`), bytes);
  return `local:${id}.pdf`;
}

export async function readPdf(ref: string): Promise<Uint8Array> {
  if (ref.startsWith("local:")) {
    const name = path.basename(ref.slice(6));
    return new Uint8Array(await fs.readFile(path.join(localDir(), name)));
  }
  if (ref.startsWith("supabase:")) {
    const sb = supabase();
    if (!sb) throw new Error("Supabase Storage is not configured");
    const res = await fetch(sb.objectUrl(ref.slice(9)), { headers: sb.headers, cache: "no-store" });
    if (!res.ok) throw new Error(`Supabase download failed: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  if (ref.startsWith("r2:")) {
    const store = r2();
    if (!store) throw new Error("R2 is not configured");
    const res = await store.client.fetch(store.url(ref.slice(3)), { method: "GET", cache: "no-store" });
    if (!res.ok) throw new Error(`R2 download failed: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  throw new Error("Unknown file reference");
}
