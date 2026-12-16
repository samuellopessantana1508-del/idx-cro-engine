-- Notificações no celular (Web Push) com escolha do que receber
-- * Cada aviso do sininho ganha uma categoria (conversa nova, mensagem, disparo, follow-up, IA...).
-- * Cada pessoa escolhe, por empresa, quais categorias chegam no celular (crm_notification_prefs).
-- * Os aparelhos que aceitaram receber ficam em crm_push_subscriptions.
-- * Quando um aviso é criado, o banco chama a função push-send na hora (pg_net), que entrega no celular.
-- * Novos avisos: conversa nova e mensagem de cliente no WhatsApp, disparo iniciado/concluído/pausado,
--   follow-up na hora (a cada 5 min pelo pg_cron).

create extension if not exists pg_net;
create extension if not exists pg_cron;

-- ---------------------------------------------------------------- categorias
alter table public.crm_notifications add column if not exists category text;
alter table public.crm_notifications add column if not exists url text;
alter table public.crm_notifications drop constraint if exists crm_notifications_link_type_check;
alter table public.crm_notifications add constraint crm_notifications_link_type_check
  check (link_type is null or link_type in ('deal', 'contact', 'task', 'company', 'conversation', 'campaign'));

create or replace function idx_private.crm_notification_categories()
returns jsonb language sql immutable as $$
  select '[
    {"key":"wa_new_conversation","label":"Conversa nova no WhatsApp","hint":"Quando um cliente começa a conversar (ou volta depois de 12 h sem falar)","default":true},
    {"key":"wa_message","label":"Cada mensagem de cliente","hint":"Toda mensagem recebida, agrupada a cada 5 minutos por conversa","default":false},
    {"key":"wa_assigned","label":"Conversa transferida para mim","hint":"Quando alguém passa um atendimento para você","default":true},
    {"key":"campaign","label":"Disparos","hint":"Disparo iniciado, concluído ou pausado por algum problema","default":true},
    {"key":"campaign_reply","label":"Respostas de disparos e cadências","hint":"Quando alguém responde a um disparo ou cadência","default":true},
    {"key":"followup","label":"Follow-ups e tarefas","hint":"Na hora marcada de cada follow-up ou tarefa","default":true},
    {"key":"deal_ai","label":"Negociações da IA e automações","hint":"Negociação criada ou movida pelo piloto automático e avisos das automações","default":true},
    {"key":"form_lead","label":"Leads de formulário","hint":"Quando alguém responde um formulário","default":true},
    {"key":"prospecting","label":"Busca de clientes (Google Maps)","hint":"Quando uma busca termina ou falha","default":false},
    {"key":"system","label":"Avisos importantes do sistema","hint":"WhatsApp desconectado, acesso à Meta vencendo e outros problemas","default":true}
  ]'::jsonb;
$$;

-- avisos antigos (sem categoria) são classificados pelo texto
create or replace function idx_private.crm_notification_guess_category(p_title text, p_dedup text, p_link_type text, p_severity text)
returns text language sql immutable as $$
  select case
    when p_dedup like 'wa-reply-%' or p_dedup like 'cad-reply-%' or p_title ilike '%respondeu ao disparo%' or p_title ilike '%respondeu no WhatsApp%' then 'campaign_reply'
    when p_title ilike 'Conversa transferida%' then 'wa_assigned'
    when p_title like '📝%' or p_title ilike '%formulário%' then 'form_lead'
    when p_title like '💬 Nova negociação%' or p_title ilike '%piloto%' then 'deal_ai'
    when p_title ilike '%Google Maps%' then 'prospecting'
    when p_title ilike '%disparo%' then 'campaign'
    when p_title ilike '%tarefa%' or p_title ilike '%follow%' or p_link_type = 'task' then 'followup'
    when p_severity in ('warning', 'critical') or p_title ilike '%Meta%' or p_title ilike '%WhatsApp%' then 'system'
    when p_link_type in ('deal', 'contact') then 'deal_ai'
    else 'system'
  end;
$$;

create or replace function idx_private.crm_notifications_set_category()
returns trigger language plpgsql as $$
begin
  if new.category is null then
    new.category := idx_private.crm_notification_guess_category(new.title, new.dedup_key, new.link_type, new.severity);
  end if;
  return new;
end $$;
drop trigger if exists crm_notifications_category on public.crm_notifications;
create trigger crm_notifications_category before insert on public.crm_notifications
  for each row execute function idx_private.crm_notifications_set_category();

update public.crm_notifications
   set category = idx_private.crm_notification_guess_category(title, dedup_key, link_type, severity)
 where category is null;

-- ---------------------------------------------------------------- preferências
create table if not exists public.crm_notification_prefs (
  user_id uuid not null references auth.users(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  push_enabled boolean not null default true,
  categories jsonb not null default '{}'::jsonb,       -- {"wa_message": true, "prospecting": false, ...}
  quiet_start smallint check (quiet_start between 0 and 23),  -- silêncio no celular (hora de Brasília)
  quiet_end smallint check (quiet_end between 0 and 23),
  updated_at timestamptz not null default now(),
  primary key (user_id, tenant_id)
);
alter table public.crm_notification_prefs enable row level security;
drop policy if exists crm_notification_prefs_own on public.crm_notification_prefs;
create policy crm_notification_prefs_own on public.crm_notification_prefs for select to authenticated using (user_id = auth.uid());

-- categoria ligada para a pessoa? (sem preferência salva vale o padrão)
create or replace function idx_private.crm_notify_wants(p_user uuid, p_tenant uuid, p_category text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select (p.categories ->> p_category)::boolean from public.crm_notification_prefs p where p.user_id = p_user and p.tenant_id = p_tenant and p.categories ? p_category),
    (select (c ->> 'default')::boolean from jsonb_array_elements(idx_private.crm_notification_categories()) c where c ->> 'key' = p_category),
    true);
$$;

create or replace function public.crm_notification_prefs_get(p_tenant_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p public.crm_notification_prefs;
begin
  if not idx_private.crm_can(p_tenant_id, 'read') then raise exception 'Sem acesso a esta empresa'; end if;
  select * into p from crm_notification_prefs where user_id = auth.uid() and tenant_id = p_tenant_id;
  return jsonb_build_object(
    'push_enabled', coalesce(p.push_enabled, true),
    'quiet_start', p.quiet_start, 'quiet_end', p.quiet_end,
    'devices', (select count(*) from crm_push_subscriptions s where s.user_id = auth.uid()),
    'categories', (select jsonb_agg(c || jsonb_build_object('enabled', idx_private.crm_notify_wants(auth.uid(), p_tenant_id, c ->> 'key')))
                     from jsonb_array_elements(idx_private.crm_notification_categories()) c));
end $$;
grant execute on function public.crm_notification_prefs_get(uuid) to authenticated;

create or replace function public.crm_notification_prefs_set(p_tenant_id uuid, p_categories jsonb, p_push_enabled boolean default true,
  p_quiet_start integer default null, p_quiet_end integer default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_clean jsonb := '{}'::jsonb; k text; v jsonb;
begin
  if not idx_private.crm_can(p_tenant_id, 'read') then raise exception 'Sem acesso a esta empresa'; end if;
  for k, v in select * from jsonb_each(coalesce(p_categories, '{}'::jsonb)) loop
    if exists (select 1 from jsonb_array_elements(idx_private.crm_notification_categories()) c where c ->> 'key' = k) and jsonb_typeof(v) = 'boolean' then
      v_clean := v_clean || jsonb_build_object(k, v);
    end if;
  end loop;
  insert into crm_notification_prefs (user_id, tenant_id, push_enabled, categories, quiet_start, quiet_end, updated_at)
  values (auth.uid(), p_tenant_id, coalesce(p_push_enabled, true), v_clean, p_quiet_start, p_quiet_end, now())
  on conflict (user_id, tenant_id) do update
    set push_enabled = excluded.push_enabled, categories = excluded.categories,
        quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, updated_at = now();
  return public.crm_notification_prefs_get(p_tenant_id);
end $$;
grant execute on function public.crm_notification_prefs_set(uuid, jsonb, boolean, integer, integer) to authenticated;

-- ---------------------------------------------------------------- aparelhos
create table if not exists public.crm_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  device text,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz,
  failures integer not null default 0
);
create index if not exists idx_crm_push_subscriptions_user on public.crm_push_subscriptions(user_id);
alter table public.crm_push_subscriptions enable row level security;
drop policy if exists crm_push_subscriptions_own on public.crm_push_subscriptions;
create policy crm_push_subscriptions_own on public.crm_push_subscriptions for select to authenticated using (user_id = auth.uid());

create or replace function public.crm_push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_device text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then raise exception 'Entre no CRO primeiro'; end if;
  if coalesce(p_endpoint, '') !~ '^https://' or length(p_endpoint) > 1000 then raise exception 'Aparelho inválido'; end if;
  insert into crm_push_subscriptions (user_id, endpoint, p256dh, auth, device)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth, left(p_device, 200))
  on conflict (endpoint) do update set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth,
    device = excluded.device, failures = 0;
  return jsonb_build_object('ok', true, 'devices', (select count(*) from crm_push_subscriptions where user_id = auth.uid()));
end $$;
grant execute on function public.crm_push_subscribe(text, text, text, text) to authenticated;

create or replace function public.crm_push_unsubscribe(p_endpoint text)
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from crm_push_subscriptions where endpoint = p_endpoint and user_id = auth.uid();
$$;
grant execute on function public.crm_push_unsubscribe(text) to authenticated;

-- ---------------------------------------------------------------- entrega (pg_net -> push-send)
create table if not exists idx_private.push_config (
  id smallint primary key default 1 check (id = 1),
  function_url text,
  secret text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  vapid_public text,
  vapid_private_jwk jsonb,
  updated_at timestamptz not null default now()
);
insert into idx_private.push_config (id) values (1) on conflict do nothing;
revoke all on idx_private.push_config from public, anon, authenticated;

-- a função push-send lê a configuração e guarda as chaves VAPID que ela mesma gera (só o servidor)
create or replace function public.push_config_get()
returns jsonb language sql security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('secret', secret, 'vapid_public', vapid_public, 'vapid_private_jwk', vapid_private_jwk)
    from idx_private.push_config where id = 1;
$$;
revoke all on function public.push_config_get() from public, anon, authenticated;
grant execute on function public.push_config_get() to service_role;

create or replace function public.push_config_set_vapid(p_public text, p_private_jwk jsonb)
returns void language sql security definer set search_path = public, pg_temp as $$
  update idx_private.push_config set vapid_public = p_public, vapid_private_jwk = p_private_jwk, updated_at = now()
   where id = 1 and vapid_public is null;
$$;
revoke all on function public.push_config_set_vapid(text, jsonb) from public, anon, authenticated;
grant execute on function public.push_config_set_vapid(text, jsonb) to service_role;

-- dados para montar o aviso e para onde mandar (só o servidor)
create or replace function public.push_targets(p_notification_id uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare n public.crm_notifications; p public.crm_notification_prefs; v_hour int;
begin
  select * into n from crm_notifications where id = p_notification_id;
  if n.id is null then return null; end if;
  select * into p from crm_notification_prefs where user_id = n.user_id and tenant_id = n.tenant_id;
  if p.user_id is not null and not p.push_enabled then return jsonb_build_object('skip', 'push desligado'); end if;
  if not idx_private.crm_notify_wants(n.user_id, n.tenant_id, coalesce(n.category, 'system')) then return jsonb_build_object('skip', 'categoria desligada'); end if;
  v_hour := extract(hour from now() at time zone 'America/Sao_Paulo');
  if p.quiet_start is not null and p.quiet_end is not null and n.severity <> 'critical'
     and ((p.quiet_start < p.quiet_end and v_hour >= p.quiet_start and v_hour < p.quiet_end)
       or (p.quiet_start > p.quiet_end and (v_hour >= p.quiet_start or v_hour < p.quiet_end))) then
    return jsonb_build_object('skip', 'horário de silêncio');
  end if;
  return jsonb_build_object(
    'title', n.title, 'body', n.body, 'category', n.category, 'severity', n.severity,
    'tenant', (select name from tenants where id = n.tenant_id), 'tenant_id', n.tenant_id,
    'url', coalesce(n.url, case
      when n.category in ('wa_new_conversation', 'wa_message', 'wa_assigned') then '/?section=whatsapp'
      when n.category = 'campaign' then '/?section=crm-app'
      else '/?section=crm-app' end),
    'tag', coalesce(n.dedup_key, n.id::text),
    'subscriptions', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth))
                                 from crm_push_subscriptions s where s.user_id = n.user_id), '[]'::jsonb));
end $$;
revoke all on function public.push_targets(uuid) from public, anon, authenticated;
grant execute on function public.push_targets(uuid) to service_role;

create or replace function public.push_result(p_subscription_id uuid, p_ok boolean, p_gone boolean)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_gone then delete from crm_push_subscriptions where id = p_subscription_id;
  elsif p_ok then update crm_push_subscriptions set last_ok_at = now(), failures = 0 where id = p_subscription_id;
  else
    update crm_push_subscriptions set failures = failures + 1 where id = p_subscription_id;
    delete from crm_push_subscriptions where id = p_subscription_id and failures >= 10;
  end if;
end $$;
revoke all on function public.push_result(uuid, boolean, boolean) from public, anon, authenticated;
grant execute on function public.push_result(uuid, boolean, boolean) to service_role;

-- chama a entrega assim que o aviso nasce (só se a pessoa tem aparelho cadastrado)
create or replace function idx_private.crm_notifications_push()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare cfg idx_private.push_config;
begin
  if not exists (select 1 from crm_push_subscriptions where user_id = new.user_id) then return new; end if;
  select * into cfg from idx_private.push_config where id = 1;
  if cfg.function_url is null then return new; end if;
  perform net.http_post(
    url := cfg.function_url,
    body := jsonb_build_object('notification_id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', cfg.secret),
    timeout_milliseconds := 10000);
  return new;
exception when others then
  return new;  -- aviso no celular nunca impede o aviso do sininho
end $$;
drop trigger if exists crm_notifications_push on public.crm_notifications;
create trigger crm_notifications_push after insert on public.crm_notifications
  for each row execute function idx_private.crm_notifications_push();

-- ---------------------------------------------------------------- novos avisos: WhatsApp
-- quem recebe aviso de uma conversa: o responsável; sem responsável, a equipe ativa da empresa
create or replace function idx_private.crm_conversation_audience(p_tenant uuid, p_assigned uuid)
returns setof uuid language sql stable security definer set search_path = public, pg_temp as $$
  select p_assigned where p_assigned is not null
  union
  select tu.user_id from tenant_users tu
   where p_assigned is null and tu.tenant_id = p_tenant and tu.status = 'active' and tu.user_id is not null;
$$;

create or replace function idx_private.wa_message_notify()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  conv record; v_name text; v_preview text; v_prev timestamptz; v_new boolean; u uuid; v_cat text;
begin
  if new.direction <> 'inbound' then return new; end if;
  -- importação de histórico e mensagens velhas não avisam
  if coalesce(new.timestamp, new.created_at, now()) < now() - interval '10 minutes' then return new; end if;
  select c.id, c.tenant_id, c.assigned_to, wc.push_name, wc.phone, wc.wa_id, c.status into conv
    from whatsapp_conversations c join whatsapp_contacts wc on wc.id = c.contact_id where c.id = new.conversation_id;
  if conv.id is null or coalesce(conv.wa_id, '') ~ '@g\.us$' then return new; end if;

  select max(m.timestamp) into v_prev from whatsapp_messages m
   where m.conversation_id = new.conversation_id and m.direction = 'inbound' and m.id <> new.id;
  v_new := v_prev is null or v_prev < now() - interval '12 hours';
  v_cat := case when v_new then 'wa_new_conversation' else 'wa_message' end;

  v_name := coalesce(nullif(trim(conv.push_name), ''), conv.phone, 'Cliente');
  v_preview := case coalesce(new.content_type, 'text')
                 when 'text' then left(coalesce(new.body, ''), 140)
                 when 'audio' then '🎤 Áudio' when 'image' then '📷 Foto' when 'video' then '🎬 Vídeo'
                 when 'document' then '📄 Documento' when 'sticker' then 'Figurinha'
                 else coalesce(left(new.body, 140), 'Nova mensagem') end;

  for u in select * from idx_private.crm_conversation_audience(conv.tenant_id, conv.assigned_to) loop
    continue when not idx_private.crm_notify_wants(u, conv.tenant_id, v_cat);
    insert into crm_notifications (tenant_id, user_id, title, body, severity, category, link_type, link_id, url, dedup_key)
    values (conv.tenant_id, u,
            left(case when v_new then '💬 Nova conversa: ' else '💬 ' end || v_name, 200),
            nullif(v_preview, ''), 'info', v_cat, 'conversation', conv.id, '/?section=whatsapp&conv=' || conv.id,
            case when v_new then 'wa-new-' || new.id
                 else 'wa-msg-' || conv.id || '-' || floor(extract(epoch from now()) / 300)::bigint end)
    on conflict do nothing;
  end loop;
  return new;
exception when others then
  return new;  -- nunca atrapalha a chegada da mensagem
end $$;
drop trigger if exists whatsapp_messages_notify on public.whatsapp_messages;
create trigger whatsapp_messages_notify after insert on public.whatsapp_messages
  for each row execute function idx_private.wa_message_notify();

-- ---------------------------------------------------------------- novos avisos: disparos
create or replace function idx_private.wa_campaign_notify()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid; v_total int; v_sent int; v_replied int; v_title text; v_body text; v_sev text := 'info';
begin
  if new.status is not distinct from old.status then return new; end if;
  if new.status not in ('running', 'completed', 'paused') then return new; end if;
  v_user := coalesce(new.started_by, new.created_by);
  if v_user is null then return new; end if;
  select count(*), count(*) filter (where status = 'sent'), count(*) filter (where replied_at is not null)
    into v_total, v_sent, v_replied from wa_campaign_recipients where campaign_id = new.id;
  if new.status = 'running' then
    v_title := '🚀 Disparo iniciado: ' || new.name;
    v_body := v_total || ' pessoa(s) na fila · até ' || coalesce(new.daily_limit, 0) || ' por dia';
  elsif new.status = 'completed' then
    v_title := '✅ Disparo concluído: ' || new.name;
    v_body := v_sent || ' enviada(s) · ' || v_replied || ' resposta(s)';
  else
    -- pausa feita pela própria pessoa não precisa de aviso; pausa automática (com motivo) sim
    if new.paused_reason is null then return new; end if;
    v_title := '⏸️ Disparo pausado: ' || new.name;
    v_body := left(new.paused_reason, 200);
    v_sev := 'warning';
  end if;
  insert into crm_notifications (tenant_id, user_id, title, body, severity, category, link_type, link_id, url, dedup_key)
  values (new.tenant_id, v_user, left(v_title, 200), v_body, v_sev, 'campaign', 'campaign', new.id, '/?section=crm-app',
          'campaign-' || new.id || '-' || new.status || '-' || floor(extract(epoch from now()) / 60)::bigint)
  on conflict do nothing;
  return new;
exception when others then
  return new;
end $$;
drop trigger if exists wa_campaigns_notify on public.wa_campaigns;
create trigger wa_campaigns_notify after update of status on public.wa_campaigns
  for each row execute function idx_private.wa_campaign_notify();

-- ---------------------------------------------------------------- novos avisos: follow-ups na hora
create or replace function public.crm_followup_due_notify()
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare v_count int;
begin
  insert into crm_notifications (tenant_id, user_id, title, body, severity, category, link_type, link_id, dedup_key)
  select t.tenant_id, coalesce(t.owner_id, t.created_by),
         left('⏰ ' || case when t.task_type in ('whatsapp', 'call', 'callback', 'email', 'follow_up') then 'Follow-up agora: ' else 'Tarefa agora: ' end || t.title, 200),
         left(coalesce((select name from crm_contacts c where c.id = t.contact_id), '') ||
              coalesce(' · ' || to_char(t.due_at at time zone 'America/Sao_Paulo', 'HH24:MI'), ''), 200),
         case when t.priority in ('high', 'urgent') then 'warning' else 'info' end,
         'followup',
         case when t.deal_id is not null then 'deal' when t.contact_id is not null then 'contact' else 'task' end,
         coalesce(t.deal_id, t.contact_id, t.id),
         'task-due-' || t.id || '-' || extract(epoch from t.due_at)::bigint
    from crm_tasks t
   where t.status = 'open' and t.due_at between now() - interval '5 minutes' and now() + interval '5 minutes'
     and coalesce(t.owner_id, t.created_by) is not null
  on conflict do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end $$;
revoke all on function public.crm_followup_due_notify() from public, anon, authenticated;

do $$
begin
  perform cron.unschedule('cro-followup-due') where exists (select 1 from cron.job where jobname = 'cro-followup-due');
  perform cron.schedule('cro-followup-due', '*/5 * * * *', 'select public.crm_followup_due_notify()');
end $$;
