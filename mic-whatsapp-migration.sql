begin;
create table if not exists public.mic_loc_whatsapp_config (
 contrato text not null, papel text not null check(papel in ('inquilino','proprietario')),
 owner_email text not null, nome text not null, telefone text not null,
 consentido boolean not null default false, evidencia text not null default '',
 config jsonb not null, atualizado timestamptz not null default now(),
 primary key(contrato,papel), check(not consentido or length(evidencia) between 1 and 300)
);
create table if not exists public.mic_loc_whatsapp_log (
 chave text primary key, contrato text not null, fatura text not null, competencia text not null, tipo text not null,
 evento text not null, papel text not null, owner_email text not null, nome text not null,
 telefone text not null, origem text not null check(origem in ('manual','automatico')),
 template text not null, fingerprint text not null, status text not null check(status in ('pendente','falha')),
 central_id text unique, erro text, custo_estimado numeric(12,4) check(custo_estimado>=0),
 criado timestamptz not null default now()
);
create index if not exists mic_loc_whatsapp_log_contrato on public.mic_loc_whatsapp_log(contrato,owner_email,criado desc);
create table if not exists public.mic_loc_whatsapp_observacao (
 contrato text not null, competencia text not null, fatura text not null, owner_email text not null,
 observado_pendente boolean not null default false, confirmado date, config_em timestamptz not null,
 primary key(contrato,competencia,fatura,owner_email)
);
alter table public.mic_loc_whatsapp_config enable row level security;
alter table public.mic_loc_whatsapp_log enable row level security;
alter table public.mic_loc_whatsapp_observacao enable row level security;
revoke all on public.mic_loc_whatsapp_config,public.mic_loc_whatsapp_log,public.mic_loc_whatsapp_observacao from public,anon,authenticated;
grant select,insert,update on public.mic_loc_whatsapp_config,public.mic_loc_whatsapp_log,public.mic_loc_whatsapp_observacao to service_role;
create or replace function public.mic_loc_whatsapp_configurar(p_registro jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
 if not exists(select 1 from public.locacoes where id::text=p_registro->>'contrato' and user_email=p_registro->>'owner_email') then
  raise exception 'Contrato nao autorizado';
 end if;
 insert into public.mic_loc_whatsapp_config select * from jsonb_populate_record(null::public.mic_loc_whatsapp_config,p_registro)
 on conflict(contrato,papel) do update set owner_email=excluded.owner_email,nome=excluded.nome,telefone=excluded.telefone,consentido=excluded.consentido,evidencia=excluded.evidencia,config=excluded.config,atualizado=now();
 return jsonb_build_object('ok',true);
end $$;
create or replace function public.mic_loc_whatsapp_reservar(p_registro jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare n int; s jsonb; r jsonb; m text;
begin
 if not exists(select 1 from public.locacoes where id::text=p_registro->>'contrato' and user_email=p_registro->>'owner_email') then raise exception 'Contrato nao autorizado'; end if;
 m=p_registro->>'competencia';
 select coalesce(nullif(status_cobranca::text,'')::jsonb,'{}'),coalesce(nullif(status_repasse::text,'')::jsonb,'{}') into s,r from public.locacoes where id::text=p_registro->>'contrato' and user_email=p_registro->>'owner_email' and ativo='SIM';
 if p_registro->>'tipo'='cancelamento' then
   if not found or s->>(m||'_fatura_id') is not distinct from p_registro->>'fatura' or not exists(
     select 1 from public.mic_loc_whatsapp_log l where l.contrato=p_registro->>'contrato'
       and l.competencia=m and l.fatura=p_registro->>'fatura' and l.owner_email=p_registro->>'owner_email'
       and l.telefone=p_registro->>'telefone' and l.tipo in ('cobranca','vencimento') and l.status='pendente'
       and (l.central_id is not null or l.criado<now()-interval '2 minutes')
   ) then raise exception 'Cancelamento sem aviso anterior ou fatura ativa'; end if;
 else
 if not found or s->>(m||'_fatura_id') is distinct from p_registro->>'fatura' or s ? (m||'_revisao') or s ? (m||'_emissao') or (s->>(m||'_dinheiro_id'))=p_registro->>'fatura' then raise exception 'Situacao financeira alterada'; end if;
 if p_registro->>'tipo' in ('confirmacao','repasse') then
   if s->>m is distinct from 'recebida' then raise exception 'Baixa nao confirmada'; end if;
   if p_registro->>'tipo'='repasse' and (r->>m is distinct from 'recebida' or r->>(m||'_prop') is distinct from 'pago' or nullif(r->>(m||'_prop_asaas_id'),'') is null) then raise exception 'Repasse nao confirmado'; end if;
 elsif s->>m is distinct from 'aguardando_asaas' then raise exception 'Cobranca nao pendente';
 end if;
 end if;
 perform 1 from public.mic_loc_whatsapp_config c where c.contrato=p_registro->>'contrato' and c.papel=p_registro->>'papel' and c.owner_email=p_registro->>'owner_email' and c.telefone=p_registro->>'telefone' and c.nome=p_registro->>'nome' and c.consentido and c.evidencia<>'' for share;
 if not found then raise exception 'Consentimento necessario'; end if;
 insert into public.mic_loc_whatsapp_log
 select (jsonb_populate_record(null::public.mic_loc_whatsapp_log,p_registro||jsonb_build_object('criado',now()))).*
 on conflict(chave) do nothing;
 get diagnostics n=row_count;
 return jsonb_build_object('reserved',n=1);
end $$;
create or replace function public.mic_loc_whatsapp_historico(p_contrato text,p_email text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
 if not exists(select 1 from public.locacoes where id::text=p_contrato and user_email=p_email) then raise exception 'Contrato nao autorizado'; end if;
 -- Isolated central table is read only; no access to tokens or any other project rows.
 select coalesce(jsonb_agg(to_jsonb(t) order by t.criado desc),'[]'::jsonb) into result
 from (select l.competencia,l.tipo,l.nome,l.telefone,l.origem,l.criado,l.custo_estimado,l.erro,
 case r.delivery when 'sent' then 'enviada' when 'delivered' then 'entregue' when 'read' then 'lida' when 'failed' then 'falha' else l.status end as status
 from public.mic_loc_whatsapp_log l left join mic_mensagens.mic_send_reservations r on l.central_id=r.message_id
 where l.contrato=p_contrato and l.owner_email=p_email order by l.criado desc limit 200)t;
 return result;
end $$;
create or replace function public.mic_loc_whatsapp_observar(p_contrato text,p_email text,p_dia date)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare s jsonb; cfg public.mic_loc_whatsapp_config; m text; f text; resultado jsonb;
begin
 select * into cfg from public.mic_loc_whatsapp_config where contrato=p_contrato and papel='inquilino' and owner_email=p_email and consentido;
 if not found or not coalesce((cfg.config->>'confirmacao')::boolean,false) then return '{}'::jsonb; end if;
 select coalesce(nullif(status_cobranca::text,'')::jsonb,'{}') into s from public.locacoes where id::text=p_contrato and user_email=p_email and ativo='SIM';
 if not found then return '{}'::jsonb; end if;
 for m in select jsonb_object_keys(s) loop
  if m !~ '^\d{4}-(0[1-9]|1[0-2])$' then continue; end if;
  f=s->>(m||'_fatura_id'); if f is null then continue; end if;
  if s->>m='aguardando_asaas' then
   insert into public.mic_loc_whatsapp_observacao values(p_contrato,m,f,p_email,true,null,cfg.atualizado)
   on conflict(contrato,competencia,fatura,owner_email) do update set observado_pendente=true,confirmado=null,config_em=excluded.config_em
   where mic_loc_whatsapp_observacao.config_em<>excluded.config_em;
  elsif s->>m='recebida' then
   update public.mic_loc_whatsapp_observacao set confirmado=p_dia
   where contrato=p_contrato and competencia=m and fatura=f and owner_email=p_email and observado_pendente and confirmado is null and config_em=cfg.atualizado;
  end if;
 end loop;
 select coalesce(jsonb_object_agg(competencia,confirmado),'{}') into resultado from public.mic_loc_whatsapp_observacao o
 where contrato=p_contrato and owner_email=p_email and confirmado=p_dia and config_em=cfg.atualizado and fatura=s->>(competencia||'_fatura_id');
 return resultado;
end $$;
revoke all on function public.mic_loc_whatsapp_configurar(jsonb),public.mic_loc_whatsapp_reservar(jsonb),public.mic_loc_whatsapp_historico(text,text),public.mic_loc_whatsapp_observar(text,text,date) from public,anon,authenticated;
grant execute on function public.mic_loc_whatsapp_configurar(jsonb),public.mic_loc_whatsapp_reservar(jsonb),public.mic_loc_whatsapp_historico(text,text),public.mic_loc_whatsapp_observar(text,text,date) to service_role;
notify pgrst,'reload schema';
commit;
