-- manifest: **Chave de API criada pelo escritório tem limite.** Pela sessão de quem não administra a instalação, `api_tokens` só aceita permissões de atendente (`mcp:*`, `contacts:*`, `leads:*`, `messages:read|write`) e validade de até 90 dias; depois de criada, só se renomeia e se revoga. O gatilho `trg_api_tokens_limite_do_escritorio` cobra no banco a mesma regra da rota. Administrador da instalação e service role ficam de fora; as chaves que já existem não mudam. Idempotente; apêndice igual no `baseline.sql`.
-- 9066: o escritório não cria chave de API com acesso amplo.
--
-- A lista e o prazo são os de `lib/api-tokens/limite-do-escritorio.ts`.

create or replace function public.fn_api_tokens_limite_do_escritorio()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_fora text;
begin
  -- Sem pessoa na sessão é o servidor (service_role): a chave efêmera da IA, a da
  -- integração e a da agência nascem por ele, cada uma com a sua regra.
  if auth.uid() is null or public.fn_is_platform_admin_full() then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    -- Pela sessão do escritório, a chave só se renomeia e se revoga.
    if new.scopes is distinct from old.scopes
       or new.expires_at is distinct from old.expires_at
       or new.token_hash is distinct from old.token_hash
       or new.organization_id is distinct from old.organization_id
       or new.created_by is distinct from old.created_by
       or new.ips_permitidos is distinct from old.ips_permitidos then
      raise exception 'Esta chave não pode ser alterada. Revogue e crie outra.'
        using errcode = '42501';
    end if;
    if old.revoked_at is not null and new.revoked_at is null then
      raise exception 'Chave revogada não volta. Crie outra.' using errcode = '42501';
    end if;
    return new;
  end if;

  if jsonb_typeof(new.scopes) is distinct from 'array' then
    raise exception 'A lista de permissões da chave é inválida.' using errcode = '42501';
  end if;
  select s into v_fora
    from jsonb_array_elements_text(new.scopes) s
   where s not in ('mcp:read', 'mcp:write', 'contacts:read', 'contacts:write',
                   'leads:read', 'leads:write', 'messages:read', 'messages:write')
   limit 1;
  if v_fora is not null then
    raise exception 'A permissão % só é concedida por quem administra a instalação.', v_fora
      using errcode = '42501';
  end if;
  -- Uma hora de folga: o relógio da rota e o do banco não são o mesmo.
  if new.expires_at is null or new.expires_at > now() + interval '90 days 1 hour' then
    raise exception 'A chave precisa de validade de no máximo 90 dias.' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function public.fn_api_tokens_limite_do_escritorio() from public, anon, authenticated;

drop trigger if exists trg_api_tokens_limite_do_escritorio on public.api_tokens;
create trigger trg_api_tokens_limite_do_escritorio
  before insert or update on public.api_tokens
  for each row execute function public.fn_api_tokens_limite_do_escritorio();
