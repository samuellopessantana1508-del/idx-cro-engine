import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isBotClick, isCountableClick } from "../_shared/click-quality.ts";

const supa = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const invalidLinkFallbackUrl = Deno.env.get("FALLBACK_URL") ?? "";
const appUrl = Deno.env.get("APP_URL") ?? "https://cro.sanmarfidelize.com";
const redirectPageUrl = `${appUrl.replace(/\/+$/, "")}/ir.html`;
const ENTERED_TAG = "entrou no whatsapp";
const allowInvalidLinkFallback = Deno.env.get("ALLOW_INVALID_LINK_FALLBACK") === "true";

type CapiResult = {
  ok: boolean;
  status: number | null;
  data: unknown;
  error?: string;
};

function cleanDigits(value: string | null | undefined): string {
  return String(value ?? "").replace(/\D/g, "");
}

function shortRef(): string {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const part = () =>
    Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  return `${part()}-${part()}`;
}

function param(url: URL, key: string): string | null {
  const value = url.searchParams.get(key);
  return value && value.trim() ? value.trim() : null;
}

function fbcFromFbclid(fbclid: string | null): string | null {
  if (!fbclid) return null;
  return `fb.1.${Date.now()}.${fbclid}`;
}

function money(value: unknown): string {
  const n = Number(value ?? 0);
  return n > 0 ? `R$ ${n.toFixed(2).replace(".", ",")}` : "";
}

function applyTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? "");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Runs work after the response is sent, so the user never waits for it.
function runBackground(promise: Promise<unknown>): void {
  const runtime = (globalThis as {
    EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void };
  }).EdgeRuntime;
  if (runtime?.waitUntil) {
    runtime.waitUntil(promise.catch(() => {}));
  } else {
    promise.catch(() => {});
  }
}

function invalidLinkResponse(): Response {
  return new Response(
    `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Link indisponível - IDX</title>
    <style>
      :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0a0a0a; color: #fff; }
      main { width: min(420px, calc(100vw - 32px)); border: 1px solid #2a2a2a; border-radius: 8px; padding: 24px; background: #171717; }
      h1 { margin: 0 0 10px; font-size: 1.35rem; }
      p { margin: 0; color: #cfcfcf; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>Link indisponível</h1>
      <p>Este Smart Link não está ativo. Gere um novo link no painel IDX ou fale com a empresa responsável pelo atendimento.</p>
    </main>
  </body>
</html>`,
    {
      status: 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

function invalidLinkRedirect(): Response {
  if (allowInvalidLinkFallback && invalidLinkFallbackUrl.startsWith("https://")) {
    return Response.redirect(invalidLinkFallbackUrl, 302);
  }
  return invalidLinkResponse();
}

function clientIp(req: Request): string | null {
  return req.headers.get("cf-connecting-ip")
    ?? req.headers.get("x-real-ip")
    ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    ?? null;
}

async function logInvalidLink(req: Request, code: string | null | undefined, reason: string): Promise<void> {
  try {
    await supa.from("invalid_link_events").insert({
      code: code || null,
      request_url: req.url,
      ip: clientIp(req),
      ua: req.headers.get("user-agent"),
      reason,
    });
  } catch (_err) {
    // Link logging must never block the redirect/error response.
  }
}

async function sendCapi(
  tenantId: string,
  event: Record<string, unknown>,
): Promise<CapiResult & { pixelId?: string }> {
  const { data: creds, error } = await supa
    .from("tenant_meta_credentials")
    .select("pixel_id, access_token, graph_version, enabled, test_event_code")
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (error) return { ok: false, status: null, data: null, error: error.message };
  if (!creds?.enabled || !creds.pixel_id || !creds.access_token) {
    return { ok: false, status: null, data: { error: "missing_meta_credentials" } };
  }

  const version = Deno.env.get("META_GRAPH_VERSION") ?? creds.graph_version ?? "v25.0";
  const endpoint = `https://graph.facebook.com/${version}/${creds.pixel_id}/events`;

  const requestBody: Record<string, unknown> = {
    data: [event],
    access_token: creds.access_token,
  };
  if (creds.test_event_code) requestBody.test_event_code = creds.test_event_code;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    });
    const data = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, data, pixelId: creds.pixel_id };
  } catch (err) {
    return { ok: false, status: null, data: null, error: String(err) };
  }
}

// Sends the Lead CAPI event for a session that confirmed WhatsApp entry.
async function sendLeadForSession(session: Record<string, any>): Promise<void> {
  const offer = session.offer ?? null;
  const link = session.smart_link ?? null;
  const value = offer?.price ?? 0;
  const eventId = `lead_${session.id}`;

  const capiPayload = {
    event_name: "Lead",
    event_time: Math.floor(Date.now() / 1000),
    event_id: eventId,
    event_source_url: session.request_url ?? undefined,
    action_source: "website",
    user_data: {
      client_ip_address: session.ip ?? undefined,
      client_user_agent: session.ua ?? undefined,
      fbc: session.fbc ?? undefined,
      fbp: session.fbp ?? undefined,
    },
    custom_data: {
      content_ids: [offer?.slug ?? link?.code ?? "smart-link"],
      content_type: "product",
      content_name: offer?.name ?? link?.name ?? "Smart Link",
      content_category: offer?.category ?? "local_offer",
      value,
      currency: "BRL",
      ref: session.ref,
      utm_source: session.utm_source,
      utm_medium: session.utm_medium,
      utm_campaign: session.utm_campaign,
      utm_content: session.utm_content,
      utm_term: session.utm_term,
    },
  };

  const capi = await sendCapi(session.tenant_id, capiPayload);

  await supa.from("capi_events").insert({
    tenant_id: session.tenant_id,
    tracking_session_id: session.id,
    event_name: "Lead",
    event_id: eventId,
    pixel_id: capi.pixelId ?? null,
    request_payload: capiPayload,
    response_payload: capi.data,
    ok: capi.ok,
    status_code: capi.status,
    error_message: capi.error ?? null,
  });

  if (capi.ok) {
    await supa.from("tracking_sessions").update({ capi_lead_ok: true }).eq("id", session.id);
  }
}

async function isRepeatedClick(session: Record<string, any>): Promise<boolean> {
  if (!session.fbclid) return false;
  const { count } = await supa
    .from("tracking_sessions")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", session.tenant_id)
    .eq("smart_link_id", session.smart_link_id)
    .eq("fbclid", session.fbclid)
    .neq("id", session.id)
    .not("whatsapp_opened_at", "is", null)
    .lt("whatsapp_opened_at", session.whatsapp_opened_at);
  return (count ?? 0) > 0;
}

// POST/GET /go/confirm?ref=xxxx-xxxx
// Fired by the redirect page only when the browser actually left to WhatsApp.
async function handleConfirm(req: Request, url: URL): Promise<Response> {
  if (req.method !== "POST" && req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  const ref = String(param(url, "ref") ?? "").toLowerCase();
  if (!ref || ref.length > 32) {
    return new Response(null, { status: 400 });
  }

  // Atomic: only the first confirmation flips whatsapp_opened_at, so the
  // Lead event is sent exactly once per session.
  // O clique é gravado em segundo plano; se a confirmação chegar antes da gravação,
  // tenta de novo por alguns segundos em vez de perder o Lead.
  let found: Record<string, any> | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data } = await supa
      .from("tracking_sessions")
      .update({ whatsapp_opened_at: new Date().toISOString() })
      .eq("ref", ref)
      .is("whatsapp_opened_at", null)
      .select("*, tenant:tenants(*), offer:offers(*), smart_link:smart_links(*)")
      .maybeSingle();
    if (data) { found = data; break; }
    const { count } = await supa.from("tracking_sessions").select("id", { count: "exact", head: true }).eq("ref", ref);
    if ((count ?? 0) > 0) break; // já confirmado antes: não envia de novo
    await new Promise((r) => setTimeout(r, 700));
  }
  const session = found;

  if (session) {
    // Marca visivel no CRM: o vendedor continua vendo TODOS os leads, e os que
    // realmente entraram no WhatsApp ganham esta tag (o painel ja renderiza tags).
    const currentTags = Array.isArray(session.tags) ? session.tags.map(String) : [];
    if (!currentTags.includes(ENTERED_TAG)) {
      runBackground((async () => {
        await supa.from("tracking_sessions")
          .update({ tags: [...currentTags, ENTERED_TAG].slice(0, 12) })
          .eq("id", session.id);
      })());
    }
    // Lead so vai para o Meta quando a entrada no WhatsApp e confirmada.
    // A mesma pessoa reabrindo o mesmo clique (mesmo fbclid) conta uma vez só.
    runBackground((async () => {
      if (await isRepeatedClick(session)) return;
      await sendLeadForSession(session);
    })());
  }

  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
}

// Ultra-light page: opens WhatsApp immediately and confirms the entry via
// beacon only when the browser actually navigates away to WhatsApp.
function redirectPage(targetUrl: string, confirmUrl: string): Response {
  const targetJson = JSON.stringify(targetUrl);
  const confirmJson = JSON.stringify(confirmUrl);
  const targetAttr = escapeHtmlAttr(targetUrl);

  return new Response(
    `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Abrindo WhatsApp…</title>
<style>body{margin:0;background:#0a0a0a}</style>
</head>
<body>
<script>
(function(){
  var target=${targetJson};
  var confirmUrl=${confirmJson};
  var sent=false;
  function confirmEntry(){
    if(sent)return;
    sent=true;
    try{
      if(navigator.sendBeacon&&navigator.sendBeacon(confirmUrl))return;
    }catch(e){}
    try{fetch(confirmUrl,{method:"POST",keepalive:true});}catch(e){}
  }
  addEventListener("pagehide",confirmEntry);
  document.addEventListener("visibilitychange",function(){
    if(document.visibilityState==="hidden")confirmEntry();
  });
  location.replace(target);
})();
</script>
<noscript><meta http-equiv="refresh" content="0;url=${targetAttr}"><a href="${targetAttr}">Abrir WhatsApp</a></noscript>
</body>
</html>`,
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const segments = url.pathname.split("/").filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? "";

  if (lastSegment === "confirm") {
    return handleConfirm(req, url);
  }

  if (req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  const code = lastSegment;
  if (!code) {
    await logInvalidLink(req, null, "missing_code");
    return invalidLinkRedirect();
  }

  const { data: link, error } = await supa
    .from("smart_links")
    .select("*, tenant:tenants(*), offer:offers(*)")
    .eq("code", code)
    .eq("status", "active")
    .maybeSingle();

  if (error || !link || link.tenant?.status !== "active") {
    await logInvalidLink(req, code, error ? "lookup_error" : "invalid_or_inactive");
    return invalidLinkRedirect();
  }

  const tenant = link.tenant;
  const offer = link.offer;
  const now = new Date().toISOString();
  const ref = shortRef();
  const fbclid = param(url, "fbclid");
  const fbc = param(url, "fbc") ?? fbcFromFbclid(fbclid);
  const fbp = param(url, "fbp");
  const ip = clientIp(req);
  const ua = req.headers.get("user-agent");
  const sourceUrl = req.headers.get("referer");

  const utm_source = param(url, "utm_source") ?? link.default_utm_source;
  const utm_medium = param(url, "utm_medium") ?? link.default_utm_medium;
  const utm_campaign = param(url, "utm_campaign") ?? link.default_utm_campaign;
  const utm_content = param(url, "utm_content") ?? link.default_utm_content;
  const utm_term = param(url, "utm_term") ?? link.default_utm_term;

  const template = link.message_template || offer?.default_message || tenant.default_message_template;
  const message = applyTemplate(template, {
    oferta: offer?.name ?? link.name,
    empresa: tenant.name,
    ref,
    preco: money(offer?.price),
    campanha: utm_campaign ?? "",
  });

  const whatsapp = cleanDigits(tenant.whatsapp_number);
  const targetUrl = `https://wa.me/${whatsapp}?text=${encodeURIComponent(message)}`;

  // Robôs (inclusive a revisão de anúncios da Meta) e acessos que não vieram do
  // anúncio não viram sessão, negociação nem Lead: só seguem para o destino.
  if (
    isBotClick(ua, ip) ||
    !isCountableClick({
      ua,
      ip,
      requestUrl: url.toString(),
      linkSource: link.default_utm_source,
      linkMedium: link.default_utm_medium,
    })
  ) {
    return Response.redirect(targetUrl, 302);
  }

  const sessionId = crypto.randomUUID();

  runBackground((async () => {
    const { data: session, error: sessionError } = await supa
      .from("tracking_sessions")
      .insert({
        id: sessionId,
        tenant_id: tenant.id,
        smart_link_id: link.id,
        offer_id: offer?.id ?? null,
        ref,
        source_url: sourceUrl,
        request_url: url.toString(),
        target_url: targetUrl,
        ip,
        ua,
        fbc,
        fbp,
        fbclid,
        gclid: param(url, "gclid"),
        gbraid: param(url, "gbraid"),
        wbraid: param(url, "wbraid"),
        ttclid: param(url, "ttclid"),
        utm_source,
        utm_medium,
        utm_campaign,
        utm_content,
        utm_term,
        clicked_at: now,
        redirected_at: now,
      })
      .select("id")
      .single();

    if (sessionError || !session) return;

  })());

  const passUrl = `${redirectPageUrl}?u=${encodeURIComponent(targetUrl)}&r=${encodeURIComponent(ref)}`;
  return Response.redirect(passUrl, 302);
});
