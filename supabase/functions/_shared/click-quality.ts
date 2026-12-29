// Decide se um acesso ao Smart Link é de uma pessoa ou de um robô.
// Robô nunca vira sessão, negociação nem Lead no Meta: só é levado ao destino.

// Faixas da própria Meta (revisão de anúncio, prévia e checagem de destino).
const META_IP_PREFIXES = [
  "31.13.", "57.141.", "57.144.", "57.145.", "57.146.", "57.147.",
  "66.220.", "69.63.", "69.171.", "74.119.76.", "103.4.96.", "129.134.",
  "157.240.", "173.252.", "179.60.", "185.60.216.", "204.15.20.", "2a03:2880:",
];

// "meta-external" cobre externalagent, externalfetcher e externalads.
const BOT_UA = /facebookexternalhit|facebot|meta-external|bot\b|crawler|spider|headless|curl\/|python-|^dalvik|claude-user|claude-agent/i;
// Varredura que finge ser o app do Facebook (sempre o mesmo aparelho e versão).
const FAKE_IN_APP_UA = /SM-S918B .*FBAV\/489\.0\.0\.38\.109;\]$/;
// Ferramentas de checagem reenviam a URL codificada duas vezes; o anúncio real, não.
const DOUBLE_ENCODED_UTM = /[?&]utm_[a-z]+=[^&]*%25[0-9a-f]{2}/i;
const IN_APP_UA = /Instagram|FBAN|FBAV|FB_IAB/i;
const AD_PARAMS = ["ad_id", "utm_source", "utm_campaign", "utm_content"];

export function isMetaIp(ip: string | null): boolean {
  const value = String(ip ?? "").trim().toLowerCase();
  return META_IP_PREFIXES.some((prefix) => value.startsWith(prefix));
}

export function isBotClick(ua: string | null, ip: string | null): boolean {
  const value = String(ua ?? "").trim();
  return !value || BOT_UA.test(value) || FAKE_IN_APP_UA.test(value) || isMetaIp(ip);
}

// Em link de anúncio pago do Meta, o clique de verdade chega com os parâmetros
// do anúncio ou pelo navegador interno do Instagram/Facebook. Sem nenhum dos
// dois é teste, varredura de data center ou link copiado: não conta como Lead.
export function isCountableClick(input: {
  ua: string | null;
  ip: string | null;
  requestUrl: string;
  linkSource: string | null;
  linkMedium: string | null;
}): boolean {
  if (isBotClick(input.ua, input.ip)) return false;
  const paidMeta = /^(meta|facebook|instagram|fb|ig)$/i.test(input.linkSource ?? "") &&
    /^(paid|cpc|paid_social)$/i.test(input.linkMedium ?? "");
  if (!paidMeta) return true;
  if (DOUBLE_ENCODED_UTM.test(input.requestUrl)) return false;
  const params = new URL(input.requestUrl).searchParams;
  return AD_PARAMS.some((key) => !!params.get(key)?.trim()) || IN_APP_UA.test(input.ua ?? "");
}
