import { createHash, timingSafeEqual } from 'node:crypto';
function semEstornoAtivo(p) {
    return p?.refunds == null || (Array.isArray(p.refunds) && p.refunds.every(r=>r?.status==='CANCELLED'));
}
function marcarDivergencia(s,m,p) {
    const k=m+'_divergencia_pagamento', anterior=s[k];
    const atual=anterior && !anterior.resolvida ? anterior : {estadoAnterior:s[m]||null,ocorrencias:[],historico:anterior?[...(anterior.historico||[]),{ocorrencias:anterior.ocorrencias,resolvidaEm:anterior.resolvidaEm}]:[]};
    if(!atual.ocorrencias.some(o=>o.id===p.id))atual.ocorrencias.push({id:p.id,valorCentavos:Math.round(p.value*100),status:p.status,registrado:new Date().toISOString()});
    s[k]=atual; s[m]='divergencia';
}
function estornoIntegralConfirmado(p) {
    const valor=Math.round(p?.value*100);
    return p?.status==='REFUNDED' && Number.isSafeInteger(valor) && valor>0 &&
       Array.isArray(p.refunds) && p.refunds.every(r=>['DONE','CANCELLED'].includes(r?.status)) &&
       p.refunds.reduce((n,r)=>n+(r.status==='DONE'&&Number.isFinite(r.value)&&r.value>0?Math.round(r.value*100):0),0)>=valor;
}
async function consultarPagamentoAtual(id,ref) {
    if(!process.env.ASAAS_API_KEY)throw Error('Asaas sem configuração');
    const r=await fetch('https://api.asaas.com/v3/payments/'+encodeURIComponent(id),{headers:{access_token:process.env.ASAAS_API_KEY},signal:AbortSignal.timeout(7000)});
    if(!r.ok)throw Error('Consulta ao Asaas indisponível');
    const p=await r.json();
    if(p?.id!==id||p.externalReference!==ref)throw Error('Identificação da fatura divergente');
    return p;
}
function creditoValido(p,s,m) {
    const rec=s[m+'_recibo'];
    return p.status==='RECEIVED' && !p.deleted && p.billingType!=='RECEIVED_IN_CASH' && semEstornoAtivo(p) &&
        Number.isFinite(p.value)&&p.value>0 && (!rec||rec.id!==p.id||Math.round(Number(rec.valor)*100)===Math.round((p.originalValue??p.value)*100));
}
export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).send('Método não permitido');

    const esperado = process.env.ASAAS_WEBHOOK_TOKEN;
    if (!esperado) return res.status(503).json({error:'Webhook sem token configurado.'});
    const recebido = req.headers['asaas-access-token'];
    const hash = texto => createHash('sha256').update(texto).digest();
    if (typeof recebido !== 'string' || !timingSafeEqual(hash(recebido),hash(esperado)))
        return res.status(401).json({error:'Webhook não autenticado.'});

    try {
        const payload = req.body;
        const SUPABASE_URL = 'https://uztsmkhlvoemjbbyebcr.supabase.co';
        const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
        const RESEND_KEY = process.env.RESEND_API_KEY;

        const tipos = new Map([['PAYMENT_REFUND_IN_PROGRESS',1],['PAYMENT_PARTIALLY_REFUNDED',2],['PAYMENT_REFUNDED',3]]);
        if(tipos.has(payload?.event)||payload?.event==='PAYMENT_REFUND_DENIED') {
            const p=payload.payment;
            const ref=/^([\w-]+)\|\|(\d{4}-(?:0[1-9]|1[0-2]))$/.exec(p?.externalReference||'');
            if(!ref)return res.status(200).json({received:true,estornoAplicado:false,motivo:'Sem referência MIC'});
            if(!p.id||typeof p.id!=='string')throw Error('Estorno sem fatura');
            const [,id,m]=ref, key=m+'_estorno';
            const url=SUPABASE_URL+'/rest/v1/locacoes';
            const headers={apikey:SUPABASE_KEY,Authorization:'Bearer '+SUPABASE_KEY,'Content-Type':'application/json',Prefer:'return=representation'};
            for(let i=0;i<3;i++){
                const r=await fetch(url+'?id=eq.'+id+'&select=id,status_cobranca',{headers,signal:AbortSignal.timeout(5000)});
                if(!r.ok)throw Error('Consulta indisponível');
                const [c]=await r.json();
                if(!c)throw Error('Contrato não localizado');
                const s=JSON.parse(c.status_cobranca||'{}'), ativo=s[m+'_fatura_id']||s[m+'_recibo']?.id;
                if(!ativo && s[m+'_emissao'])throw Error('Emissão em curso');
                if(ativo?ativo!==p.id:(!p.invoiceUrl||s[m+'_url']!==p.invoiceUrl))
                    return res.status(200).json({received:true,estornoAplicado:false,motivo:'Fatura não vinculada'});
                const anterior=s[key], divergente=s[m+'_divergencia_pagamento']&&!s[m+'_divergencia_pagamento'].resolvida;
                const negado=payload.event==='PAYMENT_REFUND_DENIED';
                if(negado){
                    if(anterior?.id===p.id&&['PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED'].includes(anterior.evento))
                        return res.status(200).json({received:true,estornoAplicado:false,motivo:'Estorno efetivado permanece em conferência'});
                    if(s[m+'_revisao']||s[m+'_emissao']||(!anterior&&!['recebida','aguardando_asaas','divergencia'].includes(s[m])))
                        return res.status(200).json({received:true,estornoAplicado:false,motivo:'Competência exige conferência'});
                    const atual=await consultarPagamentoAtual(p.id,p.externalReference);
                    if(!creditoValido(atual,s,m)){
                        // Nunca confirma com base apenas no evento de negação.
                        s[key]={...(anterior||{}),id:p.id,evento:'PAYMENT_REFUND_IN_PROGRESS',eventoId:payload.id,registrado:new Date().toISOString(),estadoAnterior:anterior?.estadoAnterior||s[m],resolvido:false};
                        s[m]=divergente?'divergencia':'estorno';
                        const q=new URLSearchParams({id:'eq.'+id,status_cobranca:'eq.'+c.status_cobranca,select:'id'});
                        const bloqueio=await fetch(url+'?'+q,{method:'PATCH',headers,body:JSON.stringify({status_cobranca:JSON.stringify(s)}),signal:AbortSignal.timeout(5000)});
                        if(!bloqueio.ok)throw Error('Falha ao registrar pendência de estorno');
                        if((await bloqueio.json()).length!==1)continue;
                        throw Error('Asaas ainda não confirmou crédito livre de estorno');
                    }
                    if(anterior?.evento==='PAYMENT_REFUND_DENIED'&&anterior.resolvido)
                        return res.status(200).json({received:true,estornoAplicado:true,repetido:true});
                    s[key]={...(anterior||{}),id:p.id,evento:'PAYMENT_REFUND_DENIED',eventoId:payload.id,
                        eventoAnterior:anterior?.evento,resolvido:true,resolvidoEm:new Date().toISOString(),estadoAnterior:anterior?.estadoAnterior||s[m]};
                    s[m]=divergente?'divergencia':'recebida';s[m+'_fatura_id']=p.id;
                }else{
                if(anterior?.id===p.id && anterior.resolvido && payload.event==='PAYMENT_REFUND_IN_PROGRESS'){
                    const atual=await consultarPagamentoAtual(p.id,p.externalReference);
                    if(creditoValido(atual,s,m))return res.status(200).json({received:true,estornoAplicado:false,motivo:'Estorno anterior já negado'});
                }
                if(anterior?.id===p.id && !anterior.resolvido && (s[m]==='estorno'||divergente) && tipos.get(anterior.evento)>=tipos.get(payload.event))
                    return res.status(200).json({received:true,estornoAplicado:true,repetido:true});
                s[key]={id:p.id,evento:payload.event,eventoId:payload.id,data:payload.dateCreated,registrado:new Date().toISOString(),
                    estadoAnterior:anterior?.estadoAnterior||s[m]};
                s[m]=divergente?'divergencia':'estorno';s[m+'_fatura_id']=p.id;
                }
                const query=new URLSearchParams({id:'eq.'+id,status_cobranca:'eq.'+c.status_cobranca,select:'id'});
                const patch=await fetch(url+'?'+query,{method:'PATCH',headers,body:JSON.stringify({status_cobranca:JSON.stringify(s)}),signal:AbortSignal.timeout(5000)});
                if(!patch.ok)throw Error('Falha ao registrar estorno');
                if((await patch.json()).length===1)return res.status(200).json({received:true,estornoAplicado:true});
            }
            throw Error('Conflito ao registrar estorno');
        }

        // O recebimento só é reconhecido quando há crédito (ou baixa manual identificada).
        if (payload?.event === 'PAYMENT_RECEIVED' || payload?.event === 'PAYMENT_CONFIRMED') {
            const p=payload.payment;
            const ref=/^([\w-]+)\|\|(\d{4}-(?:0[1-9]|1[0-2]))$/.exec(p?.externalReference||'');
            if(!ref)return res.status(200).json({received:true,baixaAplicada:false,motivo:'Sem referência MIC'});
            if(payload.event==='PAYMENT_CONFIRMED' && p.status!=='RECEIVED')
                return res.status(200).json({received:true,baixaAplicada:false,motivo:'Aguardando crédito'});
            const dinheiro=p.status==='RECEIVED_IN_CASH'||p.billingType==='RECEIVED_IN_CASH';
            if((p.status!=='RECEIVED' && !dinheiro)||p.deleted||!semEstornoAtivo(p)||!p.id||!Number.isFinite(p.value)||p.value<=0)
                return res.status(200).json({received:true,baixaAplicada:false,motivo:'Sem crédito válido'});
            const [,id,mes]=ref;
            const url=SUPABASE_URL+'/rest/v1/locacoes';
            const headers={apikey:SUPABASE_KEY,Authorization:'Bearer '+SUPABASE_KEY,'Content-Type':'application/json',Prefer:'return=representation'};
            for(let tentativa=0;tentativa<3;tentativa++){
                const r=await fetch(url+'?id=eq.'+id+'&select=id,status_cobranca',{headers,signal:AbortSignal.timeout(5000)});
                if(!r.ok)throw Error('Consulta da cobrança indisponível');
                const rows=await r.json();
                if(!Array.isArray(rows)||rows.length!==1)throw Error('Locação não identificada');
                const c=rows[0],s=JSON.parse(c.status_cobranca||'{}');
                if(!s||typeof s!=='object'||Array.isArray(s))throw Error('Histórico inválido');
                if(s[mes+'_revisao']||s[mes+'_emissao'])throw Error('Emissão ou revisão em andamento');
                const idAtivo=s[mes+'_fatura_id'], link=s[mes+'_url'];
                const corresponde=idAtivo?idAtivo===p.id:Boolean(link&&link===p.invoiceUrl);
                if(!corresponde||s[mes]==='transportada'){
                    const k=mes+'_divergencia_pagamento', anterior=s[k];
                    if(anterior?.ocorrencias?.some(o=>o.id===p.id)||(anterior?.historico||[]).some(h=>h.ocorrencias?.some(o=>o.id===p.id))){
                        if(!anterior.resolvida&&anterior.ocorrencias?.some(o=>o.id===p.id))return res.status(200).json({received:true,baixaAplicada:false,divergencia:true,repetido:true});
                        if(estornoIntegralConfirmado(await consultarPagamentoAtual(p.id,p.externalReference)))
                            return res.status(200).json({received:true,baixaAplicada:false,motivo:'Duplicidade já regularizada'});
                    }
                    marcarDivergencia(s,mes,p);
                    const q=new URLSearchParams({id:'eq.'+id,status_cobranca:c.status_cobranca==null?'is.null':'eq.'+c.status_cobranca,select:'id'});
                    const alerta=await fetch(url+'?'+q,{method:'PATCH',headers,body:JSON.stringify({status_cobranca:JSON.stringify(s)}),signal:AbortSignal.timeout(5000)});
                    if(!alerta.ok)throw Error('Banco não registrou divergência');
                    if((await alerta.json()).length===1)return res.status(200).json({received:true,baixaAplicada:false,divergencia:true,motivo:'Pagamento sem vínculo com a fatura ativa'});
                    continue;
                }
                if(!['aguardando_asaas','recebida'].includes(s[mes])||
                    (!idAtivo&&!link)||(idAtivo?idAtivo!==p.id:link!==p.invoiceUrl)){
                    console.warn('Pagamento sem vínculo ativo',id,mes,p.id);
                    return res.status(200).json({received:true,baixaAplicada:false,motivo:'Fatura não vinculada'});
                }
                const recibo=s[mes+'_recibo'];
                if(recibo?.id===p.id&&Math.round(Number(recibo.valor)*100)!==Math.round((p.originalValue??p.value)*100))
                    return res.status(200).json({received:true,baixaAplicada:false,motivo:'Valor divergente'});
                if(s[mes]==='recebida'&&idAtivo===p.id&&(!dinheiro||s[mes+'_dinheiro_id']===p.id))
                    return res.status(200).json({received:true,baixaAplicada:true,repetido:true});
                s[mes]='recebida';s[mes+'_fatura_id']=p.id;
                if(dinheiro)s[mes+'_dinheiro_id']=p.id;
                const q=new URLSearchParams({id:'eq.'+id,status_cobranca:c.status_cobranca==null?'is.null':'eq.'+c.status_cobranca,select:'id'});
                const baixa=await fetch(url+'?'+q,{method:'PATCH',headers,body:JSON.stringify({status_cobranca:JSON.stringify(s)}),signal:AbortSignal.timeout(5000)});
                if(!baixa.ok)throw Error('Banco não confirmou a baixa');
                if((await baixa.json()).length===1)return res.status(200).json({received:true,baixaAplicada:true});
                // Conflito: reler preservando outros meses; sem confirmação, solicitar reentrega.
            }
            throw Error('Conflito persistente na baixa');
        }

        // 2. QUANDO O REPASSE/PIX É LIQUIDADO (Dispara comprovantes por e-mail)
        if (payload?.event === 'TRANSFER_DONE') {
            const transfer = payload.transfer;
            const comprovanteUrl = transfer?.transactionReceiptUrl;
            const valorFmt = transfer?.value ? transfer.value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : '';
            const desc = transfer?.description || '';

            const isCondominio = desc.toLowerCase().includes('condomínio') || desc.toLowerCase().includes('condominio');

            // Cópia sempre para a corretora
            let destinatarios = ['chalfouncorretor@gmail.com'];

            let assunto = isCondominio 
                ? `[Comprovante] Pagamento de Condomínio Realizado - ${desc}`
                : `[Comprovante] Repasse de Locação Realizado - ${desc}`;

            let corpoHtml = `
                <div style="font-family: Arial, sans-serif; max-width: 560px; margin: auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
                    <h2 style="color: #c59b27; margin-bottom: 8px;">M&IC Corretores</h2>
                    <p style="font-size: 15px; color: #1e293b;">
                        ${isCondominio 
                            ? 'O pagamento da <strong>taxa de condomínio</strong> foi liquidado via Pix com sucesso. Segue comprovante para prestação de contas:' 
                            : 'O <strong>repasse de aluguel</strong> foi transferido com sucesso.'}
                    </p>
                    
                    <div style="background: #f8fafc; padding: 14px; border-radius: 6px; margin: 16px 0; border-left: 4px solid #16a34a;">
                        <p style="margin: 0; font-size: 13px; color: #64748b;">Identificação:</p>
                        <p style="margin: 2px 0 10px 0; font-weight: bold; color: #1e293b;">${desc}</p>
                        <p style="margin: 0; font-size: 13px; color: #64748b;">Valor Transferido:</p>
                        <p style="margin: 2px 0 0 0; font-size: 20px; font-weight: 900; color: #16a34a;">${valorFmt}</p>
                    </div>

                    <a href="${comprovanteUrl}" target="_blank" style="display: block; text-align: center; background: #1a1c20; color: #d4af37; padding: 12px; border-radius: 6px; text-decoration: none; font-weight: bold; margin-top: 15px;">
                        📄 Visualizar Comprovante Bancário Oficial
                    </a>
                    
                    <p style="font-size: 12px; color: #94a3b8; margin-top: 20px; text-align: center;">
                        M&IC Gestão Imobiliária • Notificação automática do sistema.
                    </p>
                </div>
            `;

            if (RESEND_KEY && comprovanteUrl) {
                await fetch('https://api.resend.com/emails', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${RESEND_KEY}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        from: 'M&IC Gestão <financeiro@miccorretores.com.br>',
                        to: destinatarios,
                        subject: assunto,
                        html: corpoHtml
                    })
                }).catch(err => console.error("Erro envio Resend:", err));
            }
        }

        return res.status(200).json({ received: true });
    } catch (error) {
        console.error("🚨 ERRO NO WEBHOOK:", error.message);
        return res.status(503).json({error:"Processamento não confirmado. Reentrega necessária."});
    }
}
