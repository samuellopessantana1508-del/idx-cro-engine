// Notificações no celular: ativar neste aparelho, escolher o que avisar e testar.
import { useEffect, useState } from "react";
import { BellRing, BellOff, CheckCircle2, MoonStar, Send, Share, Smartphone } from "lucide-react";
import * as api from "./api";
import { useCrm } from "./context";
import { errorText } from "./format";
import { Skeleton } from "./ui";
import { currentSubscription, disablePush, enablePush, isIos, isStandalone, pushSupport, sendTestPush } from "../lib/push";
import "./notifications.css";

type Category = { key: string; label: string; hint: string; default: boolean; enabled: boolean };
type Prefs = { push_enabled: boolean; quiet_start: number | null; quiet_end: number | null; devices: number; categories: Category[] };

const HOURS = Array.from({ length: 24 }, (_, h) => h);

export function NotificationsView() {
  const crm = useCrm();
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [here, setHere] = useState<boolean | null>(null);
  const [busy, setBusy] = useState("");
  const support = pushSupport();

  const load = async () => {
    const { data, error } = await api.db().rpc("crm_notification_prefs_get", { p_tenant_id: crm.tenantId });
    if (error) { crm.notify(errorText(error)); return; }
    setPrefs(data as Prefs);
    setHere(!!(await currentSubscription().catch(() => null)));
  };
  useEffect(() => { void load(); }, [crm.tenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (next: Prefs) => {
    setPrefs(next);
    const cats = Object.fromEntries(next.categories.map((c) => [c.key, c.enabled]));
    const { data, error } = await api.db().rpc("crm_notification_prefs_set", {
      p_tenant_id: crm.tenantId, p_categories: cats, p_push_enabled: next.push_enabled,
      p_quiet_start: next.quiet_start, p_quiet_end: next.quiet_end,
    });
    if (error) crm.notify(errorText(error)); else setPrefs(data as Prefs);
  };

  const activate = async () => {
    setBusy("on");
    try { await enablePush(); crm.notify("Pronto! Este aparelho vai receber os avisos do CRO."); await load(); }
    catch (e) { crm.notify(errorText(e)); }
    finally { setBusy(""); }
  };
  const deactivate = async () => {
    setBusy("off");
    try { await disablePush(); crm.notify("Este aparelho não vai mais receber avisos."); await load(); }
    catch (e) { crm.notify(errorText(e)); }
    finally { setBusy(""); }
  };
  const test = async () => {
    setBusy("test");
    try { const r = await sendTestPush(); crm.notify(r.sent ? `Teste enviado para ${r.sent} aparelho(s). Confira o celular.` : "Nenhum aparelho recebeu. Ative de novo."); }
    catch (e) { crm.notify(errorText(e)); }
    finally { setBusy(""); }
  };

  if (!prefs) return <div className="crm-page"><Skeleton rows={6} /></div>;
  const quiet = prefs.quiet_start !== null && prefs.quiet_end !== null;

  return (
    <div className="crm-page nt-page">
      <section className={`nt-hero ${here ? "on" : ""}`}>
        <div className="nt-hero-icon">{here ? <BellRing size={26} /> : <Smartphone size={26} />}</div>
        <div className="nt-hero-text">
          <h2>{here ? "Este aparelho recebe os avisos do CRO" : "Receba os avisos do CRO no celular"}</h2>
          <p>
            Conversa nova no WhatsApp, disparo iniciado, follow-up na hora e o que mais você escolher abaixo.
            {prefs.devices > 0 && ` Aparelhos ativados na sua conta: ${prefs.devices}.`}
          </p>
        </div>
        <div className="nt-hero-actions">
          {here ? (
            <>
              <button type="button" className="crm-btn primary" disabled={!!busy} onClick={() => void test()}>
                <Send size={15} /> {busy === "test" ? "Enviando…" : "Enviar teste"}
              </button>
              <button type="button" className="crm-btn ghost" disabled={!!busy} onClick={() => void deactivate()}>
                <BellOff size={15} /> Desativar aqui
              </button>
            </>
          ) : support.ok ? (
            <button type="button" className="crm-btn primary" disabled={!!busy} onClick={() => void activate()}>
              <BellRing size={15} /> {busy === "on" ? "Ativando…" : "Ativar neste aparelho"}
            </button>
          ) : null}
        </div>
      </section>

      {!here && !support.ok && support.reason === "ios_install" && (
        <section className="nt-card nt-steps">
          <h3><Share size={16} /> No iPhone, falta um passo</h3>
          <ol>
            <li>Abra o <b>croengine.pro</b> no <b>Safari</b>.</li>
            <li>Toque em <b>Compartilhar</b> <Share size={13} /> e depois em <b>Adicionar à Tela de Início</b>.</li>
            <li>Abra o CRO pelo ícone que apareceu na tela e volte aqui em <b>Notificações</b>.</li>
            <li>Toque em <b>Ativar neste aparelho</b> e em <b>Permitir</b>.</li>
          </ol>
          <p className="crm-muted small">É uma regra da Apple: só o app instalado na Tela de Início pode mandar notificações (iOS 16.4 ou mais novo).</p>
        </section>
      )}
      {!here && !support.ok && support.reason === "denied" && (
        <section className="nt-card nt-steps">
          <h3><BellOff size={16} /> As notificações estão bloqueadas neste navegador</h3>
          <p>Toque no cadeado ao lado do endereço (ou em Configurações do site) e mude <b>Notificações</b> para <b>Permitir</b>. Depois volte aqui.</p>
        </section>
      )}
      {!here && !support.ok && support.reason === "unsupported" && (
        <section className="nt-card nt-steps">
          <h3><Smartphone size={16} /> Este navegador não recebe notificações</h3>
          <p>No Android use o <b>Chrome</b>. No iPhone, instale o CRO na Tela de Início pelo Safari.{isIos() && isStandalone() ? " Atualize o iPhone para o iOS 16.4 ou mais novo." : ""}</p>
        </section>
      )}

      <section className="nt-card">
        <div className="nt-card-head">
          <h3>O que avisar no celular</h3>
          <label className="nt-switch">
            <input type="checkbox" checked={prefs.push_enabled} onChange={(e) => void save({ ...prefs, push_enabled: e.target.checked })} />
            <span>{prefs.push_enabled ? "Ligado" : "Tudo pausado"}</span>
          </label>
        </div>
        <p className="crm-muted small">Vale para {crm.tenantName}. Em cada empresa você escolhe separado. O sininho do CRO continua mostrando tudo.</p>
        <ul className={`nt-list ${prefs.push_enabled ? "" : "off"}`}>
          {prefs.categories.map((c) => (
            <li key={c.key}>
              <label>
                <input type="checkbox" checked={c.enabled} disabled={!prefs.push_enabled}
                  onChange={(e) => void save({ ...prefs, categories: prefs.categories.map((x) => (x.key === c.key ? { ...x, enabled: e.target.checked } : x)) })} />
                <span>
                  <strong>{c.label}</strong>
                  <small>{c.hint}</small>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </section>

      <section className="nt-card">
        <div className="nt-card-head">
          <h3><MoonStar size={16} /> Horário de silêncio</h3>
          <label className="nt-switch">
            <input type="checkbox" checked={quiet}
              onChange={(e) => void save({ ...prefs, quiet_start: e.target.checked ? 22 : null, quiet_end: e.target.checked ? 7 : null })} />
            <span>{quiet ? "Ligado" : "Desligado"}</span>
          </label>
        </div>
        <p className="crm-muted small">Nesse horário o celular fica quieto (os avisos continuam no sininho). Avisos críticos ainda chegam.</p>
        {quiet && (
          <div className="nt-quiet">
            <span>Das</span>
            <select value={prefs.quiet_start ?? 22} onChange={(e) => void save({ ...prefs, quiet_start: Number(e.target.value) })}>
              {HOURS.map((h) => <option key={h} value={h}>{String(h).padStart(2, "0")}h</option>)}
            </select>
            <span>às</span>
            <select value={prefs.quiet_end ?? 7} onChange={(e) => void save({ ...prefs, quiet_end: Number(e.target.value) })}>
              {HOURS.map((h) => <option key={h} value={h}>{String(h).padStart(2, "0")}h</option>)}
            </select>
          </div>
        )}
      </section>

      <p className="nt-foot crm-muted small"><CheckCircle2 size={14} /> As escolhas são salvas na hora.</p>
    </div>
  );
}
