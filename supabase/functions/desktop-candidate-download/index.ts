/* Candidate-only private installer lookup. This endpoint never reads active release metadata or falls back to latest. */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { S3Client, GetObjectCommand, HeadObjectCommand } from "npm:@aws-sdk/client-s3@3.901.0";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3.901.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
const SECRET = KEYS.default || "";
const R2_ACCOUNT_ID = (Deno.env.get("R2_ACCOUNT_ID") || "").trim();
const R2_ACCESS_KEY_ID = (Deno.env.get("R2_ACCESS_KEY_ID") || "").trim();
const R2_SECRET_ACCESS_KEY = (Deno.env.get("R2_SECRET_ACCESS_KEY") || "").trim();
const R2_BUCKET = (Deno.env.get("R2_BUCKET") || "nexfix-desktop-updates").trim();
const admin = createClient(SUPABASE_URL, SECRET, { auth: { persistSession: false } });
const r2 = R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET
  ? new S3Client({
      region: "auto",
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    })
  : null;
const headers = {
  "Access-Control-Allow-Origin": "https://sanjula26.github.io",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization,apikey,content-type,x-nexfix-device,x-nexfix-update-token",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const bearer = (req: Request) => { const value = req.headers.get("authorization") || ""; return value.startsWith("Bearer ") ? value.slice(7).trim() : ""; };
const isSha = (value: string) => /^[a-f0-9]{40}$/i.test(value);
const isSafeName = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.exe$/i.test(value);
const isSha512 = (value: string) => /^[a-f0-9]{128}$/i.test(value) || /^[A-Za-z0-9+/]{86}==$/.test(value);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405);

  try {
    const url = new URL(req.url);
    if (!url.searchParams.has("sha")) {
      return Response.redirect("https://sanjula26.github.io/Nexfix-POS-Public/candidate-download/", 302);
    }
    const sha = (url.searchParams.get("sha") || "").trim().toLowerCase();
    if (!isSha(sha)) return json({ ok: false, error: "A full 40-character candidate commit SHA is required" }, 400);

    const deviceId = (req.headers.get("x-nexfix-device") || "").trim();
    const deviceToken = (req.headers.get("x-nexfix-update-token") || "").trim();
    const accessToken = bearer(req);
    if (!deviceId || deviceId.length > 200) {
      return json({ ok: false, error: "Windows device identity is required" }, 401);
    }

    let device: { shop_id: string; user_id: string; revoked_at: string | null } | null = null;
    if (deviceToken) {
      if (deviceToken.length < 64 || deviceToken.length > 512) {
        return json({ ok: false, error: "Invalid Windows updater device credential" }, 401);
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceToken));
      const tokenHash = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const { data, error } = await admin
        .from("pos_devices")
        .select("shop_id,user_id,revoked_at")
        .eq("device_id", deviceId)
        .eq("updater_token_hash", tokenHash)
        .maybeSingle();
      if (error) return json({ ok: false, error: "Could not verify Windows device authorization" }, 500);
      device = data;
    } else if (accessToken) {
      // Compatibility for existing clients that still hold a Supabase bearer
      // credential. Unlike the legacy updater enrollment path, this lookup
      // never creates or rebinds a device.
      const { data: authData, error: authError } = await admin.auth.getUser(accessToken);
      if (authError || !authData.user) return json({ ok: false, error: "Invalid Cloud authorization" }, 401);
      const { data, error } = await admin
        .from("pos_devices")
        .select("shop_id,user_id,revoked_at")
        .eq("device_id", deviceId)
        .eq("user_id", authData.user.id)
        .maybeSingle();
      if (error) return json({ ok: false, error: "Could not verify registered Windows device" }, 500);
      device = data;
    } else {
      return json({ ok: false, error: "Authorized Windows device credentials are required" }, 401);
    }
    if (!device || device.revoked_at) return json({ ok: false, error: "This Windows PC is not authorized or has been revoked" }, 403);

    const shopId = String(device.shop_id || "");
    const userId = String(device.user_id || "");
    if (!shopId || !userId) return json({ ok: false, error: "Windows device registration is incomplete" }, 403);
    const { data: membership, error: membershipError } = await admin
      .from("shop_memberships")
      .select("role")
      .eq("shop_id", shopId)
      .eq("user_id", userId)
      .eq("active", true)
      .maybeSingle();
    if (membershipError) return json({ ok: false, error: "Could not verify active shop membership" }, 500);
    if (String(membership?.role || "") !== "admin") {
      return json({ ok: false, error: "Only the active shop admin can download a private candidate build" }, 403);
    }

    if (!r2) return json({ ok: false, error: "Private candidate storage is not configured" }, 503);
    const prefix = `candidates/${sha}/`;
    const metadataKey = `${prefix}metadata.json`;
    const metadataObject = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: metadataKey }));
    if (!metadataObject.Body) return json({ ok: false, error: "No private candidate exists for this commit SHA" }, 404);
    const metadataSize = Number(metadataObject.ContentLength || 0);
    if (!Number.isSafeInteger(metadataSize) || metadataSize <= 0 || metadataSize > 16 * 1024) {
      return json({ ok: false, error: "Candidate metadata size is invalid" }, 502);
    }
    const metadataText = await metadataObject.Body.transformToString();
    let metadata: Record<string, unknown>;
    try {
      const parsed = JSON.parse(metadataText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid metadata");
      metadata = parsed as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: "Candidate metadata is invalid" }, 502);
    }

    const name = String(metadata.installerName || "");
    const key = String(metadata.installerKey || "");
    const size = Number(metadata.installerSize);
    const sha512 = String(metadata.installerSha512 || "");
    const version = String(metadata.version || "");
    const candidateVersionPattern = new RegExp(`^\\d+\\.\\d+\\.\\d+-candidate\\.${sha.slice(0, 8)}/* Candidate-only private installer lookup. This endpoint never reads active release metadata or falls back to latest. */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { S3Client, GetObjectCommand, HeadObjectCommand } from "npm:@aws-sdk/client-s3@3.901.0";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3.901.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
const SECRET = KEYS.default || "";
const R2_ACCOUNT_ID = (Deno.env.get("R2_ACCOUNT_ID") || "").trim();
const R2_ACCESS_KEY_ID = (Deno.env.get("R2_ACCESS_KEY_ID") || "").trim();
const R2_SECRET_ACCESS_KEY = (Deno.env.get("R2_SECRET_ACCESS_KEY") || "").trim();
const R2_BUCKET = (Deno.env.get("R2_BUCKET") || "nexfix-desktop-updates").trim();
const admin = createClient(SUPABASE_URL, SECRET, { auth: { persistSession: false } });
const r2 = R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET
  ? new S3Client({
      region: "auto",
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    })
  : null;
const headers = {
  "Access-Control-Allow-Origin": "https://sanjula26.github.io",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization,apikey,content-type,x-nexfix-device,x-nexfix-update-token",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const bearer = (req: Request) => { const value = req.headers.get("authorization") || ""; return value.startsWith("Bearer ") ? value.slice(7).trim() : ""; };
const isSha = (value: string) => /^[a-f0-9]{40}$/i.test(value);
const isSafeName = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.exe$/i.test(value);
const isSha512 = (value: string) => /^[a-f0-9]{128}$/i.test(value) || /^[A-Za-z0-9+/]{86}==$/.test(value);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405);

  try {
    const url = new URL(req.url);
    if (!url.searchParams.has("sha")) {
      return Response.redirect("https://sanjula26.github.io/Nexfix-POS-Public/candidate-download/", 302);
    }
    const sha = (url.searchParams.get("sha") || "").trim().toLowerCase();
    if (!isSha(sha)) return json({ ok: false, error: "A full 40-character candidate commit SHA is required" }, 400);

    const deviceId = (req.headers.get("x-nexfix-device") || "").trim();
    const deviceToken = (req.headers.get("x-nexfix-update-token") || "").trim();
    const accessToken = bearer(req);
    if (!deviceId || deviceId.length > 200) {
      return json({ ok: false, error: "Windows device identity is required" }, 401);
    }

    let device: { shop_id: string; user_id: string; revoked_at: string | null } | null = null;
    if (deviceToken) {
      if (deviceToken.length < 64 || deviceToken.length > 512) {
        return json({ ok: false, error: "Invalid Windows updater device credential" }, 401);
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceToken));
      const tokenHash = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const { data, error } = await admin
        .from("pos_devices")
        .select("shop_id,user_id,revoked_at")
        .eq("device_id", deviceId)
        .eq("updater_token_hash", tokenHash)
        .maybeSingle();
      if (error) return json({ ok: false, error: "Could not verify Windows device authorization" }, 500);
      device = data;
    } else if (accessToken) {
      // Compatibility for existing clients that still hold a Supabase bearer
      // credential. Unlike the legacy updater enrollment path, this lookup
      // never creates or rebinds a device.
      const { data: authData, error: authError } = await admin.auth.getUser(accessToken);
      if (authError || !authData.user) return json({ ok: false, error: "Invalid Cloud authorization" }, 401);
      const { data, error } = await admin
        .from("pos_devices")
        .select("shop_id,user_id,revoked_at")
        .eq("device_id", deviceId)
        .eq("user_id", authData.user.id)
        .maybeSingle();
      if (error) return json({ ok: false, error: "Could not verify registered Windows device" }, 500);
      device = data;
    } else {
      return json({ ok: false, error: "Authorized Windows device credentials are required" }, 401);
    }
    if (!device || device.revoked_at) return json({ ok: false, error: "This Windows PC is not authorized or has been revoked" }, 403);

    const shopId = String(device.shop_id || "");
    const userId = String(device.user_id || "");
    if (!shopId || !userId) return json({ ok: false, error: "Windows device registration is incomplete" }, 403);
    const { data: membership, error: membershipError } = await admin
      .from("shop_memberships")
      .select("role")
      .eq("shop_id", shopId)
      .eq("user_id", userId)
      .eq("active", true)
      .maybeSingle();
    if (membershipError) return json({ ok: false, error: "Could not verify active shop membership" }, 500);
    if (String(membership?.role || "") !== "admin") {
      return json({ ok: false, error: "Only the active shop admin can download a private candidate build" }, 403);
    }

    if (!r2) return json({ ok: false, error: "Private candidate storage is not configured" }, 503);
    const prefix = `candidates/${sha}/`;
    const metadataKey = `${prefix}metadata.json`;
    const metadataObject = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: metadataKey }));
    if (!metadataObject.Body) return json({ ok: false, error: "No private candidate exists for this commit SHA" }, 404);
    const metadataSize = Number(metadataObject.ContentLength || 0);
    if (!Number.isSafeInteger(metadataSize) || metadataSize <= 0 || metadataSize > 16 * 1024) {
      return json({ ok: false, error: "Candidate metadata size is invalid" }, 502);
    }
    const metadataText = await metadataObject.Body.transformToString();
    let metadata: Record<string, unknown>;
    try {
      const parsed = JSON.parse(metadataText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid metadata");
      metadata = parsed as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: "Candidate metadata is invalid" }, 502);
    }

    const name = String(metadata.installerName || "");
    const key = String(metadata.installerKey || "");
    const size = Number(metadata.installerSize);
, "i");
    if (
      metadata.schemaVersion !== 1 ||
      String(metadata.sourceSha || "").toLowerCase() !== sha ||
      !isSafeName(name) ||
      key !== `${prefix}${name}` ||
      !Number.isSafeInteger(size) || size <= 0 ||
      !isSha512(sha512) ||
      !candidateVersionPattern.test(version)
    ) {
      return json({ ok: false, error: "Candidate metadata failed its SHA, path, version, size or checksum validation" }, 502);
    }

    const installerHead = await r2.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    if (Number(installerHead.ContentLength || 0) !== size) {
      return json({ ok: false, error: "Candidate installer object size does not match its signed metadata" }, 502);
    }

    const signedUrl = await getSignedUrl(r2, new GetObjectCommand({
      Bucket: R2_BUCKET,
      Key: key,
      ResponseContentType: "application/octet-stream",
      ResponseContentDisposition: `attachment; filename="${name}"`,
      ResponseCacheControl: "no-store",
    }), { expiresIn: 15 * 60 });

    return json({
      ok: true,
      sourceSha: sha,
      version,
      name,
      size,
      sha512,
      url: signedUrl,
      expiresIn: 900,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Private candidate lookup failed";
    if (/NoSuchKey|NotFound|does not exist/i.test(message)) {
      return json({ ok: false, error: "No private candidate exists for this commit SHA" }, 404);
    }
    return json({ ok: false, error: "Private candidate lookup failed" }, 500);
  }
});
