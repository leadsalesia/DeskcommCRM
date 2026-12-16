-- manifest: contato de grupo de WhatsApp nunca entra em follow-up (guarda no banco), para o card de grupo no funil (chave grupos_no_funil) não acordar régua nenhuma

create or replace function public.fn_followup_nunca_inscreve_grupo()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if exists (
    select 1 from public.contacts c
     where c.id = new.contact_id
       and c.organization_id = new.organization_id
       and c.kind = 'whatsapp_group'
  ) then
    return null;
  end if;
  return new;
end;
$$;
revoke execute on function public.fn_followup_nunca_inscreve_grupo() from public, anon;

drop trigger if exists trg_followup_nunca_inscreve_grupo on public.followup_enrollments;
create trigger trg_followup_nunca_inscreve_grupo
  before insert on public.followup_enrollments
  for each row execute function public.fn_followup_nunca_inscreve_grupo();
