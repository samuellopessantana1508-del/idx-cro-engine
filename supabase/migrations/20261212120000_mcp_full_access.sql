-- MCP com acesso completo: o conector age como o próprio usuário do token,
-- pelas mesmas funções (RPC), tabelas e serviços que a tela do CRO usa.
-- As permissões continuam as do perfil do usuário na empresa (RLS + crm_can).

-- quem é o dono do token (o conector abre uma sessão em nome dele)
create or replace function public.mcp_whoami(p_token text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp
as $$
declare t public.mcp_tokens;
begin
  t := idx_private.mcp_auth(p_token);
  update public.mcp_tokens set last_used_at = now() where id = t.id;
  return jsonb_build_object('tenant_id', t.tenant_id, 'tenant', (select name from public.tenants where id = t.tenant_id),
    'user', (select email from auth.users where id = t.user_id), 'user_id', t.user_id, 'token_id', t.id, 'scope', t.scope,
    'access', public.crm_my_access(t.tenant_id));
end $$;
revoke all on function public.mcp_whoami(text) from public, anon, authenticated;
grant execute on function public.mcp_whoami(text) to service_role;

-- registro das chamadas feitas pelas ferramentas de acesso completo
create or replace function public.mcp_log_call(p_token_id uuid, p_tenant_id uuid, p_user_id uuid, p_tool text, p_ok boolean, p_error text, p_args jsonb)
returns void language sql security definer set search_path = public, pg_temp
as $$
  insert into public.mcp_calls (token_id, tenant_id, user_id, tool, ok, error, args)
  values (p_token_id, p_tenant_id, p_user_id, p_tool, p_ok, left(p_error, 1000), p_args);
  update public.mcp_tokens set calls = calls + 1, last_used_at = now() where id = p_token_id;
$$;
revoke all on function public.mcp_log_call(uuid, uuid, uuid, text, boolean, text, jsonb) from public, anon, authenticated;
grant execute on function public.mcp_log_call(uuid, uuid, uuid, text, boolean, text, jsonb) to service_role;

-- catálogo: funções que um usuário logado pode chamar e tabelas da empresa
create or replace function public.mcp_catalog(p_filter text default null)
returns jsonb language sql stable security definer set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'funcoes', (select coalesce(jsonb_agg(jsonb_build_object(
                   'nome', p.proname,
                   'argumentos', pg_get_function_identity_arguments(p.oid),
                   'retorno', pg_get_function_result(p.oid),
                   'descricao', obj_description(p.oid, 'pg_proc')) order by p.proname), '[]')
                  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public'
                   and has_function_privilege('authenticated', p.oid, 'execute')
                   and p.proname not like 'mcp\_%'
                   and p.prokind = 'f'
                   and (p_filter is null or p.proname ilike '%' || p_filter || '%')),
    'tabelas', (select coalesce(jsonb_agg(jsonb_build_object(
                   'nome', c.relname,
                   'da_empresa', exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped),
                   'pode', array_remove(array[
                      case when has_table_privilege('authenticated', c.oid, 'select') then 'ler' end,
                      case when has_table_privilege('authenticated', c.oid, 'insert') then 'inserir' end,
                      case when has_table_privilege('authenticated', c.oid, 'update') then 'alterar' end,
                      case when has_table_privilege('authenticated', c.oid, 'delete') then 'apagar' end], null)) order by c.relname), '[]')
                  from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relkind in ('r', 'v', 'p')
                   and has_table_privilege('authenticated', c.oid, 'select')
                   and c.relname not like 'mcp\_%'
                   and (p_filter is null or c.relname ilike '%' || p_filter || '%')));
$$;
revoke all on function public.mcp_catalog(text) from public, anon, authenticated;
grant execute on function public.mcp_catalog(text) to service_role;

-- colunas de uma tabela (para o Claude montar inserções e filtros certos)
create or replace function public.mcp_table_columns(p_table text)
returns jsonb language sql stable security definer set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('coluna', column_name, 'tipo', data_type, 'obrigatoria', is_nullable = 'NO' and column_default is null,
                                               'padrao', column_default) order by ordinal_position), '[]')
    from information_schema.columns where table_schema = 'public' and table_name = p_table;
$$;
revoke all on function public.mcp_table_columns(text) from public, anon, authenticated;
grant execute on function public.mcp_table_columns(text) to service_role;
