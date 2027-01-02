-- Apply only after the isolated WhatsApp base migration; no financial tables changed.
begin;
create table if not exists public.mic_loc_whatsapp_emissao_fila (
 contrato text not null, competencia text not null, fatura text not null,
 owner_email text not null, estado text not null default 'aguardando'
 check(estado in ('aguardando','registrada','cancelada','conferir')),
 criado timestamptz not null default now(), erro text,
 primary key(contrato,competencia,fatura)
);
alter table public.mic_loc_whatsapp_emissao_fila add column if not exists erro text;
create table if not exists public.mic_loc_whatsapp_emissao_observada (
 contrato text not null, competencia text not null, fatura text not null,
 primary key(contrato,competencia,fatura)
);
create table if not exists public.mic_loc_whatsapp_emissao_controle (
 id boolean primary key check(id), iniciado timestamptz not null default now()
);
alter table public.mic_loc_whatsapp_emissao_fila enable row level security;
alter table public.mic_loc_whatsapp_emissao_observada enable row level security;
alter table public.mic_loc_whatsapp_emissao_controle enable row level security;
revoke all on public.mic_loc_whatsapp_emissao_fila,public.mic_loc_whatsapp_emissao_observada,public.mic_loc_whatsapp_emissao_controle from public,anon,authenticated;
grant select,insert,update on public.mic_loc_whatsapp_emissao_fila to service_role;
create or replace function public.mic_loc_whatsapp_enfileirar_emissao(p_contrato text,p_email text,p_mes text,p_fatura text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare s jsonb;
begin
 select coalesce(nullif(status_cobranca::text,'')::jsonb,'{}') into s from public.locacoes
 where id::text=p_contrato and user_email=p_email and ativo='SIM';
 if not found or p_mes !~ '^\d{4}-(0[1-9]|1[0-2])$' or p_fatura !~ '^pay_[A-Za-z0-9_-]{4,120}$'
 or s->>p_mes is distinct from 'aguardando_asaas' or s->>(p_mes||'_fatura_id') is distinct from p_fatura
 or s ? (p_mes||'_revisao') or s ? (p_mes||'_emissao') then raise exception 'Emissao nao confirmada'; end if;
 insert into public.mic_loc_whatsapp_emissao_observada values(p_contrato,p_mes,p_fatura) on conflict do nothing;
 insert into public.mic_loc_whatsapp_emissao_fila(contrato,competencia,fatura,owner_email)
 values(p_contrato,p_mes,p_fatura,p_email) on conflict do nothing;
 return jsonb_build_object('ok',true);
end $$;
-- The first run baselines already existing invoices instead of sending old bills.
-- The browser success event handles the immediate issue; subsequent scans recover missed events.
create or replace function public.mic_loc_whatsapp_observar_emissoes()
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare primeira boolean; n int;
begin
 perform pg_advisory_xact_lock(8134012701);
 primeira:=not exists(select 1 from public.mic_loc_whatsapp_emissao_controle where id);
 insert into public.mic_loc_whatsapp_emissao_controle(id) values(true) on conflict do nothing;
 with ativos as (
 select c.id::text as contrato,c.user_email as owner_email,e.key as competencia,
 s.dados->>(e.key||'_fatura_id') as fatura
 from public.locacoes c cross join lateral (select coalesce(nullif(c.status_cobranca::text,'')::jsonb,'{}') dados)s
 cross join lateral jsonb_each_text(s.dados)e
 where c.ativo='SIM' and e.key ~ '^\d{4}-(0[1-9]|1[0-2])$' and e.value='aguardando_asaas'
 and s.dados->>(e.key||'_fatura_id') ~ '^pay_[A-Za-z0-9_-]{4,120}$'
 and not(s.dados ? (e.key||'_emissao')) and not(s.dados ? (e.key||'_revisao'))
 ), novas as (
 insert into public.mic_loc_whatsapp_emissao_observada select contrato,competencia,fatura from ativos
 on conflict do nothing returning *
 )
 insert into public.mic_loc_whatsapp_emissao_fila(contrato,competencia,fatura,owner_email)
 select n.contrato,n.competencia,n.fatura,a.owner_email from novas n join ativos a using(contrato,competencia,fatura)
 where not primeira on conflict do nothing;
 get diagnostics n=row_count;
 return jsonb_build_object('baseline',primeira,'enfileiradas',n);
end $$;
-- A sent or possibly-sent invoice is only a cancellation candidate when no longer active.
-- Read-only Asaas verification is still mandatory in the worker.
create or replace function public.mic_loc_whatsapp_cancelamentos_pendentes()
returns jsonb language sql security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) from (
 select distinct on (l.contrato,l.competencia,l.fatura) l.contrato,l.competencia,l.fatura,l.owner_email,l.nome,l.telefone
 from public.mic_loc_whatsapp_log l join public.locacoes c on c.id::text=l.contrato and c.user_email=l.owner_email
 where l.tipo in ('cobranca','vencimento') and l.status='pendente'
 and (l.central_id is not null or l.criado<now()-interval '2 minutes')
 and coalesce(nullif(c.status_cobranca::text,'')::jsonb,'{}')->>(l.competencia||'_fatura_id') is distinct from l.fatura
 and not exists(select 1 from public.mic_loc_whatsapp_log x where x.contrato=l.contrato and x.competencia=l.competencia and x.fatura=l.fatura and x.tipo='cancelamento')
 order by l.contrato,l.competencia,l.fatura,l.criado desc limit 20
 )q
$$;
revoke all on function public.mic_loc_whatsapp_enfileirar_emissao(text,text,text,text),public.mic_loc_whatsapp_observar_emissoes(),public.mic_loc_whatsapp_cancelamentos_pendentes() from public,anon,authenticated;
grant execute on function public.mic_loc_whatsapp_enfileirar_emissao(text,text,text,text),public.mic_loc_whatsapp_observar_emissoes(),public.mic_loc_whatsapp_cancelamentos_pendentes() to service_role;
notify pgrst,'reload schema';
commit;
