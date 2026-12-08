-- A leitura das conversas pela IA passa a valer também para a API oficial do WhatsApp (Cloud),
-- não só para a conexão por QR Code. Antes, conversas da API oficial só eram lidas de vez em quando
-- e a mensagem nova do cliente ficava sem análise (e o piloto automático não agia).
create or replace function public.wa_ai_claim(p_limit int default 3)
returns table (conversation_id uuid, tenant_id uuid)
language sql security definer set search_path = public as $$
  with pick as (
    select c.id
      from whatsapp_conversations c
     where c.last_message_at > now() - interval '2 days'
       and c.last_message_at < now() - interval '8 seconds'
       and (c.ai_check_at is null or c.ai_check_at < c.last_message_at or c.ai_check_at < now() - interval '15 minutes')
       and exists (select 1 from whatsapp_messages m
                    where m.conversation_id = c.id and m.direction = 'inbound' and m.ai_analyzed = false)
     order by c.last_message_at
     limit greatest(1, least(p_limit, 10))
     for update of c skip locked
  )
  update whatsapp_conversations c
     set ai_check_at = now()
    from pick
   where c.id = pick.id
  returning c.id, c.tenant_id;
$$;
revoke all on function public.wa_ai_claim(int) from public, anon, authenticated;
grant execute on function public.wa_ai_claim(int) to service_role;
