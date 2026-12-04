-- =============================================================================
-- Piloto automático do WhatsApp
--   Depois que a IA lê uma conversa (ai-analyze), o CRO:
--     1. cria a negociação com nome, número, resumo e o produto de interesse (do catálogo)
--     2. move a negociação para frente no funil conforme o momento da conversa
--        (interesse → intenção forte → negociando → disse que comprou)
--     3. coloca o contato na automação de WhatsApp ligada àquele produto
--   Regras: nunca marca ganho/perda, só anda para frente, não mexe em negociação
--   fechada, não começa automação para quem está com atendente ou em outra automação.
--   Desligado por padrão: cada empresa liga em CRM > Piloto automático.
-- =============================================================================

create table if not exists public.crm_autopilot_settings (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  enabled boolean not null default false,
  create_deals boolean not null default true,
  move_deals boolean not null default true,
  start_flows boolean not null default false,
  notify boolean not null default true,
  min_confidence numeric(3,2) not null default 0.60 check (min_confidence between 0.30 and 0.95),
  pipeline_id uuid,
  -- {"interest": stage_id, "high_intent": stage_id, "negotiation": stage_id, "declared_purchase": stage_id}
  stage_map jsonb not null default '{}'::jsonb,
  -- [{"offer_id": uuid, "flow_id": uuid}]
  product_flows jsonb not null default '[]'::jsonb,
  -- automação para quem demonstrou interesse sem produto identificado
  default_flow_id uuid references public.wa_flows(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.crm_autopilot_log (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  conversation_id uuid references public.whatsapp_conversations(id) on delete set null,
  contact_id uuid references public.crm_contacts(id) on delete set null,
  deal_id uuid references public.crm_deals(id) on delete set null,
  action text not null check (action in ('deal_created', 'deal_moved', 'product_set', 'flow_started', 'contact_named')),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_crm_autopilot_log_tenant on public.crm_autopilot_log(tenant_id, created_at desc);

alter table public.crm_autopilot_settings enable row level security;
alter table public.crm_autopilot_log enable row level security;
drop policy if exists crm_autopilot_settings_read on public.crm_autopilot_settings;
create policy crm_autopilot_settings_read on public.crm_autopilot_settings for select to authenticated using (idx_private.crm_can(tenant_id, 'read'));
drop policy if exists crm_autopilot_log_read on public.crm_autopilot_log;
create policy crm_autopilot_log_read on public.crm_autopilot_log for select to authenticated using (idx_private.crm_can(tenant_id, 'read'));
grant select on public.crm_autopilot_settings, public.crm_autopilot_log to authenticated;
revoke insert, update, delete on public.crm_autopilot_settings, public.crm_autopilot_log from authenticated, anon;

-- fila das automações: novo tipo de início "autopilot" (respeita a reentrada da automação)
alter table public.wa_flow_queue drop constraint if exists wa_flow_queue_kind_check;
alter table public.wa_flow_queue add constraint wa_flow_queue_kind_check
  check (kind in ('message', 'tag', 'stage', 'manual', 'webhook', 'autopilot'));

-- ---------------------------------------------------------------------------
-- Configuração (tela CRM > Piloto automático)
-- ---------------------------------------------------------------------------
create or replace function public.crm_autopilot_save(
  p_tenant_id uuid, p_enabled boolean, p_create_deals boolean, p_move_deals boolean, p_start_flows boolean,
  p_notify boolean, p_min_confidence numeric, p_pipeline_id uuid, p_stage_map jsonb, p_product_flows jsonb, p_default_flow_id uuid)
returns public.crm_autopilot_settings
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  k text; v text; v_map jsonb := '{}'::jsonb; v_flows jsonb := '[]'::jsonb; e jsonb; r public.crm_autopilot_settings;
begin
  if not idx_private.crm_can(p_tenant_id, 'configure') then raise exception 'Sem permissão para configurar o CRM'; end if;
  if p_pipeline_id is not null and not exists (select 1 from crm_pipelines where id = p_pipeline_id and tenant_id = p_tenant_id) then
    raise exception 'Funil inválido';
  end if;
  -- etapas: só em aberto e do funil escolhido (o piloto nunca marca ganho ou perda)
  for k, v in select key, value #>> '{}' from jsonb_each(coalesce(p_stage_map, '{}'::jsonb)) loop
    continue when k not in ('interest', 'high_intent', 'negotiation', 'declared_purchase') or coalesce(v, '') = '';
    if not exists (select 1 from crm_stages s where s.id::text = v and s.tenant_id = p_tenant_id and s.kind = 'open' and s.archived_at is null
                     and (p_pipeline_id is null or s.pipeline_id = p_pipeline_id)) then
      raise exception 'Etapa inválida para "%": escolha uma etapa em aberto do funil', k;
    end if;
    v_map := v_map || jsonb_build_object(k, v);
  end loop;
  for e in select * from jsonb_array_elements(coalesce(p_product_flows, '[]'::jsonb)) loop
    continue when coalesce(e ->> 'offer_id', '') = '' or coalesce(e ->> 'flow_id', '') = '';
    if not exists (select 1 from offers where id::text = e ->> 'offer_id' and tenant_id = p_tenant_id) then raise exception 'Produto inválido'; end if;
    if not exists (select 1 from wa_flows where id::text = e ->> 'flow_id' and tenant_id = p_tenant_id and status <> 'archived') then raise exception 'Automação inválida'; end if;
    v_flows := v_flows || jsonb_build_array(jsonb_build_object('offer_id', e ->> 'offer_id', 'flow_id', e ->> 'flow_id'));
  end loop;
  if p_default_flow_id is not null and not exists (select 1 from wa_flows where id = p_default_flow_id and tenant_id = p_tenant_id and status <> 'archived') then
    raise exception 'Automação inválida';
  end if;

  insert into crm_autopilot_settings as s (tenant_id, enabled, create_deals, move_deals, start_flows, notify, min_confidence,
                                           pipeline_id, stage_map, product_flows, default_flow_id, updated_by, updated_at)
  values (p_tenant_id, coalesce(p_enabled, false), coalesce(p_create_deals, true), coalesce(p_move_deals, true), coalesce(p_start_flows, false),
          coalesce(p_notify, true), least(greatest(coalesce(p_min_confidence, 0.6), 0.3), 0.95),
          p_pipeline_id, v_map, v_flows, p_default_flow_id, auth.uid(), now())
  on conflict (tenant_id) do update set
    enabled = excluded.enabled, create_deals = excluded.create_deals, move_deals = excluded.move_deals,
    start_flows = excluded.start_flows, notify = excluded.notify, min_confidence = excluded.min_confidence,
    pipeline_id = excluded.pipeline_id, stage_map = excluded.stage_map, product_flows = excluded.product_flows,
    default_flow_id = excluded.default_flow_id, updated_by = excluded.updated_by, updated_at = now()
  returning * into r;
  return r;
end $$;
revoke all on function public.crm_autopilot_save(uuid, boolean, boolean, boolean, boolean, boolean, numeric, uuid, jsonb, jsonb, uuid) from public, anon;
grant execute on function public.crm_autopilot_save(uuid, boolean, boolean, boolean, boolean, boolean, numeric, uuid, jsonb, jsonb, uuid) to authenticated;

-- Números da tela: o que o piloto fez nos últimos dias
create or replace function public.crm_autopilot_stats(p_tenant_id uuid, p_days int default 7)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  if not idx_private.crm_can(p_tenant_id, 'read') then raise exception 'Sem acesso a esta empresa'; end if;
  return (select jsonb_build_object(
    'deals_created', count(*) filter (where action = 'deal_created'),
    'deals_moved', count(*) filter (where action = 'deal_moved'),
    'flows_started', count(*) filter (where action = 'flow_started'),
    'products_set', count(*) filter (where action = 'product_set'))
    from crm_autopilot_log where tenant_id = p_tenant_id and created_at > now() - make_interval(days => greatest(1, least(p_days, 90))));
end $$;
revoke all on function public.crm_autopilot_stats(uuid, int) from public, anon;
grant execute on function public.crm_autopilot_stats(uuid, int) to authenticated;

-- ---------------------------------------------------------------------------
-- Aplicação (chamada pelo ai-analyze, com a chave de serviço, depois de ler a conversa)
--   p_analysis: o JSON da leitura da IA (contact_info, commercial, sale_signals, summary...)
-- ---------------------------------------------------------------------------
create or replace function public.crm_autopilot_apply(p_conversation_id uuid, p_analysis jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  conv record;
  cfg public.crm_autopilot_settings;
  v_phone text; v_name text; v_name_conf numeric; v_push text;
  v_level int := 0; v_level_key text; v_sig jsonb; v_lvl int;
  v_offer public.offers; v_offer_conf numeric; v_product_text text;
  v_contact uuid; v_contact_name text; v_owner uuid;
  v_deal public.crm_deals; v_new_deal boolean := false;
  v_pipeline uuid; v_target public.crm_stages; v_current public.crm_stages;
  v_flow uuid; v_summary text; v_result jsonb := '{}'::jsonb;
  v_keys text[] := array['interest', 'high_intent', 'negotiation', 'declared_purchase'];
  v_labels text[] := array['Interesse', 'Intenção forte', 'Negociando', 'Disse que comprou'];
begin
  select c.id, c.tenant_id, c.bot_mode, c.bot_paused_until, c.tracking_session_id, wc.phone, wc.wa_id, wc.push_name
    into conv
    from whatsapp_conversations c join whatsapp_contacts wc on wc.id = c.contact_id
   where c.id = p_conversation_id;
  if conv.id is null then return jsonb_build_object('skipped', 'conversa não encontrada'); end if;
  select * into cfg from crm_autopilot_settings where tenant_id = conv.tenant_id;
  if cfg.tenant_id is null or not cfg.enabled then return jsonb_build_object('skipped', 'piloto desligado'); end if;

  -- grupos e números estranhos ficam de fora
  if coalesce(conv.wa_id, '') ~ '@g\.us$' then return jsonb_build_object('skipped', 'grupo'); end if;
  v_phone := idx_private.normalize_phone(coalesce(nullif(conv.phone, ''), split_part(coalesce(conv.wa_id, ''), '@', 1)));
  if v_phone is null then return jsonb_build_object('skipped', 'sem telefone'); end if;
  if exists (select 1 from wa_optouts where tenant_id = conv.tenant_id and phone = v_phone) then
    return jsonb_build_object('skipped', 'pediu para não receber');
  end if;

  -- momento da conversa: o sinal mais avançado com confiança suficiente
  for v_sig in select * from jsonb_array_elements(case when jsonb_typeof(p_analysis -> 'sale_signals') = 'array' then p_analysis -> 'sale_signals' else '[]'::jsonb end) loop
    continue when coalesce((v_sig ->> 'confidence')::numeric, 0) < cfg.min_confidence;
    v_lvl := case v_sig ->> 'type'
               when 'interest' then 1 when 'high_intent' then 2 when 'negotiation' then 3
               when 'declared_purchase' then 4 when 'confirmed_sale' then 4 else 0 end;
    if v_lvl > v_level then v_level := v_lvl; end if;
  end loop;
  -- produto citado também conta como interesse
  if v_level = 0 and jsonb_typeof(p_analysis #> '{commercial,products_of_interest}') = 'array'
     and jsonb_array_length(p_analysis #> '{commercial,products_of_interest}') > 0 then
    v_level := 1;
  end if;
  if v_level = 0 then return jsonb_build_object('skipped', 'sem interesse comercial'); end if;
  v_level_key := v_keys[v_level];

  -- produto do catálogo escolhido pela IA
  v_offer_conf := coalesce((p_analysis #>> '{commercial,matched_offer,confidence}')::numeric, 0);
  if (p_analysis #>> '{commercial,matched_offer,id}') ~ '^[0-9a-f-]{36}$' and v_offer_conf >= cfg.min_confidence then
    select * into v_offer from offers
     where id = (p_analysis #>> '{commercial,matched_offer,id}')::uuid and tenant_id = conv.tenant_id and status <> 'archived';
  end if;
  v_product_text := coalesce(v_offer.name,
    nullif(trim(case jsonb_typeof(p_analysis #> '{commercial,products_of_interest,0}')
                  when 'string' then p_analysis #>> '{commercial,products_of_interest,0}'
                  when 'object' then coalesce(p_analysis #>> '{commercial,products_of_interest,0,name}', p_analysis #>> '{commercial,products_of_interest,0,product}')
                end), ''));
  v_product_text := left(v_product_text, 80);

  -- nome: o que a pessoa disse (com confiança) ou o nome do WhatsApp
  v_name := nullif(trim(p_analysis #>> '{contact_info,name,value}'), '');
  v_name_conf := coalesce((p_analysis #>> '{contact_info,name,confidence}')::numeric, 0);
  if v_name is not null and (v_name_conf < 0.7 or lower(v_name) in ('null', 'string', 'joão silva')) then v_name := null; end if;
  v_push := nullif(trim(conv.push_name), '');
  v_summary := left(nullif(trim(p_analysis ->> 'summary'), ''), 600);

  -- contato no CRM
  v_contact := idx_private.crm_contact_for_phone(conv.tenant_id, v_phone, coalesce(v_name, v_push), null, 'whatsapp', 'known', conv.tracking_session_id);
  if v_contact is null then return jsonb_build_object('skipped', 'contato não criado'); end if;
  select name, owner_id into v_contact_name, v_owner from crm_contacts where id = v_contact;
  if v_name is not null and (v_contact_name is null or v_contact_name = v_push or v_contact_name ~ '^\+?\d[\d\s()-]+$') and v_contact_name is distinct from v_name then
    update crm_contacts set name = v_name where id = v_contact;
    insert into crm_autopilot_log (tenant_id, conversation_id, contact_id, action, detail)
    values (conv.tenant_id, conv.id, v_contact, 'contact_named', jsonb_build_object('from', v_contact_name, 'to', v_name));
    v_contact_name := v_name;
  end if;
  v_contact_name := coalesce(v_contact_name, v_push, v_phone);

  -- funil
  v_pipeline := coalesce(cfg.pipeline_id,
    (select default_pipeline_id from crm_settings where tenant_id = conv.tenant_id),
    (select id from crm_pipelines where tenant_id = conv.tenant_id and archived_at is null order by is_default desc, position limit 1));
  if v_pipeline is null then return jsonb_build_object('skipped', 'nenhum funil configurado'); end if;

  -- etapa alvo: a configurada para o momento; senão a mais próxima configurada abaixo dele
  for v_lvl in reverse v_level..1 loop
    if coalesce(cfg.stage_map ->> v_keys[v_lvl], '') <> '' then
      select * into v_target from crm_stages
       where id::text = cfg.stage_map ->> v_keys[v_lvl] and tenant_id = conv.tenant_id and kind = 'open' and archived_at is null;
      exit when v_target.id is not null;
    end if;
  end loop;

  -- negociação aberta do contato (qualquer origem)
  select * into v_deal from crm_deals
   where tenant_id = conv.tenant_id and contact_id = v_contact and status = 'open'
   order by (conversation_id = conv.id) desc nulls last, created_at desc limit 1;

  if v_deal.id is null then
    if not cfg.create_deals then return jsonb_build_object('skipped', 'criar negociações desligado'); end if;
    if v_target.id is null or v_target.pipeline_id <> v_pipeline then
      select * into v_target from crm_stages where pipeline_id = v_pipeline and kind = 'open' and archived_at is null order by position limit 1;
    end if;
    if v_target.id is null then return jsonb_build_object('skipped', 'funil sem etapa em aberto'); end if;
    insert into crm_deals (tenant_id, pipeline_id, stage_id, title, contact_id, owner_id, value, source_channel, attribution_basis,
                           conversation_id, tracking_session_id, custom)
    values (conv.tenant_id, v_pipeline, v_target.id,
            left(coalesce(v_product_text, 'Interesse pelo WhatsApp') || ' · ' || v_contact_name, 200),
            v_contact, v_owner, coalesce(v_offer.price, 0), 'whatsapp', 'known', conv.id, conv.tracking_session_id,
            jsonb_strip_nulls(jsonb_build_object('autopilot', true, 'produto', v_product_text, 'momento', v_labels[v_level])))
    returning * into v_deal;
    v_new_deal := true;
    insert into crm_autopilot_log (tenant_id, conversation_id, contact_id, deal_id, action, detail)
    values (conv.tenant_id, conv.id, v_contact, v_deal.id, 'deal_created',
            jsonb_strip_nulls(jsonb_build_object('stage', v_target.name, 'moment', v_labels[v_level], 'product', v_product_text, 'value', v_offer.price)));
    v_result := v_result || jsonb_build_object('deal_created', v_deal.id);
  elsif cfg.move_deals and v_target.id is not null and v_target.pipeline_id = v_deal.pipeline_id and v_target.id <> v_deal.stage_id then
    -- só anda para frente, dentro do mesmo funil
    select * into v_current from crm_stages where id = v_deal.stage_id;
    if v_current.kind = 'open' and v_target.position > coalesce(v_current.position, -1) then
      update crm_deals set stage_id = v_target.id where id = v_deal.id;
      insert into crm_autopilot_log (tenant_id, conversation_id, contact_id, deal_id, action, detail)
      values (conv.tenant_id, conv.id, v_contact, v_deal.id, 'deal_moved',
              jsonb_build_object('from', v_current.name, 'to', v_target.name, 'moment', v_labels[v_level]));
      insert into crm_timeline (tenant_id, contact_id, deal_id, kind, title, body, metadata)
      values (conv.tenant_id, v_contact, v_deal.id, 'automation',
              'Piloto automático moveu para “' || v_target.name || '”',
              'Momento da conversa: ' || v_labels[v_level] || coalesce(E'\n' || v_summary, ''),
              jsonb_build_object('autopilot', true, 'from', v_current.name, 'to', v_target.name, 'conversation_id', conv.id));
      v_result := v_result || jsonb_build_object('deal_moved', v_target.name);
    end if;
  end if;

  -- produto na negociação (só se ainda não tiver item)
  if v_offer.id is not null and v_deal.id is not null
     and not exists (select 1 from crm_deal_items where deal_id = v_deal.id) then
    insert into crm_deal_items (tenant_id, deal_id, offer_id, name, quantity, unit_price)
    values (conv.tenant_id, v_deal.id, v_offer.id, v_offer.name, 1, coalesce(v_offer.price, 0));
    if coalesce(v_deal.value, 0) = 0 and coalesce(v_offer.price, 0) > 0 then
      update crm_deals set value = v_offer.price where id = v_deal.id;
    end if;
    if not v_new_deal then
      insert into crm_autopilot_log (tenant_id, conversation_id, contact_id, deal_id, action, detail)
      values (conv.tenant_id, conv.id, v_contact, v_deal.id, 'product_set', jsonb_build_object('product', v_offer.name, 'value', v_offer.price));
    end if;
  end if;

  if v_new_deal then
    insert into crm_timeline (tenant_id, contact_id, deal_id, kind, title, body, metadata)
    values (conv.tenant_id, v_contact, v_deal.id, 'automation',
            'Piloto automático criou a negociação pelo WhatsApp',
            concat_ws(E'\n',
              'Momento: ' || v_labels[v_level],
              'Produto: ' || v_product_text,
              'Etapa: ' || v_target.name,
              case when v_summary is not null then E'\nResumo da conversa: ' || v_summary end),
            jsonb_build_object('autopilot', true, 'conversation_id', conv.id, 'offer_id', v_offer.id));
    if cfg.notify then
      insert into crm_notifications (tenant_id, user_id, title, body, severity, link_type, link_id)
      select conv.tenant_id, u, left('💬 Nova negociação: ' || v_contact_name || coalesce(' · ' || v_product_text, ''), 200),
             'Criada pelo piloto automático a partir do WhatsApp (' || v_labels[v_level] || ')', 'info', 'deal', v_deal.id
        from (select v_owner as u where v_owner is not null
              union
              select tu.user_id from tenant_users tu
               where v_owner is null and tu.tenant_id = conv.tenant_id and tu.status = 'active' and tu.user_id is not null and tu.role in ('owner', 'admin')) x;
    end if;
  end if;

  -- automação do produto (ou a padrão para interesse sem produto)
  if cfg.start_flows then
    if v_offer.id is not null then
      select (e ->> 'flow_id')::uuid into v_flow from jsonb_array_elements(cfg.product_flows) e where e ->> 'offer_id' = v_offer.id::text limit 1;
    end if;
    v_flow := coalesce(v_flow, case when v_offer.id is null then cfg.default_flow_id end);
    if v_flow is not null
       and exists (select 1 from wa_flows where id = v_flow and tenant_id = conv.tenant_id and status = 'active')
       and conv.bot_mode = 'bot' and (conv.bot_paused_until is null or conv.bot_paused_until < now())
       -- não começa por cima de outra automação nem repete a mesma
       and not exists (select 1 from wa_flow_runs r where r.tenant_id = conv.tenant_id and r.phone = v_phone and r.is_test = false
                         and (r.status in ('waiting', 'running') or r.flow_id = v_flow))
       and not exists (select 1 from wa_flow_queue q where q.tenant_id = conv.tenant_id and q.phone = v_phone and q.kind = 'autopilot' and q.processed_at is null) then
      insert into wa_flow_queue (tenant_id, kind, phone, conversation_id, flow_id, payload)
      values (conv.tenant_id, 'autopilot', v_phone, conv.id, v_flow,
              jsonb_strip_nulls(jsonb_build_object('contact_id', v_contact, 'deal_id', v_deal.id, 'offer_id', v_offer.id, 'produto', v_product_text, 'nome', v_contact_name)));
      insert into crm_autopilot_log (tenant_id, conversation_id, contact_id, deal_id, action, detail)
      values (conv.tenant_id, conv.id, v_contact, v_deal.id, 'flow_started',
              jsonb_build_object('flow', (select name from wa_flows where id = v_flow), 'product', v_product_text));
      v_result := v_result || jsonb_build_object('flow_queued', v_flow);
    end if;
  end if;

  return v_result || jsonb_build_object('level', v_level_key, 'contact_id', v_contact, 'deal_id', v_deal.id);
end $$;
revoke all on function public.crm_autopilot_apply(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.crm_autopilot_apply(uuid, jsonb) to service_role;
