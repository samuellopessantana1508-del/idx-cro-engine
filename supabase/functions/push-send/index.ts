// Entrega os avisos do CRO no celular (Web Push).
// - GET  ?action=public_key            -> chave pública VAPID para o navegador assinar o aparelho
// - POST {notification_id} + x-push-secret  -> chamado pelo banco quando nasce um aviso
// - POST {action:"test"} + login do usuário -> manda um aviso de teste para os aparelhos dele
// As chaves VAPID são geradas aqui na primeira vez e guardadas no banco (ninguém digita chave).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { generateVapidKeys, sendPush, type VapidKeys } from "../_shared/web-push.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const svc = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SUBJECT = "mailto:idxparasuaempresa@gmail.com";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-push-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });

type Config = { secret: string; keys: VapidKeys };
let cached: Config | null = null;

async function config(): Promise<Config> {
  if (cached) return cached;
  let { data, error } = await svc.rpc("push_config_get");
  if (error || !data) throw new Error("Configuração de notificações não encontrada");
  if (!data.vapid_public) {
    const k = await generateVapidKeys();
    await svc.rpc("push_config_set_vapid", { p_public: k.publicKey, p_private_jwk: k.privateJwk });
    ({ data } = await svc.rpc("push_config_get"));  // outra chamada pode ter gerado antes: vale a que ficou salva
  }
  cached = { secret: data.secret, keys: { publicKey: data.vapid_public, privateJwk: data.vapid_private_jwk } };
  return cached;
}

type Sub = { id: string; endpoint: string; p256dh: string; auth: string };

async function deliver(subs: Sub[], payload: Record<string, unknown>, urgency: "normal" | "high", topic?: string) {
  const cfg = await config();
  let sent = 0, removed = 0, failed = 0;
  await Promise.all(subs.map(async (s) => {
    const r = await sendPush(s, payload, cfg.keys, SUBJECT, { urgency, topic, ttl: 86400 });
    await svc.rpc("push_result", { p_subscription_id: s.id, p_ok: r.ok, p_gone: r.gone });
    if (r.ok) sent++; else if (r.gone) removed++; else failed++;
  }));
  return { sent, removed, failed };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = new URL(req.url);
    if (req.method === "GET") {
      if (url.searchParams.get("action") === "public_key") return json({ public_key: (await config()).keys.publicKey });
      return json({ error: "Ação desconhecida" }, 400);
    }
    if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);
    const body = await req.json().catch(() => ({}));
    const cfg = await config();

    // chamado pelo banco
    if (body.notification_id) {
      if (req.headers.get("x-push-secret") !== cfg.secret) return json({ error: "Sem permissão" }, 401);
      const { data: t, error } = await svc.rpc("push_targets", { p_notification_id: body.notification_id });
      if (error) return json({ error: error.message }, 400);
      if (!t || t.skip || !(t.subscriptions ?? []).length) return json({ ok: true, skipped: t?.skip ?? "sem aparelho" });
      const payload = {
        title: t.title,
        body: [t.tenant, t.body].filter(Boolean).join(" · "),
        url: `${t.url}${String(t.url).includes("?") ? "&" : "?"}tenant=${t.tenant_id}`,
        tag: t.tag,
        severity: t.severity,
        category: t.category,
      };
      const urgent = ["wa_new_conversation", "wa_message", "followup", "wa_assigned"].includes(t.category) || t.severity === "critical";
      return json({ ok: true, ...(await deliver(t.subscriptions, payload, urgent ? "high" : "normal", t.tag)) });
    }

    // teste feito pela pessoa no CRO
    if (body.action === "test") {
      const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data: u } = await svc.auth.getUser(jwt);
      if (!u?.user) return json({ error: "Entre no CRO primeiro" }, 401);
      const { data: subs } = await svc.from("crm_push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", u.user.id);
      if (!subs?.length) return json({ error: "Nenhum aparelho ativado. Toque em “Ativar neste aparelho” primeiro." }, 400);
      const r = await deliver(subs as Sub[], {
        title: "🔔 Notificações do CRO funcionando",
        body: "Você vai receber aqui os avisos que escolheu.",
        url: "/?section=crm-app",
        tag: "cro-test",
      }, "high");
      return json({ ok: r.sent > 0, ...r });
    }

    return json({ error: "Ação desconhecida" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
