// Piloto automático do WhatsApp: a IA lê a conversa e o CRO cria a negociação, move no funil
// e coloca o contato na automação do produto de interesse.
import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Bot, CheckCircle2, GitBranch, MessageCircle, MoveRight, Package, ShieldCheck, Sparkles, UserRound, Workflow } from "lucide-react";
import * as api from "./api";
import { useCrm } from "./context";
import { errorText, relative } from "./format";
import type { FlowListItem, Offer } from "./types";
import { Empty, Segmented, Skeleton } from "./ui";
import "./autopilot.css";

type Settings = {
  enabled: boolean; create_deals: boolean; move_deals: boolean; start_flows: boolean; notify: boolean;
  min_confidence: number; pipeline_id: string | null; stage_map: Record<string, string>;
  product_flows: { offer_id: string; flow_id: string }[]; default_flow_id: string | null; updated_at?: string;
};
type LogRow = {
  id: number; action: "deal_created" | "deal_moved" | "product_set" | "flow_started" | "contact_named";
  detail: Record<string, any>; created_at: string; contact_id: string | null; deal_id: string | null;
  crm_contacts?: { name: string | null; phone: string | null } | null;
};

const DEFAULTS: Settings = {
  enabled: false, create_deals: true, move_deals: true, start_flows: false, notify: true, min_confidence: 0.6,
  pipeline_id: null, stage_map: {}, product_flows: [], default_flow_id: null,
};
const MOMENTS: { key: string; label: string; hint: string }[] = [
  { key: "interest", label: "Interesse", hint: "Perguntou preço, como funciona, se tem" },
  { key: "high_intent", label: "Intenção forte", hint: "Quer fechar, tem urgência" },
  { key: "negotiation", label: "Negociando", hint: "Desconto, parcelamento, prazo, forma de pagamento" },
  { key: "declared_purchase", label: "Disse que comprou", hint: "Falou que pagou ou fechou (a venda continua manual)" },
];
const CONFIDENCE: { value: string; label: string }[] = [
  { value: "0.75", label: "Cautelosa" }, { value: "0.6", label: "Equilibrada" }, { value: "0.45", label: "Ousada" },
];

export function AutopilotView() {
  const crm = useCrm();
  const [cfg, setCfg] = useState<Settings | null>(null);
  const [saved, setSaved] = useState("");
  const [offers, setOffers] = useState<Offer[]>([]);
  const [flows, setFlows] = useState<FlowListItem[]>([]);
  const [log, setLog] = useState<LogRow[] | null>(null);
  const [stats, setStats] = useState<Record<string, number> | null>(null);
  const [busy, setBusy] = useState(false);
  const can = crm.access.configure;

  useEffect(() => {
    const db = api.db();
    Promise.all([
      db.from("crm_autopilot_settings").select("*").eq("tenant_id", crm.tenantId).maybeSingle(),
      api.loadOffers(crm.tenantId),
      api.flowList(crm.tenantId),
    ]).then(([s, o, f]) => {
      const row = (s.data ?? {}) as Partial<Settings>;
      const c: Settings = { ...DEFAULTS, ...row, min_confidence: Number(row.min_confidence ?? 0.6), stage_map: row.stage_map ?? {}, product_flows: row.product_flows ?? [] };
      setCfg(c); setSaved(JSON.stringify(c));
      setOffers(o.filter((x) => x.status === "active"));
      setFlows(f.filter((x) => x.status !== "archived"));
    }).catch((e) => crm.notify(errorText(e)));
  }, [crm.tenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadLog = () => {
    const db = api.db();
    db.from("crm_autopilot_log").select("id, action, detail, created_at, contact_id, deal_id, crm_contacts(name, phone)")
      .eq("tenant_id", crm.tenantId).order("created_at", { ascending: false }).limit(40)
      .then(({ data }) => setLog((data ?? []) as unknown as LogRow[]));
    db.rpc("crm_autopilot_stats", { p_tenant_id: crm.tenantId, p_days: 7 }).then(({ data }) => setStats((data ?? {}) as Record<string, number>));
  };
  useEffect(loadLog, [crm.tenantId, crm.refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const pipelineId = cfg?.pipeline_id ?? crm.pipelines.find((p) => p.is_default)?.id ?? crm.pipelines[0]?.id ?? null;
  const openStages = useMemo(() => crm.stages.filter((s) => s.pipeline_id === pipelineId && s.kind === "open").sort((a, b) => a.position - b.position),
    [crm.stages, pipelineId]);
  const activeFlows = flows.filter((f) => f.status === "active");

  if (!cfg) return <div className="crm-page"><Skeleton rows={6} /></div>;
  const dirty = JSON.stringify(cfg) !== saved;
  const set = (p: Partial<Settings>) => setCfg({ ...cfg, ...p });
  const flowFor = (offerId: string) => cfg.product_flows.find((x) => x.offer_id === offerId)?.flow_id ?? "";
  const setFlowFor = (offerId: string, flowId: string) =>
    set({ product_flows: [...cfg.product_flows.filter((x) => x.offer_id !== offerId), ...(flowId ? [{ offer_id: offerId, flow_id: flowId }] : [])] });

  const save = async (patch: Partial<Settings> = {}) => {
    const next = { ...cfg, ...patch };
    setBusy(true);
    try {
      const { data, error } = await api.db().rpc("crm_autopilot_save", {
        p_tenant_id: crm.tenantId, p_enabled: next.enabled, p_create_deals: next.create_deals, p_move_deals: next.move_deals,
        p_start_flows: next.start_flows, p_notify: next.notify, p_min_confidence: next.min_confidence, p_pipeline_id: pipelineId,
        p_stage_map: next.stage_map, p_product_flows: next.product_flows, p_default_flow_id: next.default_flow_id,
      });
      if (error) throw error;
      const r = data as Settings;
      const c = { ...next, ...r, min_confidence: Number(r.min_confidence), pipeline_id: r.pipeline_id };
      setCfg(c); setSaved(JSON.stringify(c));
      crm.notify(c.enabled ? "Piloto automático salvo e ligado. As conversas dos últimos 30 dias já foram qualificadas." : "Configuração salva. O piloto está desligado.");
      loadLog();
    } catch (e) { crm.notify(errorText(e)); }
    finally { setBusy(false); }
  };

  // passa a IA de novo pelas conversas já lidas e coloca no CRM quem demonstrou interesse
  const qualifyNow = async () => {
    setBusy(true);
    try {
      const { data, error } = await api.db().rpc("crm_autopilot_backfill", { p_tenant_id: crm.tenantId, p_days: 60 });
      if (error) throw error;
      const r = (data ?? {}) as Record<string, number | string>;
      if (r.skipped) crm.notify("Ligue o piloto automático primeiro.");
      else crm.notify(`Pronto: ${r.negociacoes_criadas ?? 0} negociações criadas e ${r.negociacoes_movidas ?? 0} movidas, de ${r.conversas ?? 0} conversas lidas pela IA.`);
      loadLog();
    } catch (e) { crm.notify(errorText(e)); }
    finally { setBusy(false); }
  };

  return (
    <div className="crm-page ap-page">
      <section className={`ap-hero${cfg.enabled ? " on" : ""}`}>
        <div className="ap-hero-icon"><Bot size={26} /></div>
        <div className="ap-hero-text">
          <h2>Piloto automático do WhatsApp</h2>
          <p>A IA lê cada conversa. Quem mostra interesse vira negociação com nome, número, resumo e produto, anda sozinho no funil e entra na automação do produto.</p>
        </div>
        <div className="ap-hero-switch">
          <button type="button" role="switch" aria-checked={cfg.enabled} disabled={!can || busy} className={`ap-switch big${cfg.enabled ? " on" : ""}`}
            onClick={() => save({ enabled: !cfg.enabled })}><i /></button>
          <strong>{cfg.enabled ? "Ligado" : "Desligado"}</strong>
        </div>
      </section>

      <div className="ap-flowline" aria-hidden>
        <span><MessageCircle size={15} /> Cliente conversa</span><ArrowRight size={14} />
        <span><Sparkles size={15} /> IA entende nome, produto e momento</span><ArrowRight size={14} />
        <span><GitBranch size={15} /> Negociação criada e movida</span><ArrowRight size={14} />
        <span><Workflow size={15} /> Automação do produto</span>
      </div>

      {stats && (
        <div className="ap-stats">
          <div><strong>{stats.deals_created ?? 0}</strong><small>negociações criadas</small></div>
          <div><strong>{stats.deals_moved ?? 0}</strong><small>movidas no funil</small></div>
          <div><strong>{stats.flows_started ?? 0}</strong><small>colocadas em automação</small></div>
          <div><strong>{stats.products_set ?? 0}</strong><small>produtos identificados</small></div>
          <span className="crm-muted">últimos 7 dias</span>
        </div>
      )}

      <div className="ap-grid">
        <fieldset className="ap-card" disabled={!can}>
          <h3><GitBranch size={16} /> 1. Criar e mover negociações</h3>
          <Toggle label="Criar negociação quando o cliente mostrar interesse" hint="Título: produto · nome. Valor: preço do produto no catálogo."
            on={cfg.create_deals} onChange={(v) => set({ create_deals: v })} />
          <Toggle label="Mover a negociação sozinha no funil" hint="Só anda para frente, nunca volta e nunca marca venda ou perda."
            on={cfg.move_deals} onChange={(v) => set({ move_deals: v })} />
          <label className="ap-field">
            <span>Funil</span>
            <select className="crm-input" value={pipelineId ?? ""} onChange={(e) => set({ pipeline_id: e.target.value || null, stage_map: {} })}>
              {crm.pipelines.filter((p) => !p.archived_at).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <div className="ap-map">
            {MOMENTS.map((m) => (
              <div key={m.key} className="ap-map-row">
                <div><strong>{m.label}</strong><small>{m.hint}</small></div>
                <MoveRight size={15} className="ap-arrow" />
                <select className="crm-input" value={cfg.stage_map[m.key] ?? ""} onChange={(e) => {
                  const map = { ...cfg.stage_map }; if (e.target.value) map[m.key] = e.target.value; else delete map[m.key];
                  set({ stage_map: map });
                }}>
                  <option value="">{m.key === "interest" ? "Primeira etapa do funil" : "Não mover"}</option>
                  {openStages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
            ))}
          </div>
          <Toggle label="Avisar no sino quando criar negociação" hint="Vai para o responsável do contato ou, se não houver, para os donos da empresa."
            on={cfg.notify} onChange={(v) => set({ notify: v })} />
        </fieldset>

        <fieldset className="ap-card" disabled={!can}>
          <h3><Workflow size={16} /> 2. Colocar na automação do produto</h3>
          <Toggle label="Colocar o contato na automação do produto de interesse" hint="Não começa se a conversa estiver com atendente ou se o contato já estiver em outra automação."
            on={cfg.start_flows} onChange={(v) => set({ start_flows: v })} />
          {cfg.start_flows && !activeFlows.length && <p className="ap-warn">Nenhuma automação de WhatsApp está ativa. Ative uma em Automações WhatsApp.</p>}
          {!offers.length ? (
            <Empty icon={<Package />} title="Nenhum produto no catálogo" text="Cadastre os produtos e serviços para a IA reconhecer o que cada cliente quer." />
          ) : (
            <div className="ap-products">
              {offers.map((o) => (
                <div key={o.id} className="ap-prod">
                  <div><strong>{o.name}</strong><small>{[o.category, o.price ? `R$ ${Number(o.price).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}` : null].filter(Boolean).join(" · ") || "Sem preço"}</small></div>
                  <select className="crm-input" value={flowFor(o.id)} disabled={!cfg.start_flows} onChange={(e) => setFlowFor(o.id, e.target.value)}>
                    <option value="">Sem automação</option>
                    {flows.map((f) => <option key={f.id} value={f.id}>{f.name}{f.status !== "active" ? " (pausada)" : ""}</option>)}
                  </select>
                </div>
              ))}
              <div className="ap-prod other">
                <div><strong>Interesse sem produto definido</strong><small>Quando a IA não sabe qual produto é</small></div>
                <select className="crm-input" value={cfg.default_flow_id ?? ""} disabled={!cfg.start_flows} onChange={(e) => set({ default_flow_id: e.target.value || null })}>
                  <option value="">Sem automação</option>
                  {flows.map((f) => <option key={f.id} value={f.id}>{f.name}{f.status !== "active" ? " (pausada)" : ""}</option>)}
                </select>
              </div>
            </div>
          )}
          <div className="ap-field">
            <span>Quão certa a IA precisa estar</span>
            <Segmented size="sm" value={String(cfg.min_confidence)} onChange={(v) => set({ min_confidence: Number(v) })}
              options={CONFIDENCE.some((c) => c.value === String(cfg.min_confidence)) ? CONFIDENCE : [...CONFIDENCE, { value: String(cfg.min_confidence), label: "Personalizada" }]} />
          </div>
        </fieldset>
      </div>

      <div className="ap-rules">
        <ShieldCheck size={16} />
        <p>O piloto nunca marca venda nem perda, não volta negociação de etapa, não mexe em negociação fechada, não fala com quem pediu para sair e respeita o intervalo de cada automação.</p>
      </div>

      {can && (
        <div className="ap-save">
          {dirty && <span className="crm-muted">Alterações não salvas</span>}
          {cfg.enabled && !dirty && (
            <button type="button" className="crm-btn" disabled={busy} onClick={() => void qualifyNow()}
              title="Coloca no CRM, na etapa certa, as conversas dos últimos 60 dias em que a IA viu interesse">
              Qualificar conversas agora
            </button>
          )}
          <button type="button" className="crm-btn primary" disabled={!dirty || busy} onClick={() => save()}>{busy ? "Salvando…" : "Salvar"}</button>
        </div>
      )}

      <section className="ap-card ap-log">
        <h3><CheckCircle2 size={16} /> O que o piloto fez</h3>
        {!log ? <Skeleton rows={3} height={40} /> : log.length === 0 ? (
          <p className="crm-muted ap-small">{cfg.enabled ? "Ainda nada. Assim que um cliente mostrar interesse no WhatsApp, aparece aqui." : "Ligue o piloto para ele começar a trabalhar nas próximas conversas."}</p>
        ) : (
          <ul>
            {log.map((l) => (
              <li key={l.id}>
                <span className={`ap-dot ${l.action}`} />
                <div className="ap-log-main">
                  <strong>{l.crm_contacts?.name || l.crm_contacts?.phone || "Contato"}</strong>
                  <span>{describe(l)}</span>
                </div>
                <time>{relative(l.created_at)}</time>
                {l.deal_id ? <button type="button" className="crm-link" onClick={() => crm.openDeal(l.deal_id!)}>Abrir</button>
                  : l.contact_id ? <button type="button" className="crm-link" onClick={() => crm.openContact(l.contact_id!)}><UserRound size={13} /></button> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function describe(l: LogRow): string {
  const d = l.detail ?? {};
  switch (l.action) {
    case "deal_created": return `Negociação criada em “${d.stage}”${d.product ? ` · ${d.product}` : ""} (${d.moment})`;
    case "deal_moved": return `Movida de “${d.from}” para “${d.to}” (${d.moment})`;
    case "product_set": return `Produto identificado: ${d.product}`;
    case "flow_started": return `Colocado na automação “${d.flow}”${d.product ? ` (${d.product})` : ""}`;
    case "contact_named": return `Nome atualizado para ${d.to}`;
    default: return "";
  }
}

function Toggle({ label, hint, on, onChange }: { label: string; hint?: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="ap-toggle">
      <button type="button" role="switch" aria-checked={on} className={`ap-switch${on ? " on" : ""}`} onClick={() => onChange(!on)}><i /></button>
      <span><strong>{label}</strong>{hint && <small>{hint}</small>}</span>
    </label>
  );
}
