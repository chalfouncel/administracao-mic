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
import {createHash,createHmac} from 'node:crypto';
const db='https://uztsmkhlvoemjbbyebcr.supabase.co';
const api='https://api.asaas.com/v3';
const campo='/mic_boletos_cond';
const digits=s=>String(s??'').replace(/\D/g,'');
const hash=s=>createHash('sha256').update(s).digest('hex');
const cents=v=>Number.isFinite(v)?Math.round(v*100):NaN;
const hoje=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo'}).format(new Date());
function validar(ok,msg){if(!ok)throw Error(msg)}
async function chamar(url,headers,body,method=body?'POST':'GET'){
 const r=await fetch(url,{method,headers:{...headers,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(10000),redirect:'error'});
 if(!r.ok) {
   if(url.startsWith(api)){
     const info=await r.json().catch(()=>({}));
     const erro=Error(info.errors?.[0]?.description||'Asaas indisponível ou sem permissão de Pague Contas.');
     erro.transitorio=r.status===429||r.status>=500;throw erro;
   }
   throw Error('Operação não autorizada ou registro já reservado. Atualize o painel e confira.');
 }
 return r.json();
}
const banco=(path,data)=>chamar(api+path,{access_token:process.env.ASAAS_API_KEY},data);
function tabela(path,data,method){
 const key=process.env.SUPABASE_SERVICE_KEY;
 return chamar(db+'/rest/v1'+path,{apikey:key,Authorization:'Bearer '+key,Prefer:'return=representation'},data,method);
}
async function mudar(r,patch){
 const rows=await tabela(campo+'?referencia=eq.'+r.referencia+'&estado=eq.'+r.estado+'&select=estado',
  {...patch,atualizado:new Date().toISOString(),proxima:new Date(Date.now()+110000).toISOString()},'PATCH');
 validar(rows.length===1,'O registro mudou. Atualize o painel.');
}

const assinar=(dados,secret)=>createHmac('sha256',secret).update(JSON.stringify(dados)).digest('hex');
const linkRecibo=value=>{try{const url=new URL(value);return url.protocol==='https:' && /^(?:[\w-]+\.)*asaas\.com$/.test(url.hostname) && !url.username && !url.password ? url.href:null}catch{return null}};
async function validarAluguel(s,mes,id,contrato,b,rev){
  const p=await banco('/payments/'+encodeURIComponent(id));
  const rec=s[mes+'_recibo'], tarifa=micTarifaLocatario({status_cobranca:JSON.stringify(s)},mes);
  const esperado=rev?.id===id ? rev.previa?.novoTotalCentavos : rec?.id===id ? cents(rec.valor) : b.pos_recebimento?.fatura===id ? b.pos_recebimento.valor_fatura : null;
  validar(Number.isSafeInteger(esperado) && cents(p.value)===esperado && cents(p.netValue)>=(tarifa?esperado-tarifa:b.total),'Valor do aluguel divergente, incompleto ou sem recibo da competência.');
  validar(p.id===id && p.externalReference===contrato+'||'+mes && p.status==='RECEIVED' && !p.deleted && semEstornoAtivo(p) &&
     cents(p.netValue)>=b.total && cents(p.value)-tarifa>=b.total,'Aluguel ainda não recebido integralmente ou insuficiente. Pagamento bloqueado.');
}

async function dadosBoleto(codigo,r){
  validar(codigo.length===47 && Number(codigo.slice(-10))===Number(r.total),'Informe a linha digitável com o valor exato do boleto.');
  const sim=await banco('/bill/simulate',{identificationField:codigo}), info=sim.bankSlipInfo;
  validar(info && digits(info.identificationField)===codigo && cents(info.value)===Number(r.total) && info.dueDate===r.vencimento &&
     !info.isOverdue && !(info.totalPaidValue>0) && !(info.totalAdditionalValue>0) && !(info.totalDiscountValue>0) && sim.fee===0 &&
     (!sim.minimumScheduleDate || sim.minimumScheduleDate<=hoje()),'Confira valor, vencimento, encargos, tarifa e data permitida. O boleto não foi liberado.');
  const nome=info.beneficiaryName||info.companyName, doc=digits(info.beneficiaryCpfCnpj);
  validar(nome && [11,14].includes(doc.length),'Beneficiário incompleto. Não autorize sem conferir.');
  return {nome,doc};
}
const camposVinculo=['id','ativo','user_email','status_cobranca','status_repasse','lancamentos_mensais','cond_boleto','data_inicio','aluguel_base','taxa_adm_fixa','historico_reajuste','regra_seguro','regra_condominio','pix_proprietario','titular_pix','cpf_inquilino'];
function centavoLanc(v){
 if(v==null||v===''||/^(?:não|nao)$/i.test(String(v)))return 0;
 const n=typeof v==='number'?v:Number(String(v).replace(/\./g,'').replace(',','.'));
 validar(Number.isFinite(n)&&n>=0&&Number.isSafeInteger(cents(n)),'Lançamento inválido.');return cents(n);
}
function valorCompetenciaVinculo(c,mes,campo){
 const posterior=String(c.historico_reajuste||'').split('\n').filter(x=>x.startsWith('IGPM_V1 ')).map(x=>JSON.parse(x.slice(8))).find(x=>x.vigencia>mes);
 return posterior?posterior.antes[campo]:c[campo];
}
async function vincularRecebido(c,contrato,mes,body,user,segredo){
 const s=JSON.parse(c.status_cobranca||'{}'),rp=JSON.parse(c.status_repasse||'{}'),l=JSON.parse(c.lancamentos_mensais||'{}')[mes]||{},id=s[mes+'_fatura_id'];
 validar(c.cond_boleto===true&&s[mes]==='recebida'&&id&&s[mes+'_dinheiro_id']!==id&&!s[mes+'_revisao']&&!s[mes+'_emissao']&&!l.boleto_cond&&!l.reemissao&&!l.transporte_recebido,'Selecione retenção de boleto, fatura recebida e sem revisão ou vínculo.');
 validar(!Object.keys(rp).some(k=>(k===mes||k.startsWith(mes+'_'))&&rp[k]&&rp[k]!=='pendente'),'Já há histórico de repasse. Operação bloqueada.');
 const [fila,reservas]=await Promise.all([tabela('/mic_fila_repasse?contrato=eq.'+contrato+'&mes=eq.'+mes+'&select=contrato'),tabela(campo+'?contrato=eq.'+contrato+'&mes=eq.'+mes+'&select=contrato')]);
 validar(!fila.length&&!reservas.length,'Repasse ou boleto já reservado. Operação bloqueada.');
 const fonte=body.fonte;
 validar(['outras_taxas','cond_mes'].includes(fonte),'Selecione o lançamento que contém a antecipação.');
 const adiantado=centavoLanc(l[fonte]);
 validar(adiantado>0&&centavoLanc(l.cond_prop)===0&&(fonte==='cond_mes'||centavoLanc(l.cond_mes)===0),'Antecipação não identificada de forma inequívoca, ou condomínio proporcional presente.');
 const {total,extra,vencimento}=body,linha=digits(body.linha);
 validar(Number.isSafeInteger(total)&&total>0&&Number.isSafeInteger(extra)&&extra>=0&&extra<=total&&/^\d{4}-\d{2}-\d{2}$/.test(vencimento||'')&&vencimento>=hoje(),'Confira os valores e o vencimento.');
 const aluguel=l.aluguel_mes??((c.data_inicio&&mes<=c.data_inicio.slice(0,7))||(!/^(?:não|nao)?$/i.test(String(l.aluguel_prop??'')))?0:valorCompetenciaVinculo(c,mes,'aluguel_base'));
 const principal=[aluguel,l.aluguel_prop,l.cond_prop,l.cond_mes,l.iptu,l.bombeiro,l.seguro,l.outras_taxas].reduce((n,v)=>n+centavoLanc(v),0)-centavoLanc(l.desconto);
 const diferenca=total-extra-adiantado;
 const micBruto=centavoLanc(valorCompetenciaVinculo(c,mes,'taxa_adm_fixa'))+(c.regra_seguro==='N'?centavoLanc(l.seguro):0),mic=micBruto-diferenca,prop=principal-mic-total;
 validar(!l.compensacao_cond&&Number.isSafeInteger(principal)&&principal>0&&Number.isSafeInteger(mic)&&mic>=0&&Number.isSafeInteger(prop)&&prop>=0&&(prop===0||c.pix_proprietario),'A diferença excede o saldo da M&IC, há compensação anterior ou o saldo do proprietário é insuficiente. Confira manualmente.');
 const [ano,mesNum]=mes.split('-').map(Number),destino=new Date(Date.UTC(ano,mesNum,1)).toISOString().slice(0,7);
 if(diferenca!==0){
   const seguinte=JSON.parse(c.lancamentos_mensais||'{}')[destino]||{};
   validar(/^\d{11}$/.test(digits(c.cpf_inquilino))&&!s[destino+'_fatura_id']&&!s[destino+'_url']&&!s[destino+'_emissao']&&!s[destino+'_revisao']&&(!s[destino]||s[destino]==='pendente')&&!seguinte.compensacao_cond&&!seguinte.transporte_recebido&&!seguinte.reemissao,'Próxima competência indisponível para compensação automática. Confira manualmente.');
   const futuras=await banco('/payments?externalReference='+encodeURIComponent(contrato+'||'+destino)+'&limit=100');
   validar(Array.isArray(futuras.data)&&!futuras.hasMore&&futuras.data.every(f=>f.deleted||f.status==='REFUNDED'),'Já existe cobrança no Asaas na competência seguinte. Compensação bloqueada.');
 }
 const [p,list,benef,saldo,reserva]=await Promise.all([banco('/payments/'+encodeURIComponent(id)),banco('/payments?externalReference='+encodeURIComponent(contrato+'||'+mes)+'&limit=100'),dadosBoleto(linha,{total,vencimento}),banco('/finance/balance'),tabela('/rpc/mic_saldo_cond',{})]);
 const rec=s[mes+'_recibo'],tarifa=micTarifaLocatario(c,mes);
 validar(p.id===id&&p.externalReference===contrato+'||'+mes&&p.status==='RECEIVED'&&!p.deleted&&p.billingType!=='RECEIVED_IN_CASH'&&semEstornoAtivo(p)&&cents(p.value)===principal+tarifa&&cents(p.netValue)>=(tarifa?principal:total)&&(!rec||rec.id===id&&cents(rec.valor)===principal+tarifa),'Fatura original, valor ou crédito divergente.');
 validar(Array.isArray(list.data)&&!list.hasMore&&list.data.filter(x=>!x.deleted&&['RECEIVED','CONFIRMED','RECEIVED_IN_CASH'].includes(x.status)).length===1&&list.data.some(x=>x.id===id&&x.status==='RECEIVED'),'Mais de uma fatura paga/confirmada ou consulta incompleta.');
 validar(Number.isSafeInteger(cents(saldo.balance))&&Number.isSafeInteger(Number(reserva))&&cents(saldo.balance)>=(tarifa?principal:cents(p.netValue))+Number(reserva),'Saldo disponível insuficiente considerando as demais reservas.');
 const politica=micPoliticaTaxa(c,mes);
 const taxasPrevistas=politica?micRatearTaxas(prop,mic,total,politica.processamento+micProcessamentoTransportado(l),micAssinaturaPrevista(c,mes,politica,rp),cents(p.value)-cents(p.netValue)):null;
 const snap=Object.fromEntries(camposVinculo.map(k=>[k,c[k]]));
 const marcador={fatura:id,fonte,adiantado,valor_fatura:principal+tarifa,mic,mic_bruto:micBruto,proprietario:prop,diferenca,politica:'mic_v1',...(diferenca!==0?{destino,cpf:digits(c.cpf_inquilino)}:{})};
 const boleto={total,extra,vencimento,linha,pos_recebimento:marcador};
 const expira=body.acao==='simular_vinculo_recebido'?Date.now()+300000:body.expira;
 const resumo={contrato,mes,usuario:user.id,boleto,benef,expira,snapshot:hash(JSON.stringify(snap)),taxasPrevistas};
 const assinatura=assinar(resumo,segredo);
 if(body.acao==='simular_vinculo_recebido')return {boleto,benef,expira,assinatura,principal,taxasPrevistas};
 validar(body.confirmar===true&&Number.isSafeInteger(expira)&&expira>Date.now()&&body.assinatura===assinatura&&(marcador.diferenca===0||body.confirmarDiferenca===true),'Confirmação vencida, dados alterados ou diferença não autorizada.');
 return tabela('/rpc/mic_vincular_boleto_recebido',{p_contrato:contrato,p_mes:mes,p_usuario:user.id,p_email:user.email,p_esperado:snap,p_boleto:boleto,p_beneficiario:benef});
}

async function autorizar(body,user,mes,segredo){
 const ids=body.ids;
 validar(body.confirmar===true && Array.isArray(ids) && ids.length>0 && ids.every(id=>typeof id==='string'&&/^[\w-]+$/.test(id)) && new Set(ids).size===ids.length,'Seleção de repasse inválida.');
 const boletos={};
 for(const item of (Array.isArray(body.boletos)?body.boletos:[])){
   const {usuario,contrato,mes:mesItem,ref,nome,doc,valor,vencimento,linha,expira,assinatura}=item;
   const dados={usuario,contrato,mes:mesItem,ref,nome,doc,valor,vencimento,linha,expira};
   validar(usuario===user.id&&mesItem===mes&&ids.includes(contrato)&&Number.isSafeInteger(expira)&&expira>Date.now()&&assinar(dados,segredo)===assinatura,'Conferência expirada ou alterada. Consulte os boletos novamente.');
   boletos[contrato]=dados;
 }
 return tabela('/rpc/mic_autorizar_repasse_boleto',{usuario:user.id,email_usuario:user.email,ids,competencia:mes,coletivo:body.coletivo===true,boletos});
}
async function comprovantes(c,r,b,id,mes){
 const status=JSON.parse(c.status_repasse||'{}');
 validar(b && r?.estado==='pago' && r.fatura===id && status[mes]==='recebida','Aguarde a confirmação do repasse e do boleto.');
 const prop=status[mes+'_prop_asaas_id'];
 const [boleto,pix]=await Promise.all([
   banco('/bill/'+encodeURIComponent(r.asaas_id)),
   prop ? banco('/transfers/'+encodeURIComponent(prop)) : Promise.resolve(null)
 ]);
 validar(boleto.status==='PAID'&&boleto.id===r.asaas_id&&boleto.externalReference===r.referencia&&cents(boleto.value)===Number(r.total)
   &&hash(digits(boleto.identificationField))===r.linha_hash,'Pagamento do boleto não confirmado.');
 validar(!prop||(pix?.id===prop&&pix.status==='DONE'),'Repasse ao proprietário não confirmado.');
 const linkBoleto=linkRecibo(boleto.transactionReceiptUrl)||linkRecibo(r.comprovante), linkPix=linkRecibo(pix?.transactionReceiptUrl);
 validar(linkBoleto&&(!prop||linkPix),'Aguarde o Asaas disponibilizar os comprovantes.');
 const taxas=status[mes+'_taxas_v2'];
 if(taxas)validar(cents(pix?.value??0)===taxas.proprietario,'Comprovante do repasse diverge do rateio registrado.');
 return {boleto:linkBoleto,pix:linkPix,total:r.total,valorRepasse:pix?.value??0,...(taxas?{taxas}: {})};
}
async function enviarAutorizado(r){
 const [c]=await tabela('/locacoes?id=eq.'+r.contrato+'&select=ativo,user_email,status_cobranca,status_repasse,lancamentos_mensais');
 const rep=JSON.parse(c?.status_repasse||'{}');
 if(rep[r.mes]!=='recebida')return mudar(r,{estado:'autorizado'});
 const s=JSON.parse(c.status_cobranca||'{}'),l=JSON.parse(c.lancamentos_mensais||'{}')[r.mes],a=r.autorizacao;
 let saldo;
 try{
   validar(c.ativo==='SIM' && c.user_email.toLowerCase()===r.responsavel.toLowerCase()
     && s[r.mes]==='recebida' && s[r.mes+'_fatura_id']===r.fatura && s[r.mes+'_dinheiro_id']!==r.fatura
     && !s[r.mes+'_revisao'] && a?.linha===l?.boleto_cond?.linha && r.vencimento>=hoje(),'Autorização divergente ou boleto vencido.');
   await validarAluguel(s,r.mes,r.fatura,r.contrato,l.boleto_cond,l.reemissao);
   const atual=await dadosBoleto(a.linha,r);
   validar(atual.nome===a.nome&&atual.doc===a.doc,'Dados do beneficiário alterados.');
   saldo=cents((await banco('/finance/balance')).balance);
   const reserva=await tabela('/rpc/mic_saldo_cond',{});
   if(!Number.isSafeInteger(saldo)||saldo<Number(reserva))return mudar(r,{estado:'autorizado'});
 }catch(e){return mudar(r,{estado:e.transitorio||e.name==='TimeoutError'||e.name==='AbortError'||e instanceof TypeError?'autorizado':'revisar_autorizacao'});}
 try{
   validar(await tabela('/rpc/mic_enviar_boleto_autorizado',{ref:r.referencia,hash_linha:hash(a.linha),saldo})===true,'Reserva indisponível.');
 }catch{return;}
 r.estado='enviando';
 await enviarOrdem(r,a.linha).catch(()=>{});
}
async function enviarOrdem(r,codigo){
 try{
   const ordem=await banco('/bill',{identificationField:codigo,externalReference:r.referencia,description:'Condomínio '+r.contrato+' '+r.mes});
   validar(ordem.id,'Sem confirmação.');
   await mudar(r,{estado:'pendente',asaas_id:ordem.id});
 }catch{
   await mudar(r,{estado:'conferir'}).catch(()=>{});
   throw Error('Resposta inconclusiva. Confira no Asaas e não repita o pagamento.');
 }
}

async function acompanhar(){
 const rows=await tabela(campo+'?estado=in.(autorizado,enviando,pendente)&proxima=lte.'+encodeURIComponent(new Date().toISOString())+'&order=proxima.asc&limit=4');
 await Promise.all(rows.map(async r=>{
    if(r.estado==='autorizado')return enviarAutorizado(r);
    if(!r.asaas_id) return mudar(r,{estado:'conferir'});
    let p;
    try {p=await banco('/bill/'+encodeURIComponent(r.asaas_id))} catch {return mudar(r,{estado:'pendente'})}
    const confere=p.id===r.asaas_id && p.externalReference===r.referencia && hash(digits(p.identificationField))===r.linha_hash && cents(p.value)===Number(r.total);
    const estado=!confere?'conferir':p.status==='PAID'?'pago':['PENDING','BANK_PROCESSING','AWAITING_CHECKOUT_RISK_ANALYSIS_REQUEST'].includes(p.status)?'pendente':'conferir';
    await mudar(r,{estado,comprovante:estado==='pago' && /^https:\/\/(?:[\w-]+\.)*asaas\.com\//i.test(p.transactionReceiptUrl)?p.transactionReceiptUrl:null});
 }));
 return {consultados:rows.length};
}
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');
 if(req.method!=='POST')return res.status(405).json({error:'Use POST.'});
 const {acao,contrato,mes,linha,assinatura,expira}=req.body||{};
 const auth=req.headers.authorization||'',key=process.env.SUPABASE_SERVICE_KEY;
 const segredo=process.env.REPASSE_WORKER_SECRET;
 try{
  validar(key && process.env.ASAAS_API_KEY && segredo?.length>=32,'Configuração incompleta.');
  if(acao==='acompanhar'){
    if(auth!=='Bearer '+segredo)return res.status(403).json({error:'Acesso negado.'});
    return res.status(200).json(await acompanhar());
  }
  validar(['simular','pagar','simular_repasse','autorizar_repasse','comprovantes','conferir_cadastro','simular_vinculo_recebido','vincular_recebido'].includes(acao)&& (acao==='autorizar_repasse'||/^[\w-]+$/.test(contrato||''))&&/^\d{4}-(0[1-9]|1[0-2])$/.test(mes||''),'Seleção inválida.');
  validar(/^Bearer [^ ]+$/.test(auth),'Entre no painel.');
  const user=await chamar(db+'/auth/v1/user',{apikey:key,Authorization:auth});
  const claims=JSON.parse(Buffer.from(auth.split('.')[1],'base64url').toString());
  validar(user.id && user.email && claims.sub===user.id && claims.aal==='aal2','Confirme o segundo fator.');
  if(acao==='autorizar_repasse') return res.status(200).json(await autorizar(req.body,user,mes,segredo));
  const [c]=await tabela('/locacoes?id=eq.'+contrato+'&select='+camposVinculo.join(','));

  validar(c?.ativo==='SIM' && user.email.toLowerCase()===c.user_email.toLowerCase(),'Contrato indisponível.');
  if(['simular_vinculo_recebido','vincular_recebido'].includes(acao))return res.status(200).json(await vincularRecebido(c,contrato,mes,req.body,user,segredo));
  if(acao==='conferir_cadastro'){
    validar(Number.isSafeInteger(req.body.total)&&req.body.total>0&&/^\d{4}-\d{2}-\d{2}$/.test(req.body.vencimento||'')
      &&req.body.vencimento>=hoje(),'Confira o valor e o vencimento do boleto.');
    return res.status(200).json(await dadosBoleto(digits(linha),req.body));
  }
  const s=JSON.parse(c.status_cobranca||'{}'),id=s[mes+'_fatura_id'],b=JSON.parse(c.lancamentos_mensais||'{}')[mes]?.boleto_cond;
  validar(s[mes]==='recebida' && id && !s[mes+'_revisao'] && s[mes+'_dinheiro_id']!==id,'Bloqueado até o recebimento do aluguel no Asaas.');
  const [r]=await tabela(campo+'?contrato=eq.'+contrato+'&mes=eq.'+mes);
  if(acao==='comprovantes')return res.status(200).json(await comprovantes(c,r,b,id,mes));
  if(acao==='simular_repasse' && r?.fatura===id && ['pago','autorizado','enviando','pendente'].includes(r.estado))
    return res.status(200).json({jaAutorizado:true});
  validar(r && (r.estado==='reservado'||(acao==='simular_repasse'&&r.estado==='revisar_autorizacao')) && r.fatura===id && r.responsavel.toLowerCase()===user.email.toLowerCase() && b && Number(r.total)===b.total && r.vencimento===b.vencimento,'Reserva inexistente, divergente ou já utilizada.');
  validar(r.vencimento>=hoje(),'Boleto vencido. Confira os encargos e solicite atualização.');
  if(b.linha && acao==='pagar')throw Error('Autorize o boleto junto do repasse.');
  const codigo=digits(linha);
  await validarAluguel(s,mes,id,contrato,b,JSON.parse(c.lancamentos_mensais||'{}')[mes]?.reemissao);
  const {nome,doc}=await dadosBoleto(codigo,r);
  if(acao==='simular_repasse')validar(b.linha===codigo,'Use a linha digitável vinculada à cobrança.');
  const ate=acao.startsWith('simular')?Date.now()+300000:expira;
  const resumo={usuario:user.id,contrato:String(contrato),mes,ref:r.referencia,nome,doc,valor:b.total,vencimento:r.vencimento,linha:codigo,expira:ate};
  const assinaturaAtual=assinar(resumo,segredo);
  if(acao.startsWith('simular'))return res.status(200).json({...resumo,assinatura:assinaturaAtual});
  validar(req.body.confirmar===true && Number.isSafeInteger(ate) && ate>Date.now() && assinatura===assinaturaAtual,'Confirmação vencida ou dados alterados. Confira novamente.');
  const saldo=cents((await banco('/finance/balance')).balance);
  validar(Number.isSafeInteger(saldo) && saldo>=b.total,'Saldo insuficiente.');
  validar(await tabela('/rpc/mic_iniciar_boleto',{ref:r.referencia,hash_linha:hash(codigo),email_usuario:user.email,saldo})===true,'Reserva indisponível.');
  r.estado='enviando';
  await enviarOrdem(r,codigo);
  return res.status(202).json({mensagem:'Ordem registrada. Aguardando confirmação do Asaas.'});
 }catch(e){return res.status(409).json({error:e.message});}
}
