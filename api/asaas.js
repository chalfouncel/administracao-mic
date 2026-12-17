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
        const leitura=await fetch(tabela+'?id=eq.'+id+'&select=id,user_email,status_cobranca,status_repasse,historico_reajuste,cond_boleto,lancamentos_mensais,taxa_adm_fixa,regra_seguro,aluguel_base,data_inicio',{headers});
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
        if(c.cond_boleto||b){
            const cent=v=>Math.round(100*(typeof v==='number'?v:/^(?:não|nao)?$/i.test(String(v??''))?0:Number(String(v).replace(/\./g,'').replace(',','.'))));
            const aluguel=lanc.aluguel_mes??((c.data_inicio&&mes<=c.data_inicio.slice(0,7))||cent(lanc.aluguel_prop)>0?0:valorNaCompetencia(c,mes,'aluguel_base'));
            const previsto=[aluguel,lanc.aluguel_prop,lanc.cond_mes,lanc.iptu,lanc.bombeiro,lanc.seguro,lanc.outras_taxas].reduce((n,v)=>n+cent(v),299)-cent(lanc.desconto);
            const custos=cent(valorNaCompetencia(c,mes,'taxa_adm_fixa'))+(c.regra_seguro==='N'?cent(lanc.seguro):0);
            if(!b||!/^\d{47}$/.test(b.linha||'')||Number(b.linha.slice(-10))!==b.total||!req.body.linhasRecibo?.length||!req.body.boletoCond||b.total!==req.body.boletoCond.total||b.extra!==req.body.boletoCond.extra||b.vencimento!==req.body.boletoCond.vencimento||
               !Number.isSafeInteger(b.total)||!Number.isSafeInteger(b.extra)||b.total<=0||b.extra<0||b.extra>b.total||lanc.transporte_recebido||
               cent(lanc.cond_mes)!==b.total-b.extra||lanc.cond_prop!=='Não'||!Number.isFinite(valor)||
               cent(valor)!==previsto||!Number.isSafeInteger(custos)||cent(valor)-299<b.total+custos)
              return res.status(409).json({error:'Confira o boleto, o aluguel disponível e a cota do proprietário antes de emitir.'});
        }
        let esperado=c.status_cobranca;
        async function gravar(){
            const q=new URLSearchParams({id:'eq.'+id,user_email:'eq.'+c.user_email,status_cobranca:esperado==null?'is.null':'eq.'+esperado,historico_reajuste:c.historico_reajuste==null?'is.null':'eq.'+c.historico_reajuste,select:'id'});
            if(b)q.set('lancamentos_mensais','eq.'+c.lancamentos_mensais);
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
        const searchCustomer = await fetch(`https://api.asaas.com/v3/customers?cpfCnpj=${cpfInquilino}`, {
            method: 'GET',
            headers: { 'access_token': API_KEY }
        });
        const searchResult = await searchCustomer.json();

        if (searchResult.data && searchResult.data.length > 0) {
            asaasCustomerId = searchResult.data[0].id;
        } else {
            const createCustomer = await fetch('https://api.asaas.com/v3/customers', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'access_token': API_KEY },
                body: JSON.stringify({ name: nomeInquilino, cpfCnpj: cpfInquilino })
            });
            const createResult = await createCustomer.json();
            if (!createCustomer.ok) throw new Error('Falha ao criar cliente no Asaas.');
            asaasCustomerId = createResult.id;
        }

        // 2. Criar a Cobrança no Asaas
        if (estado[mes] === 'aguardando_asaas' || estado[mes+'_url']) return res.status(409).json({error:'O painel já possui fatura. Confira no Asaas.'});
        const linhas = req.body.linhasRecibo;
        let resumo;
        if (linhas !== undefined) {
            if (!Array.isArray(linhas) || !linhas.length || linhas.length>30 ||
                !linhas.every(l=>Array.isArray(l) && l.length===2 && l.every(v=>typeof v==='string' && v.length<=8000)))
                return res.status(400).json({error:'Recibo inválido. Reabra a aba Cobrança.'});
            resumo={nome:nomeInquilino,valor,vencimento,linhas};
        }
        estado[reserva]={inicio:new Date().toISOString(),valor,vencimento};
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
        if (reciboBase64 && emailInquilino) {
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
                     recibo_base64: reciboBase64
                 })
             });
             if (!fila.ok) return res.status(200).json({urlFatura:linkFatura,faturaId:paymentResult.id,aviso:"Fatura criada; falha ao agendar e-mail."});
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
    if (fatura.status!=='RECEIVED' || fatura.refunds?.length) {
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
