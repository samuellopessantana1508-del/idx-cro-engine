// Coexistência de ponta a ponta (WhatsApp no celular + API oficial), com a Graph API simulada (11996).
// Stack LOCAL com META_APP_ID=111222333 META_APP_SECRET=segredo-do-app-idx WA_EMBEDDED_CONFIG_ID=987654321.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createClient } from "../../web/node_modules/@supabase/supabase-js/dist/main/index.js";

const URL_ = process.env.SUPABASE_URL ?? "http://127.0.0.1:54321";
const ANON = process.env.ANON_KEY;
const PGURL = process.env.PGURL ?? "postgres://postgres:postgres@localhost/idx";
const sql = (q) => execFileSync("psql", [PGURL, "-qAt", "-c", q], { encoding: "utf8" }).trim();
const TAG = Date.now() % 100000;
const WABA = `60${TAG}`, PNID = `70${TAG}`, OTHER = `80${TAG}`, OWN = "551133334444";
const ph = (n) => `55119${String(60000000 + TAG * 17 + n).slice(-8)}`;
const now = () => Math.floor(Date.now() / 1000);
const calls = [];
let graph, A, jwt, inst, flow, subscribeOk = true;

const connect = async () => {
  const r = await fetch(`${URL_}/functions/v1/wa-cloud`, { method: "POST", headers: { "Content-Type": "application/json", apikey: ANON, Authorization: `Bearer ${jwt}` },
    // na coexistência a janela da Meta pode devolver só a conta (WABA), sem o número
    body: JSON.stringify({ action: "embedded_connect", tenant_id: A, code: "codigo", waba_id: WABA, coexistence: true }) });
  return r.json();
};
const hook = async (field, value, meta = true) => {
  const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field, value: { ...(meta ? { messaging_product: "whatsapp", metadata: { display_phone_number: OWN, phone_number_id: PNID } } : {}), ...value } }] }] });
  const sig = "sha256=" + createHmac("sha256", "segredo-do-app-idx").update(raw).digest("hex");
  return (await fetch(`${URL_}/functions/v1/wa-cloud/webhook/${inst}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig }, body: raw })).status;
};
const inbound = (phone, body, id, ts = now()) => hook("messages", { contacts: [{ wa_id: phone, profile: { name: "Cliente" } }], messages: [{ from: phone, id, timestamp: String(ts), type: "text", text: { body } }] });
const echo = (phone, body, id, ts = now()) => hook("smb_message_echoes", { message_echoes: [{ from: OWN, to: phone, id, timestamp: String(ts), type: "text", text: { body } }] });
const conv = (phone, col) => sql(`select ${col} from whatsapp_conversations c join whatsapp_contacts w on w.id = c.contact_id where w.tenant_id = '${A}' and w.phone = '${phone}' and c.instance_id = '${inst}'`);

before(async () => {
  graph = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const p = url.pathname.replace(/^\/v[\d.]+\//, "/");
      const body = b ? JSON.parse(b) : null;
      calls.push({ path: p, body });
      const reply = (code, obj) => { res.statusCode = code; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); };
      if (p === "/oauth/access_token") return reply(200, { access_token: "EAAB-coex" });
      if (p === `/${WABA}/phone_numbers`) return reply(200, { data: [{ id: OTHER, is_on_biz_app: false }, { id: PNID, is_on_biz_app: true }] });
      if (p === `/${PNID}`) return reply(200, { display_phone_number: OWN, verified_name: "Clínica", quality_rating: "GREEN" });
      if (p === `/${WABA}/subscribed_apps`) return subscribeOk ? reply(200, { success: true }) : reply(400, { error: { code: 100, message: "webhook recusado" } });
      if (p === `/${PNID}/smb_app_data`) return reply(200, { messaging_product: "whatsapp", request_id: "r1" });
      if (p === `/${WABA}/message_templates`) return reply(200, { data: [] });
      reply(404, { error: { code: 100, message: `rota simulada não existe: ${p}` } });
    });
  });
  await new Promise((r) => graph.listen(11996, "127.0.0.1", r));
  A = sql(`select id from tenants where slug = 'clinica-sorriso'`);
  const c = createClient(URL_, ANON, { auth: { persistSession: false } });
  const s = await c.auth.signInWithPassword({ email: "dono@clinica.local", password: "Teste@12345" });
  assert.equal(s.error, null);
  jwt = s.data.session.access_token;
  // automação ativa: é o que o histórico não pode acionar
  flow = sql(`insert into wa_flows (tenant_id, name, status, trigger_kind) values ('${A}', 'coex-${TAG}', 'active', 'any_message') returning id`);
});
after(() => { graph?.close(); if (flow) sql(`delete from wa_flows where id = '${flow}'`); });

test("webhook que não liga: avisa e NÃO gasta o pedido único do histórico", async () => {
  subscribeOk = false;
  const r = await connect();
  subscribeOk = true;
  assert.match(r.warning ?? "", /conversas antigas ainda não foram pedidas/);
  assert.equal(calls.filter((c) => c.path.endsWith("/smb_app_data")).length, 0);
});

test("conectar: acha o número do celular, não registra e pede agenda e histórico só depois do webhook", async () => {
  calls.length = 0;
  const r = await connect();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.warning, null);
  inst = r.channel.cloud.id;
  assert.equal(r.channel.cloud.phone_number_id, PNID);
  assert.equal(calls.some((c) => c.path.endsWith("/register")), false);
  const paths = calls.map((c) => c.path);
  assert.ok(paths.indexOf(`/${WABA}/subscribed_apps`) < paths.indexOf(`/${PNID}/smb_app_data`));
  assert.deepEqual(calls.filter((c) => c.path.endsWith("/smb_app_data")).map((c) => c.body.sync_type), ["smb_app_state_sync", "history"]);
});

test("agenda + histórico: entram na conversa sem acionar automação, aviso, descadastro ou IA", async () => {
  const p1 = ph(1), personal = ph(2);
  const q0 = sql(`select count(*) from wa_flow_queue where tenant_id = '${A}'`);
  const n0 = sql(`select count(*) from crm_notifications where tenant_id = '${A}'`);
  assert.equal(await hook("smb_app_state_sync", { state_sync: [
    { type: "contact", action: "add", contact: { full_name: "Rita da Agenda", phone_number: p1 } },
    { type: "contact", action: "add", contact: { full_name: "Contato Pessoal", phone_number: personal } } ] }), 200);
  const value = { history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 }, threads: [{ id: p1, messages: [
    { from: p1, id: `h1.${TAG}`, timestamp: String(now() - 120), type: "text", text: { body: "SAIR" }, history_context: { status: "read" } },
    { from: OWN, to: p1, id: `h2.${TAG}`, timestamp: String(now() - 60), type: "text", text: { body: "Tudo certo" }, history_context: { status: "delivered" } } ] }] }] };
  assert.equal(await hook("history", value), 200);
  assert.equal(await hook("history", value), 200, "a Meta pode repetir a entrega");
  assert.equal(sql(`select string_agg(direction || ':' || status || ':' || ai_analyzed, ',' order by "timestamp") from whatsapp_messages where wa_message_id in ('h1.${TAG}', 'h2.${TAG}')`), "inbound:read:true,outbound:delivered:true");
  assert.equal(conv(p1, "w.push_name"), "Rita da Agenda");
  assert.equal(conv(p1, "c.unread_count"), "0");
  assert.equal(sql(`select count(*) from whatsapp_contacts where phone = '${personal}'`), "0", "contato pessoal não vai para o CRO");
  assert.equal(sql(`select count(*) from wa_optouts where phone = '${p1}'`), "0");
  assert.equal(sql(`select count(*) from wa_flow_queue where tenant_id = '${A}'`), q0);
  assert.equal(sql(`select count(*) from crm_notifications where tenant_id = '${A}'`), n0);
  assert.equal(sql(`select metadata->>'history_progress' from whatsapp_instances where id = '${inst}'`), "100");
});

test("mensagem nova do cliente continua acionando a automação", async () => {
  const p = ph(3);
  assert.equal(await inbound(p, "Quero agendar", `i3.${TAG}`), 200);
  assert.equal(sql(`select count(*) from wa_flow_queue where phone = '${p}'`), "1");
});

test("resposta pelo celular aparece no CRO e pausa o robô; saudação automática não pausa", async () => {
  const p = ph(4), g = ph(5);
  await inbound(p, "Tem horário?", `i4.${TAG}`, now() - 300);
  const q = sql(`select count(*) from wa_flow_queue where phone = '${p}'`);
  assert.equal(await echo(p, "Tenho às 15h", `e4.${TAG}`), 200);
  await echo(p, "Tenho às 15h", `e4.${TAG}`);
  assert.equal(sql(`select direction || ':' || body || ':' || (raw_payload->>'via') from whatsapp_messages where wa_message_id = 'e4.${TAG}'`), "outbound:Tenho às 15h:whatsapp_app");
  assert.equal(conv(p, "(c.bot_paused_until > now() + interval '110 minutes')::text || c.unread_count"), "true0");
  assert.equal(sql(`select count(*) from wa_flow_queue where phone = '${p}'`), q, "resposta da equipe não aciona automação");

  const t = now();
  await inbound(g, "Oi", `i5.${TAG}`, t);
  await echo(g, "Olá! Já respondemos.", `e5.${TAG}`, t + 2);
  assert.equal(conv(g, "c.bot_paused_until is null"), "t");

  await hook("smb_message_echoes", { message_echoes: [{ from: OWN, to: p, id: `e6.${TAG}`, timestamp: String(now()), type: "revoke", revoke: { original_message_id: `e4.${TAG}` } }] });
  assert.equal(sql(`select body from whatsapp_messages where wa_message_id = 'e4.${TAG}'`), "Mensagem apagada no celular");
});

test("a tela não lê a agenda nem chama as funções internas; desconexão pelo celular aparece", async () => {
  const c = createClient(URL_, ANON, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${jwt}` } } });
  assert.ok((await c.rpc("wa_cloud_history", { p_instance: inst, p_msgs: [] })).error);
  assert.equal(sql(`select has_table_privilege('authenticated', 'public.wa_app_contacts', 'select')`), "f");
  assert.equal(await hook("account_update", { event: "PARTNER_REMOVED", waba_info: { waba_id: WABA }, disconnection_info: { reason: "ACCOUNT_DISCONNECTED" } }, false), 200);
  assert.equal(sql(`select status from whatsapp_instances where id = '${inst}'`), "disconnected");
});
