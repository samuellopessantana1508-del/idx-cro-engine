import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { validateWebhookKey } from "../_shared/webhook-auth.ts";
import { normalizePhone } from "../_shared/phone-utils.ts";
import { canOperateTenantOrPlatform } from "../_shared/access.ts";

const supa = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") || "*",
  "Access-Control-Allow-Headers": "authorization, x-api-key, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

const MIN_INTERVAL_MS = Number(Deno.env.get("AI_MIN_INTERVAL_MINUTES") ?? "3") * 60_000;
const MIN_NEW_MESSAGES = Number(Deno.env.get("AI_MIN_NEW_MESSAGES") ?? "1");
const MAX_CONTEXT_MESSAGES = 80;
const AI_TIMEOUT_MS = Number(Deno.env.get("AI_TIMEOUT_MS") ?? "120000");

const VALID_SIGNAL_TYPES = [
  "interest",
  "high_intent",
  "negotiation",
  "declared_purchase",
  "confirmed_sale",
  "abandonment",
] as const;

const LEGACY_TYPE_MAP: Record<string, string> = {
  commitment: "high_intent",
  post_sale: "declared_purchase",
};

type AuthResult =
  | { ok: true; isWebhook: false; userId: string; userEmail: string | null }
  | { ok: true; isWebhook: true; tenantId: string; internal?: false }
  | { ok: true; isWebhook: true; tenantId: null; internal: true }
  | { ok: false; error: string };

async function authenticate(req: Request): Promise<AuthResult> {
  const jwt = req.headers.get("Authorization")?.replace("Bearer ", "");
  // chamada interna (automações do CRO lendo conversas da conexão do WhatsApp)
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (jwt && serviceKey && jwt === serviceKey) return { ok: true, isWebhook: true, tenantId: null, internal: true };
  if (jwt) {
    const { data, error } = await supa.auth.getUser(jwt);
    if (!error && data.user) {
      return { ok: true, isWebhook: false, userId: data.user.id, userEmail: data.user.email ?? null };
    }
  }
  const apiKey = req.headers.get("x-api-key");
  if (apiKey) {
    const result = await validateWebhookKey(apiKey);
    if (result.ok) return { ok: true, isWebhook: true, tenantId: result.tenantId };
  }
  return { ok: false, error: "unauthorized" };
}

const SYSTEM_PROMPT = `Você é um assistente de inteligência comercial para negócios locais brasileiros.
Analise conversas de WhatsApp e extraia informações comerciais estruturadas.

REGRAS OBRIGATÓRIAS:
- Extraia APENAS informações explicitamente mencionadas na conversa
- Se uma informação não está clara ou é ambígua, marque confiança abaixo de 0.5
- NÃO invente, suponha ou infira dados não mencionados
- Preserve exatamente como as informações foram escritas pelo contato
- Para cada dado extraído, cite a mensagem fonte
- Identifique sinais de venda baseados SOMENTE em evidências concretas
- Respeite minimização de dados: extraia apenas o necessário para CRM comercial
- Informações sensíveis (CPF, RG, dados bancários) devem ser IGNORADAS

TAXONOMIA DE SINAIS COMERCIAIS (use exatamente estes tipos):

1. "interest" — Demonstração inicial de interesse. O cliente pergunta sobre produto/serviço, pede informações, demonstra curiosidade.
   Exemplos: "Quanto custa?", "Vocês têm esse produto?", "Como funciona?"
   confidence típica: 0.5-0.8

2. "high_intent" — Forte intenção mas sem compromisso concreto. O cliente demonstra urgência ou forte desejo mas ainda não fechou negócio.
   Exemplos: "Quero contratar hoje", "Preciso disso urgente", "Estou decidido a comprar", "quero comprar agora"
   confidence típica: 0.7-0.9

3. "negotiation" — Negociação ativa. O cliente está negociando preço, condições, prazos ou detalhes da compra.
   Exemplos: "Tem desconto?", "Pode parcelar?", "Se fechar hoje, qual o valor?", "Aceita PIX?"
   confidence típica: 0.6-0.85

4. "declared_purchase" — O cliente AFIRMA ter comprado, mas NÃO há comprovação verificável na conversa. O cliente diz que pagou, que comprou, que fechou — mas são apenas palavras, sem comprovante, recibo, número de pedido ou confirmação de pagamento do sistema.
   IMPORTANTE: "Comprei e gostei muito", "Já paguei", "Acabei de comprar", "Compra finalizada" são SEMPRE declared_purchase.
   confidence MÁXIMA para este tipo: 0.85 (nunca acima)

5. "confirmed_sale" — Venda VERIFICADA com evidência concreta na conversa: comprovante de pagamento enviado, confirmação do sistema, número de pedido compartilhado, screenshot de pagamento, link de rastreamento, ou a EMPRESA confirma o recebimento do pagamento.
   NUNCA classifique como confirmed_sale apenas com base na declaração verbal do cliente.
   Apenas se a EMPRESA respondeu confirmando o pagamento ou há evidência sistêmica.
   confidence MÍNIMA: 0.9

6. "abandonment" — O cliente mostrou interesse mas desistiu, sumiu, disse que não quer mais, ou não responde há muito tempo.
   Exemplos: "Vou pensar melhor", "Agora não posso", "Não tenho interesse mais", "Desisto", silêncio após interesse demonstrado
   confidence típica: 0.5-0.8

QUEM É O CONTATO (campo contact_type):
- "cliente": pessoa interessada em comprar/contratar o que a empresa vende
- "equipe_ou_fornecedor": funcionário, sócio, vendedor, parceiro, fornecedor ou prestador falando COM a empresa sobre trabalho
  (ex.: manda propostas/contratos da própria empresa para outros, lista de materiais, escala, "o cliente fulano pediu...", repassa pedidos de terceiros)
- "pessoal": conversa pessoal ou familiar, sem relação com compra
- "indefinido": não dá para saber
Se NÃO for "cliente", NÃO gere sale_signals (retorne []) e use purchase_probability 0.

MENSAGENS DE TESTE, BRINCADEIRA OU ELOGIO NÃO SÃO SINAIS:
- "teste", "testando", "só testando", "kkk", figurinhas, áudios sem texto: ignore
- Elogio ou aprovação de material ("aprovadíssimo", "amei", "top", "perfeito", "gostei da proposta") é no máximo "interest", NUNCA declared_purchase
- "Quero receber", "manda a apresentação", "me envia o cardápio" é "interest"

QUANDO É COMPRA (declared_purchase / confirmed_sale):
- Só conta se o CLIENTE (linhas CLIENTE) disser que pagou, fechou, contratou ou comprou O PRODUTO/SERVIÇO DESTA EMPRESA
  (ex.: "fechado, pode reservar a data", "fiz o pix do sinal", "pode mandar o contrato que eu assino", "segue o comprovante")
- Arquivo do cliente com nome de comprovante ("Comprovante...", "pix...", "recibo...") junto com contexto de pagamento: declared_purchase com confidence 0.8
- Contrato ou proposta enviados pela empresa, ou o cliente só pedir proposta/orçamento: NÃO é compra (é interest ou negotiation)
- Pergunta de preço ou condição ("por 800 reais?", "dá pra parcelar?") é negotiation, não compra
- Se a compra é de outra loja/assunto, não conta
- Pode faltar a parte da empresa na conversa (só aparecem mensagens do cliente). Não suponha que algo foi fechado sem o cliente dizer.

NOME DO CONTATO:
- Use SOMENTE o nome com que a pessoa se apresenta ("sou a Carla", "aqui é o João") ou como a empresa a chama na conversa
- NUNCA use nomes que aparecem em arquivos, contratos, propostas, listas ou mensagens encaminhadas (ex.: "Contrato Douratto Lorena Souza.pdf" NÃO quer dizer que o contato se chama Lorena)
- Na dúvida, name.value = null

INTERESSE (purchase_probability, de 0 a 1), olhando principalmente as mensagens MAIS RECENTES:
- 0: sem relação com compra, equipe/fornecedor, pessoal, teste
- 0.2 a 0.4: curiosidade, pediu informação
- 0.5 a 0.7: pediu proposta/orçamento, perguntou condição, quer negociar
- 0.75 a 0.9: quer fechar, pediu contrato, combinou data/pagamento
- 0.95: disse que pagou ou fechou
- Se a última mensagem do cliente mostra interesse claro (ex.: "quero negociar a proposta"), o interesse NÃO pode ser 0 e intent deve ser preenchida

REGRAS CRÍTICAS DE CLASSIFICAÇÃO:
- Uma declaração verbal de compra ("comprei", "paguei", "fechei") é SEMPRE "declared_purchase", NUNCA "confirmed_sale"
- "confirmed_sale" EXIGE evidência de pagamento verificável ou confirmação da empresa
- Na dúvida entre declared_purchase e confirmed_sale, use SEMPRE declared_purchase
- Múltiplos sinais podem existir na mesma conversa (ex: interest → high_intent → negotiation → declared_purchase)
- Cada sinal deve ter uma evidência textual específica da conversa
- Não duplique sinais do mesmo tipo para a mesma evidência

REGRAS ABSOLUTAS DE PREENCHIMENTO DO JSON:
- Se um campo não tem informação real extraída da conversa, use null (não use a palavra "string")
- Se não há produtos de interesse identificados, retorne um array vazio: "products_of_interest": []
- Se não há objeções identificadas, retorne um array vazio: "objections": []
- Se não há preferências identificadas, retorne um objeto vazio: "preferences": {}
- NUNCA copie textos do template como dados reais. Exemplos PROIBIDOS: "string", "string ou null", "value", "key", "ids", "João Silva", "Corte de cabelo", "Achei caro", "abc12345", "def67890"
- Se o exemplo diz "João Silva", NÃO escreva "João Silva" — escreva o nome REAL do cliente ou null
- Se o exemplo diz "Corte de cabelo", NÃO escreva "Corte de cabelo" — escreva o produto REAL ou []
- Se o exemplo diz "Achei caro", NÃO escreva "Achei caro" — escreva a objeção REAL ou []
- Cada valor retornado DEVE ser uma informação que EXISTE nas mensagens da conversa

Retorne EXCLUSIVAMENTE um JSON válido, sem markdown, sem explicações adicionais.`;

type CatalogItem = { id: string; name: string; category: string | null; price: number | null };

function buildUserPrompt(
  messages: Array<{ direction: string; body: string | null; timestamp: string; id: string; content_type: string }>,
  previousInsight: Record<string, unknown> | null,
  catalog: CatalogItem[] = [],
  profileName: string | null = null,
): string {
  const msgLines = messages.map((m) => {
    const who = m.direction === "inbound" ? "CLIENTE" : "EMPRESA";
    const ts = new Date(m.timestamp).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
    const text = m.content_type === "text" ? (m.body ?? "") : `[${m.content_type}]${m.body ? ` ${m.body}` : ""}`;
    return `[${ts}] ${who} (msg:${m.id.substring(0, 8)}): ${text}`;
  }).join("\n");

  const previousContext = previousInsight
    ? `\nANÁLISE ANTERIOR (só como referência; PODE ESTAR ERRADA. Refaça tudo com base nas mensagens abaixo; o que as mensagens mais recentes mostram vale mais):\n${JSON.stringify(previousInsight, null, 2)}\n`
    : "";

  // Piloto automático ligado: a IA escolhe o produto do catálogo da empresa
  const catalogBlock = catalog.length
    ? `\nCATÁLOGO DA EMPRESA (escolha em commercial.matched_offer o item que o cliente quer, pelo id; se não der para saber, id null):\n${
      catalog.map((o) => `- id:${o.id} | ${o.name}${o.category ? ` (${o.category})` : ""}${o.price ? ` | R$ ${o.price}` : ""}`).join("\n")}\n`
    : "";

  const profile = profileName ? `\nNOME DO CONTATO NO PERFIL DO WHATSAPP: ${profileName} (é quem está conversando; nomes de outras pessoas citadas em arquivos ou na conversa são terceiros)\n` : "";
  return `${previousContext}${catalogBlock}${profile}
MENSAGENS PARA ANALISAR:
${msgLines}

Retorne um JSON com esta estrutura exata (use null quando não houver dado real, [] para listas vazias, {} para objeto vazio):
{
  "contact_info": {
    "name": {"value": null, "confidence": 0.0, "source_msg_ids": []},
    "email": {"value": null, "confidence": 0.0, "source_msg_ids": []},
    "phone": {"value": null, "confidence": 0.0, "source_msg_ids": []},
    "address": {"value": null, "confidence": 0.0, "source_msg_ids": []}
  },
  "commercial": {
    "products_of_interest": [],
    "objections": [],
    "preferences": {},
    "budget_mentioned": null,
    "urgency": null${catalog.length ? `,
    "matched_offer": {"id": null, "confidence": 0.0}` : ""}
  },
  "contact_type": "indefinido",
  "sale_signals": [],
  "summary": null,
  "intent": null,
  "sentiment": "neutral",
  "purchase_probability": 0.0,
  "commercial_notes": null
}

REGRAS PARA PREENCHER:
- Preencha SOMENTE campos que tenham informação REAL nas mensagens acima
- contact_info.name.value: coloque o nome REAL que o cliente escreveu, ou null se não disse o nome
- products_of_interest: liste SOMENTE produtos que o cliente realmente perguntou nas mensagens. Se nenhum produto foi mencionado, mantenha []
- objections: liste SOMENTE reclamações ou resistências que o cliente realmente expressou. Se não houve, mantenha []
- sale_signals.evidence: copie um TRECHO REAL de uma mensagem acima como prova
- summary: escreva um resumo do que REALMENTE aconteceu na conversa, em português, começando pelo que o cliente quer AGORA
- intent: frase curta em português sobre o que o cliente quer agora (ex.: "Quer negociar a proposta enviada"); null só se não houver nada comercial
- NÃO invente dados. NÃO copie os exemplos. Use SOMENTE o que está nas mensagens${catalog.length ? `
- matched_offer.id: SOMENTE um id que esteja no CATÁLOGO acima e que corresponda ao que o cliente pediu; confidence alta só se o cliente citou claramente aquele produto/serviço` : ""}`;
}

/** Nome só vale se aparecer numa mensagem de texto (não em nome de arquivo, contrato, proposta). */
function sanitizeName(analysis: Record<string, unknown>, msgs: Array<{ body: string | null; content_type: string }>) {
  const ci = analysis.contact_info as Record<string, any> | undefined;
  const v = String(ci?.name?.value ?? "").trim();
  if (!v) return;
  const first = v.split(/\s+/)[0].toLowerCase();
  const inText = msgs.some((m) => m.content_type === "text" && String(m.body ?? "").toLowerCase().includes(first));
  if (!inText && ci?.name) { ci.name.value = null; ci.name.confidence = 0; }
}

/** Piloto automático: configuração da empresa e catálogo (só quando ligado). */
async function autopilotCatalog(tenantId: string): Promise<{ on: boolean; catalog: CatalogItem[] }> {
  const { data: cfg } = await supa.from("crm_autopilot_settings").select("enabled").eq("tenant_id", tenantId).maybeSingle();
  if (!cfg?.enabled) return { on: false, catalog: [] };
  const { data } = await supa.from("offers").select("id, name, category, price").eq("tenant_id", tenantId).eq("status", "active")
    .order("sort_order").order("name").limit(80);
  return { on: true, catalog: (data ?? []) as CatalogItem[] };
}

async function callAI(systemPrompt: string, userPrompt: string, modelOverride?: string): Promise<{ text: string; model: string }> {
  const provider = (Deno.env.get("AI_PROVIDER") ?? "anthropic").toLowerCase();
  const apiKey = (provider === "gemini" ? Deno.env.get("GEMINI_API_KEY") : null) || Deno.env.get("AI_API_KEY") || "";
  const model = modelOverride || Deno.env.get("AI_MODEL") || (
    provider === "openai" ? "gpt-4o-mini" :
    provider === "gemini" ? "gemini-flash-latest" :
    provider === "ollama" ? "qwen2.5:7b" :
    "claude-sonnet-4-20250514"
  );

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

  try {
    if (provider === "ollama") {
      const ollamaUrl = Deno.env.get("AI_OLLAMA_URL");
      if (!ollamaUrl) throw new Error("AI_OLLAMA_URL not configured for Ollama provider");

      const ollamaKey = apiKey || Deno.env.get("AI_OLLAMA_KEY") || "";
      const endpoint = `${ollamaUrl.replace(/\/$/, "")}/api/chat`;

      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(ollamaKey ? { Authorization: `Bearer ${ollamaKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          format: "json",
          stream: false,
          options: { temperature: 0.1, num_ctx: 8192 },
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const err = await res.text().catch(() => "");
        throw new Error(`Ollama error ${res.status}: ${err}`);
      }
      const data = await res.json();
      return { text: data.message?.content ?? "", model };
    }

    if (provider === "openai" || provider === "gemini") {
      if (!apiKey) throw new Error("AI_API_KEY not configured");
      // o Gemini (Google, com plano gratuito) aceita o mesmo formato da OpenAI
      const url = provider === "gemini" ? "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" : "https://api.openai.com/v1/chat/completions";
      const init: RequestInit = {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          max_tokens: provider === "gemini" ? 8192 : 2048,
          temperature: 0.1,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          response_format: { type: "json_object" },
        }),
        signal: controller.signal,
      };
      let res = await fetch(url, init);
      let usedModel = model;
      if (provider === "gemini" && [404, 429, 503].includes(res.status)) {
        // plano gratuito: limite por minuto (429), modelo lotado (503) ou modelo retirado (404).
        // Espera e tenta de novo; se continuar, usa o modelo reserva (AI_FALLBACK_MODEL).
        if (res.status !== 404) {
          await new Promise((r) => setTimeout(r, res.status === 429 ? 20_000 : 4_000));
          res = await fetch(url, init);
        }
        const fallback = Deno.env.get("AI_FALLBACK_MODEL") || "gemini-flash-lite-latest";
        if ([404, 429, 503].includes(res.status) && fallback !== model) {
          usedModel = fallback;
          const body = JSON.parse(String(init.body));
          res = await fetch(url, { ...init, body: JSON.stringify({ ...body, model: fallback }) });
        }
      }
      if (!res.ok) {
        const err = await res.text().catch(() => "");
        throw new Error(`${provider === "gemini" ? "Gemini" : "OpenAI"} error ${res.status}: ${err.slice(0, 300)}`);
      }
      const data = await res.json();
      return { text: data.choices?.[0]?.message?.content ?? "", model: usedModel };
    }

    // Default: Anthropic
    if (!apiKey) throw new Error("AI_API_KEY not configured");
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        temperature: 0.1,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      throw new Error(`Anthropic error ${res.status}: ${err}`);
    }
    const data = await res.json();
    const content = data.content?.find((b: { type: string }) => b.type === "text");
    return { text: content?.text ?? "", model };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(`AI provider timeout after ${AI_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function parseAIResponse(raw: string): Record<string, unknown> | null {
  let text = raw.trim();
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) text = jsonMatch[1].trim();

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1) return null;
  text = text.substring(start, end + 1);

  try {
    const parsed = JSON.parse(text);
    return validateAnalysis(parsed);
  } catch {
    return null;
  }
}

const PLACEHOLDER_VALUES = new Set([
  "string", "string ou null", "ids", "key", "value", "null",
  "citação curta da conversa", "resumo conciso da conversa em 1-2 frases",
  "intenção principal do cliente", "observações comerciais relevantes ou null",
  "observações comerciais relevantes", "nome do produto", "product name",
  "name", "text", "example", "exemplo", "n/a", "none", "nenhum",
  "nenhuma", "não identificado", "não informado", "desconhecido",
  "unknown", "not available", "not found", "sem informação",
  "abc12345", "def67890", "corte de cabelo", "achei caro",
  "joão silva", "joao silva",
]);

function isPlaceholder(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") {
    const trimmed = v.trim().toLowerCase();
    return PLACEHOLDER_VALUES.has(trimmed) || trimmed === "";
  }
  return false;
}

function sanitizeContactField(field: unknown): Record<string, unknown> {
  if (!field || typeof field !== "object") return { value: null, confidence: 0, source_msg_ids: [] };
  const f = field as Record<string, unknown>;
  if (isPlaceholder(f.value)) {
    f.value = null;
    f.confidence = 0;
  }
  if (Array.isArray(f.source_msg_ids)) {
    f.source_msg_ids = f.source_msg_ids.filter((id) => !isPlaceholder(id));
  }
  return f;
}

function validateAnalysis(obj: unknown): Record<string, unknown> | null {
  if (!obj || typeof obj !== "object") return null;
  const a = obj as Record<string, unknown>;

  if (!a.summary && !a.sale_signals && !a.contact_info) return null;

  if (isPlaceholder(a.summary)) a.summary = null;
  if (isPlaceholder(a.intent)) a.intent = null;
  if (isPlaceholder(a.commercial_notes)) a.commercial_notes = null;

  const contact = a.contact_info as Record<string, unknown> | undefined;
  if (contact) {
    contact.name = sanitizeContactField(contact.name);
    contact.email = sanitizeContactField(contact.email);
    contact.phone = sanitizeContactField(contact.phone);
    contact.address = sanitizeContactField(contact.address);
  }

  const commercial = a.commercial as Record<string, unknown> | undefined;
  if (commercial) {
    if (Array.isArray(commercial.products_of_interest)) {
      commercial.products_of_interest = (commercial.products_of_interest as Array<Record<string, unknown>>)
        .filter((p) => p.name && !isPlaceholder(p.name));
    }
    if (Array.isArray(commercial.objections)) {
      commercial.objections = (commercial.objections as Array<Record<string, unknown>>)
        .filter((o) => o.text && !isPlaceholder(o.text));
    }
    if (isPlaceholder(commercial.budget_mentioned)) commercial.budget_mentioned = null;
    const prefs = commercial.preferences as Record<string, unknown> | undefined;
    if (prefs) {
      for (const k of Object.keys(prefs)) {
        if (isPlaceholder(k) || isPlaceholder(prefs[k])) delete prefs[k];
      }
    }
  }

  if (Array.isArray(a.sale_signals)) {
    a.sale_signals = (a.sale_signals as Array<Record<string, unknown>>)
      .filter((sig) => sig.evidence && !isPlaceholder(sig.evidence))
      .map((sig) => {
        let rawType = String(sig.type ?? "interest").toLowerCase();
        if (LEGACY_TYPE_MAP[rawType]) rawType = LEGACY_TYPE_MAP[rawType];
        if (!(VALID_SIGNAL_TYPES as readonly string[]).includes(rawType)) rawType = "interest";
        sig.type = rawType;

        if (isPlaceholder(sig.product)) sig.product = null;
        if (Array.isArray(sig.source_msg_ids)) {
          sig.source_msg_ids = sig.source_msg_ids.filter((id: unknown) => !isPlaceholder(id));
        }

        sig.confidence = Math.min(1, Math.max(0, Number(sig.confidence ?? 0.5)));

        if (rawType === "declared_purchase" && (sig.confidence as number) > 0.85) {
          sig.confidence = 0.85;
        }
        if (rawType === "confirmed_sale" && (sig.confidence as number) < 0.9) {
          sig.confidence = 0.9;
        }

        return sig;
      });
  }

  a.purchase_probability = Math.min(1, Math.max(0, Number(a.purchase_probability ?? 0)));
  const validSentiments = ["positive", "neutral", "negative"];
  if (!validSentiments.includes(String(a.sentiment))) a.sentiment = "neutral";

  return a;
}

function extractField(obj: unknown): { value: string | null; confidence: number; sources: string[] } {
  if (!obj || typeof obj !== "object") return { value: null, confidence: 0, sources: [] };
  const o = obj as Record<string, unknown>;
  const raw = o.value ? String(o.value) : null;
  const value = raw && !isPlaceholder(raw) ? raw : null;
  return {
    value,
    confidence: value ? Number(o.confidence ?? 0) : 0,
    sources: Array.isArray(o.source_msg_ids) ? o.source_msg_ids.map(String).filter((s) => !isPlaceholder(s)) : [],
  };
}

async function updateCRM(
  tenantId: string,
  conversationId: string,
  analysis: Record<string, unknown>,
) {
  const contact = analysis.contact_info as Record<string, unknown> | undefined;
  if (!contact) return;

  const { data: conv } = await supa
    .from("whatsapp_conversations")
    .select("tracking_session_id")
    .eq("id", conversationId)
    .maybeSingle();

  if (!conv?.tracking_session_id) return;

  const name = extractField(contact.name);
  const email = extractField(contact.email);
  const phone = extractField(contact.phone);

  const updates: Record<string, unknown> = {};
  if (name.value && name.confidence >= 0.7) updates.customer_name = name.value;
  if (email.value && email.confidence >= 0.7) updates.customer_email = email.value;
  if (phone.value && phone.confidence >= 0.7) {
    const normalized = normalizePhone(phone.value);
    if (normalized) updates.customer_phone = normalized;
  }

  if (Object.keys(updates).length > 0) {
    updates.last_crm_activity_at = new Date().toISOString();
    await supa.from("tracking_sessions").update(updates).eq("id", conv.tracking_session_id);

    await supa.from("crm_activities").insert({
      tenant_id: tenantId,
      tracking_session_id: conv.tracking_session_id,
      activity_type: "system",
      body: "ai_data_extraction",
      metadata: {
        source: "ai_analyzer",
        fields_updated: Object.keys(updates).filter((k) => k !== "last_crm_activity_at"),
        confidence: { name: name.confidence, email: email.confidence, phone: phone.confidence },
      },
    });
  }
}

async function upsertInsight(
  tenantId: string,
  conversationId: string,
  analysis: Record<string, unknown>,
  lastMsgId: string,
  analyzedCount: number,
  model: string,
) {
  const contact = analysis.contact_info as Record<string, unknown> | undefined;
  const commercial = analysis.commercial as Record<string, unknown> | undefined;
  const saleSignals = analysis.sale_signals as Array<Record<string, unknown>> | undefined;

  const name = extractField(contact?.name);
  const email = extractField(contact?.email);
  const phone = extractField(contact?.phone);
  const address = extractField(contact?.address);

  const products = Array.isArray(commercial?.products_of_interest)
    ? (commercial.products_of_interest as Array<Record<string, unknown>>).map((p) => String(p.name ?? p)).filter(Boolean)
    : [];
  const objections = Array.isArray(commercial?.objections)
    ? (commercial.objections as Array<Record<string, unknown>>).map((o) => String(o.text ?? o)).filter(Boolean)
    : [];

  const purchaseProb = Math.min(1, Math.max(0, Number(analysis.purchase_probability ?? 0)));
  const sentiment = ["positive", "neutral", "negative"].includes(String(analysis.sentiment))
    ? String(analysis.sentiment)
    : "neutral";

  const insightRow = {
    tenant_id: tenantId,
    conversation_id: conversationId,
    extracted_name: name.value,
    extracted_email: email.value,
    extracted_phone: phone.value,
    extracted_address: address.value,
    products_of_interest: products,
    objections,
    preferences: commercial?.preferences ?? {},
    commercial_notes: analysis.commercial_notes ? String(analysis.commercial_notes) : null,
    summary: analysis.summary ? String(analysis.summary) : null,
    intent: analysis.intent ? String(analysis.intent) : null,
    sentiment,
    purchase_probability: purchaseProb,
    confidence_score: Math.min(1, Math.max(0,
      (name.confidence + email.confidence + phone.confidence) / 3,
    )),
    last_analyzed_message_id: lastMsgId,
    messages_analyzed_count: analyzedCount,
    model_used: model,
    extracted_data: analysis.contact_info ?? {},
    evidence: {
      commercial: analysis.commercial ?? {},
      sale_signals: saleSignals ?? [],
      // cliente, equipe_ou_fornecedor, pessoal ou indefinido: o piloto automático usa para não pôr equipe no CRM
      contact_type: analysis.contact_type ?? null,
    },
    processing_basis: "legitimate_interest",
    updated_at: new Date().toISOString(),
  };

  const { data: existing } = await supa
    .from("conversation_insights")
    .select("id, messages_analyzed_count")
    .eq("tenant_id", tenantId)
    .eq("conversation_id", conversationId)
    .maybeSingle();

  if (existing) {
    insightRow.messages_analyzed_count = (existing.messages_analyzed_count ?? 0) + analyzedCount;
    await supa.from("conversation_insights").update(insightRow).eq("id", existing.id);
  } else {
    await supa.from("conversation_insights").insert(insightRow);
  }

  await supa.from("whatsapp_conversations").update({
    ai_summary: insightRow.summary,
    ai_intent: insightRow.intent,
    ai_sentiment: insightRow.sentiment,
    ai_purchase_probability: insightRow.purchase_probability,
    ai_analyzed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("id", conversationId);

  let signalsCreated = 0;
  const notClient = ["equipe_ou_fornecedor", "pessoal"].includes(String(analysis.contact_type ?? ""));
  if (saleSignals && saleSignals.length > 0 && !notClient) {
    const { data: conv } = await supa
      .from("whatsapp_conversations")
      .select("tracking_session_id")
      .eq("id", conversationId)
      .maybeSingle();

    for (const sig of saleSignals) {
      let signalType = String(sig.type ?? "interest");
      if (LEGACY_TYPE_MAP[signalType]) signalType = LEGACY_TYPE_MAP[signalType];
      if (!(VALID_SIGNAL_TYPES as readonly string[]).includes(signalType)) continue;

      const conf = Math.min(1, Math.max(0, Number(sig.confidence ?? 0)));
      if (conf < 0.3) continue;

      const { data: existingSignal } = await supa
        .from("sale_signals")
        .select("id")
        .eq("conversation_id", conversationId)
        .eq("signal_type", signalType)
        .eq("tenant_id", tenantId)
        .in("status", ["detected", "confirmed"])
        .limit(1)
        .maybeSingle();
      if (existingSignal) continue;

      const isConfirmedSale = signalType === "confirmed_sale" && conf >= 0.9 && sig.evidence;
      const isDeclaredPurchase = signalType === "declared_purchase";

      const { data: insertedSig, error: insertErr } = await supa.from("sale_signals").insert({
        tenant_id: tenantId,
        conversation_id: conversationId,
        tracking_session_id: conv?.tracking_session_id ?? null,
        product_name: sig.product ? String(sig.product) : null,
        product_category: sig.category ? String(sig.category) : null,
        estimated_value: sig.estimated_value ? Number(sig.estimated_value) : null,
        signal_type: signalType,
        confidence: conf,
        evidence_text: sig.evidence ? String(sig.evidence) : null,
        evidence_messages: sig.source_msg_ids ?? [],
        requires_human_confirmation: isDeclaredPurchase ? true : !isConfirmedSale,
        status: isConfirmedSale ? "confirmed" : "detected",
        confirmed_at: isConfirmedSale ? new Date().toISOString() : null,
        purchase_data: isConfirmedSale ? {
          product: sig.product,
          value: sig.estimated_value,
          evidence: sig.evidence,
          detected_at: new Date().toISOString(),
          ready_for_capi: true,
          auto_confirmed: true,
        } : isDeclaredPurchase ? {
          product: sig.product,
          value: sig.estimated_value,
          evidence: sig.evidence,
          detected_at: new Date().toISOString(),
          ready_for_capi: false,
          requires_verification: true,
        } : null,
      }).select("id").maybeSingle();
      if (!insertErr) {
        signalsCreated++;
        if (isConfirmedSale && insertedSig?.id) {
          const funcUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/sale-confirm`;
          fetch(funcUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
            },
            body: JSON.stringify({
              action: "confirm_sale",
              tenant_id: tenantId,
              signal_id: insertedSig.id,
            }),
          }).catch(() => {});
        }
      }
    }
  }
  return signalsCreated;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const auth = await authenticate(req);
  if (!auth.ok) return json({ error: auth.error }, 401);

  const body = await req.json().catch(() => ({}));
  const action = String(body.action ?? "analyze_conversation");
  const tenantId = String(body.tenant_id ?? (auth.isWebhook ? auth.tenantId : "") ?? "");
  const conversationId = String(body.conversation_id ?? "");

  // Avaliação da IA (testes): lê mensagens enviadas no corpo e devolve a leitura, sem gravar nada
  if (action === "eval_messages") {
    const allowed = auth.isWebhook ? !!auth.internal
      : !!tenantId && await canOperateTenantOrPlatform(supa, tenantId, auth.userId, auth.userEmail);
    if (!allowed) return json({ error: "forbidden" }, 403);
    const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(0, 80).map((m: Record<string, unknown>, i: number) => ({
      id: `teste${String(i).padStart(4, "0")}`, direction: m.from === "empresa" ? "outbound" : "inbound",
      body: String(m.text ?? ""), content_type: String(m.type ?? "text"),
      timestamp: new Date(Date.now() - (80 - i) * 60_000).toISOString(),
    }));
    const catalog = (Array.isArray(body.catalog) ? body.catalog : []) as CatalogItem[];
    try {
      const ai = await callAI(SYSTEM_PROMPT, buildUserPrompt(msgs, null, catalog), typeof body.model === "string" ? body.model : undefined);
      return json({ ok: true, model: ai.model, analysis: parseAIResponse(ai.text) });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502);
    }
  }

  if (!tenantId) return json({ error: "missing_tenant_id" }, 400);
  if (!conversationId) return json({ error: "missing_conversation_id" }, 400);

  if (auth.isWebhook) {
    if (!auth.internal && auth.tenantId !== tenantId) {
      return json({ error: "tenant_mismatch" }, 403);
    }
  } else {
    if (!(await canOperateTenantOrPlatform(supa, tenantId, auth.userId, auth.userEmail))) {
      return json({ error: "forbidden" }, 403);
    }
  }

  const { data: conv } = await supa
    .from("whatsapp_conversations")
    .select("*, contact:whatsapp_contacts(*)")
    .eq("id", conversationId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (!conv) return json({ error: "conversation_not_found" }, 404);

  if (action === "analyze_conversation") {
    const lastAnalyzed = conv.ai_analyzed_at ? new Date(conv.ai_analyzed_at).getTime() : 0;
    const elapsed = Date.now() - lastAnalyzed;

    const { count: newMsgCount } = await supa
      .from("whatsapp_messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", conversationId)
      .eq("ai_analyzed", false);

    const newCount = newMsgCount ?? 0;
    // "Analisar agora" na tela: lê de novo mesmo sem mensagem nova (no máximo 1 vez a cada 20 s)
    const force = body.force === true && !auth.isWebhook && elapsed > 20_000;
    if (!force && elapsed < MIN_INTERVAL_MS && newCount < MIN_NEW_MESSAGES) {
      return json({ ok: true, skipped: "cooldown", new_messages: newCount, next_eligible_ms: MIN_INTERVAL_MS - elapsed });
    }

    if (!force && newCount === 0) {
      return json({ ok: true, skipped: "no_new_messages" });
    }

    // as MAIS RECENTES (antes pegava as 80 mais antigas e a IA nunca via as mensagens novas)
    const { data: recentDesc } = await supa
      .from("whatsapp_messages")
      .select("id, direction, body, timestamp, content_type, ai_analyzed")
      .eq("conversation_id", conversationId)
      .in("content_type", ["text", "image", "document", "location", "contact"])
      .order("timestamp", { ascending: false })
      .limit(MAX_CONTEXT_MESSAGES);
    const allMessages = (recentDesc ?? []).slice().reverse();

    if (!allMessages || allMessages.length === 0) {
      return json({ ok: true, skipped: "no_text_messages" });
    }

    const textMessages = allMessages.filter((m) => m.body && m.body.trim().length > 0);
    if (textMessages.length === 0) {
      return json({ ok: true, skipped: "no_analyzable_content" });
    }

    const unanalyzedIds = allMessages.filter((m) => !m.ai_analyzed).map((m) => m.id);

    let previousInsight: Record<string, unknown> | null = null;
    const { data: existingInsight } = await supa
      .from("conversation_insights")
      .select("extracted_data, evidence, summary, intent, sentiment, purchase_probability")
      .eq("conversation_id", conversationId)
      .maybeSingle();
    if (existingInsight) previousInsight = existingInsight;

    const autopilot = await autopilotCatalog(tenantId);
    const prompt = buildUserPrompt(textMessages, previousInsight, autopilot.catalog,
      (conv.contact as { push_name?: string | null } | null)?.push_name ?? null);

    let aiResult: { text: string; model: string };
    try {
      aiResult = await callAI(SYSTEM_PROMPT, prompt);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "unknown_error";
      const safeMsg = errMsg.replace(/sk-[a-zA-Z0-9_-]+/g, "sk-***").replace(/key[=: ]+\S+/gi, "key=***");
      console.error("ai_call_failed:", safeMsg);
      return json({ error: "ai_call_failed", reason: safeMsg }, 502);
    }

    const analysis = parseAIResponse(aiResult.text);
    sanitizeName(analysis, textMessages);
    if (!analysis) {
      return json({ error: "ai_parse_failed", raw_length: aiResult.text.length }, 502);
    }

    const lastMsgId = allMessages[allMessages.length - 1].id;
    const signalsCreated = await upsertInsight(tenantId, conversationId, analysis, lastMsgId, unanalyzedIds.length, aiResult.model);
    await updateCRM(tenantId, conversationId, analysis);

    // Piloto automático: cria/move a negociação e coloca na automação do produto
    let autopilotResult: unknown = null;
    // equipe, fornecedor ou conversa pessoal não viram negociação
    if (autopilot.on && !["equipe_ou_fornecedor", "pessoal"].includes(String(analysis.contact_type ?? ""))) {
      const { data: ap, error: apErr } = await supa.rpc("crm_autopilot_apply", { p_conversation_id: conversationId, p_analysis: analysis });
      if (apErr) console.error("piloto automático", apErr.message);
      autopilotResult = ap ?? (apErr ? { error: apErr.message } : null);
    }

    if (unanalyzedIds.length > 0) {
      const batchSize = 100;
      for (let i = 0; i < unanalyzedIds.length; i += batchSize) {
        const batch = unanalyzedIds.slice(i, i + batchSize);
        await supa
          .from("whatsapp_messages")
          .update({ ai_analyzed: true })
          .in("id", batch);
      }
    }

    return json({
      ok: true,
      conversation_id: conversationId,
      messages_analyzed: unanalyzedIds.length,
      summary: analysis.summary,
      sentiment: analysis.sentiment,
      purchase_probability: analysis.purchase_probability,
      sale_signals_count: Array.isArray(analysis.sale_signals) ? analysis.sale_signals.length : 0,
      sale_signals_created: signalsCreated,
      autopilot: autopilotResult,
    });
  }

  if (action === "prepare_analysis") {
    const lastAnalyzed = conv.ai_analyzed_at ? new Date(conv.ai_analyzed_at).getTime() : 0;
    const elapsed = Date.now() - lastAnalyzed;

    const { count: newMsgCount } = await supa
      .from("whatsapp_messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", conversationId)
      .eq("ai_analyzed", false);

    const newCount = newMsgCount ?? 0;
    // "Analisar agora" na tela: lê de novo mesmo sem mensagem nova (no máximo 1 vez a cada 20 s)
    const force = body.force === true && !auth.isWebhook && elapsed > 20_000;
    if (!force && elapsed < MIN_INTERVAL_MS && newCount < MIN_NEW_MESSAGES) {
      return json({ ok: true, skipped: "cooldown", new_messages: newCount, next_eligible_ms: MIN_INTERVAL_MS - elapsed });
    }

    if (!force && newCount === 0) {
      return json({ ok: true, skipped: "no_new_messages" });
    }

    // as MAIS RECENTES (antes pegava as 80 mais antigas e a IA nunca via as mensagens novas)
    const { data: recentDesc } = await supa
      .from("whatsapp_messages")
      .select("id, direction, body, timestamp, content_type, ai_analyzed")
      .eq("conversation_id", conversationId)
      .in("content_type", ["text", "image", "document", "location", "contact"])
      .order("timestamp", { ascending: false })
      .limit(MAX_CONTEXT_MESSAGES);
    const allMessages = (recentDesc ?? []).slice().reverse();

    if (!allMessages || allMessages.length === 0) {
      return json({ ok: true, skipped: "no_text_messages" });
    }

    const textMessages = allMessages.filter((m) => m.body && m.body.trim().length > 0);
    if (textMessages.length === 0) {
      return json({ ok: true, skipped: "no_analyzable_content" });
    }

    const unanalyzedIds = allMessages.filter((m) => !m.ai_analyzed).map((m) => m.id);

    let previousInsight: Record<string, unknown> | null = null;
    const { data: existingInsight } = await supa
      .from("conversation_insights")
      .select("extracted_data, evidence, summary, intent, sentiment, purchase_probability")
      .eq("conversation_id", conversationId)
      .maybeSingle();
    if (existingInsight) previousInsight = existingInsight;

    const userPrompt = buildUserPrompt(textMessages, previousInsight);

    return json({
      ok: true,
      action: "prepare_analysis",
      conversation_id: conversationId,
      tenant_id: tenantId,
      system_prompt: SYSTEM_PROMPT,
      user_prompt: userPrompt,
      messages_count: textMessages.length,
      unanalyzed_count: unanalyzedIds.length,
      last_message_id: allMessages[allMessages.length - 1].id,
      model_suggestion: Deno.env.get("AI_MODEL") ?? "qwen2.5:7b",
    });
  }

  if (action === "submit_analysis") {
    const aiResponseText = body.ai_response_text;
    if (!aiResponseText || typeof aiResponseText !== "string") {
      return json({ error: "missing_ai_response_text" }, 400);
    }

    const modelUsed = String(body.model_used ?? "ollama-via-n8n");
    const lastMessageId = String(body.last_message_id ?? "");
    const unanalyzedCount = Number(body.unanalyzed_count ?? 0);

    if (!lastMessageId) {
      return json({ error: "missing_last_message_id" }, 400);
    }

    const analysis = parseAIResponse(aiResponseText);
    if (!analysis) {
      return json({ error: "ai_parse_failed", raw_length: aiResponseText.length }, 502);
    }

    const signalsCreated = await upsertInsight(tenantId, conversationId, analysis, lastMessageId, unanalyzedCount, modelUsed);
    await updateCRM(tenantId, conversationId, analysis);

    if (unanalyzedCount > 0) {
      const { data: unanalyzedMsgs } = await supa
        .from("whatsapp_messages")
        .select("id")
        .eq("conversation_id", conversationId)
        .eq("ai_analyzed", false)
        .limit(MAX_CONTEXT_MESSAGES);

      if (unanalyzedMsgs && unanalyzedMsgs.length > 0) {
        const ids = unanalyzedMsgs.map((m) => m.id);
        const batchSize = 100;
        for (let i = 0; i < ids.length; i += batchSize) {
          const batch = ids.slice(i, i + batchSize);
          await supa
            .from("whatsapp_messages")
            .update({ ai_analyzed: true })
            .in("id", batch);
        }
      }
    }

    return json({
      ok: true,
      action: "submit_analysis",
      conversation_id: conversationId,
      messages_analyzed: unanalyzedCount,
      summary: analysis.summary,
      sentiment: analysis.sentiment,
      purchase_probability: analysis.purchase_probability,
      sale_signals_count: Array.isArray(analysis.sale_signals) ? analysis.sale_signals.length : 0,
      sale_signals_created: signalsCreated,
    });
  }

  if (action === "get_insights") {
    const { data: insight } = await supa
      .from("conversation_insights")
      .select("*")
      .eq("conversation_id", conversationId)
      .maybeSingle();

    const { data: signals } = await supa
      .from("sale_signals")
      .select("*")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: false });

    return json({ ok: true, insight, sale_signals: signals ?? [] });
  }

  return json({ error: "unknown_action" }, 400);
});
