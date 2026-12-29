// MIC taxas_v2 — política congelada por emissão e rateio em centavos.
function micPoliticaTaxa(c,mes,novo=false) {
    const st=JSON.parse(c.status_cobranca||'{}'), p=st[mes+'_taxas_v2'];
    if(p!=null){
        if(p.versao!==2||!Number.isSafeInteger(p.processamento)||p.processamento<299||p.processamento>99999999||typeof p.assinatura!=='boolean')throw Error('Política financeira da fatura inválida.');
        return p;
    }
    if(!novo||c.taxas_v2_ativa!==true||st[mes+'_emissao']||st[mes+'_revisao']||st[mes+'_url']||st[mes+'_fatura_id']||st[mes]==='aguardando_asaas'||st[mes]==='recebida'||st[mes]==='transportada')return null;
    const processamento=Math.round(Number(c.taxa_processamento_comunicacao)*100);
    if(!Number.isSafeInteger(processamento)||processamento<299||processamento>99999999)throw Error('Taxa de processamento inválida.');
    return {versao:2,processamento,assinatura:c.cobra_assinatura_digital===true};
}
function micTarifaLocatario(c,mes,novo=false){return micPoliticaTaxa(c,mes,novo)?0:299;}
function micProcessamentoTransportado(l,prof=0){
    if(prof>24)throw Error('Histórico de transporte excede o limite de conferência.');
    const t=l?.transporte_recebido;if(!t)return 0;
    const v=t.taxaProcessamentoV2??0;
    if(!Number.isSafeInteger(v)||v<0||v>99999999)throw Error('Taxa histórica inválida.');
    return v+micProcessamentoTransportado(t.composicaoOrigem,prof+1);
}
function micAssinaturaPrevista(c,mes,p,r){
    if(!p?.assinatura)return 0;
    const reservado=r.assinatura_digital_v2_mes;
    if(reservado)return reservado===mes?10000:0;
    if(Object.keys(r).some(k=>/^\d{4}-\d{2}$/.test(k)&&r[k]==='recebida'))return 0;
    if(Object.keys(r).some(k=>/^\d{4}-\d{2}_prop$/.test(k)&&r[k]==='pago'))return 0;
    return 10000;
}
function micRatearTaxas(prop,mic,cond,processamento,assinatura,custo){
    const v=[prop,mic,cond,processamento,assinatura,custo];
    if(v.some(x=>!Number.isSafeInteger(x)||x<0)||![0,10000].includes(assinatura))throw Error('Rateio de taxas inválido.');
    const proprietario=prop-processamento-assinatura;
    const imobiliaria=mic+processamento+assinatura-custo;
    if(proprietario<0||imobiliaria<0)throw Error('Saldo insuficiente para as taxas; confira sem efetuar transferências.');
    if(proprietario+imobiliaria+cond!==prop+mic+cond-custo)throw Error('Rateio não fecha.');
    return {proprietario,imobiliaria,condominio:cond,processamento,assinatura,custo};
}
function micTaxasPainel(c,mes,prop,mic,cond){
    const p=micPoliticaTaxa(c,mes,true);
    if(!p)return {valores:[prop,mic,cond],processamento:0,assinatura:0,custo:0,estimativa:false};
    const r=JSON.parse(c.status_repasse||'{}'), snap=r[mes+'_taxas_v2'];
    if(snap)return {valores:[snap.proprietario,snap.imobiliaria,snap.condominio].map(x=>x/100),processamento:snap.processamento/100,assinatura:snap.assinatura/100,custo:snap.custo/100,estimativa:false};
    const l=JSON.parse(c.lancamentos_mensais||'{}')[mes]||{};
    const processamento=p.processamento+micProcessamentoTransportado(l),assinatura=micAssinaturaPrevista(c,mes,p,r);
    // Antes da baixa financeira do worker, o custo efetivo ainda não foi confirmado.
    return {valores:[prop-(processamento+assinatura)/100,mic+(processamento+assinatura)/100,cond],processamento:processamento/100,assinatura:assinatura/100,custo:null,estimativa:true};
}


function semEstornoAtivo(p) {
    return p?.refunds == null || (Array.isArray(p.refunds) && p.refunds.every(r=>r?.status==='CANCELLED'));
}
function estornoIntegralConfirmado(p) {
    const valor=Math.round(p?.value*100);
    return p?.status==='REFUNDED' && Number.isSafeInteger(valor) && valor>0 &&
       Array.isArray(p.refunds) && p.refunds.every(r=>['DONE','CANCELLED'].includes(r?.status)) &&
       p.refunds.reduce((n,r)=>n+(r.status==='DONE'&&Number.isFinite(r.value)&&r.value>0?Math.round(r.value*100):0),0)>=valor;
}
function reembolsoCondValido(c,mes,l,b) {
    const v=l.cond_prop;
    let p=0;
    if(v!=='Não'){
        if(typeof v!=='string'||!/^\d{1,12}(?:,\d{2})$|^\d{1,3}(?:\.\d{3})+,\d{2}$/.test(v))return false;
        p=Math.round(Number(v.replace(/\./g,'').replace(',','.'))*100);
    }
    if(!Number.isSafeInteger(p)||p<0||(b.reembolso_prop??0)!==p)return false;
    if(p===0)return true;
    const d=String(c.data_inicio||''),[a,n,dia]=d.split('-').map(Number);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(d)||dia<=1)return false;
    const seguinte=n===12?(a+1)+'-01':a+'-'+String(n+1).padStart(2,'0');
    return mes===seguinte;
}

function registrosReajuste(c) {
    return String(c.historico_reajuste || '').split('\n').filter(linha => linha.startsWith('IGPM_V1 '))
        .map(linha => JSON.parse(linha.slice(8)));
}

function valorNaCompetencia(c, mes, campo) {
    const posterior = registrosReajuste(c).find(registro => registro.vigencia > mes);
    return posterior ? posterior.antes[campo] : c[campo];
}


async function datasDoGerencial(c,estado,mes,ref,key) {
    async function consultar(caminho) {
        const r=await fetch('https://api.asaas.com/v3/'+caminho,{
            headers:{access_token:key},signal:AbortSignal.timeout(8000)
        });
        if (!r.ok) throw Error('Consulta indisponível.');
        return r.json();
    }
    function dataAsaas(valor) {
        if (typeof valor!=='string') return null;
        if (/^\d{4}-\d{2}-\d{2}$/.test(valor)) return valor;
        const m=/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:\d{2})?$/.exec(valor);
        if (!m) return null;
        const t=Date.parse(m[1]+'T'+m[2]+(m[3]||'-03:00'));
        return Number.isFinite(t)?new Date(t).toISOString():null;
    }
    async function pagamento() {
        if (estado[mes]!=='recebida') return null;
        const id=estado[mes+'_fatura_id'];
        const paga=p=>p && !p.deleted && p.externalReference===ref && ['RECEIVED','CONFIRMED','RECEIVED_IN_CASH'].includes(p.status);
        let f;
        if (id) { f=await consultar('payments/'+encodeURIComponent(id)); if(f.id!==id) return null; }
        else {
            const lista=await consultar('payments?externalReference='+encodeURIComponent(ref));
            const pagas=lista.data.filter(paga);
            if(lista.hasMore || pagas.length!==1) return null;
            f=pagas[0];
        }
        if (!paga(f)) return null;
        const dia=dataAsaas(f.clientPaymentDate || f.paymentDate);
        if (f.pixTransaction) {
            try {
                const pix=await consultar('pix/transactions/'+encodeURIComponent(f.pixTransaction));
                if (pix.id===f.pixTransaction && dataAsaas(pix.effectiveDate)) return dataAsaas(pix.effectiveDate);
            } catch { /* A data da cobrança ainda é válida sem a hora do Pix. */ }
        }
        return dia;
    }
    async function ultimoRepasse() {
        const rep=JSON.parse(c.status_repasse || '{}');
        if(rep[mes]!=='recebida') return null;
        const tipos=['prop','mic','cond'].map(t=>mes+'_'+t).filter(k=>rep[k]==='pago' || rep[k+'_asaas_id']);
        if(!tipos.length || tipos.some(k=>!rep[k+'_asaas_id'])) return null;
        const datas=await Promise.all(tipos.map(async k=>{
            const id=rep[k+'_asaas_id'];
            const t=await consultar('transfers/'+encodeURIComponent(id));
            return t.id===id && t.status==='DONE'?dataAsaas(t.effectiveDate):null;
        }));
        if(datas.some(d=>!d)) return null;
        const diaRJ=d=>d.length===10?d:new Date(Date.parse(d)-10800000).toISOString().slice(0,10);
        const dia=datas.map(diaRJ).sort().pop();
        const finais=datas.filter(d=>diaRJ(d)===dia);
        return finais.includes(dia)?dia:finais.sort().pop();
    }
    const [pagamentoEm,repasseEm]=await Promise.allSettled([pagamento(),ultimoRepasse()]);
    return {pagamento:pagamentoEm.value || null,repasse:repasseEm.value || null,
        incompleto:pagamentoEm.status==='rejected'||repasseEm.status==='rejected'};
}


export default async function handler(req, res) {
    if(req.method==='POST'&&req.body?.acao==='conciliar_cobrancas'){
        const secret=process.env.REPASSE_WORKER_SECRET;
        if(!secret||secret.length<32||req.headers.authorization!=='Bearer '+secret)return res.status(403).json({error:'Acesso negado.'});
        try{return res.status(200).json(await conciliarCobrancas());}
        catch(e){console.error('Conciliação:',e.message);return res.status(503).json({error:'Conciliação indisponível.'});}
    }
    // Mantém a sua proteção original de origem, agora incluindo seu domínio
    const origin = req.headers.origin || req.headers.referer || '';
    if (!origin.includes("vercel.app") && !origin.includes("localhost") && !origin.includes("miccorretores.com.br")) {
        return res.status(403).json({ error: "Acesso bloqueado. Origem não autorizada." });
    }

    const leituraDatas=req.method==='GET' && req.query?.acao==='datas_gerencial';
    if (!leituraDatas && req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });

    const { nomeInquilino, cpfInquilino, emailInquilino, valor, vencimento, descricao, externalReference, reciboBase64 } = leituraDatas ? req.query : req.body;

    const API_KEY = process.env.ASAAS_API_KEY;
    const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;

    const SUPABASE_URL = 'https://uztsmkhlvoemjbbyebcr.supabase.co';
    try {
        const ref = /^([a-zA-Z0-9_-]+)\|\|(\d{4}-(?:0[1-9]|1[0-2]))$/.exec(externalReference);
        if (!ref) return res.status(400).json({error:'Referência inválida.'});
        const [,id,mes] = ref;

        const authorization = req.headers.authorization || '';
        if (!/^Bearer [^ ]+$/.test(authorization)) return res.status(401).json({error:'Entre novamente no painel.'});
        const usuarioRes = await fetch(SUPABASE_URL+'/auth/v1/user',{headers:{apikey:SUPABASE_KEY,Authorization:authorization}});
        if (!usuarioRes.ok) return res.status(401).json({error:'Sessão não confirmada.'});
        const usuario = await usuarioRes.json();
        let claims;
        try { claims = JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url').toString()); } catch {}
        if (!usuario.id || claims?.sub !== usuario.id || claims?.aal !== 'aal2' || !usuario.email)
            return res.status(403).json({error:'Conclua a autenticação em duas etapas.'});
        const tabela = SUPABASE_URL+'/rest/v1/locacoes';
        const headers={apikey:SUPABASE_KEY,Authorization:'Bearer '+SUPABASE_KEY,'Content-Type':'application/json',Prefer:'return=representation'};
        const leitura=await fetch(tabela+'?id=eq.'+id+'&select=id,user_email,status_cobranca,status_repasse,historico_reajuste,cond_boleto,lancamentos_mensais,taxa_adm_fixa,regra_seguro,aluguel_base,data_inicio,cpf_inquilino,taxa_processamento_comunicacao,cobra_assinatura_digital,taxas_v2_ativa',{headers});
        if (!leitura.ok) throw Error('Falha ao ler locação.');
        const [c]=await leitura.json();
        if (!c) return res.status(404).json({error:'Locação não encontrada.'});
        if (c.user_email?.toLowerCase() !== usuario.email.toLowerCase()) return res.status(403).json({error:'Acesso restrito ao responsável por esta locação.'});
        const estado=JSON.parse(c.status_cobranca ?? '{}');
        if (!estado || Array.isArray(estado) || typeof estado!=='object') throw Error('Histórico inválido.');
        if (leituraDatas) {
            res.setHeader('Cache-Control','private, no-store');
            return res.status(200).json(await datasDoGerencial(c,estado,mes,externalReference,API_KEY));
        }
        if(req.body?.acao==='reconciliar_pendencia'){
            return await reconciliarPendencia({res,c,estado,mes,id,externalReference,tabela,headers,API_KEY});
        }
        if(['estorno','divergencia'].includes(estado[mes]))return res.status(409).json({error:'Pendência financeira em conferência. Verifique a fatura no Asaas.'});
        if (req.body?.acao==='conferir_pagamento') {
            return await conferirPagamento({res,c,estado,mes,id,externalReference,tabela,headers,API_KEY});
        }
        // O recibo original é identificado pela locação, competência e link da emissão.
        if (req.body.acao === 'ler_recibo') {
            const link = estado[mes+'_url'];
            if (!link || link !== req.body.link) return res.status(409).json({error:'A fatura mudou. Atualize a lista.'});
            const filtros = new URLSearchParams({locacao_id:'eq.'+id, mes_ref:'eq.'+mes,
                link_asaas:'eq.'+link, limit:'2'});
            let registros;
            try {
                const fila = await fetch(SUPABASE_URL+'/rest/v1/disparos_email?'+filtros,{headers});
                if (fila.ok) registros = await fila.json();
                else console.warn('Consulta do recibo arquivado: HTTP', fila.status);
            } catch {
                console.warn('Recibo arquivado indisponível para leitura.');
            }
            if (Array.isArray(registros) && registros.length === 1) {
                const r = registros[0];
                if (r?.link_asaas===link && Number.isFinite(Number(r.valor_total)) &&
                    Number(r.valor_total)>0 && /^\d{4}-\d{2}-\d{2}$/.test(r.data_vencimento))
                    return res.status(200).json({nome:r.nome_inquilino,valor:Number(r.valor_total),vencimento:r.data_vencimento,
                        imagem:r.recibo_base64,link});
            }
            const busca = await fetch('https://api.asaas.com/v3/payments?externalReference='+encodeURIComponent(externalReference),
                {headers:{access_token:API_KEY}});
            if (!busca.ok) throw Error('Falha ao consultar a fatura oficial.');
            const pagina = await busca.json();
            const ativas = Array.isArray(pagina.data) ? pagina.data.filter(f=>!f.deleted && f.status!=='REFUNDED') : [];
            const f = ativas[0];
            if (pagina.hasMore || ativas.length!==1 || f.externalReference!==externalReference ||
                f.invoiceUrl!==link || (estado[mes+'_fatura_id'] && estado[mes+'_fatura_id']!==f.id))
                return res.status(409).json({error:'Fatura oficial não identificada com segurança. Confira o link oficial.'});
            const valorEmitido = f.originalValue ?? f.value;
            if (typeof valorEmitido!=='number' || !Number.isFinite(valorEmitido) || valorEmitido<=0 ||
                !/^\d{4}-\d{2}-\d{2}$/.test(f.dueDate))
                return res.status(502).json({error:'Os dados da fatura oficial estão incompletos.'});
            return res.status(200).json({valor:valorEmitido,vencimento:f.dueDate,link,
                descricao:['Dados da fatura oficial Asaas. Detalhamento original indisponível.',f.description].filter(Boolean).join('\n')});
        }
        if (String(c.historico_reajuste || '').split('\n').some(linha=>linha.startsWith('IGPM_V1 ')) &&
            req.body.historicoReajuste !== c.historico_reajuste)
            return res.status(409).json({error:'Os valores foram reajustados. Atualize a página antes de emitir.'});
        const lanc=JSON.parse(c.lancamentos_mensais||'{}')[mes]||{}, b=lanc.boleto_cond;
        const politicaTaxas=micPoliticaTaxa(c,mes,true), tarifaLocatario=politicaTaxas?0:299; if(!politicaTaxas&&micProcessamentoTransportado(lanc))return res.status(409).json({error:"Saldo transportado possui taxa V2. Confira a política antes de emitir."});
        {
            const cent=v=>Math.round(100*(typeof v==='number'?v:/^(?:não|nao)?$/i.test(String(v??''))?0:Number(String(v).replace(/\./g,'').replace(',','.'))));
            const aluguel=lanc.aluguel_mes??((c.data_inicio&&mes<=c.data_inicio.slice(0,7))||(!/^(?:não|nao)?$/i.test(String(lanc.aluguel_prop??'')))?0:valorNaCompetencia(c,mes,'aluguel_base'));
            const comp=lanc.compensacao_cond, ajuste=comp?.valor??0;
            if(comp){
                const origem=JSON.parse(c.lancamentos_mensais||'{}')[comp.origem]?.boleto_cond?.pos_recebimento;
                const original=JSON.parse(c.status_cobranca||'{}'), rep=JSON.parse(c.status_repasse||'{}');
                if(!Number.isSafeInteger(ajuste)||!ajuste||origem?.politica!=='mic_v1'||origem.destino!==mes||origem.diferenca!==ajuste||origem.fatura!==comp.fatura||comp.cpf!==String(c.cpf_inquilino||'').replace(/\D/g,'')||original[comp.origem]!=='recebida'||rep[comp.origem]!=='recebida'||lanc.transporte_recebido||lanc.reemissao)
                    return res.status(409).json({error:'Compensação pendente de conferência, pagamento anterior ou titular divergente.'});
                const r=await fetch(SUPABASE_URL+'/rest/v1/mic_boletos_cond?contrato=eq.'+id+'&mes=eq.'+comp.origem+'&select=estado,fatura',{headers});
                const rows=r.ok?await r.json():[];
                if(rows.length!==1||rows[0].estado!=='pago'||rows[0].fatura!==comp.fatura)return res.status(409).json({error:'Aguarde a confirmação do boleto de condomínio anterior antes de emitir a compensação.'});
            }
            const previsto=[aluguel,lanc.aluguel_prop,lanc.cond_prop,lanc.cond_mes,lanc.iptu,lanc.bombeiro,lanc.seguro,lanc.outras_taxas].reduce((n,v)=>n+cent(v),tarifaLocatario)-cent(lanc.desconto)+ajuste;
            const custos=cent(valorNaCompetencia(c,mes,'taxa_adm_fixa'))+(c.regra_seguro==='N'?cent(lanc.seguro):0)+ajuste;
            if(comp&&(!Number.isSafeInteger(custos)||custos<0||previsto-tarifaLocatario<(b?.total||0)+custos))return res.status(409).json({error:'Crédito excede a parcela da M&IC; confira manualmente sem descontar do proprietário.'});
            if(!lanc.reemissao && !lanc.transporte_recebido && (!Number.isSafeInteger(previsto)||cent(valor)!==previsto))
                return res.status(409).json({error:'Valor da cobrança diverge dos lançamentos salvos. Atualize antes de gerar.'});
            if((c.cond_boleto||b)&&(!b||!/^\d{47}$/.test(b.linha||'')||Number(b.linha.slice(-10))!==b.total||!req.body.linhasRecibo?.length||!req.body.boletoCond||b.total!==req.body.boletoCond.total||b.extra!==req.body.boletoCond.extra||b.vencimento!==req.body.boletoCond.vencimento||
               !Number.isSafeInteger(b.total)||!Number.isSafeInteger(b.extra)||b.total<=0||b.extra<0||b.extra>b.total||lanc.transporte_recebido||
               cent(lanc.cond_mes)!==b.total-b.extra||!reembolsoCondValido(c,mes,lanc,b)||(b.reembolso_prop??0)!==(req.body.boletoCond.reembolso_prop??0)||!Number.isFinite(valor)||
               cent(valor)!==previsto||!Number.isSafeInteger(custos)||cent(valor)-tarifaLocatario<b.total+custos))
              return res.status(409).json({error:'Confira o boleto, o aluguel disponível e a cota do proprietário antes de emitir.'});
        }
        if(typeof valor!=='number'||!Number.isFinite(valor)||valor<=0||!/^\d{4}-\d{2}-\d{2}$/.test(vencimento||'')||
            !nomeInquilino||!/^\d{11}$|^\d{14}$/.test(String(cpfInquilino||'').replace(/\D/g,'')))
            return res.status(400).json({error:'Dados de emissão incompletos ou inválidos.'});
        if(c.cpf_inquilino && String(c.cpf_inquilino).replace(/\D/g,'')!==String(cpfInquilino).replace(/\D/g,''))
            return res.status(409).json({error:'CPF divergente do cadastro salvo.'});
        let esperado=c.status_cobranca;
        async function gravar(){
            const q=new URLSearchParams({id:'eq.'+id,user_email:'eq.'+c.user_email,status_cobranca:esperado==null?'is.null':'eq.'+esperado,historico_reajuste:c.historico_reajuste==null?'is.null':'eq.'+c.historico_reajuste,select:'id'});
            q.set('lancamentos_mensais',c.lancamentos_mensais==null?'is.null':'eq.'+c.lancamentos_mensais);
            q.set('aluguel_base',c.aluguel_base==null?'is.null':'eq.'+c.aluguel_base);
            if(c.cpf_inquilino!=null)q.set('cpf_inquilino','eq.'+c.cpf_inquilino);
            for(const k of ['taxas_v2_ativa','taxa_processamento_comunicacao','cobra_assinatura_digital'])if(c[k]!=null)q.set(k,'eq.'+c[k]);
            const novo=JSON.stringify(estado);
            const r=await fetch(tabela+'?'+q,{method:'PATCH',headers,body:JSON.stringify({status_cobranca:novo})});
            if (!r.ok || (await r.json()).length!==1) throw Error('Outra operação alterou a cobrança. Atualize o painel e confira.');
            esperado=novo;
        }
        const reserva=mes+'_emissao';
        if (estado[reserva] || estado[mes+'_revisao'] || ['recebida','transportada'].includes(estado[mes]))
            return res.status(409).json({error:'Competência bloqueada, recebida ou transportada. Confira a situação antes de repetir.'});
        async function registrar(fatura, resumo){
            if(!fatura.id || !fatura.invoiceUrl) throw Error('Emissão não confirmada. Confira no Asaas.');
            if (resumo) estado[mes+'_recibo']={...resumo,id:fatura.id,link:fatura.invoiceUrl};
            delete estado[reserva]; estado[mes]='aguardando_asaas'; estado[mes+'_url']=fatura.invoiceUrl; estado[mes+'_fatura_id']=fatura.id;
            await gravar();
        }

        // 0. Trava contra duplicidade: verifica se já existe fatura ativa para este imóvel/mês
        const checkExisting = await fetch(`https://api.asaas.com/v3/payments?externalReference=${encodeURIComponent(externalReference)}`, {
            method: 'GET',
            headers: { 'access_token': API_KEY }
        });
        if (!checkExisting.ok) {
            return res.status(502).json({
                error: 'Não foi possível consultar as faturas no Asaas. Tente novamente antes de emitir.'
            });
        }

        const existingData = await checkExisting.json();

        if (!Array.isArray(existingData?.data) || existingData.hasMore) {
            return res.status(409).json({
                error: 'A consulta de faturas está incompleta. Confira a competência no Asaas.'
            });
        }

        const faturas = existingData.data.filter(
            fatura => !fatura.deleted && fatura.status !== 'REFUNDED'
        );

        if (faturas.length > 1) {
            return res.status(409).json({
                error: 'Há mais de uma fatura para este imóvel e mês. Confira no Asaas antes de emitir.'
            });
        }

        if (faturas.length === 1) {
            const fatura = faturas[0];
            if(politicaTaxas&&!estado[mes+'_taxas_v2'])return res.status(409).json({error:'Fatura anterior sem política registrada. Confira antes de adotar a cobrança existente.'});

            if (!['PENDING', 'OVERDUE'].includes(fatura.status)) {
                return res.status(409).json({
                    error: `Já existe uma fatura com situação ${fatura.status}. Confira no Asaas antes de emitir.`
                });
            }

            const mesmoValor =
                Math.round(Number(fatura.value) * 100) ===
                Math.round(Number(valor) * 100);

            if (!fatura.id || !fatura.invoiceUrl ||
                fatura.externalReference !== externalReference ||
                fatura.dueDate !== vencimento || !mesmoValor) {
                return res.status(409).json({
                    error: 'A fatura existente não corresponde à emissão solicitada. Confira o valor e o vencimento.'
                });
            }

            await registrar(fatura,b ? {nome:nomeInquilino,valor:fatura.value,vencimento:fatura.dueDate,linhas:req.body.linhasRecibo} : undefined);
            return res.status(200).json({
                urlFatura: fatura.invoiceUrl,
                faturaId: fatura.id
            });
        }

        // 1. Procurar ou Criar o Cliente no Asaas (Para não duplicar cadastros)
        let asaasCustomerId;
        const searchCustomer = await fetch(`https://api.asaas.com/v3/customers?cpfCnpj=${encodeURIComponent(String(cpfInquilino).replace(/\D/g,''))}`, {
            method: 'GET',
            headers: { 'access_token': API_KEY }
        });
        if(!searchCustomer.ok)return res.status(502).json({error:'Consulta de cliente indisponível. Nenhuma cobrança emitida.'});
        const searchResult = await searchCustomer.json();

        if (searchResult.data && searchResult.data.length > 0) {
            asaasCustomerId = searchResult.data[0].id;
        } else {
            const createCustomer = await fetch('https://api.asaas.com/v3/customers', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'access_token': API_KEY },
                body: JSON.stringify({ name: nomeInquilino, cpfCnpj: String(cpfInquilino).replace(/\D/g,'') })
            });
            const createResult = await createCustomer.json();
            if (!createCustomer.ok) throw new Error('Falha ao criar cliente no Asaas.');
            asaasCustomerId = createResult.id;
        }

        // 2. Criar a Cobrança no Asaas
        if (estado[mes] === 'aguardando_asaas' || estado[mes+'_url']) return res.status(409).json({error:'O painel já possui fatura. Confira no Asaas.'});
        const linhas = req.body.linhasRecibo;
        let resumo;
        if(politicaTaxas&&(!Array.isArray(linhas)||!linhas.length||linhas.some(l=>!Array.isArray(l)||typeof l[1]!=='string'||!/^\s*-?\s*(?:R\$\s*)?\d+(?:\.\d{3})*,\d{2}\s*$/.test(l[1]))||linhas.reduce((n,l)=>n+Math.round(Number(l[1].replace(/[^\d,-]/g,'').replace(',','.'))*100),0)!==Math.round(valor*100)))return res.status(409).json({error:'Discriminação da fatura nova não confere com o valor total. Atualize a cobrança.'});
        if (linhas !== undefined) {
            if (!Array.isArray(linhas) || !linhas.length || linhas.length>30 ||
                !linhas.every(l=>Array.isArray(l) && l.length===2 && l.every(v=>typeof v==='string' && v.length<=8000)))
                return res.status(400).json({error:'Recibo inválido. Reabra a aba Cobrança.'});
            resumo={nome:nomeInquilino,valor,vencimento,linhas};
        }
        if(politicaTaxas)estado[mes+'_taxas_v2']=politicaTaxas;
        estado[reserva]={inicio:new Date().toISOString(),valor,vencimento,cliente:asaasCustomerId,resumo:resumo||null};
        await gravar();
        const createPayment = await fetch('https://api.asaas.com/v3/payments', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'access_token': API_KEY },
            body: JSON.stringify({
                customer: asaasCustomerId,
                billingType: "PIX",
                value: b ? Math.round(valor*100)/100 : valor,
                dueDate: vencimento,
                description: descricao,
                externalReference: externalReference
            })
        });
        const paymentResult = await createPayment.json();
        if (!createPayment.ok) throw new Error(paymentResult.errors[0].description);

        await registrar(paymentResult,resumo);
        const linkFatura = paymentResult.invoiceUrl;
        const ids = externalReference.split('||');
        const locacao_id = ids[0];
        const mes_ref = ids[1];

        // 3. Gravar na nova tabela 'disparos_email' do Supabase
        if (emailInquilino && (reciboBase64 || resumo)) {
             try {
             const supabaseUrl = `https://uztsmkhlvoemjbbyebcr.supabase.co/rest/v1/disparos_email`;
             const fila = await fetch(supabaseUrl, {
                 method: 'POST',
                 headers: {
                     'apikey': SUPABASE_KEY,
                     'Authorization': `Bearer ${SUPABASE_KEY}`,
                     'Content-Type': 'application/json',
                     'Prefer': 'return=minimal'
                 },
                 body: JSON.stringify({
                     locacao_id: locacao_id,
                     mes_ref: mes_ref,
                     email_inquilino: emailInquilino,
                     nome_inquilino: nomeInquilino,
                     valor_total: valor,
                     link_asaas: linkFatura,
                     data_vencimento: vencimento,
                     recibo_base64: reciboBase64 || ''
                 })
             });
             if (!fila.ok) throw Error("Falha no agendamento.");
             } catch { return res.status(200).json({urlFatura:linkFatura,faturaId:paymentResult.id,aviso:"Fatura criada; falha ao agendar e-mail. O link oficial continua válido."}); }
        }

        return res.status(200).json({ urlFatura: linkFatura, faturaId: paymentResult.id });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
}


async function conferirPagamento({res,c,estado,mes,id,externalReference,tabela,headers,API_KEY}) {
    if (estado[mes+'_revisao'] || estado[mes+'_emissao']) {
        return res.status(409).json({error:'Há uma emissão ou revisão em andamento para esta competência.'});
    }
    if (estado[mes]==='recebida') {
        return res.status(200).json({recebida:true,mensagem:'O pagamento já está registrado no painel.'});
    }
    if (estado[mes]!=='aguardando_asaas') {
        return res.status(409).json({error:'Esta competência não está aguardando pagamento no Asaas.'});
    }

    const faturaId=estado[mes+'_fatura_id'];
    const link=estado[mes+'_url'];
    if (!faturaId && !link) {
        return res.status(409).json({error:'A cobrança não possui uma fatura vinculada para conferência.'});
    }
    const caminho=faturaId
        ? '/'+encodeURIComponent(faturaId)
        : '?externalReference='+encodeURIComponent(externalReference);
    const consulta=await fetch('https://api.asaas.com/v3/payments'+caminho,{
        headers:{access_token:API_KEY},signal:AbortSignal.timeout(10000)
    });
    if (!consulta.ok) {
        return res.status(502).json({error:'O Asaas não retornou a cobrança. Confira a fatura oficial ou tente mais tarde.'});
    }
    const dados=await consulta.json();
    const ativas=faturaId?[dados]:Array.isArray(dados.data)?dados.data.filter(f=>!f.deleted&&f.status!=='REFUNDED'):[];
    const fatura=ativas[0];
    if (dados.hasMore || ativas.length!==1 || !fatura?.id || fatura.deleted ||
        fatura.externalReference!==externalReference ||
        (faturaId?fatura.id!==faturaId:fatura.invoiceUrl!==link)) {
        return res.status(409).json({error:'A fatura do Asaas não corresponde à cobrança ativa desta competência.'});
    }
    if (fatura.status!=='RECEIVED' || fatura.billingType==='RECEIVED_IN_CASH' || !semEstornoAtivo(fatura)) {
        return res.status(200).json({recebida:false,mensagem:'Status no Asaas: '+(fatura.status||'indisponível')+'. A baixa exige pagamento recebido, sem estorno.'});
    }

    const recibo=estado[mes+'_recibo'];
    const valorInformado=fatura.originalValue??fatura.value;
    if (!Number.isFinite(fatura.value) || fatura.value<=0 ||
        (recibo?.id===fatura.id && Math.round(Number(recibo.valor)*100)!==Math.round(valorInformado*100))) {
        return res.status(409).json({error:'O valor registrado no Asaas diverge do recibo da cobrança. Confira a fatura oficial.'});
    }
    const anterior=c.status_cobranca;
    estado[mes]='recebida';
    estado[mes+'_fatura_id']=fatura.id;
    const q=new URLSearchParams({id:'eq.'+id,user_email:'eq.'+c.user_email,status_cobranca:'eq.'+anterior,select:'id'});
    const baixa=await fetch(tabela+'?'+q,{
        method:'PATCH',headers,body:JSON.stringify({status_cobranca:JSON.stringify(estado)})
    });
    if (!baixa.ok || (await baixa.json()).length!==1) {
        return res.status(409).json({error:'O painel não confirmou a atualização. Atualize a página e confira novamente.'});
    }
    return res.status(200).json({recebida:true,mensagem:'Pagamento recebido no Asaas e registrado no painel.'});
}


// Ação administrativa de conferência: não cancela, cobra, estorna nem transfere.
async function reconciliarPendencia({res,c,estado,mes,id,externalReference,tabela,headers,API_KEY}){
    const bloquear=error=>res.status(409).json({error});
    if(!['estorno','divergencia'].includes(estado[mes])||estado[mes+'_revisao']||estado[mes+'_emissao'])
        return bloquear('Não há pendência elegível para conferência.');
    const principal=estado[mes+'_fatura_id'],div=estado[mes+'_divergencia_pagamento'],est=estado[mes+'_estorno'];
    if(!principal||div?.estadoAnterior==='transportada'||(estado[mes]==='divergencia'&&(!div||div.resolvida||!div.ocorrencias?.length))||(estado[mes]==='estorno'&&(!est||est.resolvido||!['PAYMENT_REFUND_IN_PROGRESS','PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED'].includes(est.evento))))return bloquear('Não há fatura original inequívoca. Confira o histórico antes de qualquer regularização.');
    if(est&&!est.resolvido&&['PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED'].includes(est.evento))
        return bloquear('A fatura original teve devolução efetivada. Exige tratamento financeiro manual.');
    const get=async caminho=>{
        const r=await fetch('https://api.asaas.com/v3/payments'+caminho,{headers:{access_token:API_KEY},signal:AbortSignal.timeout(8000)});
        if(!r.ok)throw Error('Consulta ao Asaas indisponível');
        return r.json();
    };
    const [p,list]=await Promise.all([get('/'+encodeURIComponent(principal)),get('?externalReference='+encodeURIComponent(externalReference)+'&limit=100')]);
    const rec=estado[mes+'_recibo'];
    if(p.id!==principal||p.externalReference!==externalReference||p.deleted||p.status!=='RECEIVED'||p.billingType==='RECEIVED_IN_CASH'||!semEstornoAtivo(p)||
       !Number.isFinite(p.value)||p.value<=0||(rec?.id===p.id&&Math.round(Number(rec.valor)*100)!==Math.round((p.originalValue??p.value)*100)))
        return bloquear('A fatura original ainda não possui crédito íntegro confirmado.');
    if(est&&!est.resolvido&&est.evento==='PAYMENT_REFUND_IN_PROGRESS'&&!(Array.isArray(p.refunds)&&p.refunds.some(r=>r.status==='CANCELLED')))
        return bloquear('O cancelamento do estorno ainda não foi confirmado pelo Asaas.');
    if(!Array.isArray(list.data)||list.hasMore||list.data.filter(f=>f.id===principal&&f.status==='RECEIVED'&&!f.deleted&&semEstornoAtivo(f)).length!==1)
        return bloquear('A listagem das faturas não confirmou uma única fatura original. Confira novamente.');
    const outros=list.data.filter(f=>f.id!==principal);
    if(outros.some(f=>f.externalReference!==externalReference||(!estornoIntegralConfirmado(f)&&!(f.deleted&&['PENDING','OVERDUE'].includes(f.status)))))
        return bloquear('Ainda existe outra fatura sem regularização na competência. Confira no Asaas.');
    if(div&&!div.resolvida){
        for(const o of div.ocorrencias||[]){
            const outra=await get('/'+encodeURIComponent(o.id));
            if(outra.id!==o.id||outra.externalReference!==externalReference||Math.round(outra.value*100)!==o.valorCentavos||!estornoIntegralConfirmado(outra))
                return bloquear('O segundo pagamento ainda não tem estorno integral confirmado.');
        }
        estado[mes+'_divergencia_pagamento']={...div,resolvida:true,resolvidaEm:new Date().toISOString()};
    }
    if(est&&!est.resolvido)estado[mes+'_estorno']={...est,eventoAnterior:est.evento,evento:'PAYMENT_REFUND_DENIED',resolvido:true,resolvidoEm:new Date().toISOString()};
    estado[mes]='recebida';
    const q=new URLSearchParams({id:'eq.'+id,user_email:'eq.'+c.user_email,status_cobranca:'eq.'+c.status_cobranca,select:'id'});
    const r=await fetch(tabela+'?'+q,{method:'PATCH',headers,body:JSON.stringify({status_cobranca:JSON.stringify(estado)})});
    if(!r.ok||(await r.json()).length!==1)return bloquear('O registro mudou durante a consulta. Atualize o painel.');
    return res.status(200).json({success:true,mensagem:'Conferência concluída. Crédito original íntegro e pendência regularizada.'});
}

// Conciliação de leitura: nunca efetua POST bancário. Reserva sem correspondência não é liberada.
async function conciliarCobrancas(){
    const sk=process.env.SUPABASE_SERVICE_KEY,ak=process.env.ASAAS_API_KEY;
    if(!sk||!ak)throw Error('Configuração incompleta');
    const db='https://uztsmkhlvoemjbbyebcr.supabase.co/rest/v1',api='https://api.asaas.com/v3';
    const h={apikey:sk,Authorization:'Bearer '+sk,'Content-Type':'application/json',Prefer:'return=representation'};
    const call=async(path,method='GET',body)=>{const r=await fetch(db+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(6000)});
        if(!r.ok)throw Error('Banco HTTP '+r.status);return r.json()};
    const jobs=await call('/rpc/mic_cobrancas_para_conciliar','POST',{});
    if(!Array.isArray(jobs))throw Error('Fila inválida');
    const resultado={consultadas:jobs.length,recebidas:0,recuperadas:0,pendentes:0,alertas:0};
    await Promise.all(jobs.map(async job=>{
        let situacao='pendente';
        try{
            const [c]=await call('/locacoes?id=eq.'+encodeURIComponent(job.contrato)+'&select=id,status_cobranca');
            const mes=job.mes, ref=job.contrato+'||'+mes, s=JSON.parse(c?.status_cobranca||'{}'), reserva=s[mes+'_emissao'];
            const id=s[mes+'_fatura_id'],link=s[mes+'_url'];
            if(['estorno','divergencia'].includes(s[mes])||s[mes+'_revisao']||s[mes]==='transportada'||s[mes]==='recebida'){situacao='ignorada';return}
            if(!reserva&&s[mes]!=='aguardando_asaas'){situacao='ignorada';return}
            if(!reserva&&!id&&!link){situacao='sem_vinculo';return}
            const url=api+'/payments'+(id?'/'+encodeURIComponent(id):'?externalReference='+encodeURIComponent(ref));
            const r=await fetch(url,{headers:{access_token:ak},signal:AbortSignal.timeout(8000)});
            if(!r.ok)throw Error('Asaas HTTP '+r.status);
            const d=await r.json(), list=id?[d]:Array.isArray(d.data)?d.data.filter(x=>!x.deleted&&x.status!=='REFUNDED'):[];
            if(d.hasMore||list.length>1){situacao='multipla';return}
            if(!list.length){situacao=reserva?'emissao_sem_resposta':'sem_fatura';return}
            const p=list[0];
            if(!p?.id||p.deleted||!semEstornoAtivo(p)||p.externalReference!==ref||!p.invoiceUrl||!Number.isFinite(p.value)||p.value<=0||
                (id&&p.id!==id)||(link&&p.invoiceUrl!==link)){situacao='divergente';return}
            if(reserva){
                if(!reserva.cliente||p.customer!==reserva.cliente||p.dueDate!==reserva.vencimento||
                    Math.round(p.value*100)!==Math.round(reserva.valor*100)){situacao='emissao_divergente';return}
                if(!['PENDING','OVERDUE','CONFIRMED','RECEIVED'].includes(p.status)){situacao='emissao_status';return}
                s[mes+'_fatura_id']=p.id;s[mes+'_url']=p.invoiceUrl;
                if(reserva.resumo)s[mes+'_recibo']={...reserva.resumo,id:p.id,link:p.invoiceUrl};
                delete s[mes+'_emissao'];s[mes]='aguardando_asaas';
            }
            const rec=s[mes+'_recibo'];
            if(rec?.id===p.id&&Math.round(Number(rec.valor)*100)!==Math.round((p.originalValue??p.value)*100)){situacao='valor_divergente';return}
            if(p.status==='RECEIVED'&&p.billingType!=='RECEIVED_IN_CASH'){
                s[mes]='recebida';s[mes+'_fatura_id']=p.id;situacao='recebida';
            }else if(reserva)situacao='recuperada';
            else return;
            const query=new URLSearchParams({id:'eq.'+job.contrato,status_cobranca:c.status_cobranca==null?'is.null':'eq.'+c.status_cobranca,select:'id'});
            const gravado=await call('/locacoes?'+query,'PATCH',{status_cobranca:JSON.stringify(s)});
            if(gravado.length!==1)situacao='conflito';
        }catch(e){situacao='erro_temporario';}
        finally{
            if(situacao==='recebida')resultado.recebidas++;
            else if(situacao==='recuperada')resultado.recuperadas++;
            else if(situacao==='pendente'||situacao==='ignorada')resultado.pendentes++;
            else resultado.alertas++;
            await call('/rpc/mic_registrar_conciliacao','POST',{p_contrato:job.contrato,p_mes:job.mes,p_resultado:situacao});
        }
    }));
    return resultado;
}
