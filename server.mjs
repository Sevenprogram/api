import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY = 1_000_000;
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const keyPath = path.join(DATA_DIR, 'master.key');
if (!fs.existsSync(keyPath)) fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
const masterKey = fs.readFileSync(keyPath);
if (masterKey.length !== 32) throw new Error('data/master.key must contain a 32-byte key');

const db = new DatabaseSync(path.join(DATA_DIR, 'crawler.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS platforms (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS interfaces (
    id TEXT PRIMARY KEY, platform_id TEXT NOT NULL REFERENCES platforms(id) ON DELETE CASCADE,
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', actor_id TEXT NOT NULL DEFAULT '',
    input_schema TEXT NOT NULL DEFAULT '[]', input_template TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 0, max_charge_usd REAL NOT NULL DEFAULT 1,
    timeout_seconds INTEGER NOT NULL DEFAULT 900, sources_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, label TEXT NOT NULL, external_id TEXT NOT NULL DEFAULT '',
    token_cipher TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    priority INTEGER NOT NULL DEFAULT 100, status TEXT NOT NULL DEFAULT 'unknown',
    status_message TEXT NOT NULL DEFAULT '尚未检测', last_checked_at TEXT,
    usage_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bindings (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    interface_id TEXT NOT NULL REFERENCES interfaces(id) ON DELETE CASCADE,
    PRIMARY KEY(account_id, interface_id)
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, platform_id TEXT NOT NULL, interface_id TEXT NOT NULL,
    account_id TEXT, actor_run_id TEXT, status TEXT NOT NULL,
    input_json TEXT NOT NULL, result_json TEXT NOT NULL DEFAULT '[]', result_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT NOT NULL DEFAULT '', cost_usd REAL, created_at TEXT NOT NULL,
    started_at TEXT, finished_at TEXT, attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    at TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS integrations (
    id TEXT PRIMARY KEY, secret_cipher TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
  );
`);
try { db.exec("ALTER TABLE interfaces ADD COLUMN sources_json TEXT NOT NULL DEFAULT '[]'"); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }

const now = () => new Date().toISOString();
function normalizeSourceInput(sources, fallback={}) {
  const list = Array.isArray(sources) ? sources : [];
  const clean = list.map((source, index) => ({
    id: source.id || crypto.randomUUID(), label: source.label || (index === 0 ? '主来源' : `备选来源 ${index}`),
    provider: source.provider === 'xtree' ? 'xtree' : 'apify',
    source_url: source.source_url || '', actor_id: String(source.actor_id || '').trim(),
    endpoint: String(source.endpoint || '').trim(),
    enabled: source.enabled !== false, priority: Number(source.priority) || (index + 1),
    max_charge_usd: Math.max(0.01, Number(source.max_charge_usd) || Number(fallback.max_charge_usd) || 1),
    timeout_seconds: Math.max(30, Number(source.timeout_seconds) || Number(fallback.timeout_seconds) || 900)
  })).filter(source => source.actor_id || source.source_url || source.provider === 'xtree');
  if (clean.length) return clean.sort((a,b) => a.priority - b.priority);
  if (fallback.actor_id) return [{ id: crypto.randomUUID(), label: '主来源', source_url: fallback.source_url || '', actor_id: String(fallback.actor_id).trim(), enabled: true, priority: 1, max_charge_usd: Math.max(0.01, Number(fallback.max_charge_usd) || 1), timeout_seconds: Math.max(30, Number(fallback.timeout_seconds) || 900) }];
  return [];
}
function normalizeSources(row) {
  let parsed=[];
  try { parsed = JSON.parse(row.sources_json || '[]'); } catch {}
  return normalizeSourceInput(parsed, row);
}
const platformSeeds = [
  ['xiaohongshu','小红书','内容社区'], ['douyin','抖音','短视频'], ['bilibili','哔哩哔哩','视频社区'],
  ['x','Twitter / X','社交媒体'], ['linkedin','LinkedIn','职业社交'], ['wechat_mp','微信公众号','公众号'],
  ['weibo','微博','社交媒体'], ['xigua','西瓜视频','视频社区'], ['youtube','YouTube','视频社区'],
  ['tiktok','TikTok','短视频'], ['reddit','Reddit','社区论坛'], ['instagram','Instagram','社交媒体'],
  ['xhs_pugongying','小红书蒲公英','营销平台']
];
const candidateInterfaces = {
  xiaohongshu: ['笔记搜索','笔记详情','评论列表','用户主页'], douyin: ['视频搜索','视频详情','评论列表','用户主页'],
  bilibili: ['视频搜索','视频详情','评论列表','用户主页'], x: ['帖子搜索','帖子详情','用户主页','评论列表'],
  linkedin: ['帖子搜索','帖子详情','公司主页','个人主页'], wechat_mp: ['公众号文章搜索','文章详情','公众号主页'],
  weibo: ['微博搜索','微博详情','评论列表','用户主页'], xigua: ['视频搜索','视频详情','用户主页'],
  youtube: ['视频搜索','视频详情','评论列表','频道主页'], tiktok: ['视频搜索','视频详情','评论列表','用户主页'],
  reddit: ['帖子搜索','帖子详情','评论列表','社区帖子'], instagram: ['帖子搜索','帖子详情','评论列表','用户主页'],
  xhs_pugongying: ['达人搜索','笔记数据','蒲公英账号信息']
};
for (const [id, name, category] of platformSeeds) {
  db.prepare('INSERT OR IGNORE INTO platforms(id,name,category) VALUES(?,?,?)').run(id,name,category);
  for (const label of candidateInterfaces[id]) {
    const iid = `${id}_${crypto.createHash('sha1').update(label).digest('hex').slice(0,8)}`;
    const description = id === 'xiaohongshu' && label === '评论列表'
      ? '小红书评论来源。可配置一个主接口和多个备选接口，按优先级依次尝试。'
      : '候选接口。填入已验证的 Apify Actor ID 和输入映射后启用。';
    db.prepare('INSERT OR IGNORE INTO interfaces(id,platform_id,name,description,created_at) VALUES(?,?,?,?,?)')
      .run(iid,id,label,description,now());
  }
}
const xhsCommentsId = `xiaohongshu_${crypto.createHash('sha1').update('评论列表').digest('hex').slice(0,8)}`;
db.prepare("UPDATE interfaces SET description=? WHERE id=? AND description LIKE '候选接口。%'").run('小红书评论来源。可配置一个主接口和多个备选接口，按优先级依次尝试。', xhsCommentsId);
const xhsComments = db.prepare('SELECT * FROM interfaces WHERE id=?').get(xhsCommentsId);
if (xhsComments && !normalizeSources(xhsComments).length) {
  const configuredSource = [{ id: crypto.randomUUID(), label: 'API.FY / Apify 主接口', source_url: 'https://console.apify.com/actors/qOx5FAcgaoRZ9ivGV/info/api/python?build=latest', actor_id: 'qOx5FAcgaoRZ9ivGV', enabled: true, priority: 1, max_charge_usd: 1, timeout_seconds: 900 }];
  db.prepare('UPDATE interfaces SET actor_id=?,sources_json=?,enabled=1 WHERE id=?').run('qOx5FAcgaoRZ9ivGV', JSON.stringify(configuredSource), xhsCommentsId);
}
if (xhsComments) {
  const existing=normalizeSources(xhsComments);
  if (!existing.some(source=>source.provider==='xtree')) {
    const migrated=[
      {id:crypto.randomUUID(),label:'XTREE 小红书评论',provider:'xtree',source_url:'https://www.xtree.io/docs/apis/xhs.notes.comments',endpoint:'/xhs/notes/comments',actor_id:'',enabled:true,priority:1,max_charge_usd:1,timeout_seconds:900},
      ...existing.map(source=>({...source,priority:Math.max(2,source.priority+1)}))
    ];
    const schema=[
      {name:'note_id',label:'笔记 ID',type:'text',required:false,placeholder:'24 位十六进制 ID'},
      {name:'url',label:'笔记链接',type:'text',required:false,placeholder:'https://www.xiaohongshu.com/explore/…'},
      {name:'share_text',label:'分享文本',type:'textarea',required:false,placeholder:'粘贴小红书分享文案或链接文本'},
      {name:'page',label:'页码',type:'number',required:false,default:1},
      {name:'page_size',label:'每页条数',type:'number',required:false,default:20},
      {name:'cursor',label:'翻页游标',type:'text',required:false,placeholder:'上一页返回的 next_cursor'}
    ];
    db.prepare('UPDATE interfaces SET actor_id=?,sources_json=?,input_schema=?,input_template=?,enabled=1 WHERE id=?')
      .run(migrated.find(source=>source.provider==='apify')?.actor_id||'',JSON.stringify(migrated),JSON.stringify(schema),JSON.stringify({page:1,page_size:20}),xhsCommentsId);
  }
}

const encrypt = (plain) => {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
};
const decrypt = (encoded) => {
  const [iv, tag, data] = encoded.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, Buffer.from(iv,'base64'));
  decipher.setAuthTag(Buffer.from(tag,'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data,'base64')),decipher.final()]).toString('utf8');
};
const safeAccount = (row) => ({ ...row, token_cipher: undefined, token_hint: (() => { try { const t=decrypt(row.token_cipher); return `••••••••${t.slice(-4)}`; } catch { return '••••••••'; } })(), enabled: Boolean(row.enabled), usage: JSON.parse(row.usage_json || '{}') });
const reply = (res, status, body, headers={}) => { res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', ...headers }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve,reject) => {
  let raw='', size=0; req.on('data', chunk => { size+=chunk.length; if(size>MAX_BODY){ reject(Object.assign(new Error('请求内容过大'),{status:413})); req.destroy(); } else raw+=chunk; });
  req.on('end',()=>{ if(!raw) return resolve({}); try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('JSON 格式无效'),{status:400})); } });
});
const addEvent = (jobId, level, message) => db.prepare('INSERT INTO job_events(job_id,at,level,message) VALUES(?,?,?,?)').run(jobId,now(),level,message);
const getAccount = (id) => db.prepare('SELECT * FROM accounts WHERE id=?').get(id);

async function apifyRequest(token, endpoint, options={}) {
  const response = await fetch(`https://api.apify.com/v2${endpoint}`, {
    ...options, headers: { Authorization:`Bearer ${token}`, ...(options.body ? {'Content-Type':'application/json'} : {}), ...options.headers }
  });
  const raw = await response.text(); let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw: raw.slice(0,2000) }; }
  if (!response.ok) {
    const error = new Error(data?.error?.message || data?.message || `Apify API 返回 HTTP ${response.status}`);
    error.status = response.status; error.body = data; throw error;
  }
  return data;
}
function getIntegrationSecret(id) {
  const row=db.prepare('SELECT secret_cipher FROM integrations WHERE id=?').get(id);
  if(!row?.secret_cipher) return '';
  try { return decrypt(row.secret_cipher); } catch { return ''; }
}
async function xtreeRequest(endpoint, apiKey, input, timeoutSeconds=900) {
  if(!/^\/[a-z0-9/_-]+$/i.test(endpoint)) throw new Error('XTREE API 路径无效');
  if(endpoint==='/xhs/notes/comments'&&!input.note_id&&!input.url&&!input.share_text) throw new Error('请提供 note_id、url 或 share_text 其中一项');
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),Math.max(30,timeoutSeconds)*1000);
  try {
    const response=await fetch(`https://api.xtree.io/api${endpoint}`,{method:'POST',headers:{'Content-Type':'application/json','X-XTREE-Key':apiKey},body:JSON.stringify(input),signal:controller.signal});
    const raw=await response.text(); let data;
    try { data=raw?JSON.parse(raw):{}; } catch { data={message:raw.slice(0,1200)}; }
    if(!response.ok || data?.ok!==true) {
      const detail=typeof data?.error==='string'?data.error:(data?.error?.message||data?.message||'');
      const error=new Error(detail||`Xtree API 返回 HTTP ${response.status||502}`);
      error.status=response.status||502; error.body=data; throw error;
    }
    return data;
  } catch(error) {
    if(error.name==='AbortError') throw new Error('Xtree 请求超时');
    throw error;
  } finally { clearTimeout(timer); }
}
async function refreshAccount(accountId) {
  const row=getAccount(accountId); if(!row) throw new Error('账号不存在');
  const token=decrypt(row.token_cipher);
  let status='available', message='账号验证成功', usage={};
  try {
    const me=await apifyRequest(token,'/users/me');
    try { usage=await apifyRequest(token,'/users/me/limits'); } catch (error) { usage={limits_error:error.message}; }
    const limitBody=usage?.data || usage;
    const normalized=JSON.stringify(limitBody).toLowerCase();
    if (normalized.includes('exceeded') || normalized.includes('limit reached') || normalized.includes('overlimit')) {
      status='limited'; message='账户用量可能已达到限制，请在 Apify 控制台核对';
    } else if (limitBody?.monthlyUsage?.percentage >= 0.9 || limitBody?.monthlyUsagePercentage >= 90) {
      status='warning'; message='账户周期用量接近限制';
    }
    if (me?.data?.username) usage.username=me.data.username;
  } catch (error) {
    status=error.status===401 || error.status===403 ? 'auth_error' : 'unknown';
    message=status==='auth_error' ? 'Token 无效或权限不足' : `检测失败：${error.message}`;
    usage={error:error.message,status_code:error.status||null};
  }
  db.prepare('UPDATE accounts SET status=?,status_message=?,last_checked_at=?,usage_json=? WHERE id=?').run(status,message,now(),JSON.stringify(usage),accountId);
  return safeAccount(getAccount(accountId));
}

async function runJob(jobId) {
  const job=db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId); if(!job) return;
  const iface=db.prepare('SELECT * FROM interfaces WHERE id=?').get(job.interface_id);
  const xtreeKey=getIntegrationSecret('xtree_api_key');
  const sources=normalizeSources(iface).filter(source=>source.enabled && (source.provider==='xtree'?Boolean(xtreeKey):Boolean(source.actor_id)));
  const eligible=db.prepare(`SELECT a.* FROM accounts a JOIN bindings b ON b.account_id=a.id
    WHERE b.interface_id=? AND a.enabled=1 AND a.status NOT IN ('limited','auth_error') ORDER BY a.priority ASC,a.created_at ASC`).all(job.interface_id);
  const actorSources=sources.some(source=>source.provider!=='xtree');
  if(!sources.length || (actorSources&&!eligible.length)){
    const reason=!sources.length?'没有已启用且已配置密钥的接口来源。':'没有绑定到此接口的可用 Apify 账号，请添加账号或检查账号状态。';
    db.prepare("UPDATE jobs SET status='failed',error_message=?,finished_at=? WHERE id=?").run(reason,now(),jobId);
    addEvent(jobId,'error',reason); return;
  }
  db.prepare("UPDATE jobs SET status='running',started_at=?,attempts=attempts+1 WHERE id=?").run(now(),jobId);
  addEvent(jobId,'info','任务开始，正在选择 Apify 账号');
  let lastError;
  for(const source of sources){
    if(source.provider==='xtree'){
      try {
        const input=JSON.parse(job.input_json);
        const response=await xtreeRequest(source.endpoint||'/xhs/notes/comments',xtreeKey,input,source.timeout_seconds);
        const payload=response.data||{};
        const result=Array.isArray(payload.items)?payload.items:(Array.isArray(payload)?payload:[]);
        db.prepare("UPDATE jobs SET status='succeeded',result_json=?,result_count=?,cost_usd=NULL,finished_at=? WHERE id=?")
          .run(JSON.stringify(result),result.length,now(),jobId);
        const meta=response.meta||{};
        addEvent(jobId,'success',`已使用来源 ${source.label} 完成采集，共 ${result.length} 条结果${meta.cost_cny!=null?`，费用 ¥${Number(meta.cost_cny).toFixed(4)}`:''}${meta.balance_cny!=null?`，余额 ¥${Number(meta.balance_cny).toFixed(2)}`:''}`);
        return;
      } catch(error) {
        lastError=error;
        addEvent(jobId,'warning',`来源 ${source.label} 调用失败：${error.message}`);
        continue;
      }
    }
    for(const account of eligible){
      try {
      const token=decrypt(account.token_cipher);
      const input=JSON.parse(job.input_json);
      const template=JSON.parse(iface.input_template || '{}');
      const actorInput=mergeInput(template,input);
      const actor=encodeURIComponent(source.actor_id);
      const started=await apifyRequest(token,`/acts/${actor}/runs?maxTotalChargeUsd=${encodeURIComponent(source.max_charge_usd)}`,{method:'POST',body:JSON.stringify(actorInput)});
      const run=started?.data;
      if(!run?.id) throw new Error('Apify 未返回 Actor 运行 ID');
      db.prepare('UPDATE jobs SET account_id=?,actor_run_id=? WHERE id=?').run(account.id,run.id,jobId);
      addEvent(jobId,'info',`已使用来源 ${source.label} 和账号 ${account.label} 启动 Actor`);
      const endAt=Date.now()+source.timeout_seconds*1000;
      let state=run.status;
      while(Date.now()<endAt && ['READY','RUNNING','TIMING-OUT'].includes(state)){
        await new Promise(resolve=>setTimeout(resolve,3000));
        const polled=await apifyRequest(token,`/actor-runs/${encodeURIComponent(run.id)}`);
        state=polled?.data?.status;
      }
      if(state==='READY' || state==='RUNNING' || state==='TIMING-OUT') throw new Error('Actor 运行超时');
      if(state!=='SUCCEEDED') throw new Error(`Actor 运行结束，状态为 ${state || '未知'}`);
      const final=await apifyRequest(token,`/actor-runs/${encodeURIComponent(run.id)}`);
      const datasetId=final?.data?.defaultDatasetId || run.defaultDatasetId;
      const items=datasetId ? await apifyRequest(token,`/datasets/${encodeURIComponent(datasetId)}/items?format=json&clean=true`) : [];
      const result=Array.isArray(items)?items:[];
      const cost=Number(final?.data?.usageTotalUsd ?? final?.data?.usage?.totalUsd ?? NaN);
      db.prepare("UPDATE jobs SET status='succeeded',result_json=?,result_count=?,cost_usd=?,finished_at=? WHERE id=?")
        .run(JSON.stringify(result),result.length,Number.isFinite(cost)?cost:null,now(),jobId);
      addEvent(jobId,'success',`采集完成，共 ${result.length} 条结果${Number.isFinite(cost)?`，费用 $${cost.toFixed(4)}`:''}`);
      try { await refreshAccount(account.id); } catch {}
      return;
      } catch(error) {
      lastError=error;
      const status=error.status===401||error.status===403?'auth_error':(error.status===402||/limit|quota|charge|payment|exceed/i.test(error.message)?'limited':'unknown');
      if(status!=='unknown') db.prepare('UPDATE accounts SET status=?,status_message=?,last_checked_at=? WHERE id=?').run(status,status==='limited'?'Apify 返回费用或用量限制错误':`认证失败：${error.message}`,now(),account.id);
      addEvent(jobId,'warning',`来源 ${source.label} 使用账号 ${account.label} 调用失败：${error.message}`);
      }
    }
  }
  db.prepare("UPDATE jobs SET status='failed',error_message=?,finished_at=? WHERE id=?").run(lastError?.message||'任务失败',now(),jobId);
  addEvent(jobId,'error',`任务失败：${lastError?.message||'未知错误'}`);
}
function mergeInput(template, input){
  if(!template || typeof template!=='object' || Array.isArray(template)) return input;
  const out={...template};
  for(const [key,value] of Object.entries(input)) out[key]=value;
  return out;
}

let workerBusy=false;
setInterval(async()=>{
  if(workerBusy)return;
  const next=db.prepare("SELECT id FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 1").get();
  if(!next)return;
  workerBusy=true; try{ await runJob(next.id); } catch(error){ console.error(error); } finally{workerBusy=false;}
},750);
let healthCheckBusy=false;
setInterval(async()=>{
  if(healthCheckBusy)return;
  const stale=db.prepare("SELECT id FROM accounts WHERE enabled=1 AND (last_checked_at IS NULL OR julianday(last_checked_at) < julianday('now','-10 minutes')) ORDER BY priority LIMIT 5").all();
  if(!stale.length)return;
  healthCheckBusy=true;
  try{for(const account of stale){try{await refreshAccount(account.id);}catch(error){console.warn('Account health check failed:',error.message);}}}
  finally{healthCheckBusy=false;}
},180_000);

async function route(req,res){
  const url=new URL(req.url,'http://localhost'); const p=url.pathname; const method=req.method;
  if(method==='GET' && p==='/api/health') return reply(res,200,{ok:true,version:'1.0.0'});
  if(method==='GET' && p==='/api/summary'){
    return reply(res,200,{platforms:db.prepare('SELECT count(*) n FROM platforms WHERE enabled=1').get().n,interfaces:db.prepare('SELECT count(*) n FROM interfaces WHERE enabled=1').get().n,accounts:db.prepare('SELECT count(*) n FROM accounts WHERE enabled=1').get().n,warningAccounts:db.prepare("SELECT count(*) n FROM accounts WHERE status IN ('limited','auth_error','warning')").get().n,jobsToday:db.prepare("SELECT count(*) n FROM jobs WHERE created_at >= date('now')").get().n,activeJobs:db.prepare("SELECT count(*) n FROM jobs WHERE status IN ('queued','running')").get().n});
  }
  if(method==='GET' && p==='/api/platforms'){
    const platforms=db.prepare('SELECT * FROM platforms ORDER BY rowid').all();
    return reply(res,200,platforms.map(platform=>({...platform,enabled:Boolean(platform.enabled),interfaces:db.prepare('SELECT * FROM interfaces WHERE platform_id=? ORDER BY rowid').all(platform.id).map(i=>({...i,input_schema:JSON.parse(i.input_schema),input_template:JSON.parse(i.input_template),sources:normalizeSources(i),enabled:Boolean(i.enabled)}))})));
  }
  if(method==='POST' && p==='/api/interfaces'){
    const b=await readBody(req); if(!b.platform_id||!b.name) return reply(res,400,{error:'平台和接口名称必填'});
    const id=b.id||crypto.randomUUID();
    const normalizedSources=normalizeSourceInput(b.sources,b);
    if(normalizedSources.some(source=>source.provider==='xtree'&&!/^\/[a-z0-9/_-]+$/i.test(source.endpoint||'/xhs/notes/comments'))) return reply(res,400,{error:'XTREE API 路径格式无效'});
    const schema=JSON.stringify(Array.isArray(b.input_schema)?b.input_schema:[]), template=JSON.stringify(b.input_template&&typeof b.input_template==='object'?b.input_template:{}), sources=JSON.stringify(normalizedSources);
    db.prepare(`INSERT INTO interfaces(id,platform_id,name,description,actor_id,input_schema,input_template,enabled,max_charge_usd,timeout_seconds,sources_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET platform_id=excluded.platform_id,name=excluded.name,description=excluded.description,actor_id=excluded.actor_id,input_schema=excluded.input_schema,input_template=excluded.input_template,enabled=excluded.enabled,max_charge_usd=excluded.max_charge_usd,timeout_seconds=excluded.timeout_seconds,sources_json=excluded.sources_json`)
      .run(id,b.platform_id,b.name,b.description||'',b.actor_id||'',schema,template,(b.enabled&&normalizedSources.some(source=>source.provider==='xtree'||source.actor_id))?1:0,Math.max(0.01,Number(b.max_charge_usd)||1),Math.max(30,Number(b.timeout_seconds)||900),sources,now());
    return reply(res,200,{ok:true,id});
  }
  if(method==='GET'&&p==='/api/integrations/xtree'){
    const key=getIntegrationSecret('xtree_api_key');
    return reply(res,200,{configured:Boolean(key),key_hint:key?`••••••••${key.slice(-4)}`:''});
  }
  if(method==='PUT'&&p==='/api/integrations/xtree'){
    const b=await readBody(req), key=String(b.api_key||'').trim();
    if(key) db.prepare('INSERT INTO integrations(id,secret_cipher,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET secret_cipher=excluded.secret_cipher,updated_at=excluded.updated_at').run('xtree_api_key',encrypt(key),now());
    else if(b.clear===true) db.prepare('DELETE FROM integrations WHERE id=?').run('xtree_api_key');
    const saved=getIntegrationSecret('xtree_api_key');
    return reply(res,200,{ok:true,configured:Boolean(saved),key_hint:saved?`••••••••${saved.slice(-4)}`:''});
  }
  if(method==='DELETE' && p.startsWith('/api/interfaces/')){db.prepare('DELETE FROM interfaces WHERE id=?').run(decodeURIComponent(p.split('/').pop()));return reply(res,200,{ok:true});}
  if(method==='GET' && p==='/api/accounts') return reply(res,200,db.prepare('SELECT * FROM accounts ORDER BY priority,created_at').all().map(safeAccount));
  if(method==='POST' && p==='/api/accounts'){
    const b=await readBody(req); if(!b.label||!b.token) return reply(res,400,{error:'账号名称和 API Token 必填'});
    const id=crypto.randomUUID(); db.prepare('INSERT INTO accounts(id,label,external_id,token_cipher,enabled,priority,created_at) VALUES(?,?,?,?,?,?,?)').run(id,b.label.trim(),b.external_id||'',encrypt(b.token.trim()),b.enabled===false?0:1,Number(b.priority)||100,now());
    for(const iid of (Array.isArray(b.interface_ids)?b.interface_ids:[])) db.prepare('INSERT OR IGNORE INTO bindings(account_id,interface_id) VALUES(?,?)').run(id,iid);
    return reply(res,201,{ok:true,id});
  }
  const bindingsMatch=p.match(/^\/api\/accounts\/([^/]+)\/bindings$/);
  if(method==='GET'&&bindingsMatch){
    const id=decodeURIComponent(bindingsMatch[1]);
    return reply(res,200,db.prepare('SELECT interface_id FROM bindings WHERE account_id=?').all(id));
  }
  if(method==='PATCH' && p.startsWith('/api/accounts/')){
    const id=decodeURIComponent(p.split('/').pop()), b=await readBody(req), old=getAccount(id); if(!old)return reply(res,404,{error:'账号不存在'});
    db.prepare('UPDATE accounts SET label=?,external_id=?,enabled=?,priority=?,token_cipher=? WHERE id=?').run(b.label||old.label,b.external_id??old.external_id,b.enabled===undefined?old.enabled:(b.enabled?1:0),Number(b.priority)||old.priority,b.token?encrypt(b.token.trim()):old.token_cipher,id);
    if(Array.isArray(b.interface_ids)){db.prepare('DELETE FROM bindings WHERE account_id=?').run(id);for(const iid of b.interface_ids)db.prepare('INSERT OR IGNORE INTO bindings(account_id,interface_id) VALUES(?,?)').run(id,iid);}
    return reply(res,200,{ok:true});
  }
  if(method==='DELETE' && p.startsWith('/api/accounts/')){db.prepare('DELETE FROM accounts WHERE id=?').run(decodeURIComponent(p.split('/').pop()));return reply(res,200,{ok:true});}
  const testMatch=p.match(/^\/api\/accounts\/([^/]+)\/test$/);
  if(method==='POST'&&testMatch){try{return reply(res,200,{ok:true,account:await refreshAccount(decodeURIComponent(testMatch[1]))});}catch(error){return reply(res,400,{error:error.message});}}
  if(method==='GET' && p==='/api/jobs'){
    const jobs=db.prepare(`SELECT j.*,p.name platform_name,i.name interface_name,a.label account_label FROM jobs j LEFT JOIN platforms p ON p.id=j.platform_id LEFT JOIN interfaces i ON i.id=j.interface_id LEFT JOIN accounts a ON a.id=j.account_id ORDER BY j.created_at DESC LIMIT 100`).all();
    return reply(res,200,jobs.map(j=>({...j,input:JSON.parse(j.input_json),result:undefined,input_json:undefined,result_json:undefined})));
  }
  if(method==='POST' && p==='/api/jobs'){
    const b=await readBody(req), iface=db.prepare('SELECT * FROM interfaces WHERE id=?').get(b.interface_id);
    if(!iface || !iface.enabled || !normalizeSources(iface).some(source=>source.enabled&&(source.provider==='xtree'||source.actor_id))) return reply(res,400,{error:'该接口尚未配置并启用有效的采集来源'});
    if(!b.input || typeof b.input!=='object' || Array.isArray(b.input)) return reply(res,400,{error:'请提供 JSON 格式的接口参数'});
    const id=crypto.randomUUID(); db.prepare('INSERT INTO jobs(id,platform_id,interface_id,status,input_json,created_at) VALUES(?,?,? ,?,?,?)').run(id,iface.platform_id,iface.id,'queued',JSON.stringify(b.input),now());
    addEvent(id,'info','任务已加入队列'); return reply(res,201,{ok:true,id});
  }
  const jobMatch=p.match(/^\/api\/jobs\/([^/]+)$/);
  if(method==='GET'&&jobMatch){const j=db.prepare('SELECT * FROM jobs WHERE id=?').get(decodeURIComponent(jobMatch[1]));if(!j)return reply(res,404,{error:'任务不存在'});return reply(res,200,{...j,input:JSON.parse(j.input_json),result:JSON.parse(j.result_json),events:db.prepare('SELECT * FROM job_events WHERE job_id=? ORDER BY id').all(j.id)});}
  if(method==='GET' && p.startsWith('/api/')) return reply(res,404,{error:'未找到 API 路由'});
  if(method==='GET'){
    const pathname=p==='/'?'/index.html':p;
    const resolved=path.resolve(PUBLIC_DIR,'.'+pathname);
    if(!resolved.startsWith(PUBLIC_DIR+path.sep)) return reply(res,403,{error:'Forbidden'});
    if(!fs.existsSync(resolved)||!fs.statSync(resolved).isFile())return reply(res,404,{error:'Not found'});
    const type={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml'}[path.extname(resolved)]||'application/octet-stream';
    res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-cache'});return fs.createReadStream(resolved).pipe(res);
  }
  return reply(res,405,{error:'Method not allowed'});
}

const server=http.createServer(async(req,res)=>{
  try{await route(req,res);}catch(error){console.error(error);if(!res.headersSent)reply(res,error.status||500,{error:error.message||'服务器内部错误'});}
});
server.listen(PORT,HOST,()=>console.log(`Crawler dashboard running at http://${HOST}:${PORT}`));
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close(()=>{db.close();process.exit(0);});});
