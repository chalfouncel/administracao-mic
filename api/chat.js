export default async function handler(req, res) {
    if(req.body?.acao==='mic_whatsapp') return waHandler(req,res);
    // ==========================================
    // 1. TRAVA DE SEGURANÇA (Adicionado agora)
    // ==========================================
    const origin = req.headers.origin || req.headers.referer || '';
    
    // IMPORTANTE: Substitua 'seusite.vercel.app' pelo link real da sua aplicação na Vercel
    if (!origin.includes("adm.miccorretores.com.br") && !origin.includes("localhost")) {
        return res.status(403).json({ error: "Acesso não autorizado. Tentativa bloqueada." });
    }

    // ==========================================
    // 2. SEU CÓDIGO ORIGINAL CONTINUA AQUI
    // ==========================================
    // if (req.method !== 'POST') { ... }
    // const prompt = req.body.message;
    // ...
}

/* M&IC Mensagens - module isolated from billing, transfers and existing chat.
   No request to Asaas, no financial mutation, no browser credentials.
   Preview (including Vercel Preview) cannot transmit messages. */
import {createHash,timingSafeEqual} from 'node:crypto';
const WA_DB='https://uztsmkhlvoemjbbyebcr.supabase.co';
const WA_ENDPOINT='https://mic-mensagens.vercel.app';
const WA_TYPES=['cobranca','link','vencimento','atraso','confirmacao','repasse'];
const WA_TEMPLATES={
 cobranca:'cobranca_detalhada_locacao',link:'link_pagamento_locacao',vencimento:'cobranca_vencimento_locacao',
 atraso:'aviso_atraso_locacao',confirmacao:'pagamento_confirmado_locacao',repasse:'repasse_confirmado_locacao'
};
const WA_DEFAULT={antes:false,dia:false,atraso:false,confirmacao:false,diasAntes:3,diasAtraso:1,hora:'09:00'};
const WA_SHA=s=>createHash('sha256').update(s).digest('hex');
const WA_FAIL=(code,msg)=>{throw Object.assign(new Error(msg),{status:code})};
const WA_EQ=(x,y)=>typeof x==='string'&&typeof y==='string'&&Buffer.byteLength(x)===Buffer.byteLength(y)&&timingSafeEqual(Buffer.from(x),Buffer.from(y));
const WA_LIVE=()=>process.env.WHATSAPP_ENABLED==='true'&&process.env.VERCEL_ENV==='production';
const WA_AUTO=()=>WA_LIVE()&&process.env.WHATSAPP_AUTO_ENABLED==='true'&&process.env.WHATSAPP_AUTO_VALIDATED==='true';
const WA_CFG=()=>process.env.MIC_MENSAGENS_URL===WA_ENDPOINT&&typeof process.env.MIC_MENSAGENS_KEY==='string'&&process.env.MIC_MENSAGENS_KEY.length>=32;
const WA_TEMPLATE_OK=t=>(process.env.WHATSAPP_TEMPLATES_ENABLED||'').split(',').map(x=>x.trim()).includes(t);
const WA_DATE=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo'}).format(new Date());
const WA_HOUR=()=>new Intl.DateTimeFormat('en-GB',{timeZone:'America/Sao_Paulo',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
const WA_CENTS=n=>Number.isFinite(n)?Math.round(n*100):NaN;
const WA_BR=n=>(n/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const WA_TEXT=v=>String(v??'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim();
function waPhone(raw){
 let n=String(raw??'').replace(/\D/g,'');
 if(n.length===10||n.length===11)n='55'+n;
 if(!/^55[1-9]\d[2-9]\d{7,8}$/.test(n))WA_FAIL(409,'Telefone brasileiro ausente ou invalido no contrato.');
 return n;
}
function waObject(v){try{const j=typeof v==='string'?JSON.parse(v||'{}'):v||{};if(!j||Array.isArray(j)||typeof j!=='object')throw Error();return j}catch{WA_FAIL(409,'Registro financeiro indisponivel para consulta.');}}
function waIso(d){return typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&new Date(d+'T00:00:00Z').toString()!=='Invalid Date'&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d}
function waLink(v){try{const u=new URL(v);return u.protocol==='https:'&&/^(?:[\w-]+\.)*asaas\.com$/.test(u.hostname)&&!u.username&&!u.password&&/^\/i\/[A-Za-z0-9_-]+\/?$/.test(u.pathname)&&!u.search&&!u.hash?u.href:null}catch{return null}}
function waMoney(s){const t=String(s??'').replace(/\s/g,'').replace('R$','').replace('−','-');if(!/^-?(?:\d+|\d{1,3}(?:\.\d{3})+),\d{2}$/.test(t))return NaN;return WA_CENTS(Number(t.replace(/\./g,'').replace(',','.')))}
function waSettings(s){
 if(!s||['antes','dia','atraso','confirmacao'].some(k=>typeof s[k]!=='boolean')||!Number.isInteger(s.diasAntes)||s.diasAntes<1||s.diasAntes>10||!Number.isInteger(s.diasAtraso)||s.diasAtraso<1||s.diasAtraso>15||!/^([01]\d|2[0-3]):00$/.test(s.hora))WA_FAIL(400,'Configuracao de notificacoes invalida.');
 return Object.fromEntries(Object.keys(WA_DEFAULT).map(k=>[k,s[k]]));
}
function waDraft(c,mes,tipo,today=WA_DATE()){
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)||!WA_TYPES.includes(tipo))WA_FAIL(400,'Competencia ou tipo invalido.');
 const s=waObject(c.status_cobranca),r=waObject(c.status_repasse);
 if(c.ativo!=='SIM'||s[mes+'_emissao']||s[mes+'_revisao']||['divergencia','estorno','transportada'].includes(s[mes]))WA_FAIL(409,'Contrato ou cobranca em revisao; mensagem bloqueada.');
 const id=s[mes+'_fatura_id'],rec=s[mes+'_recibo'],url=waLink(s[mes+'_url']);
 if(typeof id!=='string'||!id||!/^[A-Za-z0-9_-]{4,128}$/.test(id)||s[mes+'_dinheiro_id']===id||s[mes+'_divergencia_pagamento']&&!s[mes+'_divergencia_pagamento'].resolvida||s[mes+'_estorno']&&!s[mes+'_estorno'].resolvido)WA_FAIL(409,'Sem fatura Asaas vinculada; mensagem bloqueada.');
 const role=tipo==='repasse'?'proprietario':'inquilino';
 const nome=WA_TEXT(c[role]),to=waPhone(c['telefone_'+role]),imovel=WA_TEXT(c.endereco);
 if(!nome||!imovel)WA_FAIL(409,'Cadastro incompleto.');
 const unpaid=s[mes]==='aguardando_asaas',paid=s[mes]==='recebida';
 if(['confirmacao','repasse'].includes(tipo)?!paid:!unpaid)WA_FAIL(409,'Status da cobranca nao permite este aviso.');
 let parameters,message,event=tipo, template=WA_TEMPLATES[tipo];
 if(tipo==='repasse'){
  if(r[mes]!=='recebida'||r[mes+'_prop']!=='pago'||typeof r[mes+'_prop_asaas_id']!=='string'||!r[mes+'_prop_asaas_id'])WA_FAIL(409,'Repasse ao proprietario ainda nao confirmado.');
  parameters=[nome,imovel,mes];message='O repasse referente ao imovel '+imovel+', competencia '+mes+', foi confirmado no sistema.';
 }else{
  if(!rec||rec.id!==id||rec.link!==s[mes+'_url']||!waIso(rec.vencimento)||!Number.isSafeInteger(WA_CENTS(rec.valor))||rec.valor<=0||!url)WA_FAIL(409,'Recibo original incompleto; consulte a cobranca existente. Nenhum valor sera recalculado.');
  const valor=WA_BR(WA_CENTS(rec.valor)),data=rec.vencimento.split('-').reverse().join('/');
  if(tipo==='vencimento'&&today>rec.vencimento)WA_FAIL(409,'Vencimento ja passou; utilize aviso de atraso.');
  if(tipo==='atraso'&&today<=rec.vencimento)WA_FAIL(409,'Cobranca ainda nao vencida.');
  if(tipo==='cobranca'){
   if(!Array.isArray(rec.linhas)||!rec.linhas.length||rec.linhas.length>30||rec.linhas.some(l=>!Array.isArray(l)||l.length!==2||!WA_TEXT(l[0])||!Number.isSafeInteger(waMoney(l[1]))))WA_FAIL(409,'Discriminacao original indisponivel.');
   if(rec.linhas.reduce((n,l)=>n+waMoney(l[1]),0)!==WA_CENTS(rec.valor))WA_FAIL(409,'Discriminacao nao confere com o total da fatura.');
   const detalhes=rec.linhas.map(l=>WA_TEXT(l[0])+': '+WA_TEXT(l[1])).join('; ');
   parameters=[nome,imovel,mes,data,detalhes,valor,url];message='Cobranca '+mes+' - '+imovel+' - vencimento '+data+' - '+detalhes+' - Total '+valor+' - Fatura '+url;
  }else if(tipo==='link'){
   parameters=[nome,imovel,mes,valor,url];message='Link da fatura '+mes+' - '+imovel+' - '+valor+' - '+url;
  }else if(tipo==='vencimento'){
   event=today===rec.vencimento?'vencimento_dia':'vencimento_antes';
   parameters=[nome,imovel,data,valor];message='O aluguel do imovel '+imovel+' vence em '+data+', no valor de '+valor+'. Se ja pagou, desconsidere.';
  }else if(tipo==='atraso'){
   parameters=[nome,imovel,mes,data,url];message='Ate o momento o sistema nao identificou o pagamento da competencia '+mes+', vencida em '+data+'. Confira a fatura '+url+'. Se ja pagou, desconsidere.';
  }else{
   parameters=[nome,imovel,mes,valor];message='O recebimento do aluguel '+mes+' - '+imovel+' - '+valor+' foi confirmado no sistema.';
  }
 }
 if(parameters.some(x=>typeof x!=='string'||!x||x.length>1024))WA_FAIL(409,'Dados excedem limite de parametro da central; revise o cadastro.');
 const key='locacao:'+WA_SHA(JSON.stringify([String(c.id),mes,id,event]));
 const fingerprint=WA_SHA(JSON.stringify([key,to,template,parameters]));
 return {contrato:String(c.id),fatura:id,mes,tipo,event,role,nome,to,template,parameters,message:'Ola, '+nome+'. '+message,key,fingerprint,estimativa:null,ready:WA_TEMPLATE_OK(template)};
}
async function waFetch(url,headers,method='GET',body){
 let r;try{r=await fetch(url,{method,headers:{...headers,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(9000)})}catch{WA_FAIL(503,'Servico temporariamente indisponivel.')}
 if(!r.ok)WA_FAIL(r.status===401||r.status===403?403:503,'Consulta ou gravacao de WhatsApp indisponivel.');
 return r.json().catch(()=>WA_FAIL(503,'Resposta invalida.'));
}
function waDb(path,method='GET',body){
 const key=process.env.SUPABASE_SERVICE_KEY;
 if(!key)WA_FAIL(503,'Banco da integracao nao configurado.');
 return waFetch(WA_DB+'/rest/v1/'+path,{apikey:key,Authorization:'Bearer '+key,Prefer:'return=representation'},method,body);
}
async function waUser(req){
 const a=req.headers.authorization,k=process.env.SUPABASE_SERVICE_KEY;
 if(typeof a!=='string'||!a.startsWith('Bearer ')||!k)WA_FAIL(401,'Sessao necessaria.');
 const u=await waFetch(WA_DB+'/auth/v1/user',{apikey:k,Authorization:a});
 let claims;try{claims=JSON.parse(Buffer.from(a.split('.')[1],'base64url').toString('utf8'))}catch{}; if(!u.id||!u.email||claims?.sub!==u.id||claims?.aal!=='aal2')WA_FAIL(403,'Sessao com verificacao em duas etapas necessaria.');
 return u;
}
async function waContract(id,email){
 if(!/^\d{1,18}$/.test(String(id)))WA_FAIL(400,'Contrato invalido.');
 const a=await waDb('locacoes?'+new URLSearchParams({id:'eq.'+id,select:'id,ativo,user_email,inquilino,telefone_inquilino,proprietario,telefone_proprietario,endereco,status_cobranca,status_repasse'}));
 const c=a[0];if(!c||String(c.user_email).toLowerCase()!==email.toLowerCase())WA_FAIL(403,'Contrato nao autorizado.');
 return c;
}
async function waPref(c,role){
 const a=await waDb('mic_loc_whatsapp_config?'+new URLSearchParams({contrato:'eq.'+c.id,papel:'eq.'+role,owner_email:'eq.'+c.user_email}));
 return a[0]||null;
}
function waHasConsent(p,d){return !!(p?.consentido&&p.telefone===d.to&&p.nome===d.nome&&p.evidencia)}
async function waHistory(c){
 return waDb('rpc/mic_loc_whatsapp_historico','POST',{p_contrato:String(c.id),p_email:c.user_email});
}
async function waSend(c,d,source){
 if(!WA_LIVE()||!WA_CFG()||!d.ready||source==='automatico'&&!WA_AUTO())WA_FAIL(409,'Disparos desativados ou modelo ainda nao liberado.');
 const p=await waPref(c,d.role);
 if(!waHasConsent(p,d))WA_FAIL(409,'Consentimento do destinatario ausente ou desatualizado.');
 const rec={chave:d.key,contrato:d.contrato,fatura:d.fatura,competencia:d.mes,tipo:d.tipo,evento:d.event,papel:d.role,owner_email:c.user_email,nome:d.nome,telefone:d.to,origem:source,template:d.template,fingerprint:d.fingerprint,status:'pendente',custo_estimado:d.estimativa};
 let reservation=await waDb('rpc/mic_loc_whatsapp_reservar','POST',{p_registro:rec});
 if(!reservation?.reserved)return {duplicate:true,status:'pendente',message:'Mensagem ja registrada. Consulte o historico; nao reenviar.'};
 // Reservation is unique and persistent. Even timeout never retries automatically.
 let patch={status:'pendente',erro:'Resultado indeterminado; nao reenviar automaticamente.'};
 try{
   const r=await fetch(WA_ENDPOINT+'/api/send',{method:'POST',headers:{'Content-Type':'application/json','x-internal-key':process.env.MIC_MENSAGENS_KEY,'x-idempotency-key':d.key},body:JSON.stringify({sender:'mic',to:d.to,templateName:d.template,parameters:d.parameters}),signal:AbortSignal.timeout(22000),redirect:'error'});
   const x=await r.json().catch(()=>null);
   if(r.ok&&x?.ok===true&&typeof x.messageId==='string'&&x.messageId)patch={status:'pendente',central_id:x.messageId,erro:null,custo_estimado:Number.isFinite(x.estimatedCostBrl)&&x.estimatedCostBrl>=0?x.estimatedCostBrl:d.estimativa};
   else if([400,401,403,429,503].includes(r.status)&&x?.code&& !['STORAGE_UNAVAILABLE','INTERNAL_ERROR'].includes(x.code))patch={status:'falha',erro:'Central recusou a solicitacao ('+r.status+').'};
 }catch{/* unknown: preserve reservation, no retries */}
 try{await waDb('mic_loc_whatsapp_log?'+new URLSearchParams({chave:'eq.'+d.key}), 'PATCH',patch)}catch{/* reservation still prevents duplicate */}
 return {duplicate:false,status:patch.status,message:patch.central_id?'Central aceitou; aguarde confirmacao de entrega.':patch.erro};
}
function waCandidates(c,p,today,hour){
 if(!p?.consentido||p.papel!=='inquilino')return [];
 const settings=waSettings(p.config);if(hour.slice(0,2)!==settings.hora.slice(0,2))return [];
 const s=waObject(c.status_cobranca),out=[];
 for(const mes of Object.keys(s).filter(x=>/^\d{4}-(0[1-9]|1[0-2])$/.test(x))){
  const rec=s[mes+'_recibo'];if(!waIso(rec?.vencimento))continue;
  const gap=Math.round((Date.parse(rec.vencimento)-Date.parse(today))/86400000);
  const received=c.wa_confirmadas?.[mes]||'';
  let type;
  if(s[mes]==='aguardando_asaas'){
   if(settings.antes&&gap===settings.diasAntes||settings.dia&&gap===0)type='vencimento';
   if(settings.atraso&&gap===-settings.diasAtraso)type='atraso';
  }else if(settings.confirmacao&&s[mes]==='recebida'&&typeof received==='string'&&received.slice(0,10)===today)type='confirmacao';
  if(type)try{out.push(waDraft(c,mes,type,today))}catch{/* blocked financial state */}
 }
 return out;
}
async function waHandler(req,res){
 res.setHeader('Cache-Control','no-store');
 try{
  if(req.method!=='POST')WA_FAIL(405,'Metodo nao permitido.');
  const b=req.body||{},action=b.operacao;
  if(action==='worker'){
   const secret=process.env.WHATSAPP_WORKER_SECRET;
   if(!WA_AUTO()||!WA_CFG()||!secret||secret.length<32||!WA_EQ(req.headers.authorization,'Bearer '+secret))WA_FAIL(403,'Automacao desativada.');
   const prefs=await waDb('mic_loc_whatsapp_config?consentido=eq.true&papel=eq.inquilino&select=*&order=contrato&limit=100');
   let avaliadas=0;
   for(const p of prefs){try{const c=await waContract(p.contrato,p.owner_email);c.wa_confirmadas=await waDb('rpc/mic_loc_whatsapp_observar','POST',{p_contrato:String(c.id),p_email:c.user_email,p_dia:WA_DATE()});for(const d of waCandidates(c,p,WA_DATE(),WA_HOUR())){if(avaliadas>=1)break;if(!d.ready)continue;const result=await waSend(c,d,'automatico');if(!result.duplicate)avaliadas++}}catch{/* no retries */}if(avaliadas>=1)break}
   return res.status(200).json({avaliadas});
  }
  const user=await waUser(req);
  if(action==='status')return res.status(200).json({enabled:WA_LIVE()&&WA_CFG(),automatic:WA_AUTO(),templates:WA_TEMPLATES});
  const c=await waContract(b.contrato,user.email);
  if(action==='historico')return res.status(200).json({rows:await waHistory(c)});
  const role=b.papel;
  if(action==='config'||action==='salvar_config'){
   if(!['inquilino','proprietario'].includes(role))WA_FAIL(400,'Destinatario invalido.');
   const nome=WA_TEXT(c[role]),telefone=waPhone(c['telefone_'+role]),p=await waPref(c,role);
   if(action==='config')return res.status(200).json({nome,telefone,consentido:waHasConsent(p,{nome,to:telefone}),evidencia:p?.evidencia||'',config:p?.config||WA_DEFAULT});
   const cfg=waSettings(b.config),ev=WA_TEXT(b.evidencia);
   if(typeof b.consentido!=='boolean'||b.consentido&&(!ev||ev.length>300))WA_FAIL(400,'Registre a evidencia do consentimento antes de ativar.');
   const row={contrato:String(c.id),papel:role,owner_email:c.user_email,nome,telefone,consentido:b.consentido,evidencia:b.consentido?ev:'',config:role==='inquilino'?cfg:WA_DEFAULT,atualizado:new Date().toISOString()};
   await waDb('rpc/mic_loc_whatsapp_configurar','POST',{p_registro:row});
   return res.status(200).json({ok:true});
  }
  if(!['prever','enviar'].includes(action))WA_FAIL(400,'Operacao invalida.');
  if(action==='enviar'&&(!WA_LIVE()||!WA_CFG()))WA_FAIL(409,'Disparos reais desativados.');
  const d=waDraft(c,b.mes,b.tipo),p=await waPref(c,d.role),consentido=waHasConsent(p,d);
  if(action==='prever'){const {parameters,key,fatura,...preview}=d;return res.status(200).json({...preview,consentido,enabled:WA_LIVE()&&WA_CFG(),automatic:WA_AUTO()});}
  if(b.confirmar!==true||b.fingerprint!==d.fingerprint)WA_FAIL(409,'Previa alterada. Confira novamente antes de enviar.');
  return res.status(200).json(await waSend(c,d,'manual'));
 }catch(e){return res.status(e.status||500).json({error:e.status?e.message:'Falha isolada no modulo WhatsApp. Nenhuma operacao financeira foi alterada.'});}
}
// exports for offline tests (also used by Vercel default handler).
export {waDraft,waCandidates,waSettings,waPhone,waHandler,WA_LIVE,WA_AUTO};
