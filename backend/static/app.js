const $=id=>document.getElementById(id);let lastResult=null,metrics=[],tables=[],dimensionNames={};
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
function tab(id){document.querySelectorAll('.tab').forEach(e=>e.hidden=e.id!==id);document.querySelectorAll('nav button').forEach(e=>e.classList.toggle('active',e.dataset.tab===id))}
document.querySelectorAll('nav button').forEach(e=>e.onclick=()=>tab(e.dataset.tab));
function initFaq(faqs) {
  const featured = new Set([...document.querySelectorAll('[data-question]')].map(button => button.dataset.question));
  $('examples').replaceChildren();
  $('demo-metric').replaceChildren();
  for (const faq of faqs) {
    if (!featured.has(faq.question)) {
      const button = node('button', faq.question);
      button.onclick = () => { $('question').value = faq.question; ask(); };
      $('examples').append(button);
    }
    const option = node('option', faq.name);
    option.value = faq.metric;
    $('demo-metric').append(option);
  }
  $('demo-metric').value = 'LOAN_OVERDUE_PRINCIPAL_RATE';
  $('demo-run').disabled = !faqs.length;
}
function number(v){if(v===null)return '—';return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format(Number(v))}
const names={personal:'个人客户',enterprise:'企业客户',m1:'M1 · 1–30天',m2:'M2 · 31–60天',m3:'M3 · 61–90天',m4_plus:'90天以上',normal:'正常',active:'正常',repaying:'还款中',overdue:'逾期',approved:'通过',rejected:'拒绝'};
function label(v){return names[v]||String(v??'未分类')}
function svg(tag,attrs,text){const e=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v]of Object.entries(attrs))e.setAttribute(k,v);if(text!==undefined)e.textContent=text;return e}
function chart(r){$('chart').replaceChildren();if(r.chart==='number'){ $('chart').append(node('div',number(r.rows[0]?.value)+' '+r.metric.unit,'big-number'));return}
 const data=r.rows.filter(x=>x.value!==null).slice(0,12);if(!data.length)return;
 const w=560,h=r.chart==='line'?230:Math.max(130,data.length*35+15);const s=svg('svg',{viewBox:`0 0 ${w} ${h}`,role:'img','aria-label':r.metric.name+'统计图'});const values=data.map(x=>Number(x.value));let max=Math.max(...values,1),min=Math.min(...values,0);let span=max-min||1;
 if(r.chart==='line'){const pts=data.map((x,i)=>[40+i*480/Math.max(1,data.length-1),180-(Number(x.value)-min)/span*145]);s.append(svg('line',{x1:40,y1:180,x2:520,y2:180,stroke:'#dfe6da'}));s.append(svg('polyline',{points:pts.map(p=>p.join(',')).join(' '),fill:'none',stroke:'#28785b','stroke-width':3}));pts.forEach((p,i)=>{s.append(svg('circle',{cx:p[0],cy:p[1],r:4,fill:'#28785b'}));if(data.length<=7||i===0||i===data.length-1){s.append(svg('text',{x:p[0],y:205,'text-anchor':'middle','font-size':10,fill:'#74836a'},label(data[i].label)));s.append(svg('text',{x:p[0],y:p[1]-12,'text-anchor':'middle','font-size':10,fill:'#456b53'},number(data[i].value)))}})}
 else{const zero=130+(0-min)/span*280;data.forEach((x,i)=>{let end=130+(Number(x.value)-min)/span*280;s.append(svg('text',{x:0,y:i*35+23,'font-size':11,fill:'#63725c'},label(x.label).slice(0,14)));s.append(svg('rect',{x:Math.min(zero,end),y:i*35+8,width:Math.max(1,Math.abs(end-zero)),height:20,rx:3,fill:i===0?'#28785b':'#a3b98f'}));s.append(svg('text',{x:420,y:i*35+23,'font-size':11,fill:'#3a5140'},number(x.value)))})}
 $('chart').append(s);if(r.rows.length>12)$('chart').append(node('p','图表展示前 12 组，完整结果见表格或导出。'))}
function render(r){lastResult=r;$('result').hidden=false;$('result-title').textContent=r.metric.name;$('summary').textContent=r.summary;$('chips').replaceChildren();const p=r.plan;[r.data_source==='simulation'?'模拟数据':r.data_source==='sqlite'?'合成演示数据':'MySQL 数据',r.data_source==='simulation'?'月度演示':p.parser==='faq'?'快速查询':p.parser==='llm'?'大模型解析':'条件查询',p.start?`${p.start} → ${p.end}`:r.as_of?'截至 '+r.as_of+'（北京时间）':'当前存量',...(r.query_scope?[r.query_scope]:[]),...(r.estimated?['估算']:[]),p.currency,`查询 ${r.elapsed_ms} ms`].forEach(t=>$('chips').append(node('span',t,'chip')));$('warnings').replaceChildren(...r.warnings.map(t=>node('p',t)));$('definition').textContent=r.definition;$('formula').textContent=r.formula;$('sql').textContent=r.sql.map(x=>x.statement+'\n\n绑定参数：'+JSON.stringify(x.parameters)).join('\n\n');$('trace').textContent='TRACE ID · '+r.trace_id+(r.total_ms?' · 总耗时 '+r.total_ms+' ms':''); 
 $('sql-details').open = true;
 if (r.plan.parser === 'faq' && r.data_source !== 'simulation' &&
     r.rows.length === 1 && (r.rows[0].value == null || Number(r.rows[0].value) === 0)) {
   const option = [...$('demo-metric').options].find(item => item.value === r.metric.code);
   if (option) {
     const button = node('button', '查看此指标的模拟趋势');
     button.type = 'button';
     button.onclick = () => {
       $('demo-metric').value = option.value;
       $('demo-run').click();
     };
     $('warnings').append(button);
   }
 }
 const t=$('table');t.replaceChildren();let tr=node('tr');if(r.rows.some(x=>'label'in x))tr.append(node('th','分组'));if(r.rows.some(x=>'as_of'in x))tr.append(node('th','快照日期'));if(r.data_source==='simulation')tr.append(node('th','数据类型'));tr.append(node('th',`数值（${r.metric.unit}）`));const head=node('thead');head.append(tr);t.append(head);const body=node('tbody');for(const row of r.rows){tr=node('tr');if('label'in row)tr.append(node('td',label(row.label)));if('as_of'in row)tr.append(node('td',row.as_of));if(r.data_source==='simulation')tr.append(node('td',row.scenario));tr.append(node('td',number(row.value)));body.append(tr)}t.append(body);chart(r)}
async function readQueryStream(response) {
  if (response.status === 401) {
    location.assign('/login');
    throw new Error('请先登录。');
  }
  if (!response.ok) {
    const { detail } = await response.json();
    throw new Error(typeof detail === 'string' ? detail : detail?.message || '无法开始查询。');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const type = lines.find(line => line.startsWith('event: '))?.slice(7);
        const payload = lines.find(line => line.startsWith('data: '))?.slice(6);
        if (!payload) continue;
        const data = JSON.parse(payload);
        if (type === 'progress') $('loading').textContent = data.message;
        if (type === 'failure') throw new Error(data.message);
        if (type === 'final') return data;
      }
    }
    throw new Error('查询连接已中断，请重试。');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function ask() {
  const question = $('question').value.trim();
  if (!question || $('ask').disabled) return;
  $('ask').disabled = true;
  $('loading').hidden = false;
  $('loading').setAttribute('role', 'status');
  $('loading').textContent = '正在连接';
  $('error').hidden = true;
  $('result').hidden = true;
  try {
    const response = await fetch('/api/ask/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
      signal: AbortSignal.timeout(30000),
    });
    render(await readQueryStream(response));
    $('result').scrollIntoView({ block: 'start' });
  } catch (error) {
    $('error').textContent = error.name === 'TimeoutError' ? '查询超时，请重试。' : error.message;
    $('error').hidden = false;
  } finally {
    $('ask').disabled = false;
    $('loading').hidden = true;
  }
}
$('ask').onclick=ask;$('question').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();ask()}};
$('demo-run').onclick = async () => {
  if ($('ask').disabled) return;
  const button = $('demo-run');
  button.disabled = true;
  $('ask').disabled = true;
  $('error').hidden = true;
  $('loading').hidden = false;
  $('loading').textContent = '正在读取模拟月度数据';
  try {
    const response = await fetch('/api/demo/trend/' + encodeURIComponent($('demo-metric').value), {
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 401) { location.assign('/login'); return; }
    if (!response.ok) throw new Error('模拟趋势暂时无法加载，请重试。');
    render(await response.json());
    $('result').scrollIntoView({ block: 'start' });
  } catch (error) {
    $('error').textContent = error.name === 'TimeoutError' ? '模拟趋势请求超时，请重试。' : error.message;
    $('error').hidden = false;
  } finally {
    button.disabled = false;
    $('ask').disabled = false;
    $('loading').hidden = true;
  }
};
for (const button of document.querySelectorAll('[data-question]')) {
  button.onclick = () => { $('question').value = button.dataset.question; ask(); };
}
$('sign-out').onclick = async () => {
  const response = await fetch('/api/auth/logout', { method:'POST' });
  if (response.ok) location.assign('/');
  else { $('error').textContent = '退出失败，请重试。'; $('error').hidden = false; }
};
fetch('/api/auth/me').then(async response => {
  if (response.status === 401) { location.assign('/login'); return; }
  if (!response.ok) throw new Error('无法读取账号权限');
  const user = await response.json();
  $('scope').textContent = user.role === 'admin' ? '全行数据' : user.branch || '常用问题 · 全行汇总';
  if (user.role === 'viewer') $('export').hidden = true;
}).catch(() => { $('scope').textContent = '无法读取账号权限'; });
$('export').onclick=()=>{if(!lastResult)return;const esc=v=>'"'+String(v??'').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';const lines=[['分组',lastResult.metric.name+'（'+lastResult.metric.unit+'）'],...lastResult.rows.map(r=>[label(r.label??'总体'),r.value])];const blob=new Blob(['\uFEFF'+lines.map(r=>r.map(esc).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});const a=node('a');a.href=URL.createObjectURL(blob);a.download=lastResult.metric.code+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),500)};
function showMetrics(){const q=$('metric-search').value.toLowerCase();$('metric-list').replaceChildren();for(const m of metrics.filter(m=>JSON.stringify(m).toLowerCase().includes(q))){const card=node('div',undefined,'catalog-item');card.append(node('h3',m.name),node('code',m.code),node('p',`${m.snapshot?'当前存量':'期间流量/比率'} · 单位：${m.unit} · 维度：${m.dimensions.map(d=>dimensionNames[d]||d).join(' / ')}`),node('p',m.note||'按实际字段、状态和时间条件聚合。'));const d=node('details');d.append(node('summary','字段与数据来源'),node('pre',m.formula+'\n'+m.source+'\n时间字段：'+m.time_field));card.append(d);const b=node('button','查询这个指标 ↗');b.onclick=()=>{tab('query');$('question').value=(m.snapshot?'当前':'最近30天')+m.name;ask()};card.append(b);$('metric-list').append(card)}}
function showTables(){const q=$('table-search').value.toLowerCase();$('table-list').replaceChildren();for(const t of tables.filter(t=>(t.name+t.description).toLowerCase().includes(q))){const card=node('details',undefined,'catalog-item');card.append(node('summary',t.name+' · '+t.description));card.addEventListener('toggle',()=>{if(card.open&&!card.querySelector('pre'))card.append(node('pre',t.documentation))});$('table-list').append(card)}}
$('metric-search').oninput=showMetrics;$('table-search').oninput=showTables;
async function init(){try{const [h,c,m]=await Promise.all(['/health','/api/catalog','/api/metadata'].map(u=>fetch(u).then(r=>r.json())));$('health').textContent=h.status==='ok'?(h.demo?'● 合成数据演示模式':'● MySQL 已连接'):'● 数据库待配置';initFaq(c.faqs);metrics=c.metrics;dimensionNames=c.dimensions;tables=m.tables;$('metadata-count').textContent=`老师原始文档中的 ${tables.length} 张业务表，包含字段释义、枚举、外键与业务约束。`;showMetrics();showTables()}catch(e){$('health').textContent='服务连接失败'}}init();
