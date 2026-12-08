// Resposta em texto livre da IA (mesmo provedor configurado para o resto do CRO).
// AI_PROVIDER = anthropic (padrão) | openai | gemini | ollama ; AI_API_KEY (ou GEMINI_API_KEY) ; AI_MODEL ; AI_OLLAMA_URL
export type ChatTurn = { role: "user" | "assistant"; content: string };

export async function chatReply(system: string, turns: ChatTurn[], opts: { maxTokens?: number; timeoutMs?: number } = {}): Promise<string> {
  const provider = (Deno.env.get("AI_PROVIDER") ?? "anthropic").toLowerCase();
  const apiKey = (provider === "gemini" ? Deno.env.get("GEMINI_API_KEY") : null) || Deno.env.get("AI_API_KEY") || "";
  const model = Deno.env.get("AI_MODEL") ?? (provider === "openai" ? "gpt-4o-mini" : provider === "gemini" ? "gemini-flash-latest" : provider === "ollama" ? "qwen2.5:7b" : "claude-sonnet-4-20250514");
  const maxTokens = opts.maxTokens ?? 500;
  // as APIs exigem alternância começando pelo usuário
  const msgs: ChatTurn[] = [];
  for (const t of turns) {
    const content = t.content.trim();
    if (!content) continue;
    if (msgs.length && msgs[msgs.length - 1].role === t.role) msgs[msgs.length - 1].content += `\n${content}`;
    else msgs.push({ role: t.role, content });
  }
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") msgs.push({ role: "user", content: "(sem mensagem)" });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 25000);
  try {
    if (provider === "ollama") {
      const url = Deno.env.get("AI_OLLAMA_URL");
      if (!url) throw new Error("IA não configurada");
      const key = apiKey || Deno.env.get("AI_OLLAMA_KEY") || "";
      const res = await fetch(`${url.replace(/\/$/, "")}/api/chat`, {
        method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, stream: false, options: { temperature: 0.4 }, messages: [{ role: "system", content: system }, ...msgs] }),
      });
      if (!res.ok) throw new Error(`IA ${res.status}`);
      return String((await res.json()).message?.content ?? "").trim();
    }
    if (!apiKey) throw new Error("IA não configurada (peça ao administrador para configurar a chave de IA)");
    if (provider === "openai" || provider === "gemini") {
      // o Gemini (Google) aceita o mesmo formato da OpenAI
      const res = await fetch(provider === "gemini" ? "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" : "https://api.openai.com/v1/chat/completions", {
        method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, temperature: 0.4, max_tokens: provider === "gemini" ? Math.max(maxTokens, 2000) : maxTokens, messages: [{ role: "system", content: system }, ...msgs] }),
      });
      if (provider === "gemini" && (res.status === 429 || res.status === 503)) {
        // Gemini gratuito lotado: tenta o modelo reserva
        const fallback = Deno.env.get("AI_FALLBACK_MODEL") || "gemini-flash-lite-latest";
        const res2 = await fetch("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", {
          method: "POST", signal: controller.signal,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model: fallback, temperature: 0.4, max_tokens: Math.max(maxTokens, 2000), messages: [{ role: "system", content: system }, ...msgs] }),
        });
        if (!res2.ok) throw new Error(`IA ${res2.status}`);
        return String((await res2.json()).choices?.[0]?.message?.content ?? "").trim();
      }
      if (!res.ok) throw new Error(`IA ${res.status}`);
      return String((await res.json()).choices?.[0]?.message?.content ?? "").trim();
    }
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: controller.signal,
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature: 0.4, system, messages: msgs }),
    });
    if (!res.ok) throw new Error(`IA ${res.status}`);
    const data = await res.json();
    return String(data.content?.find((b: { type: string }) => b.type === "text")?.text ?? "").trim();
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error("IA demorou demais para responder");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
