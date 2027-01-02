-- Isolated archive of the original WhatsApp image. Run only after the two WhatsApp migrations.
-- No financial table is modified. The archived image is immutable for the same invoice.
begin;
create table if not exists public.mic_loc_whatsapp_cards (
  contrato text not null, competencia text not null, fatura text not null, owner_email text not null,
  link_asaas text not null, valor_total numeric(14,2) not null, data_vencimento text not null,
  recibo_base64 text not null check(length(recibo_base64)<=2800000),
  criado timestamptz not null default now(), primary key(contrato,competencia,fatura)
);
alter table public.mic_loc_whatsapp_cards enable row level security;
revoke all on public.mic_loc_whatsapp_cards from public,anon,authenticated;
grant select on public.mic_loc_whatsapp_cards to service_role;
create or replace function public.mic_loc_whatsapp_arquivar_card(p_contrato text,p_email text,p_mes text,p_fatura text,p_card text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare s jsonb; r jsonb;
begin
 select coalesce(nullif(status_cobranca::text,'')::jsonb,'{}') into s from public.locacoes
 where id::text=p_contrato and user_email=p_email and ativo='SIM';
 r:=s->(p_mes||'_recibo');
 if not found or p_mes !~ '^\d{4}-(0[1-9]|1[0-2])$' or p_fatura !~ '^pay_[A-Za-z0-9_-]{4,120}$'
 or s->>p_mes is distinct from 'aguardando_asaas' or s->>(p_mes||'_fatura_id') is distinct from p_fatura
 or r->>'id' is distinct from p_fatura or r->>'link' is distinct from s->>(p_mes||'_url')
 or coalesce(r->>'link','') !~ '^https://www\.asaas\.com/i/[A-Za-z0-9_-]+/?$'
 or coalesce(r->>'vencimento','') !~ '^\d{4}-\d{2}-\d{2}$'
 or coalesce((r->>'valor')::numeric,0)<=0 or p_card is null or length(p_card)>2800000
 or p_card !~ '^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$'
 then raise exception 'Card ou fatura invalida'; end if;
 insert into public.mic_loc_whatsapp_cards(contrato,competencia,fatura,owner_email,link_asaas,valor_total,data_vencimento,recibo_base64)
 values(p_contrato,p_mes,p_fatura,p_email,r->>'link',(r->>'valor')::numeric,r->>'vencimento',p_card)
 on conflict(contrato,competencia,fatura) do nothing;
 -- Recover only a missing-card failure, never a potentially sent message.
 update public.mic_loc_whatsapp_emissao_fila set estado='aguardando',erro=null
 where contrato=p_contrato and competencia=p_mes and fatura=p_fatura and owner_email=p_email
 and estado='conferir' and erro='Recibo original nao localizado de forma unica.'
 and not exists(select 1 from public.mic_loc_whatsapp_log l where l.contrato=p_contrato and l.competencia=p_mes and l.fatura=p_fatura and l.tipo='cobranca');
 return jsonb_build_object('ok',true);
end $$;
revoke all on function public.mic_loc_whatsapp_arquivar_card(text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.mic_loc_whatsapp_arquivar_card(text,text,text,text,text) to service_role;
notify pgrst,'reload schema';
commit;
