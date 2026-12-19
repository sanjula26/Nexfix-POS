import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import QRCode from "npm:qrcode@1.5.4";

const URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
const SECRET = SECRET_KEYS.default || "";
const admin = createClient(URL, SECRET, { auth: { persistSession: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-nexfix-action",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store, private",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

function base64Url(bytes: Uint8Array) {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function hash(value: string) {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}
function randomSecret() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}
function randomVerificationCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  const value = new DataView(bytes.buffer).getUint32(0, false) % 1_000_000;
  return String(value).padStart(6, '0');
}
function bearer(req: Request) {
  const value = req.headers.get("authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
async function authenticatedUser(req: Request) {
  const token = bearer(req);
  if (!token) throw new Error("Cloud administrator sign-in is required.");
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) throw new Error("Cloud administrator sign-in is required.");
  return data.user.id;
}
async function requireShopAdmin(userId: string, shopId: string) {
  const { data, error } = await admin.from("shop_memberships")
    .select("role")
    .eq("shop_id", shopId)
    .eq("user_id", userId)
    .eq("active", true)
    .maybeSingle();
  if (error || data?.role !== "admin") {
    throw new Error("Only an active shop administrator can manage owner phones.");
  }
}
function validUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
function pairUrl(code: string, timeZone: string) {
  const params = new URLSearchParams({ code, tz: timeZone });
  return `https://sanjula26.github.io/Nexfix-POS-Public/#/phone-pair?${params.toString()}`;
}
async function createPairing(req: Request, body: Record<string, unknown>) {
  const userId = await authenticatedUser(req);
  const shopId = String(body.shopId || "").trim();
  if (!validUuid(shopId)) return json({ ok: false, error: "A valid shop is required." }, 400);
  await requireShopAdmin(userId, shopId);

  const code = randomSecret();
  const pairingHash = await hash(code);
  const verificationCode = randomVerificationCode();
  const requestedTimeZone = String(body.timeZone || 'Asia/Colombo').trim().slice(0, 64);
  let timeZone = 'Asia/Colombo';
  try { new Intl.DateTimeFormat('en-US', { timeZone: requestedTimeZone }).format(); timeZone = requestedTimeZone; } catch { /* use Sri Lanka shop default */ }
  const url = pairUrl(code, timeZone);
  const qrDataUrl = await QRCode.toDataURL(url, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 320,
    color: { dark: "#111827", light: "#FFFFFF" },
  });
  const { data, error } = await admin.rpc("create_phone_sales_pairing", {
    p_user_id: userId,
    p_shop_id: shopId,
    p_pairing_hash: pairingHash,
    p_verification_code: verificationCode,
  });
  if (error || !Array.isArray(data) || !data[0]?.pairing_id) {
    return json({ ok: false, error: "Could not safely create the pairing request. Please retry." }, 500);
  }
  return json({
    ok: true,
    pairingId: String(data[0].pairing_id),
    expiresAt: String(data[0].expires_at),
    pairUrl: url,
    qrDataUrl,
    verificationCode,
  });
}
async function claimPairing(body: Record<string, unknown>) {
  const code = String(body.code || "").trim();
  if (code.length !== 43) return json({ ok: false, error: "Invalid or expired QR request." }, 400);
  const label = String(body.phoneLabel || "Owner phone").trim().slice(0, 80) || "Owner phone";
  const { data, error } = await admin.rpc("claim_phone_sales_pairing", {
    p_pairing_hash: await hash(code),
    p_phone_label: label,
  });
  if (error) return json({ ok: false, error: "Could not register this phone. Generate a new QR on the POS and try again." }, 500);
  if (!Array.isArray(data) || !data[0]?.pairing_id) {
    return json({ ok: false, error: "This QR request has expired, was replaced, or has already been scanned." }, 410);
  }
  return json({ ok: true, pairingId: String(data[0].pairing_id), expiresAt: String(data[0].expires_at), state: "claimed", verificationCode: String(data[0].verification_code) });
}
async function pairingStatus(body: Record<string, unknown>) {
  const code = String(body.code || "").trim();
  if (code.length !== 43) return json({ ok: false, error: "Invalid pairing request." }, 400);
  const { data, error } = await admin.from("phone_sales_pairings")
    .select("state,expires_at")
    .eq("pairing_hash", await hash(code))
    .maybeSingle();
  if (error) return json({ ok: false, error: "Could not check pairing status." }, 500);
  if (!data) return json({ ok: true, state: "expired" });
  const expired = new Date(data.expires_at).getTime() <= Date.now();
  return json({ ok: true, state: expired && ["pending", "claimed", "approved"].includes(data.state) ? "expired" : data.state });
}
async function exchangePairing(body: Record<string, unknown>) {
  const code = String(body.code || "").trim();
  if (code.length !== 43) return json({ ok: false, error: "Invalid pairing request." }, 400);
  const sessionToken = randomSecret();
  const { data, error } = await admin.rpc("exchange_phone_sales_pairing", {
    p_pairing_hash: await hash(code),
    p_session_hash: await hash(sessionToken),
  });
  if (error) return json({ ok: false, error: "Could not complete phone pairing." }, 500);
  if (!Array.isArray(data) || !data[0]?.pairing_id) {
    return json({ ok: false, error: "Pairing is not approved, has expired, or was already used." }, 409);
  }
  return json({ ok: true, sessionToken, expiresAt: String(data[0].session_expires_at) });
}
async function approvePairing(req: Request, body: Record<string, unknown>) {
  const userId = await authenticatedUser(req);
  const pairingId = String(body.pairingId || "").trim();
  if (!validUuid(pairingId)) return json({ ok: false, error: "Invalid phone request." }, 400);
  const { data: pairing, error: lookupError } = await admin.from("phone_sales_pairings")
    .select("shop_id,state")
    .eq("id", pairingId)
    .maybeSingle();
  if (lookupError || !pairing) return json({ ok: false, error: "Phone request was not found." }, 404);
  await requireShopAdmin(userId, String(pairing.shop_id));
  const { data, error } = await admin.rpc("approve_phone_sales_pairing", {
    p_user_id: userId,
    p_pairing_id: pairingId,
  });
  if (error || data !== true) return json({ ok: false, error: "This phone request is no longer waiting for approval." }, 409);
  return json({ ok: true });
}
async function listPairings(req: Request, body: Record<string, unknown>) {
  const userId = await authenticatedUser(req);
  const shopId = String(body.shopId || "").trim();
  if (!validUuid(shopId)) return json({ ok: false, error: "A valid shop is required." }, 400);
  await requireShopAdmin(userId, shopId);
  const { data, error } = await admin.from("phone_sales_pairings")
    .select("id,state,phone_label,verification_code,created_at,expires_at,approved_at,session_expires_at,last_used_at,revoked_at")
    .eq("shop_id", shopId)
    .order("created_at", { ascending: false })
    .limit(30);
  if (error) return json({ ok: false, error: "Could not load paired phones." }, 500);
  return json({ ok: true, phones: (data || []).map(row => ({
    id: String(row.id),
    state: (new Date(row.expires_at).getTime() <= Date.now() && ['pending','claimed','approved'].includes(String(row.state))) || (row.session_expires_at && new Date(row.session_expires_at).getTime() <= Date.now()) ? 'expired' : String(row.state),
    label: String(row.phone_label || "Owner phone"),
    verificationCode: String(row.verification_code || ""),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    approvedAt: row.approved_at ? String(row.approved_at) : null,
    sessionExpiresAt: row.session_expires_at ? String(row.session_expires_at) : null,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
  })) });
}
async function revokePairing(req: Request, body: Record<string, unknown>) {
  const userId = await authenticatedUser(req);
  const pairingId = String(body.pairingId || "").trim();
  if (!validUuid(pairingId)) return json({ ok: false, error: "Invalid phone selection." }, 400);
  const { data: pairing, error: lookupError } = await admin.from("phone_sales_pairings")
    .select("shop_id")
    .eq("id", pairingId)
    .maybeSingle();
  if (lookupError || !pairing) return json({ ok: false, error: "Phone was not found." }, 404);
  await requireShopAdmin(userId, String(pairing.shop_id));
  const { data, error } = await admin.rpc("revoke_phone_sales_pairing", {
    p_user_id: userId,
    p_pairing_id: pairingId,
  });
  if (error || data !== true) return json({ ok: false, error: "Could not revoke this phone. Refresh the list and retry." }, 409);
  return json({ ok: true });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);
  try {
    const action = (req.headers.get("x-nexfix-action") || "").toLowerCase();
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    switch (action) {
      case "pair-create": return await createPairing(req, body);
      case "pair-claim": return await claimPairing(body);
      case "pair-status": return await pairingStatus(body);
      case "pair-exchange": return await exchangePairing(body);
      case "pair-approve": return await approvePairing(req, body);
      case "pair-list": return await listPairings(req, body);
      case "pair-revoke": return await revokePairing(req, body);
      default: return json({ ok: false, error: "Unknown pairing action." }, 400);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Request failed.";
    return json({ ok: false, error: message }, 403);
  }
});
