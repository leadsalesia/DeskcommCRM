-- manifest: PC-079 leitura curta da agenda do Google por organizacao (hoje + N dias uteis, chave desligada por padrao) e reconstrucao diaria da janela
-- O fim da janela da leitura curta (PC-079): a meia-noite local que fecha o
-- N-esimo dia util (seg a sex) depois de hoje, no fuso da organizacao. NULL quando
-- `organizations.settings.agenda_google_janela_dias_uteis` esta ausente ou fora de
-- 1..30 -- e NULL e o comportamento de sempre (90 dias). A mesma conta existe em
-- lib/agenda/google/janela-dias-uteis.ts; as duas tem de dar o mesmo instante.
create or replace function public.fn_agenda_google_fim_da_janela(p_org uuid,p_agora timestamptz default now())
returns timestamptz language plpgsql stable security definer set search_path=public as $$
declare n int; tz text; d date; contados int:=0;
begin
 select case when jsonb_typeof(o.settings->'agenda_google_janela_dias_uteis')='number'
              and (o.settings->>'agenda_google_janela_dias_uteis')::numeric between 1 and 30
              and (o.settings->>'agenda_google_janela_dias_uteis')::numeric=trunc((o.settings->>'agenda_google_janela_dias_uteis')::numeric)
             then (o.settings->>'agenda_google_janela_dias_uteis')::int end,
        o.timezone
   into n,tz from public.organizations o where o.id=p_org;
 if n is null then return null;end if;
 if tz is null or not exists(select 1 from pg_timezone_names where name=tz) then tz:='America/Sao_Paulo';end if;
 d:=(p_agora at time zone tz)::date;
 while contados<n loop
  d:=d+1;
  if extract(isodow from d)<6 then contados:=contados+1;end if;
 end loop;
 return ((d+1)::timestamp at time zone tz);
end;$$;
revoke execute on function public.fn_agenda_google_fim_da_janela(uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.fn_agenda_google_fim_da_janela(uuid,timestamptz) to service_role;

create or replace function public.fn_google_calendar(p_org uuid,p_id uuid,p_action text,p_args jsonb default '{}')
returns jsonb language plpgsql security definer set search_path=public as $$
declare c public.calendar_connection_calendars; cur jsonb; it jsonb; gen uuid; rebuild_full boolean; token text; fim_curto timestamptz;
begin
 select * into c from public.calendar_connection_calendars where organization_id=p_org and id=p_id for update;
 if not found then raise exception 'google_calendar_not_found' using errcode='P0002';end if;
 if not exists(select 1 from public.calendar_connections x join public.user_organizations m on m.organization_id=x.organization_id and m.user_id=x.user_id
  where x.organization_id=p_org and x.id=c.connection_id and m.revoked_at is null and x.status='healthy') then raise exception 'google_connection_unavailable' using errcode='42501';end if;
 if p_action='claim' then
  if c.sync_claim_until>clock_timestamp() or not c.available then return null;end if;
  cur:=c.sync_cursor;
  if cur is null then
   -- PC-079: com a leitura curta ligada, a janela termina no fim do N-esimo dia
   -- util e a leitura e refeita sempre que esse fim muda (uma vez por dia).
   fim_curto:=public.fn_agenda_google_fim_da_janela(p_org,now());
   rebuild_full:=c.sync_token is null or c.sync_coverage is null or (c.sync_coverage->>'completed_at')::timestamptz<now()-interval '24 hours'
    or (fim_curto is not null and (c.sync_coverage->>'window_end')::timestamptz is distinct from fim_curto)
    -- chave desligada depois de ligada: volta aos 90 dias na hora, sem esperar 24 h
    or (fim_curto is null and (c.sync_coverage->>'window_end')::timestamptz<now()+interval '85 days');
   cur:=jsonb_build_object('generation',gen_random_uuid(),'mode',case when rebuild_full then 'full' else 'incremental' end,
    'base_sync_token',case when rebuild_full then null else c.sync_token end,'page_token',null,
    'window_start',case when rebuild_full then now()-interval '1 day' else (c.sync_coverage->>'window_start')::timestamptz end,
    'window_end',case when rebuild_full then coalesce(fim_curto,now()+interval '90 days') else (c.sync_coverage->>'window_end')::timestamptz end);
  end if;
  update public.calendar_connection_calendars set sync_claim_token=gen_random_uuid(),sync_claim_epoch=sync_claim_epoch+1,
   sync_claim_until=clock_timestamp()+interval '90 seconds',sync_cursor=cur where organization_id=p_org and id=p_id returning * into c;
 else
  perform public.fn_google_calendar_fence(p_org,p_id,p_args->'claim',p_args->'cursor');
  if p_action='renew' then
   update public.calendar_connection_calendars set sync_claim_until=clock_timestamp()+interval '90 seconds' where organization_id=p_org and id=p_id returning * into c;
  elsif p_action='release' then
   update public.calendar_connection_calendars set sync_claim_token=null,sync_claim_until=null where organization_id=p_org and id=p_id;return 'true';
  elsif p_action='error' then
   update public.calendar_connection_calendars set sync_error=left(p_args->>'message',200),sync_next_attempt_at=now()+interval '15 minutes' where organization_id=p_org and id=p_id;return 'true';
  elsif p_action='reset' then
   update public.calendar_connection_calendars set sync_token=null,sync_cursor=null,sync_error='A ocupação está desatualizada. Reconstruindo a leitura.',sync_next_attempt_at=now()
    where organization_id=p_org and id=p_id;return 'true';
  elsif p_action='item' then
   it:=p_args->'item';gen:=(c.sync_cursor->>'generation')::uuid;
   -- O vínculo é resolvido antes do cache/anti-eco, também quando só chega id.
   if exists(select 1 from public.calendar_appointments where organization_id=p_org and google_connection_id=c.connection_id and google_calendar_id=c.external_calendar_id and google_event_id=it->>'external_event_id') then
    delete from public.calendar_external_events where organization_id=p_org and connection_id=c.connection_id and external_calendar_id=c.external_calendar_id and external_event_id=it->>'external_event_id';
    return 'true';
   end if;
   insert into public.calendar_external_events(organization_id,connection_id,external_calendar_id,external_event_id,title,starts_at,ends_at,status,transparency,is_all_day,seen_generation,recurring_event_id,original_start_time)
    values(p_org,c.connection_id,c.external_calendar_id,it->>'external_event_id',null,(it->>'starts_at')::timestamptz,(it->>'ends_at')::timestamptz,
     it->>'status',coalesce(it->>'transparency','opaque'),coalesce((it->>'is_all_day')::boolean,false),gen,it->>'recurring_event_id',it->'original_start_time')
    on conflict(organization_id,connection_id,external_calendar_id,external_event_id) do update set title=null,starts_at=excluded.starts_at,ends_at=excluded.ends_at,
     status=excluded.status,transparency=excluded.transparency,is_all_day=excluded.is_all_day,seen_generation=excluded.seen_generation,
     recurring_event_id=coalesce(excluded.recurring_event_id,calendar_external_events.recurring_event_id),original_start_time=coalesce(excluded.original_start_time,calendar_external_events.original_start_time);
   return 'true';
  elsif p_action='page' then
   token:=p_args->>'next_page_token';
   if token is not null and token=c.sync_cursor->>'page_token' then raise exception 'google_cursor_no_progress' using errcode='22023';end if;
   if token is null then
    if coalesce(p_args->>'next_sync_token','')='' then raise exception 'google_checkpoint_missing' using errcode='22023';end if;
    if c.sync_cursor->>'mode'='full' then
     delete from public.calendar_external_events where organization_id=p_org and connection_id=c.connection_id and external_calendar_id=c.external_calendar_id
      and starts_at<(c.sync_cursor->>'window_end')::timestamptz and ends_at>(c.sync_cursor->>'window_start')::timestamptz
      and seen_generation is distinct from (c.sync_cursor->>'generation')::uuid and status<>'cancelled';
    end if;
    update public.calendar_connection_calendars set sync_token=p_args->>'next_sync_token',sync_cursor=null,last_sync_at=now(),sync_error=null,
     sync_coverage=case when c.sync_cursor->>'mode'='full' then c.sync_cursor-'page_token'-'base_sync_token'-'mode'||jsonb_build_object('completed_at',now()) else c.sync_coverage end,
     sync_next_attempt_at=now()+interval '15 minutes' where organization_id=p_org and id=p_id returning * into c;
   else
    update public.calendar_connection_calendars set sync_cursor=jsonb_set(sync_cursor,'{page_token}',to_jsonb(token)),sync_next_attempt_at=now() where organization_id=p_org and id=p_id returning * into c;
   end if;
  else raise exception 'google_action_invalid' using errcode='22023';end if;
 end if;
 return to_jsonb(c)||jsonb_build_object('claim',jsonb_build_object('token',c.sync_claim_token,'epoch',c.sync_claim_epoch::text,'lease_until',c.sync_claim_until));
end;$$;
revoke all on function public.fn_google_calendar(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.fn_google_calendar(uuid,uuid,text,jsonb) to service_role;
notify pgrst,'reload schema';
