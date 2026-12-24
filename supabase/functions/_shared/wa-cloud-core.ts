// Regras puras da API oficial do WhatsApp (Meta Cloud API): montar o envio, ler o webhook,
// entender os erros e os modelos. Sem rede nem banco — testado em tests/flows/wa-cloud-core.test.ts.

export type OutboxItem = {
  phone: string; body?: string | null;
  media_url?: string | null; media_type?: string | null; file_name?: string | null;
  template?: { name: string; language: string; params?: string[] } | null;
  interactive?: { type: "buttons"; options: string[]; footer?: string | null } | null;
};

/** Corpo do POST /{phone_number_id}/messages */
export function cloudPayload(m: OutboxItem): Record<string, unknown> {
  const to = String(m.phone ?? "").replace(/\D/g, "");
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to };
  if (m.template?.name) {
    const params = (m.template.params ?? []).map((t) => ({ type: "text", text: String(t ?? "").slice(0, 1024) || "-" }));
    return {
      ...base, type: "template",
      template: {
        name: m.template.name,
        language: { code: m.template.language || "pt_BR" },
        ...(params.length ? { components: [{ type: "body", parameters: params }] } : {}),
      },
    };
  }
  if (m.interactive?.type === "buttons" && m.interactive.options?.length) {
    return {
      ...base, type: "interactive",
      interactive: {
        type: "button",
        body: { text: String(m.body ?? "").slice(0, 1024) || "Escolha uma opção" },
        ...(m.interactive.footer ? { footer: { text: m.interactive.footer.slice(0, 60) } } : {}),
        action: { buttons: m.interactive.options.slice(0, 3).map((o, i) => ({ type: "reply", reply: { id: `opt${i + 1}`, title: o.slice(0, 20) } })) },
      },
    };
  }
  if (m.media_url && m.media_type) {
    const kind = ["image", "video", "audio", "document"].includes(m.media_type) ? m.media_type : "document";
    const caption = (m.body ?? "").trim();
    const media: Record<string, unknown> = { link: m.media_url };
    if (caption && kind !== "audio") media.caption = caption.slice(0, 1024);
    if (kind === "document") media.filename = m.file_name || decodeURIComponent(m.media_url.split("?")[0].split("/").pop() || "arquivo");
    return { ...base, type: kind, [kind]: media };
  }
  return { ...base, type: "text", text: { body: String(m.body ?? "").slice(0, 4096), preview_url: /https?:\/\//.test(String(m.body ?? "")) } };
}

export type CloudError = { message: string; retry: boolean; invalid: boolean; auth: boolean };

/** Traduz o erro da Meta para o que a fila precisa fazer (tentar de novo, número inválido, token...). */
export function classifyCloudError(err: Record<string, any>): CloudError {
  const code = Number(err?.code ?? 0);
  const detail = String(err?.error_data?.details ?? err?.message ?? "Erro da Meta").slice(0, 200);
  const out = (message: string, o: Partial<CloudError> = {}): CloudError => ({ message, retry: false, invalid: false, auth: false, ...o });
  if (code === 131047 || code === 470) return out("Fora da janela de 24 horas: a API oficial só aceita um modelo aprovado. Envie um modelo.");
  if (code === 131026) return out("Este número não tem WhatsApp ou não pode receber mensagens.", { invalid: true });
  if (code === 131030) return out("Número de teste: adicione este destinatário na lista permitida do app da Meta.");
  if (code === 131031) return out("A Meta bloqueou esta conta do WhatsApp Business. Veja o Gerenciador do WhatsApp.", { auth: true });
  if ([130429, 131048, 131056, 80007, 4, 613, 1, 2, 131000].includes(code)) return out(`Limite de envio da Meta; tentando de novo. (${detail})`, { retry: true });
  if (code === 190) return out("O token de acesso da API oficial venceu ou é inválido. Gere um token permanente e salve de novo.", { auth: true });
  if (code === 10 || code === 200 || (code === 100 && /permission/i.test(detail))) {
    return out("O token não tem permissão para este número. Use um token de usuário do sistema com whatsapp_business_messaging.", { auth: code !== 100 });
  }
  if (code === 133010) return out("O número não está registrado na API oficial. Conclua o registro no Gerenciador do WhatsApp.", { auth: true });
  if (code === 132000) return out("O número de variáveis não bate com o modelo aprovado.");
  if (code === 132001) return out("Modelo não existe neste idioma ou ainda não foi aprovado.");
  if (code === 132007 || code === 132015 || code === 132016) return out("Modelo pausado ou desativado pela Meta.");
  if (code === 131051) return out("Tipo de mensagem não suportado pela API oficial.");
  if (code === 131052 || code === 131053) return out("Não foi possível baixar a mídia. Use um link público (https).");
  return out(`Meta: ${detail}${code ? ` (código ${code})` : ""}`);
}

export type InboundMsg = Record<string, unknown> & { body: string | null };
export type StatusUpdate = { id: string; status: string; error: string | null };

const TYPES = new Set(["text", "image", "audio", "video", "document", "location", "sticker", "reaction"]);

export type Amend = { id: string; body: string | null; revoked: boolean };
export type AppContact = { phone: string; name: string | null; action: "add" | "remove" };
export type CloudWebhook = {
  messages: InboundMsg[]; statuses: StatusUpdate[];
  /** Coexistência: enviadas pelo celular, edições/exclusões, conversas antigas, agenda e desconexão. */
  echoes: InboundMsg[]; amends: Amend[]; history: InboundMsg[]; contacts: AppContact[];
  historyProgress: number | null; historyDeclined: boolean; removedReason: string | null;
};

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const isoTs = (v: unknown) => { const n = Number(v); return new Date(Number.isFinite(n) && n > 0 ? n * 1000 : Date.now()).toISOString(); };

/** Texto e tipo de uma mensagem da Meta (recebida, enviada pelo celular ou do histórico). */
function readContent(m: Record<string, any>): { body: string | null; type: string; mime: string | null } {
  const t = String(m.type ?? "unknown");
  let body: string | null = null;
  let type = TYPES.has(t) ? t : "unknown";
  if (t === "text") body = m.text?.body ?? null;
  else if (["image", "video", "document", "sticker", "audio"].includes(t)) body = m[t]?.caption ?? (t === "document" ? m.document?.filename ?? null : null);
  else if (t === "button") { body = m.button?.text ?? null; type = "text"; }
  else if (t === "interactive") { body = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null; type = "text"; }
  else if (t === "location") body = [m.location?.name, m.location?.address, `${m.location?.latitude},${m.location?.longitude}`].filter(Boolean).join(" · ");
  else if (t === "reaction") body = m.reaction?.emoji ?? null;
  else if (t === "contacts") { type = "contact"; body = (m.contacts ?? []).map((c: any) => [c?.name?.formatted_name, c?.phones?.[0]?.phone].filter(Boolean).join(" ")).join("; ") || null; }
  else if (t === "media_placeholder") body = "[arquivo enviado antes da conexão]";
  return { body, type, mime: m[t]?.mime_type ?? null };
}

const HISTORY_STATUS: Record<string, string> = { sent: "sent", delivered: "delivered", read: "read", played: "read", pending: "pending", error: "failed" };

/** Lê o webhook da Meta. Ignora mudanças de outro número (phone_number_id diferente). */
export function parseCloudWebhook(payload: unknown, phoneNumberId: string | null, wabaId: string | null = null): CloudWebhook {
  const out: CloudWebhook = { messages: [], statuses: [], echoes: [], amends: [], history: [], contacts: [], historyProgress: null, historyDeclined: false, removedReason: null };
  const entries = (payload as { entry?: unknown[] })?.entry ?? [];
  for (const entry of entries as Record<string, any>[]) {
    for (const change of (entry?.changes ?? []) as Record<string, any>[]) {
      const field = String(change?.field ?? "messages");
      const v = change?.value ?? {};
      if (field === "account_update") {
        // sem phone_number_id: só vale se for a conta desta conexão
        if (v.event === "PARTNER_REMOVED" && wabaId && String(v.waba_info?.waba_id ?? "") === String(wabaId)) {
          out.removedReason = String(v.disconnection_info?.reason ?? "ACCOUNT_DISCONNECTED");
        }
        continue;
      }
      if (phoneNumberId && v?.metadata?.phone_number_id && String(v.metadata.phone_number_id) !== String(phoneNumberId)) continue;

      if (field === "smb_message_echoes") {
        for (const m of (v.message_echoes ?? []) as Record<string, any>[]) {
          if (m?.type === "revoke") { if (m.revoke?.original_message_id) out.amends.push({ id: String(m.revoke.original_message_id), body: null, revoked: true }); continue; }
          if (m?.type === "edit") {
            if (m.edit?.original_message_id) out.amends.push({ id: String(m.edit.original_message_id), body: readContent(m.edit.message ?? {}).body, revoked: false });
            continue;
          }
          if (!m?.id || !digits(m.to)) continue;
          out.echoes.push({
            from_me: true, wa_id: digits(m.to), phone: digits(m.to), push_name: null, ...readContent(m),
            wa_message_id: String(m.id), ts: isoTs(m.timestamp), quoted_id: m.context?.id ?? null, via: "whatsapp_app",
          });
        }
        continue;
      }
      if (field === "history") {
        const own = digits(v.metadata?.display_phone_number);
        for (const h of (v.history ?? []) as Record<string, any>[]) {
          if ((h.errors ?? []).some((e: any) => Number(e?.code) === 2593109)) { out.historyDeclined = true; continue; }
          const pr = Number(h.metadata?.progress);
          if (Number.isFinite(pr)) out.historyProgress = Math.max(out.historyProgress ?? 0, pr);
          for (const th of (h.threads ?? []) as Record<string, any>[]) {
            const wa = digits(th.context?.wa_id) || digits(th.id);
            if (!wa) continue;
            for (const m of (th.messages ?? []) as Record<string, any>[]) {
              if (!m?.id) continue;
              const fromMe = own ? digits(m.from) === own : digits(m.from) !== wa;
              out.history.push({
                from_me: fromMe, wa_id: wa, phone: wa, ...readContent(m), wa_message_id: String(m.id), ts: isoTs(m.timestamp),
                quoted_id: m.context?.id ?? null, status: HISTORY_STATUS[String(m.history_context?.status ?? "").toLowerCase()] ?? "delivered",
              });
            }
          }
        }
        continue;
      }
      if (field === "smb_app_state_sync") {
        for (const c of (v.state_sync ?? []) as Record<string, any>[]) {
          if (c?.type && c.type !== "contact") continue;
          const phone = digits(c?.contact?.phone_number);
          if (phone) out.contacts.push({ phone, name: c.contact.full_name || c.contact.first_name || null, action: c.action === "remove" ? "remove" : "add" });
        }
        continue;
      }
      if (field !== "messages") continue;

      const names = new Map<string, string>();
      for (const c of (v.contacts ?? []) as Record<string, any>[]) if (c?.wa_id) names.set(String(c.wa_id), String(c?.profile?.name ?? ""));
      for (const m of (v.messages ?? []) as Record<string, any>[]) {
        if (!m?.id || !m?.from) continue;
        out.messages.push({
          from_me: false, wa_id: String(m.from), phone: String(m.from), push_name: names.get(String(m.from)) || null, ...readContent(m),
          wa_message_id: String(m.id), ts: isoTs(m.timestamp), quoted_id: m.context?.id ?? null, via: "cloud_api",
        });
      }
      for (const s of (v.statuses ?? []) as Record<string, any>[]) {
        if (!s?.id || !s?.status) continue;
        const e = (s.errors ?? [])[0];
        out.statuses.push({ id: String(s.id), status: String(s.status), error: e ? classifyCloudError(e).message : null });
      }
    }
  }
  return out;
}

/** Modelo como a Meta devolve → como o CRO guarda (texto do corpo e nº de variáveis). */
export function templateFromMeta(t: Record<string, any>): Record<string, unknown> {
  const comps = (t.components ?? []) as Record<string, any>[];
  const body = comps.find((c) => String(c.type).toUpperCase() === "BODY")?.text ?? null;
  const header = comps.find((c) => String(c.type).toUpperCase() === "HEADER" && String(c.format ?? "TEXT").toUpperCase() === "TEXT")?.text ?? null;
  const vars = new Set<string>();
  for (const m of String(body ?? "").matchAll(/\{\{\s*(\d+)\s*\}\}/g)) vars.add(m[1]);
  return {
    name: String(t.name ?? ""), language: String(t.language ?? "pt_BR"), status: String(t.status ?? "").toUpperCase(),
    category: t.category ?? null, body_text: body, header_text: header, param_count: vars.size, components: comps,
  };
}
