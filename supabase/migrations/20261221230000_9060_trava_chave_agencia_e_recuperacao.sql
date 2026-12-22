-- manifest: 9060 trava de segurança — chave da agência não nasce de sessão de usuário; código de recuperação só pelo servidor
-- Fecha os achados C1 (chave da agência forjável por admin de escritório) e A2 (código
-- de recuperação plantável só com a senha) da auditoria de 21/12/2026.

-- ---- C1: a guarda recusa escopo agencia:* quando há usuário logado (auth.uid() não nulo).
-- Chave legítima da agência nasce só pela service role (criarChaveDaAgencia), onde auth.uid() é nulo.
-- Token comum (dsk_), criado por admin logado, não tem escopo agencia:* e segue igual.
create or replace function public.fn_api_tokens_guarda_da_agencia()
 returns trigger language plpgsql security definer set search_path to 'public'
as $function$
declare
  v_novo_agencia text[];
  v_velho_agencia text[];
  v_escopo text;
begin
  select coalesce(array_agg(s), '{}') into v_novo_agencia
    from jsonb_array_elements_text(
      case when jsonb_typeof(new.scopes) = 'array' then new.scopes else '[]'::jsonb end
    ) s
   where s like 'agencia:%';

  -- Trava C1: criar chave de escopo agencia:* só pela service role. Pela sessão
  -- (tela/REST) de qualquer usuário, inclusive admin de escritório, é recusado.
  -- Escopo só no INSERT: o revogar/carimbar da chave viva (UPDATE) segue valendo,
  -- e a imutabilidade dela já é guardada no ramo UPDATE abaixo.
  if tg_op = 'INSERT' and cardinality(v_novo_agencia) > 0 and auth.uid() is not null then
    raise exception 'chave da agência só pode ser criada pelo servidor da instalação'
      using errcode = '42501';
  end if;

  if tg_op = 'UPDATE' then
    select coalesce(array_agg(s), '{}') into v_velho_agencia
      from jsonb_array_elements_text(
        case when jsonb_typeof(old.scopes) = 'array' then old.scopes else '[]'::jsonb end
      ) s
     where s like 'agencia:%';
    if cardinality(v_velho_agencia) = 0 and cardinality(v_novo_agencia) = 0 then
      return new;
    end if;
    if new.scopes is distinct from old.scopes
       or new.name is distinct from old.name
       or new.ips_permitidos is distinct from old.ips_permitidos
       or new.organization_id is distinct from old.organization_id
       or new.token_hash is distinct from old.token_hash
       or new.created_by is distinct from old.created_by
       or new.expires_at is distinct from old.expires_at then
      raise exception 'chave da agência não pode ser alterada; revogue e crie outra'
        using errcode = '23514';
    end if;
    if old.revoked_at is not null and new.revoked_at is null then
      raise exception 'chave da agência revogada não volta'
        using errcode = '23514';
    end if;
    return new;
  end if;

  if cardinality(v_novo_agencia) = 0 then
    return new;
  end if;

  if cardinality(v_novo_agencia) <> 1 or jsonb_array_length(new.scopes) <> 1 then
    raise exception 'chave da agência leva exatamente um escopo agencia:* e nenhum outro'
      using errcode = '23514';
  end if;

  v_escopo := v_novo_agencia[1];
  if v_escopo not in ('agencia:leitura', 'agencia:admin', 'agencia:ficha') then
    raise exception 'escopo de agência desconhecido: %', v_escopo using errcode = '23514';
  end if;
  if (v_escopo = 'agencia:leitura' and new.name <> 'gestor-leitura')
     or (v_escopo = 'agencia:admin' and new.name <> 'operador-admin')
     or (v_escopo = 'agencia:ficha' and new.name <> 'gestor-ficha') then
    raise exception 'chave da agência tem nome fixo (gestor-leitura / operador-admin / gestor-ficha)'
      using errcode = '23514';
  end if;
  if new.ips_permitidos is null or cardinality(new.ips_permitidos) = 0 then
    raise exception 'chave da agência precisa de lista de IPs permitidos'
      using errcode = '23514';
  end if;
  if not exists (
    select 1 from public.platform_admins pa
     where pa.user_id = new.created_by and pa.revoked_at is null and pa.scope = 'full'
  ) then
    raise exception 'só o dono da instalação (platform admin full) cria chave da agência'
      using errcode = '42501';
  end if;
  return new;
end;
$function$;

-- ---- A2: código de recuperação só pelo servidor (service role). authenticated
-- segue lendo o próprio código pela policy recovery_codes_self existente, mas
-- perde a escrita direta: sem isto, alguém com apenas a senha plantava um código
-- de recuperação e derrubava o 2FA. A app grava pelo service_role (admin client).
revoke insert, update, delete, truncate on public.user_recovery_codes from authenticated;
