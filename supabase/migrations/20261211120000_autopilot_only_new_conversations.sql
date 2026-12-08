-- Piloto automático: a resposta automática (automação) só começa em conversa NOVA
-- (primeira mensagem há menos de 3 dias). Em conversas antigas a equipe pode já estar
-- negociando pelo celular, e essas respostas não chegam ao CRO pela API oficial;
-- uma mensagem automática ali repetiria perguntas que o cliente já respondeu.
-- Criar e mover a negociação continua valendo para todas as conversas.
do $$
declare d text;
begin
  select pg_get_functiondef('public.crm_autopilot_apply(uuid,jsonb)'::regprocedure) into d;
  if position('primeira mensagem há menos de 3 dias' in d) = 0 then
    d := replace(d,
      'and conv.bot_mode = ''bot'' and (conv.bot_paused_until is null or conv.bot_paused_until < now())',
      'and conv.bot_mode = ''bot'' and (conv.bot_paused_until is null or conv.bot_paused_until < now())
       -- primeira mensagem há menos de 3 dias: conversa nova
       and coalesce((select min(m.timestamp) from whatsapp_messages m where m.conversation_id = conv.id), now()) > now() - interval ''3 days''');
    if position('primeira mensagem há menos de 3 dias' in d) = 0 then raise exception 'trecho do piloto não encontrado'; end if;
    execute d;
  end if;
end $$;
