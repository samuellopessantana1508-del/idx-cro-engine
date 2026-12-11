// Acesso completo do conector MCP: o Claude faz no CRO tudo o que o dono do token faz pela tela.
// Funciona abrindo uma sessão em nome do usuário (sem e-mail, sem senha) e usando as MESMAS
// funções (RPC), tabelas e serviços que o site usa. Valem as permissões do perfil dele na empresa
// (RLS e crm_can): o conector nunca pode mais do que a própria pessoa.
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { ToolDef } from "./mcp-tools.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;

export type Who = { scope: string; tenant: string; tenant_id: string; user: string; user_id: string; token_id: string };
export type Ctx = Who & { svc: SupabaseClient };

// serviços (Edge Functions) que a tela chama e que o conector também pode chamar
export const SERVICES: Record<string, string> = {
  "wa-cloud": "WhatsApp API oficial da Meta. action: save (conectar: phone_number_id, waba_id, access_token, app_secret?), test, remove, sync_templates, create_template, delete_template, flush",
  "wa-evolution": "WhatsApp por QR Code (Evolution API): conectar, status, desconectar",
  "meta-assets": "Facebook Ads: GET lista contas e Pixels; POST seleciona conta/Pixel (ad_account_id, pixel_id) ou action create_pixel (name, ad_account_id)",
  "meta-insights": "Sincroniza gastos e campanhas do Meta Ads (ad_account_id, days)",
  "meta-audiences": "Públicos personalizados do Meta a partir do CRM",
  "meta-oauth": "Início do login do Facebook (devolve a URL para a pessoa abrir)",
  "capi-health": "POST envia evento de teste ao Pixel; GET mostra a saúde do CAPI",
  "tenant-admin": "Configurações da empresa. action: save_meta_manual (pixel_id, access_token, test_event_code), usuários e convites",
  "crm": "API do CRM (contatos, negociações, importações)",
  "crm-assistant": "Assistente do CRM",
  "ai-analyze": "IA de leitura de conversas (action analyze_conversation, conversation_id, force)",
  "cro-flows": "Motor das automações de WhatsApp",
  "email-dispatch": "Disparos de e-mail",
  "maps-leads": "Busca de clientes no Google Maps",
  "google-ads": "Google Ads (sincronizar campanhas)",
  "google-oauth": "Início do login do Google Ads",
  "financial-intelligence": "Inteligência financeira",
  "sale-confirm": "Confirmação de venda e envio da conversão",
  "flow-media": "Arquivos de mídia das automações",
};

const sessions = new Map<string, { jwt: string; exp: number }>();
const pending = new Map<string, Promise<string>>();

// sessão do dono do token, como se ele tivesse entrado no site (fica em memória por até 50 min).
// Chamadas ao mesmo tempo esperam a mesma sessão: gerar dois links seguidos invalida o primeiro.
function userJwt(ctx: Ctx): Promise<string> {
  const hit = sessions.get(ctx.user_id);
  if (hit && hit.exp > Date.now() + 60_000) return Promise.resolve(hit.jwt);
  const running = pending.get(ctx.user_id);
  if (running) return running;
  const p = openSession(ctx).finally(() => pending.delete(ctx.user_id));
  pending.set(ctx.user_id, p);
  return p;
}

async function openSession(ctx: Ctx): Promise<string> {
  const { data, error } = await ctx.svc.auth.admin.generateLink({ type: "magiclink", email: ctx.user });
  const hashed = (data as any)?.properties?.hashed_token;
  if (error || !hashed) throw new Error("Não consegui abrir a sessão do usuário do token: " + (error?.message ?? "sem link"));
  const anon = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: s, error: e2 } = await anon.auth.verifyOtp({ token_hash: hashed, type: "magiclink" });
  if (e2 || !s.session) throw new Error("Não consegui abrir a sessão do usuário do token: " + (e2?.message ?? "sem sessão"));
  const exp = Math.min((s.session.expires_at ?? 0) * 1000, Date.now() + 50 * 60_000);
  sessions.set(ctx.user_id, { jwt: s.session.access_token, exp });
  return s.session.access_token;
}

async function userDb(ctx: Ctx): Promise<SupabaseClient> {
  const jwt = await userJwt(ctx);
  return createClient(SUPABASE_URL, ANON, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
}

async function rpc(ctx: Ctx, fn: string, args: Record<string, unknown>) {
  const db = await userDb(ctx);
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data;
}

async function service(ctx: Ctx, slug: string, body: Record<string, unknown> = {}, method = "POST", query: Record<string, string> = {}) {
  if (!SERVICES[slug]) throw new Error(`Serviço desconhecido: ${slug}. Use catalogo_cro para ver a lista.`);
  const jwt = await userJwt(ctx);
  const url = new URL(`${SUPABASE_URL}/functions/v1/${slug}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  if (method === "GET" && !url.searchParams.get("tenant_id")) url.searchParams.set("tenant_id", ctx.tenant_id);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, apikey: ANON, "Content-Type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify({ tenant_id: ctx.tenant_id, ...body }),
    signal: AbortSignal.timeout(110_000),
  });
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* texto puro */ }
  if (!res.ok) {
    const msg = typeof data === "object" && data ? ((data as any).error ?? (data as any).message ?? text) : text;
    throw new Error(`${slug} respondeu ${res.status}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`.slice(0, 900));
  }
  return data;
}

// argumentos das funções (para preencher p_tenant_id sozinho)
const argsCache = new Map<string, string>();
async function functionArgs(ctx: Ctx, fn: string): Promise<string | null> {
  if (argsCache.has(fn)) return argsCache.get(fn)!;
  const { data } = await ctx.svc.rpc("mcp_catalog", { p_filter: fn });
  const f = ((data as any)?.funcoes ?? []).find((x: any) => x.nome === fn);
  if (!f) return null;
  argsCache.set(fn, f.argumentos ?? "");
  return f.argumentos ?? "";
}

const tableCache = new Map<string, { da_empresa: boolean; pode: string[] }>();
async function tableInfo(ctx: Ctx, table: string) {
  if (tableCache.has(table)) return tableCache.get(table)!;
  const { data } = await ctx.svc.rpc("mcp_catalog", { p_filter: table });
  const t = ((data as any)?.tabelas ?? []).find((x: any) => x.nome === table);
  if (!t) throw new Error(`Tabela não encontrada ou sem acesso: ${table}. Use catalogo_cro.`);
  tableCache.set(table, t);
  return t as { da_empresa: boolean; pode: string[] };
}

const OPS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in", "cs", "cd"]);
function applyFilters(q: any, filtros: Record<string, unknown> | undefined) {
  for (const [col, raw] of Object.entries(filtros ?? {})) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(col)) throw new Error(`Coluna inválida: ${col}`);
    if (raw === null) { q = q.is(col, null); continue; }
    const s = String(raw);
    const m = s.match(/^([a-z]+)\.(.*)$/s);
    if (m && OPS.has(m[1])) {
      const [, op, val] = m;
      if (op === "in") q = q.in(col, val.replace(/^\(|\)$/g, "").split(",").map((v) => v.trim()));
      else if (op === "is") q = q.is(col, val === "null" ? null : val === "true");
      else q = q.filter(col, op, val);
    } else q = q.eq(col, raw);
  }
  return q;
}

const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const ACT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

type FullTool = ToolDef & { run: (ctx: Ctx, a: Record<string, any>) => Promise<unknown> };

export const FULL_TOOLS: FullTool[] = [
  // ------------------------------------------------------------- descoberta e leitura
  {
    name: "catalogo_cro", title: "Catálogo do que dá para fazer no CRO",
    description: "Lista TODAS as funções (RPC) que a tela do CRO usa, com argumentos, as tabelas da empresa (e se dá para ler/inserir/alterar/apagar) e os serviços (Edge Functions). Use para descobrir como fazer qualquer coisa que não tenha ferramenta própria; depois use executar_funcao_cro, consultar_tabela, alterar_tabela ou chamar_servico_cro.",
    inputSchema: obj({ filtro: str("Parte do nome para filtrar (ex.: wa_, crm_deal, form)") }), annotations: RO,
    run: async (ctx, a) => {
      const { data, error } = await ctx.svc.rpc("mcp_catalog", { p_filter: a.filtro || null });
      if (error) throw new Error(error.message);
      const f = String(a.filtro ?? "").toLowerCase();
      const servicos = Object.entries(SERVICES).filter(([k, v]) => !f || k.includes(f) || v.toLowerCase().includes(f)).map(([nome, descricao]) => ({ nome, descricao }));
      return { ...(data as object), servicos };
    },
  },
  {
    name: "colunas_tabela", title: "Colunas de uma tabela",
    description: "Mostra as colunas, tipos e obrigatórias de uma tabela do CRO, para montar consultas e inserções certas.",
    inputSchema: obj({ tabela: str("Nome da tabela (de catalogo_cro)") }, ["tabela"]), annotations: RO,
    run: async (ctx, a) => {
      const { data, error } = await ctx.svc.rpc("mcp_table_columns", { p_table: String(a.tabela) });
      if (error) throw new Error(error.message);
      return data;
    },
  },
  {
    name: "consultar_tabela", title: "Consultar tabela",
    description: "Lê linhas de qualquer tabela do CRO que o usuário pode ver (com as permissões dele). Tabelas da empresa já vêm filtradas pela empresa do token. Filtros: {coluna: valor} ou {coluna: \"op.valor\"} com op = eq, neq, gt, gte, lt, lte, like, ilike, is, in (ex.: \"in.(a,b)\").",
    inputSchema: obj({
      tabela: str("Nome da tabela"), colunas: str("Colunas separadas por vírgula (padrão *). Aceita relações do PostgREST, ex.: id,name,crm_stages(name)"),
      filtros: { type: "object", description: "Filtros {coluna: valor ou 'op.valor'}" }, ordem: str("coluna ou coluna.desc"),
      limite: { type: "integer", minimum: 1, maximum: 1000, description: "Padrão 50" },
    }, ["tabela"]), annotations: RO,
    run: async (ctx, a) => {
      const t = await tableInfo(ctx, String(a.tabela));
      const db = await userDb(ctx);
      let q: any = db.from(String(a.tabela)).select(String(a.colunas || "*"));
      if (t.da_empresa) q = q.eq("tenant_id", ctx.tenant_id);
      q = applyFilters(q, a.filtros);
      if (a.ordem) { const [col, dir] = String(a.ordem).split("."); q = q.order(col, { ascending: dir !== "desc" }); }
      q = q.limit(Math.min(Number(a.limite) || 50, 1000));
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return data;
    },
  },
  {
    name: "status_whatsapp", title: "Status do WhatsApp da empresa",
    description: "Mostra o canal de WhatsApp em uso (QR Code ou API oficial), se está conectado, o QR Code pendente, o número e os modelos aprovados da API oficial.",
    inputSchema: obj({}), annotations: RO,
    run: async (ctx) => ({
      canal: await rpc(ctx, "wa_channel_get", { p_tenant_id: ctx.tenant_id }),
      qr_code: await rpc(ctx, "wa_gateway_instance", { p_tenant_id: ctx.tenant_id }).catch(() => null),
    }),
  },

  // ------------------------------------------------------------- acesso geral (ações)
  {
    name: "executar_funcao_cro", title: "Executar função do CRO", write: true,
    description: "Chama qualquer função (RPC) do CRO como o próprio usuário, exatamente como a tela faz (ex.: crm_deal_move, wa_campaign_save, form_save, wa_flow_save, crm_import). Use catalogo_cro para ver nomes e argumentos. Se a função pede p_tenant_id e você não passar, uso a empresa do token.",
    inputSchema: obj({ funcao: str("Nome da função (ex.: wa_campaign_action)"), argumentos: { type: "object", description: "Argumentos com os nomes exatos (p_...)" } }, ["funcao"]),
    annotations: { ...ACT, destructiveHint: true },
    run: async (ctx, a) => {
      const fn = String(a.funcao ?? "");
      if (!/^[a-z_][a-z0-9_]*$/.test(fn) || fn.startsWith("mcp_")) throw new Error("Função inválida");
      const sig = await functionArgs(ctx, fn);
      if (sig === null) throw new Error(`Função ${fn} não existe ou o usuário não pode chamá-la. Veja catalogo_cro.`);
      const args = { ...(a.argumentos ?? {}) } as Record<string, unknown>;
      if (/\bp_tenant_id\b/.test(sig) && args.p_tenant_id === undefined) args.p_tenant_id = ctx.tenant_id;
      return await rpc(ctx, fn, args);
    },
  },
  {
    name: "alterar_tabela", title: "Inserir, alterar ou apagar linhas", write: true,
    description: "Insere, altera ou apaga linhas de uma tabela do CRO com as permissões do usuário. Em tabelas da empresa o tenant_id é colocado/filtrado sozinho. Alterar e apagar exigem filtros (ex.: {id: \"...\"}). Prefira executar_funcao_cro quando existir uma função própria (ela aplica as regras do CRM).",
    inputSchema: obj({
      tabela: str("Nome da tabela"), operacao: str("inserir, alterar ou apagar", { enum: ["inserir", "alterar", "apagar"] }),
      dados: { description: "Objeto (ou lista, para inserir várias) com as colunas", type: ["object", "array"] },
      filtros: { type: "object", description: "Obrigatório para alterar/apagar: {coluna: valor ou 'op.valor'}" },
    }, ["tabela", "operacao"]),
    annotations: { ...ACT, destructiveHint: true, openWorldHint: false },
    run: async (ctx, a) => {
      const table = String(a.tabela);
      const t = await tableInfo(ctx, table);
      const db = await userDb(ctx);
      const op = String(a.operacao);
      if (op === "inserir") {
        const rows = (Array.isArray(a.dados) ? a.dados : [a.dados]).filter(Boolean).map((r: any) => (t.da_empresa ? { ...r, tenant_id: ctx.tenant_id } : r));
        if (!rows.length) throw new Error("Informe os dados a inserir");
        const { data, error } = await db.from(table).insert(rows).select();
        if (error) throw new Error(error.message);
        return { inseridos: (data ?? []).length, linhas: data };
      }
      if (!a.filtros || !Object.keys(a.filtros).length) throw new Error("Informe filtros para alterar ou apagar (ex.: {id: \"...\"})");
      let q: any = op === "alterar"
        ? db.from(table).update({ ...(a.dados ?? {}), ...(t.da_empresa ? { tenant_id: ctx.tenant_id } : {}) })
        : op === "apagar" ? db.from(table).delete() : null;
      if (!q) throw new Error("Operação inválida");
      if (t.da_empresa) q = q.eq("tenant_id", ctx.tenant_id);
      q = applyFilters(q, a.filtros).select();
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return { [op === "alterar" ? "alterados" : "apagados"]: (data ?? []).length, linhas: data };
    },
  },
  {
    name: "chamar_servico_cro", title: "Chamar serviço do CRO", write: true,
    description: "Chama um serviço do CRO (Edge Function) como o usuário, igual à tela: WhatsApp oficial (wa-cloud), QR Code (wa-evolution), Meta (meta-assets, meta-insights, meta-audiences, capi-health), configurações (tenant-admin), IA (ai-analyze), Google Ads etc. O tenant_id vai sozinho. Lista completa em catalogo_cro.",
    inputSchema: obj({
      servico: str("Nome do serviço (ex.: wa-cloud)"), dados: { type: "object", description: "Corpo JSON (ex.: {action: \"sync_templates\"})" },
      metodo: str("POST (padrão) ou GET", { enum: ["POST", "GET"] }), consulta: { type: "object", description: "Parâmetros de URL (para GET)" },
    }, ["servico"]),
    annotations: { ...ACT, destructiveHint: true },
    run: async (ctx, a) => await service(ctx, String(a.servico), a.dados ?? {}, a.metodo === "GET" ? "GET" : "POST",
      Object.fromEntries(Object.entries(a.consulta ?? {}).map(([k, v]) => [k, String(v)]))),
  },

  // ------------------------------------------------------------- Meta: Pixel, CAPI e anúncios
  {
    name: "criar_pixel_meta", title: "Criar Pixel no Meta", write: true,
    description: "Cria um Pixel (conjunto de dados) novo na conta de anúncios da empresa e já deixa ele como Pixel do CRO. Precisa do Facebook conectado em Integrações.",
    inputSchema: obj({ nome: str("Nome do Pixel"), conta_anuncios: str("act_... (padrão: a conta já escolhida no CRO)") }, ["nome"]),
    annotations: ACT,
    run: async (ctx, a) => await service(ctx, "meta-assets", { action: "create_pixel", name: a.nome, ad_account_id: a.conta_anuncios ?? null }),
  },
  {
    name: "configurar_pixel_meta", title: "Adicionar Pixel e CAPI", write: true,
    description: "Define o Pixel do CRO (e a conta de anúncios). Com token_capi, salva também o Token CAPI do Events Manager. Sem token, usa o login do Facebook já conectado.",
    inputSchema: obj({
      pixel_id: str("ID do Pixel"), conta_anuncios: str("act_... (opcional)"), nome_pixel: str("Nome para mostrar (opcional)"),
      token_capi: str("Token CAPI do Events Manager (opcional)"), test_event_code: str("Código de teste (opcional)"),
    }, ["pixel_id"]),
    annotations: ACT,
    run: async (ctx, a) => {
      const out: Record<string, unknown> = {};
      if (a.token_capi) out.capi = await service(ctx, "tenant-admin", { action: "save_meta_manual", pixel_id: a.pixel_id, access_token: a.token_capi, test_event_code: a.test_event_code ?? null });
      out.selecao = await service(ctx, "meta-assets", { ad_account_id: a.conta_anuncios ?? null, ad_account_name: null, pixel_id: a.pixel_id, pixel_name: a.nome_pixel ?? null });
      return out;
    },
  },
  {
    name: "testar_capi", title: "Testar CAPI", write: true,
    description: "Envia um evento Lead de teste ao Pixel do CRO para confirmar que o Meta recebe. Atenção: sem código de teste configurado, o Meta conta como Lead de verdade.",
    inputSchema: obj({}), annotations: ACT,
    run: async (ctx) => await service(ctx, "capi-health", {}),
  },
  {
    name: "sincronizar_meta_ads", title: "Sincronizar Meta Ads", write: true,
    description: "Traz gastos, cliques e campanhas do Meta Ads para o CRO e cruza com leads e vendas.",
    inputSchema: obj({ dias: { type: "integer", minimum: 1, maximum: 365, description: "Padrão 30" }, conta_anuncios: str("act_... (opcional)") }),
    annotations: ACT,
    run: async (ctx, a) => {
      const r: any = await service(ctx, "meta-insights", { days: a.dias ?? 30, ad_account_id: a.conta_anuncios ?? undefined });
      return { ok: r?.ok, sincronizadas: r?.synced, campanhas: (r?.campaigns ?? []).slice(0, 30) };
    },
  },

  // ------------------------------------------------------------- WhatsApp
  {
    name: "conectar_whatsapp_qr", title: "Conectar WhatsApp por QR Code", write: true,
    description: "Pede um QR Code para conectar o WhatsApp do celular (acao connect) ou desconecta (disconnect/logout). Depois de connect, chame status_whatsapp em alguns segundos para pegar o QR e mostre à pessoa para ela escanear.",
    inputSchema: obj({ acao: str("connect, disconnect ou logout", { enum: ["connect", "disconnect", "logout"] }) }),
    annotations: ACT,
    run: async (ctx, a) => await rpc(ctx, "wa_gateway_connect", { p_tenant_id: ctx.tenant_id, p_action: a.acao ?? "connect" }),
  },
  {
    name: "conectar_whatsapp_oficial", title: "Conectar API oficial do WhatsApp", write: true,
    description: "Conecta (ou atualiza) a API oficial da Meta: Phone Number ID, WABA ID e token de acesso permanente (usuário do sistema). Testa a conexão e já busca os modelos aprovados. Para usar este canal em vez do QR, chame usar_canal_whatsapp com cloud_api.",
    inputSchema: obj({
      phone_number_id: str("ID do número de telefone"), waba_id: str("ID da conta do WhatsApp Business"),
      token_acesso: str("Token permanente (deixe vazio para manter o atual)"), app_secret: str("App Secret (opcional, valida o webhook)"),
    }, ["phone_number_id", "waba_id"]),
    annotations: ACT,
    run: async (ctx, a) => await service(ctx, "wa-cloud", { action: "save", phone_number_id: a.phone_number_id, waba_id: a.waba_id, access_token: a.token_acesso ?? "", app_secret: a.app_secret ?? "" }),
  },
  {
    name: "usar_canal_whatsapp", title: "Escolher canal do WhatsApp", write: true,
    description: "Define qual conexão o CRO usa para enviar e receber: gateway (QR Code) ou cloud_api (API oficial).",
    inputSchema: obj({ canal: str("gateway ou cloud_api", { enum: ["gateway", "cloud_api"] }) }, ["canal"]),
    annotations: ACT,
    run: async (ctx, a) => await rpc(ctx, "wa_channel_set", { p_tenant_id: ctx.tenant_id, p_provider: a.canal }),
  },
  {
    name: "criar_modelo_whatsapp", title: "Criar modelo da API oficial", write: true,
    description: "Cria um modelo de mensagem (template) na API oficial e manda para aprovação da Meta. Variáveis no texto como {{1}}, {{2}}. Botões no formato da Meta, ex.: [{type:\"QUICK_REPLY\",text:\"Quero saber mais\"}] ou [{type:\"URL\",text:\"Ver site\",url:\"https://...\"}].",
    inputSchema: obj({
      nome: str("Nome (minúsculas, números e _)"), categoria: str("MARKETING, UTILITY ou AUTHENTICATION", { enum: ["MARKETING", "UTILITY", "AUTHENTICATION"] }),
      texto: str("Corpo da mensagem, com {{1}} para variáveis"), idioma: str("Padrão pt_BR"),
      cabecalho: str("Título em texto (opcional)"), rodape: str("Rodapé (opcional)"),
      exemplos: { type: "array", items: { type: "string" }, description: "Exemplo para cada variável, na ordem" },
      botoes: { type: "array", items: { type: "object" }, description: "Botões no formato da Meta (opcional)" },
    }, ["nome", "texto"]),
    annotations: ACT,
    run: async (ctx, a) => await service(ctx, "wa-cloud", {
      action: "create_template", name: a.nome, category: a.categoria ?? "MARKETING", language: a.idioma ?? "pt_BR",
      body_text: a.texto, header_text: a.cabecalho ?? null, footer_text: a.rodape ?? null, examples: a.exemplos ?? null, buttons: a.botoes ?? null,
    }),
  },
  {
    name: "apagar_modelo_whatsapp", title: "Apagar modelo da API oficial", write: true,
    description: "Apaga um modelo (template) da conta do WhatsApp Business, em todos os idiomas.",
    inputSchema: obj({ nome: str("Nome do modelo") }, ["nome"]),
    annotations: { ...ACT, destructiveHint: true },
    run: async (ctx, a) => await service(ctx, "wa-cloud", { action: "delete_template", name: a.nome }),
  },
  {
    name: "sincronizar_modelos_whatsapp", title: "Atualizar modelos da API oficial", write: true,
    description: "Busca na Meta os modelos e o status de aprovação (APPROVED, PENDING, REJECTED) e atualiza o CRO.",
    inputSchema: obj({}), annotations: ACT,
    run: async (ctx) => await service(ctx, "wa-cloud", { action: "sync_templates" }),
  },
  {
    name: "enviar_modelo_whatsapp", title: "Enviar modelo da API oficial", write: true,
    description: "Envia um modelo aprovado para um telefone ou conversa (necessário fora das 24 h da última mensagem do cliente).",
    inputSchema: obj({
      modelo: str("Nome do modelo"), idioma: str("Padrão pt_BR"), variaveis: { type: "array", items: { type: "string" }, description: "Valores de {{1}}, {{2}}..." },
      telefone: str("Telefone com DDD"), conversa_id: str("Conversa existente"),
    }, ["modelo"]),
    annotations: ACT,
    run: async (ctx, a) => await rpc(ctx, "wa_send_template", {
      p_tenant_id: ctx.tenant_id, p_template: { name: a.modelo, language: a.idioma ?? "pt_BR", params: a.variaveis ?? [] },
      p_phone: a.telefone ?? null, p_conversation_id: a.conversa_id ?? null,
    }),
  },
  {
    name: "enviar_midia_whatsapp", title: "Enviar foto, vídeo, áudio ou arquivo", write: true,
    description: "Envia uma mídia por link público (imagem, vídeo, áudio ou documento) para um telefone ou conversa.",
    inputSchema: obj({
      url: str("Link público do arquivo"), tipo: str("image, video, audio ou document", { enum: ["image", "video", "audio", "document"] }),
      legenda: str("Legenda (opcional)"), nome_arquivo: str("Nome do arquivo (documentos)"), telefone: str("Telefone com DDD"), conversa_id: str("Conversa existente"),
    }, ["url", "tipo"]),
    annotations: ACT,
    run: async (ctx, a) => await rpc(ctx, "wa_send_media", {
      p_tenant_id: ctx.tenant_id, p_media_url: a.url, p_media_type: a.tipo, p_file_name: a.nome_arquivo ?? null,
      p_caption: a.legenda ?? null, p_phone: a.telefone ?? null, p_conversation_id: a.conversa_id ?? null,
    }),
  },
  {
    name: "criar_disparo", title: "Criar disparo de WhatsApp", write: true,
    description: "Cria um disparo (fica em rascunho) e adiciona o público. Público: contatos do CRM (contatos_ids), lista do discador (lista) ou pessoas avulsas (pessoas: [{nome, telefone}]). Na API oficial, informe modelo para enviar um template aprovado. Para começar a enviar, use controlar_disparo com iniciar.",
    inputSchema: obj({
      nome: str("Nome do disparo"),
      mensagens: { type: "array", items: { type: "string" }, description: "Variações da mensagem ({nome} vira o primeiro nome). Uma é sorteada por envio." },
      contatos_ids: { type: "array", items: { type: "string" }, description: "IDs de contatos do CRM" },
      lista: str("Nome da lista do discador"), filtros_lista: { type: "object", description: "uf, city, only_pending, skip_not_interested" },
      pessoas: { type: "array", items: { type: "object" }, description: "[{nome, telefone}]" },
      modelo: str("Modelo aprovado da API oficial (opcional)"), modelo_idioma: str("Padrão pt_BR"),
      modelo_variaveis: { type: "array", items: { type: "string" }, description: "Valores das variáveis do modelo" },
      limite_diario: { type: "integer", minimum: 1, maximum: 1000 }, intervalo_min: { type: "integer", minimum: 5 }, intervalo_max: { type: "integer", minimum: 5 },
      hora_inicio: { type: "integer", minimum: 0, maximum: 23 }, hora_fim: { type: "integer", minimum: 1, maximum: 24 },
      rodape_sair: { type: "boolean", description: "Incluir 'responda SAIR para não receber' (padrão sim)" },
    }, ["nome"]),
    annotations: ACT,
    run: async (ctx, a) => {
      const saved: any = await rpc(ctx, "wa_campaign_save", {
        p_tenant_id: ctx.tenant_id, p_id: null, p_name: a.nome,
        p_messages: (a.mensagens && a.mensagens.length) ? a.mensagens : [a.modelo ? `[modelo ${a.modelo}]` : "Olá {nome}!"],
        p_min_delay: a.intervalo_min ?? 45, p_max_delay: Math.max(a.intervalo_max ?? 120, a.intervalo_min ?? 45),
        p_daily_limit: a.limite_diario ?? 80, p_start_hour: a.hora_inicio ?? 8, p_end_hour: a.hora_fim ?? 20, p_opt_out_footer: a.rodape_sair ?? true,
      });
      const id = typeof saved === "string" ? saved : saved?.id ?? saved?.campaign_id;
      if (!id) return { disparo: saved, aviso: "Disparo criado, mas não identifiquei o ID para adicionar o público." };
      const out: Record<string, unknown> = { disparo_id: id };
      if (a.modelo) out.modelo = await rpc(ctx, "wa_campaign_set_template", { p_campaign_id: id, p_template: { name: a.modelo, language: a.modelo_idioma ?? "pt_BR", params: a.modelo_variaveis ?? [] } });
      if (a.contatos_ids?.length) out.contatos = await rpc(ctx, "wa_campaign_add_recipients", { p_campaign_id: id, p_source: "contacts", p_list_name: null, p_contact_ids: a.contatos_ids, p_rows: null, p_filters: {} });
      if (a.lista) out.lista = await rpc(ctx, "wa_campaign_add_recipients", { p_campaign_id: id, p_source: "dial_list", p_list_name: a.lista, p_contact_ids: null, p_rows: null, p_filters: a.filtros_lista ?? {} });
      if (a.pessoas?.length) out.pessoas = await rpc(ctx, "wa_campaign_add_recipients", { p_campaign_id: id, p_source: "rows", p_list_name: null, p_contact_ids: null, p_rows: a.pessoas, p_filters: {} });
      out.proximo_passo = "Para começar a enviar: controlar_disparo com acao iniciar.";
      return out;
    },
  },
];

export async function runFullTool(ctx: Ctx, def: FullTool, args: Record<string, any>) {
  if (def.write && ctx.scope !== "write") throw new Error("Este token é só de leitura. Crie um token com “leitura e ações” no CRO.");
  try {
    const result = await def.run(ctx, args);
    await ctx.svc.rpc("mcp_log_call", { p_token_id: ctx.token_id, p_tenant_id: ctx.tenant_id, p_user_id: ctx.user_id, p_tool: def.name, p_ok: true, p_error: null, p_args: def.write ? redact(args) : null });
    return result;
  } catch (e) {
    const msg = (e as Error).message;
    await ctx.svc.rpc("mcp_log_call", { p_token_id: ctx.token_id, p_tenant_id: ctx.tenant_id, p_user_id: ctx.user_id, p_tool: def.name, p_ok: false, p_error: msg, p_args: def.write ? redact(args) : null });
    throw e;
  }
}

// tokens e segredos nunca vão para o registro de chamadas
function redact(args: Record<string, any>) {
  const out = JSON.parse(JSON.stringify(args ?? {}));
  const walk = (o: any) => {
    if (!o || typeof o !== "object") return;
    for (const k of Object.keys(o)) {
      if (/token|secret|senha|password|access_token|app_secret/i.test(k)) o[k] = "***";
      else walk(o[k]);
    }
  };
  walk(out);
  return out;
}
