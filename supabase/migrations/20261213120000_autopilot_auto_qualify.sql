-- Piloto automático qualifica sozinho no CRM
-- 1) A chance de compra que a IA dá também conta: 50% ou mais = Interesse, 75% ou mais = Intenção forte.
--    Antes só os "sinais" com confiança acima do mínimo valiam; um pedido com 80% de chance e sinal
--    marcado com 50% de confiança ficava fora do CRM.
-- 2) Conversas que a IA já tinha lido antes do piloto existir entram no CRM (crm_autopilot_backfill),
--    sem mandar mensagem automática para ninguém.
-- 3) Ao ligar ou salvar o piloto, as conversas dos últimos 30 dias são qualificadas na hora.
-- Nunca marca ganho ou perdido e nunca volta etapa (regras do crm_autopilot_apply continuam).

do $$
declare d text;
begin
  select pg_get_functiondef('public.crm_autopilot_apply(uuid,jsonb)'::regprocedure) into d;

  if position('chance de compra da IA' in d) = 0 then
    d := replace(d,
      $a$if v_level = 0 then return jsonb_build_object('skipped', 'sem interesse comercial'); end if;$a$,
      $a$-- chance de compra da IA: 50% ou mais = Interesse, 75% ou mais = Intenção forte
  if coalesce(p_analysis ->> 'contact_type', '') not in ('equipe_ou_fornecedor', 'pessoal') then
    if coalesce((p_analysis ->> 'purchase_probability')::numeric, 0) >= 0.75 and v_level < 2 then v_level := 2;
    elsif coalesce((p_analysis ->> 'purchase_probability')::numeric, 0) >= 0.5 and v_level < 1 then v_level := 1;
    end if;
  end if;
  if v_level = 0 then return jsonb_build_object('skipped', 'sem interesse comercial'); end if;$a$);
    if position('chance de compra da IA' in d) = 0 then raise exception 'trecho do nível não encontrado'; end if;
  end if;

  if position('_backfill' in d) = 0 then
    d := replace(d,
      $b$and conv.bot_mode = 'bot' and (conv.bot_paused_until is null or conv.bot_paused_until < now())$b$,
      $b$and conv.bot_mode = 'bot' and (conv.bot_paused_until is null or conv.bot_paused_until < now())
       -- qualificação de conversas antigas nunca dispara mensagem automática
       and coalesce(p_analysis ->> '_backfill', '') <> 'true'$b$);
    if position('_backfill' in d) = 0 then raise exception 'trecho da automação não encontrado'; end if;
  end if;

  execute d;
end $$;

-- coloca no CRM as conversas que a IA já leu (padrão: últimos 30 dias)
create or replace function public.crm_autopilot_backfill(p_tenant_id uuid, p_days integer default 30)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r record; v_analysis jsonb; v_res jsonb;
  v_done int := 0; v_created int := 0; v_moved int := 0; v_skipped int := 0;
begin
  -- usuário logado precisa poder configurar o CRM; o servidor (sem usuário) pode rodar direto
  if auth.uid() is not null and not idx_private.crm_can(p_tenant_id, 'configure') then
    raise exception 'Sem permissão para configurar o CRM';
  end if;
  if not exists (select 1 from crm_autopilot_settings where tenant_id = p_tenant_id and enabled) then
    return jsonb_build_object('skipped', 'piloto desligado');
  end if;

  for r in
    select i.conversation_id, i.summary, i.purchase_probability, i.extracted_data, i.evidence
      from conversation_insights i
      join whatsapp_conversations c on c.id = i.conversation_id
     where i.tenant_id = p_tenant_id
       and coalesce(i.updated_at, i.created_at) > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)))
       and coalesce(i.evidence ->> 'contact_type', '') not in ('equipe_ou_fornecedor', 'pessoal')
     order by coalesce(i.updated_at, i.created_at)
  loop
    -- sinais que alguém já rejeitou no CRM não valem
    v_analysis := jsonb_build_object(
      '_backfill', true,
      'summary', r.summary,
      'purchase_probability', r.purchase_probability,
      'contact_type', r.evidence ->> 'contact_type',
      'commercial', coalesce(r.evidence -> 'commercial', '{}'::jsonb),
      'contact_info', jsonb_build_object('name', coalesce(r.extracted_data -> 'name', '{}'::jsonb)),
      'sale_signals', coalesce((
        select jsonb_agg(s) from jsonb_array_elements(
          case when jsonb_typeof(r.evidence -> 'sale_signals') = 'array' then r.evidence -> 'sale_signals' else '[]'::jsonb end) s
         where not exists (select 1 from sale_signals ss
                            where ss.conversation_id = r.conversation_id and ss.signal_type = s ->> 'type' and ss.status = 'rejected')
      ), '[]'::jsonb));
    -- conversa com todos os sinais rejeitados e sem chance de compra: fica de fora
    if jsonb_array_length(v_analysis -> 'sale_signals') = 0
       and jsonb_array_length(case when jsonb_typeof(r.evidence -> 'sale_signals') = 'array' then r.evidence -> 'sale_signals' else '[]'::jsonb end) > 0 then
      v_analysis := jsonb_set(v_analysis, '{purchase_probability}', '0'::jsonb);
    end if;

    v_res := public.crm_autopilot_apply(r.conversation_id, v_analysis);
    v_done := v_done + 1;
    if v_res ? 'skipped' then v_skipped := v_skipped + 1;
    elsif v_res ? 'deal_created' then v_created := v_created + 1;
    elsif v_res ? 'deal_moved' then v_moved := v_moved + 1;
    end if;
  end loop;

  return jsonb_build_object('conversas', v_done, 'negociacoes_criadas', v_created, 'negociacoes_movidas', v_moved, 'ignoradas', v_skipped);
end $$;
revoke all on function public.crm_autopilot_backfill(uuid, integer) from public, anon;
grant execute on function public.crm_autopilot_backfill(uuid, integer) to authenticated, service_role;

-- ligar ou salvar o piloto já qualifica as conversas recentes
do $$
declare d text;
begin
  select pg_get_functiondef(p.oid) into d
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'crm_autopilot_save';
  if d is null then raise exception 'crm_autopilot_save não encontrada'; end if;
  if position('crm_autopilot_backfill' in d) = 0 then
    -- o retorno final da função devolve a linha salva; antes dele, qualifica as conversas
    d := regexp_replace(d, '(\n\s*return\s+[^;]*;\s*\nend;?\s*\$[a-z_]*\$)', E'\n  if p_enabled then perform public.crm_autopilot_backfill(p_tenant_id, 30); end if;\\1');
    if position('crm_autopilot_backfill' in d) = 0 then raise exception 'retorno do crm_autopilot_save não encontrado'; end if;
    execute d;
  end if;
end $$;
