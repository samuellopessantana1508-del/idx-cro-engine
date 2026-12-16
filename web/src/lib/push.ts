// Notificações no celular (Web Push): registra o service worker, pede permissão e cadastra o aparelho.
import { supabase as client } from "./supabaseClient";

function sb() {
  if (!client) throw new Error("CRO sem conexão com o servidor");
  return client;
}

const FN = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/push-send`;

export type PushSupport =
  | { ok: true }
  | { ok: false; reason: "ios_install" | "unsupported" | "denied" };

export function isIos(): boolean {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
export function isStandalone(): boolean {
  return window.matchMedia?.("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
}

/** O que falta para este aparelho receber avisos. */
export function pushSupport(): PushSupport {
  // iPhone/iPad só recebem quando o CRO está na Tela de Início (regra da Apple, iOS 16.4+)
  if (isIos() && !isStandalone()) return { ok: false, reason: "ios_install" };
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return { ok: false, reason: "unsupported" };
  if (Notification.permission === "denied") return { ok: false, reason: "denied" };
  return { ok: true };
}

export function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || /^\/f\//.test(location.pathname)) return;
  navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  // o navegador trocou a assinatura: cadastra de novo sem perguntar
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "push-resubscribe" && Notification.permission === "granted") void enablePush().catch(() => undefined);
  });
}

function keyBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function deviceName(): string {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : isIos() ? "iPhone/iPad" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "Mac" : "Computador";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return [os, br].filter(Boolean).join(" · ");
}

/** Já está recebendo avisos neste aparelho? */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!("serviceWorker" in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration("/");
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** Pede permissão e cadastra este aparelho. Precisa ser chamado num toque da pessoa (regra dos navegadores). */
export async function enablePush(): Promise<void> {
  const s = pushSupport();
  if (!s.ok) throw new Error(s.reason === "ios_install"
    ? "No iPhone, adicione o CRO à Tela de Início primeiro (Compartilhar › Adicionar à Tela de Início) e abra por lá."
    : s.reason === "denied" ? "As notificações estão bloqueadas para o CRO neste navegador. Libere nas configurações do navegador."
    : "Este navegador não recebe notificações. Use o Chrome no Android ou o CRO instalado no iPhone.");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Permissão não concedida. Toque em Permitir quando o aviso aparecer.");
  const reg = (await navigator.serviceWorker.getRegistration("/")) ?? (await navigator.serviceWorker.register("/sw.js"));
  await navigator.serviceWorker.ready;
  const res = await fetch(`${FN}?action=public_key`, { headers: { apikey: import.meta.env.VITE_SUPABASE_ANON_KEY } });
  const { public_key } = await res.json();
  if (!public_key) throw new Error("Não consegui falar com o servidor de notificações. Tente de novo.");
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(public_key) });
  const j = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  const { error } = await sb().rpc("crm_push_subscribe", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_device: deviceName() });
  if (error) throw new Error(error.message);
}

/** Para de receber avisos neste aparelho. */
export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await sb().rpc("crm_push_unsubscribe", { p_endpoint: sub.endpoint });
  await sub.unsubscribe().catch(() => undefined);
}

/** Manda um aviso de teste para os aparelhos da pessoa. */
export async function sendTestPush(): Promise<{ sent: number }> {
  const { data } = await sb().auth.getSession();
  const res = await fetch(FN, {
    method: "POST",
    headers: { Authorization: `Bearer ${data.session?.access_token}`, apikey: import.meta.env.VITE_SUPABASE_ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "test" }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Falha ${res.status} ao enviar o teste`);
  return json;
}
