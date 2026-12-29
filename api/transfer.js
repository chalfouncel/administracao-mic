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
function marcarDivergencia(s,m,p) {
    const k=m+'_divergencia_pagamento', anterior=s[k];
    const atual=anterior && !anterior.resolvida ? anterior : {estadoAnterior:s[m]||null,ocorrencias:[],historico:anterior?[...(anterior.historico||[]),{ocorrencias:anterior.ocorrencias,resolvidaEm:anterior.resolvidaEm}]:[]};
    if(!atual.ocorrencias.some(o=>o.id===p.id))atual.ocorrencias.push({id:p.id,valorCentavos:Math.round(p.value*100),status:p.status,registrado:new Date().toISOString()});
    s[k]=atual; s[m]='divergencia';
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

const PIX_MIC = "chalfouncorretor@gmail.com";
function registrosReajuste(c) {
    return String(c.historico_reajuste || '').split('\n').filter(linha => linha.startsWith('IGPM_V1 '))
        .map(linha => JSON.parse(linha.slice(8)));
}

function valorNaCompetencia(c, mes, campo) {
    const posterior = registrosReajuste(c).find(registro => registro.vigencia > mes);
    return posterior ? posterior.antes[campo] : c[campo];
}


async function processarContrato(job,res) {
    const {contrato:idReg, mes:mesRef}=job;
    const SUPABASE_URL = 'https://uztsmkhlvoemjbbyebcr.supabase.co';
    const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
    const ASAAS_KEY = process.env.ASAAS_API_KEY;

    if (!SUPABASE_KEY) {
        return res.status(500).json({ error: "Chave SUPABASE_SERVICE_KEY não encontrada nas variáveis de ambiente da Vercel." });
    }
    if (!ASAAS_KEY) {
        return res.status(500).json({ error: "ASAAS_API_KEY não configurada na Vercel." });
    }

    try {
        if (!/^[a-zA-Z0-9_-]+$/.test(String(idReg ?? '')) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(mesRef || '')) return res.status(400).json({error:'Locação ou competência inválida.'});

        const resGet = await fetch(`${SUPABASE_URL}/rest/v1/locacoes?id=eq.${idReg}`, {
            headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
        });
        
        if (!resGet.ok) throw new Error(`Falha ao consultar banco: ${resGet.statusText}`);
        
        const dataGet = await resGet.json();
        if (!dataGet || dataGet.length === 0) return res.status(400).json({ error: 'Contrato não encontrado' });
        const c = dataGet[0];
        if (c.user_email?.toLowerCase() !== job.email.toLowerCase()) return res.status(403).json({error:'Acesso restrito ao responsável por esta locação.'});

        if (Object.entries(job.base).some(([key,value])=>JSON.stringify(c[key])!==JSON.stringify(value)))
            return res.status(409).json({error:'Cadastro ou cobrança alterado após a autorização. Confira o rateio.'});

        function pM(str) {
            if (!str || String(str).toLowerCase() === 'não' || String(str).toLowerCase() === 'nao') return 0;
            if (typeof str === 'number') return str;
            return parseFloat(String(str).replace(/[^\d,-]/g, '').replace(',', '.')) || 0;
        }
        
        let lanc = {}; 
        try { lanc = JSON.parse(c.lancamentos_mensais || '{}'); } catch(e){}
        let lMes = lanc[mesRef] || {};
        const politicaTaxas=micPoliticaTaxa(c,mesRef),tarifaLocatario=politicaTaxas?0:299;
        
        let vAlugPropStr = lMes.aluguel_prop !== undefined ? lMes.aluguel_prop : "Não"; 
        let isPropActive = vAlugPropStr !== '' && String(vAlugPropStr).toLowerCase() !== 'não' && String(vAlugPropStr).toLowerCase() !== 'nao';
        
        let mesInicioContrato = c.data_inicio ? c.data_inicio.slice(0, 7) : '';
        let isMesDeEntrada = (mesInicioContrato && mesRef <= mesInicioContrato);

        let vAlugProp = pM(vAlugPropStr);
        let vCondProp = pM(lMes.cond_prop);
        let vAlugMes = lMes.aluguel_mes !== undefined 
            ? pM(lMes.aluguel_mes) 
            : ((isMesDeEntrada || isPropActive) ? 0 : pM(valorNaCompetencia(c,mesRef,'aluguel_base')));
        let vCondMes = lMes.cond_mes !== undefined ? pM(lMes.cond_mes) : 0;
        let vIptu = pM(lMes.iptu);
        let vBombeiro = pM(lMes.bombeiro);
        let vSeguro = pM(lMes.seguro);
        let vOutras = pM(lMes.outras_taxas);
        let vDesconto = pM(lMes.desconto);
        let vTaxaAdm = pM(valorNaCompetencia(c,mesRef,'taxa_adm_fixa'));
        
        const boleto=lMes.boleto_cond;
        if(c.cond_boleto===true&&!boleto)return res.status(409).json({error:'Retenção habilitada, mas boleto ainda não vinculado. Confira antes de autorizar.'});
        const vinculo=boleto?.pos_recebimento;
        const compensacao=lMes.compensacao_cond;
        const ajuste=compensacao?.valor??0;
        if(compensacao){
            const anterior=JSON.parse(c.lancamentos_mensais||'{}')[compensacao.origem]?.boleto_cond?.pos_recebimento;
            const sc=JSON.parse(c.status_cobranca||'{}'),sr=JSON.parse(c.status_repasse||'{}');
            if(!Number.isSafeInteger(ajuste)||!ajuste||anterior?.politica!=='mic_v1'||anterior.destino!==mesRef||anterior.diferenca!==ajuste||anterior.fatura!==compensacao.fatura||compensacao.cpf!==String(c.cpf_inquilino||'').replace(/\D/g,'')||sc[compensacao.origem]!=='recebida'||sr[compensacao.origem]!=='recebida'||vinculo||lMes.transporte_recebido||lMes.reemissao)return res.status(409).json({error:'Compensação pendente de conferência.'});
            const rs=await filaRequest('/mic_boletos_cond?contrato=eq.'+idReg+'&mes=eq.'+compensacao.origem,'GET');
            if(rs.length!==1||rs[0].estado!=='pago'||rs[0].fatura!==compensacao.fatura)return res.status(409).json({error:'Boleto anterior ainda não confirmado.'});
        }
        let repassaCond = c.regra_condominio !== 'N'; 
        let repassaSeguro = c.regra_seguro !== 'N';

        let valCondominioPix = boleto ? boleto.total/100 : repassaCond ? 0 : (vCondProp + vCondMes);
        let valSeguroMIC = repassaSeguro ? 0 : vSeguro;
        
        let totalReceitas = Math.round((vAlugProp + vAlugMes + vCondProp + vCondMes + vIptu + vBombeiro + vSeguro + vOutras - vDesconto) * 100 + ajuste) / 100;
        
        let valProprietario = Math.round((totalReceitas - vTaxaAdm - valCondominioPix - valSeguroMIC) * 100) / 100;
        const micBruto=Math.round((vTaxaAdm + valSeguroMIC) * 100);
        let valMIC = (micBruto+ajuste-(vinculo?.diferenca??0))/100;
        valProprietario=Math.round((totalReceitas-valCondominioPix-valMIC)*100)/100;
        if(valMIC<0||valProprietario<0)return res.status(409).json({error:'Compensação excede o saldo da M&IC ou do proprietário.'});

        const revisado = Boolean(lMes.transporte_recebido || lMes.reemissao);
        if (boleto && (lMes.transporte_recebido || !Number.isSafeInteger(boleto.total) || boleto.total<=0 || !Number.isSafeInteger(boleto.extra) || boleto.extra<0 || boleto.extra>boleto.total ||
            (vinculo ? !(vinculo.politica==='mic_v1'&&vinculo.mic_bruto===micBruto&&['outras_taxas','cond_mes'].includes(vinculo.fonte)&&vCondProp===0&&Math.round(pM(lMes[vinculo.fonte])*100)===vinculo.adiantado&&vinculo.adiantado>0&&vinculo.valor_fatura===Math.round(totalReceitas*100)+tarifaLocatario&&vinculo.mic===Math.round(valMIC*100)&&vinculo.proprietario===Math.round(valProprietario*100)&&vinculo.diferenca===boleto.total-boleto.extra-vinculo.adiantado&&vinculo.fatura===JSON.parse(c.status_cobranca||'{}')[mesRef+'_fatura_id']&&!revisado) : Math.round(vCondMes*100)!==boleto.total-boleto.extra || !reembolsoCondValido(c,mesRef,lMes,boleto)) || valProprietario<0))
            return res.status(409).json({error:'Confira a composição do boleto e o saldo do proprietário.'});
        if (revisado) {
            const cent = valor => Math.round(pM(valor) * 100);
            const soma = partes => partes.reduce((a,b) => a+b, 0);

            // Distribui o total já cobrado. Maiores restos recebem os centavos indivisíveis.
            function acrescer(partes, adicional) {
                const base = soma(partes);
                if (!Number.isSafeInteger(adicional) || adicional < 0 ||
                    partes.some(v => !Number.isSafeInteger(v) || v < 0) || (!base && adicional)) {
                    throw new Error('Composição inválida para rateio.');
                }
                if (!adicional) return partes.slice();
                const produtos = partes.map(v => BigInt(v) * BigInt(adicional));
                const quotas = produtos.map(v => Number(v / BigInt(base)));
                const ordem = produtos.map((v,i) => ({i, resto:v % BigInt(base)}))
                    .sort((a,b) => a.resto === b.resto ? a.i-b.i : a.resto>b.resto ? -1:1);
                const restantes = adicional - soma(quotas);
                for (let i=0; i<restantes; i++) quotas[ordem[i].i]++;
                return partes.map((v,i) => v + quotas[i]);
            }

            function distribuir(registro, regras, principal, previa) {
                const anterior = registro.transporte_recebido;
                const herdado = anterior?.totalCentavos || 0;
                const mic = cent(regras.taxaAdm) + (regras.regraSeguro === 'N' ? cent(registro.seguro) : 0);
                const reservaBoleto=registro.boleto_cond?.total||0;
                const cond = !reservaBoleto && regras.regraCondominio === 'N' ? cent(registro.cond_prop)+cent(registro.cond_mes) : 0;
                const novas = [principal-herdado-mic-cond-reservaBoleto, mic, cond];
                if (novas.some(v=>!Number.isSafeInteger(v)||v<0)) throw new Error('Confira a composição do principal.');
                const multa = previa?.multaCentavos || 0;
                const juros = previa?.jurosCentavos || 0;
                const comMulta = acrescer(novas,multa);
                const comJuros = acrescer(novas,juros);
                const partes = novas.map((v,i)=>comMulta[i]+comJuros[i]-v);
                partes[2]+=reservaBoleto;
                if (anterior) {
                    const origem = anterior.composicaoOrigem;
                    const primeira = origem.reemissao?.previa || anterior.previa;
                    const originais = distribuir(origem,anterior,primeira.saldoCentavos,primeira);
                    const corrigidas = acrescer(originais,anterior.previa.jurosTransporteCentavos);
                    if (soma(corrigidas)!==herdado) throw new Error('Saldo anterior divergente.');
                    corrigidas.forEach((v,i)=>partes[i]+=v);
                }
                return partes;
            }

            const partes = distribuir(lMes, {taxaAdm:valorNaCompetencia(c,mesRef,'taxa_adm_fixa'),regraSeguro:c.regra_seguro,
                regraCondominio:c.regra_condominio}, Math.round(totalReceitas*100),lMes.reemissao?.previa);
            [valProprietario,valMIC,valCondominioPix] = partes.map(v=>v/100);
            if ((valProprietario>0 && !c.pix_proprietario) || (!boleto && valCondominioPix>0 && !c.pix_condominio))
                throw new Error('Confira os dados de pagamento dos recebedores antes do repasse.');
        }
        // TRAVA DE SEGURANÇA BANCÁRIA: Verifica a fatura paga no Asaas antes de transferir
        const extRef = `${idReg}||${mesRef}`;
        const paySearchRes = await fetch(`https://api.asaas.com/v3/payments?externalReference=${encodeURIComponent(extRef)}`, {
            headers: { 'access_token': ASAAS_KEY }
        });
        if(!paySearchRes.ok)throw Error('Consulta do recebimento indisponível. Nova tentativa automática.');
        const paySearchData = await paySearchRes.json();
        const faturasPagas = (paySearchData.data || []).filter(p => p.status === 'RECEIVED' || p.status === 'CONFIRMED');
        if(faturasPagas.length>1){
            const s=JSON.parse(c.status_cobranca||'{}');
            const ativo=s[mesRef+'_fatura_id'];
            for(const p of faturasPagas){
                if(p.id&&p.id!==ativo&&p.externalReference===extRef&&Number.isFinite(p.value)&&p.value>0)marcarDivergencia(s,mesRef,p);
            }
            if(s[mesRef]==='divergencia'){
                const query=new URLSearchParams({id:'eq.'+idReg,status_cobranca:c.status_cobranca==null?'is.null':'eq.'+c.status_cobranca,select:'id'});
                const r=await fetch(SUPABASE_URL+'/rest/v1/locacoes?'+query,{method:'PATCH',headers:{apikey:SUPABASE_KEY,Authorization:'Bearer '+SUPABASE_KEY,'Content-Type':'application/json',Prefer:'return=representation'},body:JSON.stringify({status_cobranca:JSON.stringify(s)})});
                if(!r.ok||(await r.json()).length!==1)throw Error('Não foi possível registrar a duplicidade. Nenhum repasse autorizado.');
            }
            return res.status(409).json({error:'Mais de uma fatura paga/confirmada. Regularize no Asaas antes de qualquer repasse.'});
        }
        if(paySearchRes.ok && !paySearchData.hasMore && faturasPagas.length===1 && faturasPagas[0].status==='CONFIRMED')
            return res.status(202).json({pending:true,message:'Aguardando crédito efetivo no Asaas.'});

        if (revisado) {
            const status = JSON.parse(c.status_cobranca || '{}');
            const paga = faturasPagas[0];
            if (!paySearchRes.ok || paySearchData.hasMore || faturasPagas.length!==1 || paga.deleted ||
                status[mesRef]!=='recebida' || status[mesRef+'_fatura_id']!==paga.id ||
                Math.round(paga.value*100)-tarifaLocatario !== Math.round((valProprietario+valMIC+valCondominioPix)*100)) {
                return res.status(409).json({error:'Fatura recebida ou composição do rateio divergente. Confira antes de transferir.'});
            }
        }

        const cobrancas = JSON.parse(c.status_cobranca || '{}');
        if (!paySearchRes.ok || paySearchData.hasMore || faturasPagas.length !== 1 ||
            faturasPagas[0].deleted || !semEstornoAtivo(faturasPagas[0]) || faturasPagas[0].billingType==='RECEIVED_IN_CASH' || faturasPagas[0].externalReference !== extRef ||
            cobrancas[mesRef] !== 'recebida' || cobrancas[mesRef+'_revisao'] ||
            (cobrancas[mesRef+'_fatura_id'] && cobrancas[mesRef+'_fatura_id'] !== faturasPagas[0].id)) {
            return res.status(409).json({error:'Pagamento não confirmado para esta competência.'});
        }
        const statusRepasse = JSON.parse(c.status_repasse ?? '{}');
        if (!statusRepasse || typeof statusRepasse !== 'object' || Array.isArray(statusRepasse)) throw Error('Histórico inválido.');
        let taxaSnapshot=null;
        if(politicaTaxas){
            const p=faturasPagas[0], bruto=Math.round(p.value*100), liquido=Math.round(p.netValue*100);
            if(!Number.isFinite(p.netValue)||!Number.isSafeInteger(liquido)||liquido<0||liquido>bruto||bruto!==Math.round((valProprietario+valMIC+valCondominioPix)*100))return res.status(409).json({error:'Crédito efetivo ou principal da fatura diverge.'});
            const reservado=statusRepasse.assinatura_digital_v2_mes;
            if(reservado&&reservado!==mesRef&&statusRepasse[reservado]!=='recebida')return res.status(202).json({pending:true,message:'Aguardando conclusão do primeiro repasse com assinatura digital.'});
            const anterior=statusRepasse[mesRef+'_taxas_v2'];
            if(!anterior&&['prop','mic','cond'].some(t=>['pago','enviado','conferir'].includes(statusRepasse[mesRef+'_'+t])))return res.status(409).json({error:'Repasse parcial sem rateio das taxas registrado. Confira antes de prosseguir.'});
            const assinatura=anterior?.assinatura??micAssinaturaPrevista(c,mesRef,politicaTaxas,statusRepasse);
            const processamento=politicaTaxas.processamento+micProcessamentoTransportado(lMes);
            try{taxaSnapshot={...micRatearTaxas(Math.round(valProprietario*100),Math.round(valMIC*100),Math.round(valCondominioPix*100),processamento,assinatura,bruto-liquido),fatura:p.id};}catch(e){return res.status(409).json({error:e.message});}
            if(anterior&&(Object.keys(taxaSnapshot).some(k=>anterior[k]!==taxaSnapshot[k])||Object.keys(anterior).length!==Object.keys(taxaSnapshot).length))return res.status(409).json({error:'Rateio das taxas alterado após reserva. Nenhum novo Pix autorizado.'});
            [valProprietario,valMIC,valCondominioPix]=[taxaSnapshot.proprietario,taxaSnapshot.imobiliaria,taxaSnapshot.condominio].map(v=>v/100);
        }
        if (faturasPagas.length > 0) {
            const valorPagoLiquidoCob = politicaTaxas?faturasPagas[0].netValue:Math.round((faturasPagas[0].value - tarifaLocatario/100) * 100) / 100;
            const somaSaidas = Math.round((valProprietario + valMIC + valCondominioPix) * 100) / 100;

            if (![valProprietario,valMIC,valCondominioPix].every(v=>Number.isFinite(v)&&v>=0) ||
                !Number.isFinite(faturasPagas[0].netValue)||Math.round(faturasPagas[0].netValue*100)<Math.round(somaSaidas*100) ||
                Math.round(somaSaidas*100)!==Math.round(valorPagoLiquidoCob*100)) {
                const msgDiv = `BLOQUEIO DE SEGURANÇA: Soma dos repasses (R$ ${somaSaidas.toFixed(2)}) diverge do valor pago pelo inquilino sem tarifa (R$ ${valorPagoLiquidoCob.toFixed(2)}). Verifique a aba Taxas Condominiais.`;
                return res.status(409).json({error:msgDiv});
            }
        }

        async function executeTransfer(value, rawKey, titular, desc, referencia) {
            if (!rawKey || value <= 0) throw Error('Destino ou valor inválido.');

            const cleanKey = String(rawKey).trim();
            let payloadTransf = {};

            if (cleanKey.startsWith('TED|')) {
                const parts = cleanKey.split('|');
                const [, banco, agencia, conta, tipoConta, cpf] = parts;
                payloadTransf = {
                    value: parseFloat(value.toFixed(2)),
                    bankAccount: {
                        bank: { code: (banco || '').trim() },
                        accountName: titular || 'Titular Indefinido',
                        ownerName: titular || 'Titular Indefinido',
                        cpfCnpj: (cpf || '').replace(/\D/g, ''),
                        agency: (agencia || '').replace(/\D/g, ''),
                        account: (conta || '').split('-')[0].replace(/\D/g, ''),
                        accountDigit: (conta || '').includes('-') ? conta.split('-')[1].replace(/\D/g, '') : '',
                        bankAccountType: tipoConta || 'CONTA_CORRENTE'
                    },
                    description: desc
                };
            } else {
                let keyType = 'EVP';
                let finalKey = cleanKey;

                const isCpf = (cpf) => {
                    cpf = cpf.replace(/\D/g, '');
                    if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
                    let sum = 0, rest;
                    for (let i = 1; i <= 9; i++) sum = sum + parseInt(cpf.substring(i-1, i)) * (11 - i);
                    rest = (sum * 10) % 11;
                    if ((rest === 10) || (rest === 11)) rest = 0;
                    if (rest !== parseInt(cpf.substring(9, 10))) return false;
                    sum = 0;
                    for (let i = 1; i <= 10; i++) sum = sum + parseInt(cpf.substring(i-1, i)) * (12 - i);
                    rest = (sum * 10) % 11;
                    if ((rest === 10) || (rest === 11)) rest = 0;
                    return rest === parseInt(cpf.substring(10, 11));
                };

                if (cleanKey.includes('@')) {
                    keyType = 'EMAIL';
                } else if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(cleanKey)) {
                    keyType = 'EVP';
                } else {
                    let digits = cleanKey.replace(/\D/g, '');
                    if (digits.length === 14) {
                        keyType = 'CNPJ';
                        finalKey = digits;
                    } else if (digits.length === 11) {
                        if (isCpf(digits)) {
                            keyType = 'CPF';
                            finalKey = digits;
                        } else {
                            keyType = 'PHONE';
                            finalKey = digits.startsWith('55') ? '+' + digits : '+55' + digits;
                        }
                    } else if (digits.length >= 10 && digits.length <= 13) {
                        keyType = 'PHONE';
                        finalKey = digits.startsWith('55') ? '+' + digits : '+55' + digits;
                    }
                }

                payloadTransf = {
                    value: parseFloat(value.toFixed(2)),
                    operationType: "PIX",
                    pixAddressKey: finalKey,
                    pixAddressKeyType: keyType,
                    description: desc
                };
            }

            payloadTransf.externalReference=referencia;
            const transferRes = await fetch('https://api.asaas.com/v3/transfers', {
                method: 'POST',signal:AbortSignal.timeout(12000),
                headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_KEY },
                body: JSON.stringify(payloadTransf)
            });
            
            const transferData = await transferRes.json();
            
            if (!transferRes.ok || transferData.errors) {
                const erroMsg = transferData.errors?.[0]?.description || transferData.message || JSON.stringify(transferData);
                // Rejeição de autenticação não criou uma ordem. Outros erros sem ID
                // (inclusive suspeita de duplicidade) precisam de conciliação.
                return { success:false, recusada:transferRes.status===401 && !transferData.id, error:erroMsg };
            }
            if (transferData.externalReference && transferData.externalReference!==referencia) return {success:false,error:'Referência bancária divergente. Conferir ordem.'};
            if (!transferData.id) return { success: false, error: "Falha desconhecida no banco Asaas." };
            return { success: true, id: transferData.id, status:transferData.status };
        }

        if (statusRepasse[mesRef] === 'recebida') return res.status(200).json({success:true,statusRepasse});
        let esperado = c.status_repasse;
        async function gravar() {
            const filtro = v => v == null ? 'is.null' : 'eq.'+v;
            const q = new URLSearchParams({id:'eq.'+idReg,status_repasse:filtro(esperado),status_cobranca:filtro(c.status_cobranca),lancamentos_mensais:filtro(c.lancamentos_mensais),historico_reajuste:filtro(c.historico_reajuste),select:'id'});
            for (const [key,value] of Object.entries(job.base)) q.set(key,filtro(value));
            const valor = JSON.stringify(statusRepasse);
            const r = await fetch(SUPABASE_URL+'/rest/v1/locacoes?'+q,{method:'PATCH',
                headers:{apikey:SUPABASE_KEY,Authorization:'Bearer '+SUPABASE_KEY,'Content-Type':'application/json',Prefer:'return=representation'},
                body:JSON.stringify({status_repasse:valor})});
            if (!r.ok || (await r.json()).length !== 1) throw Error('Estado não confirmado. Recarregue e confira o repasse.');
            esperado = valor;
        }
        // Reserve o rateio e a assinatura antes da primeira ordem, usando CAS no histórico integral.
        if(taxaSnapshot&&!statusRepasse[mesRef+'_taxas_v2']){
            statusRepasse[mesRef+'_taxas_v2']=taxaSnapshot;
            if(taxaSnapshot.assinatura)statusRepasse.assinatura_digital_v2_mes=mesRef;
            await gravar();
        }
        if(boleto){
            const p=faturasPagas[0];
            const aDistribuir=Math.round((valProprietario+valMIC+valCondominioPix)*100);
            if(p.status==='CONFIRMED')return res.status(202).json({pending:true,message:'Aguardando crédito do aluguel no Asaas.'});
            const [r]=await filaRequest('/mic_boletos_cond?contrato=eq.'+idReg+'&mes=eq.'+mesRef,'GET');
            if(!r||r.fatura!==p.id||p.status!=='RECEIVED'||!semEstornoAtivo(p)||Number(r.total)!==boleto.total||
              !Number.isFinite(p.netValue)||Math.round(p.netValue*100)<aDistribuir||
              Math.round(p.value*100)!==aDistribuir+(taxaSnapshot?taxaSnapshot.custo:tarifaLocatario)||statusRepasse[mesRef+'_cond_asaas_id'])
                return res.status(409).json({error:'Aluguel sem crédito suficiente ou reserva divergente.'});
            valCondominioPix=0; // o boleto só sai pela autorização separada
        }
        const propJaPago = statusRepasse[mesRef+'_prop']==='pago' || valProprietario<=0;
        const micJaPago = statusRepasse[mesRef+'_mic']==='pago' || valMIC<=0;
        const condJaPago = statusRepasse[mesRef+'_cond']==='pago' || valCondominioPix<=0;
        let totalPendenteTransferir = 0;
        if (!propJaPago && statusRepasse[mesRef+'_prop']!=='enviado') totalPendenteTransferir += valProprietario;
        if (!micJaPago && statusRepasse[mesRef+'_mic']!=='enviado') totalPendenteTransferir += valMIC;
        if (!condJaPago && statusRepasse[mesRef+'_cond']!=='enviado') totalPendenteTransferir += valCondominioPix;
        totalPendenteTransferir = Math.round(totalPendenteTransferir * 100) / 100;

        // TRAVA DE SALDO DISPONÍVEL NO ASAAS: Só inicia se houver saldo para cobrir TODAS as transferências pendentes deste imóvel
        if (totalPendenteTransferir > 0) {
            const balRes = await fetch('https://api.asaas.com/v3/finance/balance', {
                headers: { 'access_token': ASAAS_KEY }
            });
            if (!balRes.ok) throw Error('Não foi possível conferir o saldo. Nenhuma nova ordem foi enviada nesta consulta.');
            if (balRes.ok) {
                const balData = await balRes.json();
                const saldoConta = await saldoLivre(balData.balance);
                if (Math.round(saldoConta*100) < Math.round(totalPendenteTransferir*100)) {
                    const msgSaldo = `BLOQUEIO PREVENTIVO: Saldo disponível no Asaas (R$ ${saldoConta.toFixed(2)}) insuficiente para cobrir o repasse total pendente deste imóvel (R$ ${totalPendenteTransferir.toFixed(2)}). Nenhuma transferência foi feita.`;
                    return res.status(202).json({pending:true,message:msgSaldo});
                }
            }
        }

        const destinos = [
            ['prop',valProprietario,c.pix_proprietario,c.titular_pix || c.proprietario,'Repasse M&IC '+mesRef+' - '+c.inquilino],
            ['mic',valMIC,PIX_MIC,'M&IC Corretores',(politicaTaxas?'Administração + taxas + seguro ':'Taxa Adm + Seguro ')+mesRef+' - '+c.inquilino],
            ['cond',valCondominioPix,c.pix_condominio,'Condomínio','Condomínio M&IC '+mesRef+' - '+c.id]
        ];
        for (const [tipo,valor,chave] of destinos) {
            const estado=statusRepasse[mesRef+'_'+tipo];
            if (statusRepasse[mesRef+'_'+tipo+'_asaas_id'] && !['enviado','pago'].includes(estado)) {
                return res.status(409).json({error:'Já existe ID bancário para '+tipo+'. Confira antes de autorizar nova ordem.',statusRepasse});
            }
            if (estado==='conferir') return res.status(409).json({error:'Confira o PIX de '+tipo+' no Asaas antes de liberar outra tentativa.',statusRepasse});
            if (!Number.isFinite(valor) || valor<0 || (valor>0 && !chave && estado!=='pago')) throw Error('Confira valor e destino do repasse.');
        }
        for (const [tipo,valor,chave,titular,descricao] of destinos) {
            const campo=mesRef+'_'+tipo;
            if (tipo==='mic' && job.lote_id && !['pago','enviado'].includes(statusRepasse[campo])) continue;
            if (valor===0 || statusRepasse[campo]==='pago') continue;
            if (statusRepasse[campo]==='enviado') {
                const idAnterior=statusRepasse[campo+'_asaas_id'];
                if (!idAnterior) throw Error('Transferência sem ID. Confira no Asaas.');
                const consulta=await fetch('https://api.asaas.com/v3/transfers/'+encodeURIComponent(idAnterior),
                    {headers:{access_token:ASAAS_KEY}});
                if (!consulta.ok) throw Error('Falha ao consultar transferência anterior. Nenhum reenvio autorizado.');
                const anterior=await consulta.json();
                if (anterior.id!==idAnterior || Math.round(anterior.value*100)!==Math.round(valor*100))
                    throw Error('A transferência consultada diverge do registro. Confira no Asaas.');
                if (anterior.status==='DONE') {
                    statusRepasse[campo]='pago';
                    await gravar();
                    continue;
                }
                if (anterior.status==='FAILED') {
                    statusRepasse[campo]='pendente';
                    await gravar();
                    return res.status(409).json({error:'Asaas confirmou falha. Após corrigir a causa, tente novamente.',statusRepasse});
                }
                if (['CANCELLED','BLOCKED'].includes(anterior.status)) return res.status(409).json({error:'Transferência cancelada ou bloqueada no Asaas. Confira antes de continuar.',statusRepasse});
                return res.status(202).json({pending:true,message:'Aguardando confirmação do Asaas.',destino:tipo,statusRepasse});
            }
            statusRepasse[campo]='conferir';
            await gravar();
            const envio=await executeTransfer(valor,chave,titular,descricao,'mic-repasse-'+idReg+'-'+mesRef+'-'+tipo);
            if (!envio.success) {
                if (envio.recusada) statusRepasse[campo]='pendente';
                statusRepasse[mesRef+'_erro']=envio.error;
                await gravar();
                return res.status(409).json({error:envio.error,statusRepasse});
            }
            statusRepasse[campo]=envio.status==='DONE'?'pago':'enviado';
            statusRepasse[campo+'_asaas_id']=envio.id;
            await gravar();
            if (statusRepasse[campo]==='enviado') return res.status(202).json({pending:true,message:'Ordem recebida. Acompanhando a confirmação do Asaas.',destino:tipo,statusRepasse});
        }
        if (job.lote_id && valMIC>0 && statusRepasse[mesRef+'_mic']!=='pago') {
            return res.status(202).json({parcela:Math.round(valMIC*100),statusRepasse});
        }
        statusRepasse[mesRef]='recebida';
        delete statusRepasse[mesRef+'_erro'];
        await gravar();
        return res.status(200).json({ success: true, statusRepasse });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
}

const filaBase = 'https://uztsmkhlvoemjbbyebcr.supabase.co/rest/v1';
async function filaRequest(path, method, body) {
    const key = process.env.SUPABASE_SERVICE_KEY;
    if (!key) throw Error('Verifique SUPABASE_SERVICE_KEY.');
    const response = await fetch(filaBase + path, {
        method, headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',Prefer:'return=representation'},
        body:JSON.stringify(body)
    });
    if (!response.ok) throw Error('Falha ao acessar a fila: HTTP '+response.status);
    const texto=await response.text();
    return texto?JSON.parse(texto):null;
}

async function saldoLivre(saldo) {
    const reserva=await filaRequest('/rpc/mic_saldo_cond','POST',{});
    if(!Number.isSafeInteger(reserva)||reserva<0||!Number.isFinite(saldo)) throw Error('Saldo reservado não confirmado.');
    return (Math.round(saldo*100)-reserva)/100;
}
async function processarTaxaColetiva() {
    const lote = await filaRequest('/rpc/mic_reservar_taxa_lote','POST',{});
    if (!lote) return {disponivel:false};
    const referencia = 'mic-lote-'+lote.id;
    const chaveMic = PIX_MIC;
    const headers = {access_token:process.env.ASAAS_API_KEY,'Content-Type':'application/json'};
    const url='https://api.asaas.com/v3/transfers';
    async function registrar(resultado,identificador,mensagem='') {
        await filaRequest('/rpc/mic_resultado_taxa_lote','POST',{
            lote:lote.id,token:lote.reserva,resultado,identificador,mensagem
        });
        return {estado:resultado,lote:lote.id};
    }
    const emitir=lote.tarefa==='emitir';
    let ordem;
    try {
        const centavos=Number(lote.total_centavos);
        if (!Number.isSafeInteger(centavos) || centavos<=0) throw Error('Total inválido.');
        if(emitir){
            const bal=await fetch('https://api.asaas.com/v3/finance/balance',{headers,signal:AbortSignal.timeout(10000)});
            if(!bal.ok||Math.round(await saldoLivre((await bal.json()).balance)*100)<centavos)throw Error('Saldo livre insuficiente após reservas de condomínio.');
        }
        const opcoes=emitir ? {
            method:'POST', headers, signal:AbortSignal.timeout(16000),
            body:JSON.stringify({operationType:'PIX',value:centavos/100,pixAddressKey:chaveMic,pixAddressKeyType:'EMAIL',
                description:'Taxas M&IC '+lote.mes+' · lote '+lote.id,externalReference:referencia})
        } : {headers,signal:AbortSignal.timeout(16000)};
        const r=await fetch(emitir?url:url+'/'+encodeURIComponent(lote.asaas_id),opcoes);
        if (!emitir && (r.status>=500 || r.status===429)) return {estado:'consulta_pendente'};
        const dados=await r.json();
        if (!r.ok || dados.errors) throw Error(dados.errors?.[0]?.description || 'Erro HTTP '+r.status);
        if (!dados.id || dados.externalReference!==referencia || Math.round(dados.value*100)!==centavos ||
            (!emitir && dados.id!==lote.asaas_id) ||
            (dados.bankAccount?.pixAddressKey && dados.bankAccount.pixAddressKey.toLowerCase()!==chaveMic))
            throw Error('Identificação, destino ou valor divergente. Confira no Asaas.');
        ordem=dados;
    } catch(e) {
        if (!emitir && (e.name==='TimeoutError' || e.name==='AbortError' || e instanceof TypeError))
            return {estado:'consulta_pendente'};
        return registrar('conferir',null,e.message);
    }
    if (['FAILED','CANCELLED','BLOCKED'].includes(ordem.status))
        return registrar('conferir',null,'Ordem '+ordem.id+' em '+ordem.status+'.');
    // Mesmo se o POST retornar DONE, grave o ID antes da confirmação independente via GET.
    return registrar(!emitir && ordem.status==='DONE'?'pago':'enviado',ordem.id);
}


export default async function handler(req,res) {
    if (req.method !== 'POST') return res.status(405).json({error:'Método inválido.'});
    if (req.body?.acao !== 'processarFila') return res.status(409).json({error:'Atualize o painel para autorizar o repasse na fila.'});
    const secret=process.env.REPASSE_WORKER_SECRET;
    if (!secret || secret.length<32 || req.headers.authorization!=='Bearer '+secret)
        return res.status(403).json({error:'Autorização inválida.'});
    try {
        const [job]=await filaRequest('/rpc/mic_reservar_repasse','POST',{});
        if (!job) return res.status(200).json(await processarTaxaColetiva());
        let code, result;
        const resposta={status(n){code=n;return this},json(data){result=data}};
        await processarContrato(job,resposta);
        const done=code===200 && result?.success && result.statusRepasse?.[job.mes]==='recebida';
        const falhas=code>=500 ? job.falhas+1 : 0;
        const aguardar=(code===202 && result?.pending) || (code>=500 && falhas<5);
        const estado=done?'concluido':aguardar?'aguardando':'conferir';
        const patch={estado,falhas,reserva:null,detalhe:done?'':String(result?.error || result?.message || 'Conferir repasse.').slice(0,700),
            proxima:new Date(Date.now()+60000).toISOString()};
        if (job.lote_id && code===202 && Number.isSafeInteger(result?.parcela) && result.parcela>0) {
            Object.assign(patch,{estado:'taxa_pronta',parcela_centavos:result.parcela,repasse_validado:result.statusRepasse,detalhe:'Aguardando o Pix coletivo da M&IC.'});
        }
        const query=new URLSearchParams({contrato:'eq.'+job.contrato,mes:'eq.'+job.mes,reserva:'eq.'+job.reserva,select:'contrato'});
        const updated=await filaRequest('/mic_fila_repasse?'+query,'PATCH',patch);
        if (updated.length!==1) throw Error('Reserva da fila alterada.');
        return res.status(200).json({estado:patch.estado});
    } catch (e) { return res.status(503).json({error:e.message}); }
}

