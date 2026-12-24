-- =============================================================================
-- Coexistência (WhatsApp Business no celular + API oficial no CRO):
--  1) mensagens que a equipe envia pelo celular (smb_message_echoes) entram na conversa;
--  2) conversas antigas do app (history) entram SEM disparar automação, cadência, aviso,
--     resposta de disparo, atribuição ou leitura pela IA;
--  3) nomes da agenda (smb_app_state_sync) só identificam quem tem conversa no CRO.
-- Tudo aqui é chamado só pela função wa-cloud (chave de serviço).
-- =============================================================================

-- 1) Mensagem de histórico não aciona nada -------------------------------------
-- A mensagem importada leva raw_payload.import = 'history'. trg_whatsapp_messages_crm continua
-- valendo (só atualiza a data da última interação, e nunca para trás).
drop trigger if exists trg_wa_messages_cadence_reply on public.whatsapp_messages;
create trigger trg_wa_messages_cadence_reply after insert on public.whatsapp_messages
for each row when ((new.raw_payload->>'import') is null) execute function idx_private.crm_cadence_on_reply();

drop trigger if exists trg_wa_flow_on_message on public.whatsapp_messages;
create trigger trg_wa_flow_on_message after insert on public.whatsapp_messages
for each row when ((new.raw_payload->>'import') is null) execute function idx_private.wa_flow_on_message();

drop trigger if exists trg_wa_conversation_reopen on public.whatsapp_messages;
create trigger trg_wa_conversation_reopen after insert on public.whatsapp_messages
for each row when ((new.raw_payload->>'import') is null) execute function idx_private.wa_conversation_reopen();

drop trigger if exists trg_wa_link_tracking_ref on public.whatsapp_messages;
create trigger trg_wa_link_tracking_ref after insert on public.whatsapp_messages
for each row when ((new.raw_payload->>'import') is null) execute function idx_private.wa_link_tracking_ref_trigger();

drop trigger if exists whatsapp_messages_notify on public.whatsapp_messages;
create trigger whatsapp_messages_notify after insert on public.whatsapp_messages
for each row when ((new.raw_payload->>'import') is null) execute function idx_private.wa_message_notify();

-- 2) Agenda do celular: guardada à parte, sem acesso pela tela ------------------
-- A agenda costuma ter contatos pessoais. O nome só vai para o CRO quando existe conversa.
create table if not exists public.wa_app_contacts (
  instance_id uuid not null references public.whatsapp_instances(id) on delete cascade,
  phone text not null,
  name text not null,
  updated_at timestamptz not null default now(),
  primary key (instance_id, phone)
);
alter table public.wa_app_contacts enable row level security; -- sem políticas: só a chave de serviço lê
revoke all on public.wa_app_contacts from anon, authenticated;

create or replace function public.wa_cloud_contacts(p_instance uuid, p_contacts jsonb)
returns int language plpgsql security definer set search_path = public, pg_temp as $$
declare v_tenant uuid; v_n int;
begin
  select tenant_id into v_tenant from public.whatsapp_instances where id = p_instance and provider = 'cloud_api';
  if v_tenant is null then return 0; end if;

  delete from public.wa_app_contacts a
   using jsonb_array_elements(coalesce(p_contacts, '[]'::jsonb)) c
   where a.instance_id = p_instance and c->>'action' = 'remove' and a.phone = idx_private.normalize_phone(c->>'phone');

  insert into public.wa_app_contacts (instance_id, phone, name)
  select distinct on (x.phone) p_instance, x.phone, x.name
    from (select idx_private.normalize_phone(c->>'phone') as phone, left(nullif(trim(c->>'name'), ''), 200) as name, n
            from jsonb_array_elements(coalesce(p_contacts, '[]'::jsonb)) with ordinality t(c, n)
           where coalesce(c->>'action', 'add') <> 'remove') x
   where x.phone is not null and x.name is not null
   order by x.phone, x.n desc
  on conflict (instance_id, phone) do update set name = excluded.name, updated_at = now();
  get diagnostics v_n = row_count;

  -- quem já tem conversa e ainda não tem nome
  update public.whatsapp_contacts wc set push_name = a.name, updated_at = now()
    from public.wa_app_contacts a
   where a.instance_id = p_instance and wc.tenant_id = v_tenant and wc.phone = a.phone
     and coalesce(trim(wc.push_name), '') = '';
  return v_n;
end $$;

-- 3) Conversas antigas do app ----------------------------------------------------
create or replace function public.wa_cloud_history(p_instance uuid, p_msgs jsonb)
returns int language plpgsql security definer set search_path = public, pg_temp as $$
declare v_tenant uuid; v_conv uuid; v_n int := 0; v_ins int; v_phone text; g record;
begin
  select tenant_id into v_tenant from public.whatsapp_instances where id = p_instance and provider = 'cloud_api';
  if v_tenant is null then return 0; end if;

  for g in
    select m->>'wa_id' as wa_id, jsonb_agg(m) as msgs
      from jsonb_array_elements(coalesce(p_msgs, '[]'::jsonb)) m
     where coalesce(m->>'wa_id', '') <> '' and coalesce(m->>'wa_message_id', '') <> ''
     group by 1
  loop
    v_phone := idx_private.normalize_phone(g.wa_id);
    continue when v_phone is null;
    v_conv := idx_private.wa_conversation_for(v_tenant, p_instance, g.wa_id, v_phone,
      (select a.name from public.wa_app_contacts a
        where a.instance_id = p_instance and a.phone = v_phone
          and not exists (select 1 from public.whatsapp_contacts wc
                           where wc.tenant_id = v_tenant and wc.wa_id = g.wa_id and coalesce(trim(wc.push_name), '') <> '')));

    insert into public.whatsapp_messages (tenant_id, conversation_id, wa_message_id, direction, sender_phone, content_type,
                                          body, media_mime, quoted_message_id, "timestamp", status, raw_payload, ai_analyzed)
    select v_tenant, v_conv, m->>'wa_message_id',
           case when (m->>'from_me')::boolean then 'outbound' else 'inbound' end,
           case when (m->>'from_me')::boolean then null else v_phone end,
           case when m->>'type' in ('text', 'image', 'audio', 'video', 'document', 'location', 'contact', 'sticker', 'reaction')
                then m->>'type' else 'unknown' end,
           m->>'body', m->>'mime', m->>'quoted_id', (m->>'ts')::timestamptz,
           case when m->>'status' in ('sent', 'delivered', 'read', 'failed', 'pending') then m->>'status' else 'delivered' end,
           jsonb_build_object('via', 'whatsapp_app', 'import', 'history'),
           true -- histórico não vai para a fila da IA (só a próxima mensagem do cliente vai)
      from jsonb_array_elements(g.msgs) m
    on conflict (tenant_id, wa_message_id) do nothing;
    get diagnostics v_ins = row_count;
    v_n := v_n + v_ins;

    if v_ins > 0 then
      update public.whatsapp_conversations c
         set last_message_at = greatest(c.last_message_at, (select max((m->>'ts')::timestamptz) from jsonb_array_elements(g.msgs) m))
       where c.id = v_conv;
    end if;
  end loop;
  return v_n;
end $$;

-- 4) Mensagem enviada pelo celular ------------------------------------------------
create or replace function public.wa_cloud_echo(p_instance uuid, p_msg jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare r jsonb; v_conv uuid; v_last_in timestamptz; v_ts timestamptz := coalesce((p_msg->>'ts')::timestamptz, now());
begin
  r := public.wa_gw_ingest(null, p_instance, p_msg || jsonb_build_object('from_me', true, 'via', 'whatsapp_app'));
  if (r->>'message_id') is null then return r; end if; -- repetida ou de outra conexão
  v_conv := (r->>'conversation_id')::uuid;

  -- Uma pessoa assumiu pelo celular: o robô espera 2 h nesta conversa.
  -- Resposta em menos de 15 s é saudação/ausência automática do próprio app e não conta.
  select max("timestamp") into v_last_in from public.whatsapp_messages where conversation_id = v_conv and direction = 'inbound';
  if v_last_in is null or v_ts - v_last_in >= interval '15 seconds' then
    update public.whatsapp_conversations
       set bot_paused_until = greatest(bot_paused_until, v_ts + interval '2 hours'), unread_count = 0
     where id = v_conv;
  end if;
  return r;
end $$;

-- edição ou exclusão feita no celular
create or replace function public.wa_cloud_amend(p_instance uuid, p_wa_message_id text, p_body text, p_revoked boolean)
returns void language sql security definer set search_path = public, pg_temp as $$
  update public.whatsapp_messages m
     set body = case when p_revoked then 'Mensagem apagada no celular' else coalesce(p_body, m.body) end,
         content_type = case when p_revoked then 'text' else m.content_type end,
         media_url = case when p_revoked then null else m.media_url end,
         raw_payload = coalesce(m.raw_payload, '{}'::jsonb) || jsonb_build_object(case when p_revoked then 'revoked' else 'edited' end, true)
    from public.whatsapp_instances i
   where i.id = p_instance and i.provider = 'cloud_api' and m.tenant_id = i.tenant_id
     and m.wa_message_id = p_wa_message_id and m.direction = 'outbound';
$$;

-- andamento da importação (ou recusa do cliente em compartilhar o histórico)
create or replace function public.wa_cloud_history_progress(p_instance uuid, p_progress int, p_declined boolean)
returns void language sql security definer set search_path = public, pg_temp as $$
  update public.whatsapp_instances
     set metadata = coalesce(metadata, '{}'::jsonb)
       || case when p_declined then jsonb_build_object('history_declined', true)
               else jsonb_build_object('history_declined', false, 'history_progress',
                      greatest(coalesce((metadata->>'history_progress')::int, 0), coalesce(p_progress, 0))) end
   where id = p_instance and provider = 'cloud_api';
$$;

-- 5) Permissões: só a chave de serviço ----------------------------------------------
revoke all on function public.wa_cloud_contacts(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.wa_cloud_history(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.wa_cloud_echo(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.wa_cloud_amend(uuid, text, text, boolean) from public, anon, authenticated;
revoke all on function public.wa_cloud_history_progress(uuid, int, boolean) from public, anon, authenticated;
grant execute on function public.wa_cloud_contacts(uuid, jsonb) to service_role;
grant execute on function public.wa_cloud_history(uuid, jsonb) to service_role;
grant execute on function public.wa_cloud_echo(uuid, jsonb) to service_role;
grant execute on function public.wa_cloud_amend(uuid, text, text, boolean) to service_role;
grant execute on function public.wa_cloud_history_progress(uuid, int, boolean) to service_role;

notify pgrst, 'reload schema';
