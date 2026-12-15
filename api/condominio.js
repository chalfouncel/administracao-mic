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
     throw Error(info.errors?.[0]?.description||'Asaas indisponível ou sem permissão de Pague Contas.');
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
async function acompanhar(){
 const rows=await tabela(campo+'?estado=in.(enviando,pendente)&proxima=lte.'+encodeURIComponent(new Date().toISOString())+'&order=proxima.asc&limit=4');
 await Promise.all(rows.map(async r=>{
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
  validar(['simular','pagar'].includes(acao)&&/^[\w-]+$/.test(contrato||'')&&/^\d{4}-(0[1-9]|1[0-2])$/.test(mes||''),'Seleção inválida.');
  validar(/^Bearer [^ ]+$/.test(auth),'Entre no painel.');
  const user=await chamar(db+'/auth/v1/user',{apikey:key,Authorization:auth});
  const claims=JSON.parse(Buffer.from(auth.split('.')[1],'base64url').toString());
  validar(user.id && user.email && claims.sub===user.id && claims.aal==='aal2','Confirme o segundo fator.');
  const [c]=await tabela('/locacoes?id=eq.'+contrato+'&select=id,ativo,user_email,status_cobranca,lancamentos_mensais');
  validar(c?.ativo==='SIM' && user.email.toLowerCase()===c.user_email.toLowerCase(),'Contrato indisponível.');
  const s=JSON.parse(c.status_cobranca||'{}'),id=s[mes+'_fatura_id'],b=JSON.parse(c.lancamentos_mensais||'{}')[mes]?.boleto_cond;
  validar(s[mes]==='recebida' && id && !s[mes+'_revisao'] && s[mes+'_dinheiro_id']!==id,'Bloqueado até o recebimento do aluguel no Asaas.');
  const [r]=await tabela(campo+'?contrato=eq.'+contrato+'&mes=eq.'+mes);
  validar(r && r.estado==='reservado' && r.fatura===id && r.responsavel.toLowerCase()===user.email.toLowerCase() && b && Number(r.total)===b.total && r.vencimento===b.vencimento,'Reserva inexistente, divergente ou já utilizada.');
  validar(r.vencimento>=hoje(),'Boleto vencido. Confira os encargos e solicite atualização.');
  const codigo=digits(linha);
  validar(codigo.length===47 && Number(codigo.slice(-10))===b.total,'Informe a linha digitável de 47 números com o valor exato do boleto.');
  const p=await banco('/payments/'+encodeURIComponent(id));
  const rev=JSON.parse(c.lancamentos_mensais)[mes]?.reemissao,rec=s[mes+'_recibo'];
  const esperado=rev?.id===id ? rev.previa?.novoTotalCentavos : rec?.id===id ? cents(rec.valor) : null;
  validar(Number.isSafeInteger(esperado) && cents(p.value)===esperado && cents(p.netValue)>=esperado-299,'Valor do aluguel divergente, incompleto ou sem recibo da competência.');
  validar(p.id===id && p.externalReference===contrato+'||'+mes && p.status==='RECEIVED' && !p.deleted && !p.refunds?.length &&
     cents(p.netValue)>=b.total && cents(p.value)-299>=b.total,'Aluguel ainda não recebido integralmente ou insuficiente. Pagamento bloqueado.');
  const sim=await banco('/bill/simulate',{identificationField:codigo}), info=sim.bankSlipInfo;
  validar(info && digits(info.identificationField)===codigo && cents(info.value)===b.total && info.dueDate===r.vencimento &&
     !info.isOverdue && !(info.totalPaidValue>0) && !(info.totalAdditionalValue>0) && !(info.totalDiscountValue>0) && sim.fee===0 &&
     (!sim.minimumScheduleDate || sim.minimumScheduleDate<=hoje()),'Confira valor, vencimento, encargos, tarifa e data permitida. O boleto não foi liberado.');
  const nome=info.beneficiaryName||info.companyName, doc=digits(info.beneficiaryCpfCnpj);
  validar(nome && [11,14].includes(doc.length),'Beneficiário incompleto. Não autorize sem conferir.');
  const ate=acao==='simular'?Date.now()+180000:expira;
  const resumo={usuario:user.id,contrato:String(contrato),mes,ref:r.referencia,nome,doc,valor:b.total,vencimento:r.vencimento,linha:codigo,expira:ate};
  const assinaturaAtual=createHmac('sha256',segredo).update(JSON.stringify(resumo)).digest('hex');
  if(acao==='simular')return res.status(200).json({...resumo,assinatura:assinaturaAtual});
  validar(req.body.confirmar===true && Number.isSafeInteger(ate) && ate>Date.now() && assinatura===assinaturaAtual,'Confirmação vencida ou dados alterados. Confira novamente.');
  const saldo=cents((await banco('/finance/balance')).balance);
  validar(Number.isSafeInteger(saldo) && saldo>=b.total,'Saldo insuficiente.');
  validar(await tabela('/rpc/mic_iniciar_boleto',{ref:r.referencia,hash_linha:hash(codigo),email_usuario:user.email,saldo})===true,'Reserva indisponível.');
  r.estado='enviando';
  try{
    const ordem=await banco('/bill',{identificationField:codigo,externalReference:r.referencia,description:'Condomínio '+contrato+' '+mes});
    validar(ordem.id,'Sem confirmação.');
    await mudar(r,{estado:'pendente',asaas_id:ordem.id});
  }catch{
    await mudar(r,{estado:'conferir'}).catch(()=>{});
    throw Error('Resposta inconclusiva. Confira no Asaas e não repita o pagamento.');
  }
  return res.status(202).json({mensagem:'Ordem registrada. Aguardando confirmação do Asaas.'});
 }catch(e){return res.status(409).json({error:e.message});}
}
