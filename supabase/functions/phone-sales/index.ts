import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { buildPhoneSalesTrend } from "./trend.ts";

const URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
const SECRET = SECRET_KEYS.default || "";
const admin = createClient(URL, SECRET, { auth: { persistSession: false } });
const cors = { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"authorization, apikey, content-type, x-nexfix-action", "Access-Control-Allow-Methods":"GET,POST,OPTIONS", "Content-Type":"application/json" };
const json = (body: unknown, status=200) => new Response(JSON.stringify(body), {status,headers:cors});
const bearer = (req: Request) => { const v=req.headers.get("authorization")||""; return v.startsWith("Bearer ") ? v.slice(7).trim() : ""; };
function base64Url(bytes: Uint8Array) { let s=""; for(const b of bytes)s+=String.fromCharCode(b); return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,""); }
async function sha256(value:string) { return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)))); }
async function userId(req:Request) { const token=bearer(req); if(!token) throw new Error("Missing authorization"); const {data,error}=await admin.auth.getUser(token); if(error||!data.user) throw new Error("Invalid authorization"); return data.user.id; }
function validBusinessDate(value:string):boolean {
  const match=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if(!match)return false;
  const year=Number(match[1]),month=Number(match[2]),day=Number(match[3]);
  if(month<1||month>12||day<1||day>31)return false;
  const date=new Date(Date.UTC(year,month-1,day));
  return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day;
}
function businessToday():string {
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Colombo",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  const part=(type:string)=>parts.find(value=>value.type===type)?.value||"";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
async function create(req:Request) {
  const uid=await userId(req), body=await req.json().catch(()=>({})), shopId=String(body.shopId||"").trim();
  if(!shopId)return json({ok:false,error:"Shop is required"},400);
  const {data:m}=await admin.from("shop_memberships").select("role").eq("shop_id",shopId).eq("user_id",uid).eq("active",true).maybeSingle();
  if(!m||!["admin","manager"].includes(String(m.role)))return json({ok:false,error:"Only an active shop admin or manager can create a phone sales link"},403);
  const oldToken=String(body.oldToken||"").trim();
  const token=base64Url(crypto.getRandomValues(new Uint8Array(32))), hash=await sha256(token);
  const deviceId=String(body.deviceId||"").trim().slice(0,200)||null;
  const label=String(body.label||"Phone Sales").trim().slice(0,80)||"Phone Sales";
  // Rotation is a single database transaction: the old token is not revoked
  // unless the replacement token is inserted successfully in the same commit.
  const {data:rotation,error:rotationError}=await admin.rpc("rotate_phone_sales_token",{
    p_user_id:uid,
    p_shop_id:shopId,
    p_old_token_hash:oldToken ? await sha256(oldToken) : null,
    p_new_token_hash:hash,
    p_device_id:deviceId,
    p_label:label,
  });
  if(rotationError || !rotation?.ok){
    console.error("[phone-sales] atomic token rotation failed",rotationError?.message || "RPC returned no success");
    return json({ok:false,error:rotationError?.message || "Could not safely create or rotate the phone sales link. The previous link was preserved; please retry."},500);
  }
  return json({ok:true,token});
}
async function revoke(req:Request) {
  const uid=await userId(req), body=await req.json().catch(()=>({})), token=String(body.token||"").trim();
  if(!token)return json({ok:false,error:"Token is required"},400);
  const hash=await sha256(token), {data:row}=await admin.from("phone_sales_tokens").select("id,shop_id").eq("token_hash",hash).maybeSingle();
  if(!row)return json({ok:false,error:"Token not found"},404);
  const {data:m}=await admin.from("shop_memberships").select("role").eq("shop_id",row.shop_id).eq("user_id",uid).eq("active",true).maybeSingle();
  if(!m||!["admin","manager"].includes(String(m.role)))return json({ok:false,error:"Not authorized"},403);
  const {error}=await admin.from("phone_sales_tokens").update({revoked_at:new Date().toISOString()}).eq("id",row.id);
  if(error)return json({ok:false,error:error.message},400); return json({ok:true});
}
/** Load all line/payment rows for one bounded sales page without silently
 * truncating at the Supabase REST API's default row cap. A failed child query
 * must fail the request rather than return an apparently successful but
 * incomplete receipt/history response.
 */
async function loadSaleChildren(table: "sale_items" | "sale_payments", columns: string, saleIds: string[]) {
  const rows: any[] = [];
  if (!saleIds.length) return rows;
  let cursor = "";
  while (true) {
    let query = admin.from(table)
      .select(columns)
      .in("sale_id", saleIds)
      .order("id", { ascending: true })
      .limit(1000);
    if (cursor) query = query.gt("id", cursor);
    const { data, error } = await query;
    if (error) throw new Error(`Could not load ${table} for Phone Sales: ${error.message}`);
    const batch = data || [];
    rows.push(...batch);
    if (rows.length > 20000) {
      throw new Error(`This Phone Sales page contains too many ${table} rows. Reduce the page size and retry.`);
    }
    if (batch.length < 1000) return rows;
    const nextCursor = String(batch[batch.length - 1]?.id || "");
    if (!nextCursor || nextCursor <= cursor) {
      throw new Error(`Could not safely paginate ${table} for Phone Sales.`);
    }
    cursor = nextCursor;
  }
}
async function read(req:Request) {
  const u = new URL(req.url);
  // Owner phone sessions are sent only in Authorization headers, never in URLs.
  // Legacy query-string bearer links are intentionally no longer accepted.
  const token=bearer(req);
  if(token.length!==43)return json({ok:false,error:"An approved owner phone session is required"},401);
  const hash=await sha256(token), {data:g}=await admin.from("phone_sales_pairings")
    .select("id,shop_id,state,session_expires_at,revoked_at")
    .eq("session_hash",hash).eq("state","paired").maybeSingle();
  if(!g||g.revoked_at||!g.session_expires_at||new Date(g.session_expires_at).getTime()<=Date.now()) {
    return json({ok:false,error:"This owner phone session has expired or been revoked"},401);
  }
  await admin.from("phone_sales_pairings").update({last_used_at:new Date().toISOString()}).eq("id",g.id);
  const requestedDate=(u.searchParams.get("date")||"").trim();
  const date=validBusinessDate(requestedDate)?requestedDate:businessToday();
  if ((u.searchParams.get("trend") || "") === "7") {
    const startDate = (() => {
      const start = new Date(`${date}T00:00:00.000Z`);
      start.setUTCDate(start.getUTCDate() - 6);
      return start.toISOString().slice(0, 10);
    })();
    const trendRows: Array<{ business_date: string; total: number; status: string }> = [];
    let cursorBusinessDate = "";
    let cursorSaleId = "";
    const trendPageSize = 1000;

    while (true) {
      let trendQuery = admin.from("sales")
        .select("id,business_date,total,status")
        .eq("shop_id", g.shop_id)
        .gte("business_date", startDate)
        .lte("business_date", date)
        .order("business_date", { ascending: true })
        .order("id", { ascending: true })
        .limit(Math.min(trendPageSize, 20001 - trendRows.length));
      if (cursorBusinessDate && cursorSaleId) {
        trendQuery = trendQuery.or(`business_date.gt.${cursorBusinessDate},and(business_date.eq.${cursorBusinessDate},id.gt.${cursorSaleId})`);
      }
      const { data: batch, error: trendError } = await trendQuery;
      if (trendError) return json({ ok: false, error: `Could not load seven-day sales trend: ${trendError.message}` }, 500);
      const page = batch || [];
      if (!page.length) break;
      trendRows.push(...page.map(row => ({
        business_date: String(row.business_date || ""),
        total: Number(row.total || 0),
        status: String(row.status || "completed"),
      })));
      if (trendRows.length > 20000) {
        return json({ ok: false, error: "Seven-day trend exceeds the safe 20,000-bill limit. No partial totals were returned." }, 413);
      }
      const last = page[page.length - 1];
      cursorBusinessDate = String(last.business_date || "");
      cursorSaleId = String(last.id || "");
      if (page.length < Math.min(trendPageSize, 20001 - (trendRows.length - page.length))) break;
    }

    return json({
      ok: true,
      shopId: g.shop_id,
      trendEndDate: date,
      trendDays: 7,
      trend: buildPhoneSalesTrend(trendRows, date),
    });
  }

  const requestedLimit=Number(u.searchParams.get("limit")||200);
  const pageSize=Number.isFinite(requestedLimit)?Math.min(500,Math.max(1,Math.floor(requestedLimit))):200;
  const cursorDate=(u.searchParams.get("cursorDate")||"").trim();
  const cursorId=(u.searchParams.get("cursorId")||"").trim();
  // public.sales stores tenant ownership; machineId is a local POS-state field,
  // not a physical sales-table column. Keep this API query strictly scoped
  // by the authorized shop and requested date.
  let salesQuery=admin.from("sales")
    .select("id,shop_id,bill_no,customer_id,customer_name,cashier_id,cashier_name,subtotal,discount,tax,shipping,total,amount_paid,change_amount,profit,points_earned,points_redeemed,status,note,created_at,business_date,business_timezone,client_created_at,client_timezone,client_bill_no,time_source,server_received_at,clock_anomaly_detected")
    .eq("shop_id",g.shop_id).eq("business_date",date)
    .order("created_at",{ascending:false}).order("id",{ascending:false});
  if(cursorDate && cursorId){
    if(!/^\d{4}-\d{2}-\d{2}T/.test(cursorDate) || cursorId.length>100) return json({ok:false,error:"Invalid sales cursor"},400);
    salesQuery=salesQuery.or(`created_at.lt.${cursorDate},and(created_at.eq.${cursorDate},id.lt.${cursorId})`);
  }
  const {data:sales,error:se}=await salesQuery.limit(pageSize + 1);
  if(se)return json({ok:false,error:se.message},500);
  const pageSales=(sales||[]).slice(0,pageSize);
  const hasMore=(sales||[]).length>pageSize;
  const next=hasMore && pageSales.length ? pageSales[pageSales.length-1] : null;
  const ids=pageSales.map(s=>s.id);
  const [items, pays] = await Promise.all([
    loadSaleChildren("sale_items", "id,sale_id,product_id,name,qty,price,cost,discount,price_overridden,warranty_months,unit_ids", ids),
    loadSaleChildren("sale_payments", "id,sale_id,method,amount", ids),
  ]);
  const im=new Map<string,any[]>(), pm=new Map<string,any[]>();
  for(const x of items){const a=im.get(x.sale_id)||[];a.push({productId:String(x.product_id),name:String(x.name||"Item"),qty:Number(x.qty||0),price:Number(x.price||0),cost:Number(x.cost||0),discount:Number(x.discount||0),priceOverridden:x.price_overridden===true||undefined,warrantyMonths:Number(x.warranty_months||0)||undefined,unitIds:Array.isArray(x.unit_ids)&&x.unit_ids.length?x.unit_ids.map(String):undefined});im.set(x.sale_id,a);}
  for(const x of pays){const a=pm.get(x.sale_id)||[];a.push({method:String(x.method),amount:Number(x.amount||0)});pm.set(x.sale_id,a);}
  return json({ok:true,shopId:g.shop_id,authorizedDeviceId:g.device_id,date:u.searchParams.get("date")||"",count:pageSales.length,hasMore,nextCursor:next?{date:String(next.created_at),id:String(next.id)}:null,sales:pageSales.map(s=>{const legs=pm.get(s.id)||[];const timeSource=String(s.time_source||"legacy_server_recorded");const eventDate=timeSource==="offline_device_unverified"&&s.client_created_at?String(s.client_created_at):String(s.created_at);return {id:String(s.id),billNo:String(s.bill_no||""),date:eventDate,businessDate:String(s.business_date||date),businessTimezone:String(s.business_timezone||"Asia/Colombo"),clientCreatedAt:s.client_created_at?String(s.client_created_at):undefined,clientTimezone:s.client_timezone?String(s.client_timezone):undefined,clientBillNo:s.client_bill_no?String(s.client_bill_no):undefined,timeSource,serverReceivedAt:s.server_received_at?String(s.server_received_at):undefined,clockAnomalyDetected:s.clock_anomaly_detected===true,cashierId:String(s.cashier_id||""),cashierName:String(s.cashier_name||""),customerId:s.customer_id?String(s.customer_id):undefined,customerName:String(s.customer_name||"Walk-in customer"),items:im.get(s.id)||[],subtotal:Number(s.subtotal||0),discount:Number(s.discount||0),tax:Number(s.tax||0),shipping:Number(s.shipping||0),total:Number(s.total||0),amountPaid:Number(s.amount_paid||0),change:Number(s.change_amount||0),profit:Number(s.profit||0),pointsEarned:Number(s.points_earned||0)||undefined,pointsRedeemed:Number(s.points_redeemed||0)||undefined,note:s.note?String(s.note):undefined,status:String(s.status||"completed"),payment:legs[0]?.method||"cash",payments:legs.length>1?legs:undefined};})});
}
Deno.serve(async req=>{if(req.method==="OPTIONS")return new Response("ok",{headers:cors});try{if(req.method==="GET")return await read(req);if(req.method==="POST")return json({ok:false,error:"Legacy phone links are disabled. Pair this phone using the owner QR in POS Settings."},410);return json({ok:false,error:"Method not allowed"},405);}catch(e){return json({ok:false,error:e instanceof Error?e.message:"Request failed"},500);}});
