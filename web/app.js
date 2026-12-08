'use strict';

const el = (id) => document.getElementById(id);
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
const timecode = (seconds) => {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(value / 60);
  return String(minutes).padStart(2,'0') + ':' + String(value % 60).padStart(2,'0');
};
const localDate = (seconds) => new Intl.DateTimeFormat('zh-CN', {month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(seconds * 1000));
const statuses = {open:'会议进行中', closing:'等待最后一段', processing:'正在整理', ready:'纪要已生成', error:'需要处理'};
const tabNames = {summary:'会议纪要', transcript:'逐段转写', ask:'问这场会议'};
const demoID = '__example__';
const simulationID = '__simulation__';
const simulationSteps = ['开始会议', '记录讨论', '分析与分工', '工具协作', '生成纪要'];
const simulationPeople = [
  {name:'小张', role:'项目负责人', device:'设备 A', initial:'张', color:'lime'},
  {name:'小李', role:'活动策划', device:'设备 B', initial:'李', color:'blue'},
  {name:'小王', role:'视觉设计', device:'设备 C', initial:'王', color:'peach'}
];
const simulationSpeech = [
  {time:'00:12', person:'小张', color:'lime', device:'设备 A', text:'我们想下个月办一场校园创意活动，预算先控制在 5000 元以内。'},
  {time:'00:32', person:'小李', color:'blue', device:'设备 B', text:'我建议做一个周末创意市集，邀请学生展示自己的作品。'},
  {time:'00:51', person:'小王', color:'peach', device:'设备 C', text:'视觉上可以用“把想法摆出来”作为主题，海报和指示牌都围绕这个概念。'},
  {time:'01:18', person:'小张', color:'lime', device:'设备 A', text:'我们先按市集方向推进。小李，下周三前整理活动流程和志愿者需求。'},
  {time:'01:41', person:'小李', color:'blue', device:'设备 B', text:'好，我明天去问场地老师，也要确认电源和下雨时的备用地点。'},
  {time:'02:05', person:'小王', color:'peach', device:'设备 C', text:'我负责做两版海报草图，请 Agent 帮我整理活动主题和海报信息。'},
  {time:'02:28', person:'小张', color:'lime', device:'设备 A', text:'Agent，帮我们做初步预算表。没有确认的单价先标为估算。'}
];
const simulationTasks = [
  {name:'整理活动流程与志愿者需求', owner:'小李', due:'下周三前', source:'01:18'},
  {name:'询问可用场地、电源与雨天预案', owner:'小李', due:'明天', source:'01:41'},
  {name:'制作两版海报草图', owner:'小王', due:'待确认', source:'02:05'},
  {name:'整理海报信息清单', owner:'Agent', due:'待确认', source:'02:05'},
  {name:'制作初步预算表', owner:'Agent', due:'待确认', source:'02:28'}
];
const simulationBudget = [
  {name:'海报印刷', count:20, unit:10, unitName:'张'},
  {name:'现场指示牌', count:10, unit:25, unitName:'个'},
  {name:'桌椅租赁', count:10, unit:100, unitName:'组'},
  {name:'其他物料', count:1, unit:800, unitName:'批'}
];
let simulationStage = 0;
let simulationTimer = null;
const demo = {
  id:demoID, title:'工作坊开场设计', status:'ready', segments:[
    {seq:1,start:0,duration:12,text:'开场不妨让大家先写下一件想解决的小事，再交换卡片。这样每个人都会留下一个具体的问题。'},
    {seq:2,start:12,duration:10,text:'那就用卡片交换来开场吧，第一轮先按十分钟安排。'},
    {seq:3,start:22,duration:13,text:'小林，这周五前麻烦你准备一版卡片问题。分组人数我们等报名结束再定。'}
  ],summary:{
    overview:'团队讨论了工作坊的开场方式，决定让参与者写下想解决的问题并交换卡片。第一轮活动暂定十分钟。',
    ideas:[{text:'从每个人想解决的小事出发，为讨论准备具体问题。',refs:[1]}],
    decisions:[{text:'使用卡片交换作为开场，第一轮安排十分钟。',refs:[2]}],
    questions:[{text:'每组安排多少人？报名结束后再确定。',refs:[3]}],
    actions:[{text:'准备一版卡片问题。',owner:'小林',due:'本周五前',refs:[3]}]
  }
};
let state = {meetings:[],device_online:false,active_id:null};
let selected = null;
let tab = 'summary';
let busy = false;
let pendingRefresh = false;
let fetching = false;
let signature = null;
let connected = false;
const answers = new Map();
const drafts = new Map();
const statusLabel = (s) => statuses[s] || '状态更新中';
const currentMeeting = () => selected === demoID ? demo : state.meetings.find(m => String(m.id) === selected);
const isDemo = () => selected === demoID;
const segments = (meeting) => Array.isArray(meeting.segments) ? meeting.segments : [];
const formatRef = (ref, m) => {
  const s = segments(m).find(v => String(v.seq) === String(ref));
  return s ? '<button type="button" class="ref" data-ref="'+escapeHTML(s.seq)+'" title="查看第 '+escapeHTML(s.seq)+' 段原文">'+timecode(s.start)+'</button>' : '';
};
const refs = (ids, m) => '<span class="refs">'+(Array.isArray(ids) ? ids.map(id => formatRef(id,m)).join('') : '')+'</span>';
const spinnerWave = '<span class="mini-wave" aria-hidden="true">▂▅▇▃▆</span>';
const tag = (m) => '<span class="tag '+escapeHTML(m.status)+'">'+escapeHTML(statusLabel(m.status))+'</span>';
function showNotice(text){
  el('notice').textContent=text || '';
  el('notice').hidden=!text;
}
async function api(url, method='GET', data){
  let response;
  try {
    response = await fetch(url,{method,cache:'no-store',headers:method === 'POST' ? {'Content-Type':'application/json'} : {},body:method === 'POST' ? JSON.stringify(data || {}) : undefined});
  } catch { throw new Error('未连接到 Mac 会议服务。请检查服务是否已启动。'); }
  let payload;
  try { payload = await response.json(); } catch { throw new Error('会议服务没有返回有效数据。请从 Mac 服务提供的网址打开。'); }
  if(!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : ('请求失败（'+response.status+'）'));
  return payload;
}
function closeMobileMenu(){
  el('side-content').classList.remove('expanded');
  el('menu-toggle').setAttribute('aria-expanded','false');
}
function choose(id){
  stopSimulation();
  selected = id;
  const m = currentMeeting();
  tab = m?.status === 'open' ? 'transcript' : 'summary';
  showNotice('');
  closeMobileMenu();
  render();
}
async function refresh(force=false){
  if(fetching){pendingRefresh=true;return;}
  fetching=true;
  try{
    const payload = await api('/api/dashboard');
    if(!Array.isArray(payload.meetings)) throw new Error('无法读取会议列表。');
    const next = JSON.stringify(payload);
    if(!connected){showNotice('');force=true;}
    connected=true;
    if(force || next !== signature){
      signature=next;
      const before = currentMeeting()?.status;
      state=payload;
      if(selected !== simulationID && !isDemo() && !currentMeeting()) {
        let id = state.active_id ?? state.meetings[0]?.id;
        selected = id == null ? null : String(id);
        tab = currentMeeting()?.status === 'open' ? 'transcript' : 'summary';
      } else if (before === 'processing' && currentMeeting()?.status === 'ready' && tab === 'transcript') {
        tab='summary';
      }
      render();
    }
  } catch(e){
    connected=false;signature=null;
    el('device-text').textContent='服务未连接';el('device-led').classList.remove('online');
    showNotice(e.message);
    if(!el('main-content').hasChildNodes()) render();
  } finally{
    fetching=false;
    if(pendingRefresh){pendingRefresh=false;void refresh(true);}
  }
}
function render(){
  el('meeting-count').textContent=String(state.meetings.length);
  const modeText={stream:'连续录音',clip:'按键录音'}[state.device_mode];
  el('device-text').textContent=connected ? (state.device_online ? (modeText || '设备已连接') : '等待设备连接') : '服务未连接';
  el('device-led').classList.toggle('online',!!(connected && state.device_online));
  el('sample-link').setAttribute('aria-current',String(isDemo()));
  const simulationLink = document.querySelector('.simulation-link');
  simulationLink.setAttribute('aria-current', String(selected === simulationID));
  el('library').innerHTML = state.meetings.length ? state.meetings.map(m=>'<button type="button" class="library-item" aria-current="'+(String(m.id) === selected)+'" data-meeting="'+escapeHTML(m.id)+'"><span class="meeting-icon" aria-hidden="true">▤</span><b>'+escapeHTML(m.title)+'</b></button>').join('') : '<p class="library-empty">暂无会议记录</p>';
  document.querySelectorAll('.side-create').forEach(b=>{b.disabled=busy || state.active_id != null;});
  const m=currentMeeting();
  const main=el('main-content');
  if(selected === simulationID){ main.innerHTML = simulationView(); return; }
  const focused = document.activeElement;
  const preserveQuestion = focused?.id === 'question';
  const savedSelection = preserveQuestion ? [focused.selectionStart,focused.selectionEnd] : null;
  if(!m) { main.innerHTML=emptyView();return; }
  main.innerHTML=meetingView(m);
  if(preserveQuestion && el('question')){
    el('question').focus({preventScroll:true});
    el('question').setSelectionRange(...savedSelection);
  }
}
function stopSimulation(){
  if(simulationTimer !== null){ clearInterval(simulationTimer); simulationTimer = null; }
}
function setSimulationStage(stage){
  simulationStage = Math.max(0, Math.min(simulationSteps.length - 1, stage));
  if(simulationStage === simulationSteps.length - 1) stopSimulation();
  if(selected === simulationID) render();
}
function simulationView(){
  const activeStep = simulationSteps[simulationStage];
  const budgetTotal = simulationBudget.reduce((sum,item)=>sum + item.count * item.unit, 0);
  const participants = simulationPeople.map(person=>'<div class="sim-person"><span class="sim-avatar '+person.color+'">'+person.initial+'</span><div><strong>'+person.name+'</strong><small>'+person.role+'</small></div><span class="sim-device">'+person.device+'</span></div>').join('');
  const steps = simulationSteps.map((step,index)=>'<li class="sim-step '+(index === simulationStage ? 'current' : index < simulationStage ? 'complete' : '')+'"><span>'+(index < simulationStage ? '✓' : index + 1)+'</span><b>'+step+'</b></li>').join('');
  const speeches = simulationSpeech.map(speech=>'<article class="sim-speech"><time>'+speech.time+'</time><span class="sim-avatar small '+speech.color+'">'+speech.person.slice(-1)+'</span><div><div class="sim-speech-meta"><strong>'+speech.person+'</strong><span>'+speech.device+'</span></div><p>'+speech.text+'</p></div></article>').join('');
  const tasks = simulationTasks.map(task=>'<article class="sim-task"><div><strong>'+task.name+'</strong><small>依据 '+task.source+'</small></div><span>'+task.owner+'</span><small>'+task.due+'</small></article>').join('');
  const budgetRows = simulationBudget.map(item=>'<tr><td>'+item.name+'</td><td>'+item.count+' '+item.unitName+'</td><td>¥'+item.unit+'</td><td>¥'+item.count*item.unit+'</td></tr>').join('');
  const taskResult = simulationStage >= 2 ? '<section class="sim-panel"><div class="sim-panel-head"><div><p class="sim-kicker">AGENT 分析</p><h2>从讨论到行动</h2></div><span class="sim-count">5 项任务</span></div><p class="sim-description">识别任务、负责人和时间，未提及的截止日期标记为待确认。</p><div class="sim-tasks">'+tasks+'</div></section>' : '';
  const toolResult = simulationStage >= 3 ? '<section class="sim-panel"><div class="sim-panel-head"><div><p class="sim-kicker">工具库 · 模拟调用</p><h2>Agent 协作记录</h2></div><span class="sim-count">4 次调用</span></div><div class="sim-tool-list"><div><span>01</span><p><strong>会议记录检索</strong><small>提取预算上限、活动形式与设计需求</small></p><b>完成</b></div><div><span>02</span><p><strong>任务管理工具</strong><small>整理 5 项任务及责任人</small></p><b>完成</b></div><div><span>03</span><p><strong>预算计算工具</strong><small>按示例数量和单价计算小计</small></p><b>完成</b></div><div><span>04</span><p><strong>文档生成工具</strong><small>整理海报信息清单与会议纪要</small></p><b>完成</b></div></div><div class="sim-budget"><div class="sim-budget-title"><h3>初步预算</h3><span>数字均为模拟估算</span></div><div class="sim-table-wrap"><table><thead><tr><th>项目</th><th>数量</th><th>单价</th><th>小计</th></tr></thead><tbody>'+budgetRows+'</tbody></table></div><div class="sim-totals"><div><small>预计合计</small><strong>¥'+budgetTotal+'</strong></div><div><small>预算余额</small><strong>¥'+(5000-budgetTotal)+'</strong></div></div><p class="sim-footnote">场地、电源和雨天备用方案尚未计入，实际价格与数量待确认。</p></div><div class="sim-brief"><h3>海报信息清单</h3><p>活动主题“把想法摆出来”、活动形式、时间与地点、参与方式和主办方信息。其中时间、地点及参与方式待确认。</p></div></section>' : '';
  const summaryResult = simulationStage >= 4 ? '<section class="sim-panel sim-summary"><div class="sim-panel-head"><div><p class="sim-kicker">会议成果</p><h2>会议纪要</h2></div><span class="sim-count done">已生成</span></div><div class="sim-summary-grid"><div><h3>已定事项 <span>01:18</span></h3><p>优先按周末创意市集方向推进，预算上限暂定 5000 元。</p></div><div><h3>讨论想法 <span>00:32 · 00:51</span></h3><p>邀请学生展示作品，视觉主题可围绕“把想法摆出来”。</p></div><div><h3>待确认 <span>01:41 · 02:05</span></h3><p>可用场地、电源、雨天备用地点，以及海报草图的截止时间。</p></div><div><h3>下一步</h3><p>小李准备活动流程并联系场地，小王制作草图，Agent 已整理海报信息与预算草稿。</p></div></div></section>' : '';
  return '<div class="simulation-page"><div class="sim-heading"><div><p class="sim-eyebrow">多人会议模拟 <span>示例体验</span></p><h1>从讨论，到每一步行动</h1><p>校园创意市集策划 · 3 位参与者 · 预算 ¥5,000</p></div><div class="sim-heading-icon" aria-hidden="true">✳</div></div>'+
    '<div class="sim-disclaimer">这是预设的交互演示。发言、设备、Agent 结果与工具调用均为模拟，预算数字仅供演示。</div>'+
    '<section class="sim-controls"><div class="sim-controls-top"><div><p class="sim-kicker">体验进度</p><h2>'+activeStep+'</h2></div><div class="sim-buttons"><button class="quiet" data-action="simulation-reset">重新开始</button><button class="quiet" data-action="simulation-play">'+(simulationTimer !== null?'暂停播放':'自动播放')+'</button><button class="create" data-action="simulation-next" '+(simulationStage === 4?'disabled':'')+'>'+(simulationStage === 0?'开始模拟':'下一步')+'</button></div></div><ol class="sim-stepper">'+steps+'</ol></section>'+
    '<div class="sim-layout"><div class="sim-primary"><section class="sim-panel"><div class="sim-panel-head"><div><p class="sim-kicker">现场讨论</p><h2>发言记录</h2></div><span class="sim-count">'+(simulationStage >= 1 ? '7 条发言' : '等待开始')+'</span></div>'+(simulationStage >= 1?'<div class="sim-transcript">'+speeches+'</div>':'<div class="sim-empty"><span class="sim-empty-icon">✳</span><p>开始模拟后，三人的讨论会显示在这里。</p></div>')+'</section>'+taskResult+toolResult+summaryResult+'</div><aside class="sim-side"><section class="sim-panel"><p class="sim-kicker">模拟参会者</p><h2>会议成员</h2><div class="sim-people">'+participants+'</div><p class="sim-footnote">每位成员佩戴一台 StickS3。设备绑定与说话人区分为模拟功能。</p></section><section class="sim-guide"><p class="sim-kicker">本次会议目标</p><h2>策划校园创意市集</h2><p>整理现场讨论，明确任务分工，并由 Agent 协助生成海报信息和预算草稿。</p><div><span>举办时间</span><strong>下个月</strong></div><div><span>预算上限</span><strong>¥5,000</strong></div></section></aside></div></div>';
}
function emptyView(){
  const wave=[8,13,19,11,24,38,27,48,65,38,75,55,33,60,42,18,31,24,15,12,6].map(v=>'<i style="--h:'+v+'px"></i>').join('');
  return '<div class="title-row"><div><h1>会议工作台</h1><p class="subtitle">在这里查看现场讨论的原文、决定和待办。</p></div></div>'+
    '<section class="empty-card"><div class="empty-copy"><h2>开始第一场会议</h2><p>为这次讨论取个名字，再用 StickS3 记录发言。转写会陆续显示在这里。</p><button class="create" data-action="new">＋ 新建会议</button></div><div class="signal-art" aria-hidden="true"><div class="scope"><div class="wave">'+wave+'</div></div></div></section>'+
    '<div class="helper-box"><h3>先看看纪要</h3><p>通过示例查看结论，并按时间戳核对讨论原文。</p><button class="quiet" data-action="sample">查看示例</button></div>';
}
function meetingView(m){
  const parts=segments(m);
  const count=parts.filter(s=>Boolean(s.text)).length;
  const countLine='<span>'+parts.length+' 段录音</span>';
  const subtitle=(isDemo()?'<span>示例会议 · 模拟内容</span>':'<span>'+escapeHTML(localDate(m.created))+'</span>')+tag(m)+countLine;
  const actions=[];
  if(m.status === 'open' && !isDemo()) actions.push('<button type="button" class="end-button" data-action="end" '+(busy?'disabled':'')+'>结束并生成纪要</button>');
  if(m.status === 'closing' && !isDemo()) actions.push('<button type="button" class="quiet" data-action="finalize" '+(busy?'disabled':'')+'>仅总结已收到片段</button>');
  if(m.status === 'error' && !isDemo()) actions.push('<button type="button" class="warn" data-action="retry" '+(busy?'disabled':'')+'>重新处理</button>');
  const recordingMessage=!state.device_online?'等待 StickS3 连接':state.device_mode==='clip'?'按住 StickS3 正面按钮记录发言，松开上传':'正在接收会议录音';
  const stageText={open:recordingMessage,closing:'等待最后一段录音上传',processing:'正在处理会议内容'};
  const progress = stageText[m.status] ? '<div class="progress">'+spinnerWave+'<div><strong>'+escapeHTML(stageText[m.status])+'</strong><small>'+count+' / '+parts.length+' 段已转写</small></div></div>' : '';
  const nav = Object.entries(tabNames).filter(([k])=>k !== 'ask' || (!isDemo() && m.status === 'ready')).map(([k,label])=>'<button type="button" class="tab '+(k===tab?'active':'')+'" aria-pressed="'+(k===tab)+'" data-tab="'+k+'">'+label+'</button>').join('');
  return '<div class="title-row"><div><h1>'+escapeHTML(m.title)+'</h1><p class="subtitle">'+subtitle+'</p></div><div class="row-actions">'+actions.join('')+'</div></div>'+progress+
    '<div class="tabs" aria-label="会议内容">'+nav+'</div>'+
    (m.note ? '<p class="inline-note">'+escapeHTML(m.note)+'</p>' : '')+
    (!isDemo() && m.status === 'open' && !state.device_online ? '<p class="inline-note">等待会议固件连接。当前原版语音输入固件需要切换到会议固件才能连续录音。</p>' : '')+
    (m.error ? '<p class="form-error" role="alert">'+escapeHTML(m.error)+'</p>' : '')+
    (tab === 'transcript' ? transcriptView(m) : tab === 'ask' ? askView(m) : summaryView(m));
}
function transcriptView(m){
  const parts=segments(m);
  if(!parts.length)return '<section class="sheet centered"><h2>暂无转写片段</h2><p>收到 StickS3 的第一段录音后，文字和时间戳会显示在这里。</p></section>';
  return '<section class="sheet"><div class="sheet-header"><h2>逐段转写</h2><small>'+parts.length+' 段</small></div>'+parts.map(s=>{
    const err=s.error ? '处理失败 · '+s.error : s.status === 'error' ? '转写失败' : s.status === 'skipped' ? '此段未检测到语音' : s.status === 'ready' ? '此段无文字' : '等待转写';
    const editable = !isDemo() && ['open','ready','error'].includes(m.status) && ['ready','error'].includes(s.status);
    return '<article tabindex="-1" id="segment-'+escapeHTML(s.seq)+'" class="segment"><time>'+timecode(s.start)+'</time><div><div class="trans-meta">片段 '+escapeHTML(s.seq)+(s.duration?' · '+timecode(s.duration):'')+(s.marked?' · 已标记':'')+'</div><p>'+escapeHTML(s.text || err)+'</p>'+(editable?'<button type="button" class="quiet" data-edit="'+escapeHTML(s.seq)+'">修改转写</button>':'')+'</div></article>';
  }).join('')+'</section>';
}
function summaryView(m){
  if(!m.summary){
    const msg=m.status === 'open' ? '会议结束后，可以在这里查看讨论中的想法、决定、待办和悬而未决的问题。' : m.status === 'closing' ? '设备正在发送最后一段录音。如果设备已断开，可以选择仅总结已收到的片段。' : m.status === 'processing' ? '系统正在整理已记录的讨论片段，本页会自动更新。' : '请查看逐段转写和上方的处理提示。';
    return '<section class="sheet centered"><h2>'+ (m.status === 'processing' ? '正在生成纪要' : '尚未生成纪要')+'</h2><p>'+msg+'</p></section>';
  }
  const cards=[['decisions','已定事项'],['actions','后续待办'],['ideas','讨论想法'],['questions','待确认问题']];
  return '<section class="sheet"><h2>讨论概览</h2><p class="overview">'+escapeHTML(m.summary.overview || '暂无概览')+'</p></section>'+
    '<div class="card-grid">'+cards.map(([key,title])=>{
      const items=Array.isArray(m.summary[key]) ? m.summary[key] : [];
      return '<section class="sheet"><div class="sheet-header"><h2>'+title+'</h2><small>'+items.length+'</small></div>'+(!items.length?'<p class="muted">暂无记录</p>':items.map(item=>{
        const detail=key === 'actions'?'<small class="entry-details">负责人 '+escapeHTML(item.owner||'待确认')+' · 截止 '+escapeHTML(item.due||'待确认')+'</small>':'';
        return '<div class="entry">'+escapeHTML(item.text)+refs(item.refs,m)+detail+'</div>';
      }).join(''))+'</section>';
    }).join('')+'</div>';
}
function askView(m){
  const old=answers.get(String(m.id));
  return '<section class="sheet"><h2>询问会议内容</h2><form id="ask-form" class="ask-form"><label for="question">你的问题</label><textarea id="question" required maxlength="1000" placeholder="例如：预算讨论中有哪些不同意见？">'+escapeHTML(drafts.get(selected)||'')+'</textarea><div class="ask-foot"><button class="create" '+(busy?'disabled':'')+'>'+(busy?'查询中…':'查找答案')+'</button></div></form>'+
    (old?'<div class="answer"><h3>'+escapeHTML(old.question)+'</h3><p>'+escapeHTML(old.answer)+'</p>'+refs(old.refs,m)+'</div>':'')+'</section>';
}
async function mutate(action){
  if(busy) return;
  const m=currentMeeting();
  if(!m || isDemo())return;
  busy=true;showNotice('');render();
  try{
    await api('/api/meetings/'+encodeURIComponent(m.id)+'/'+action,'POST',{});
    if(action === 'end' || action === 'finalize') tab='summary';
    await refresh(true);
  }catch(e){showNotice(e.message);}
  finally{busy=false;render();}
}
document.addEventListener('click',e=>{
  const b=e.target.closest('button');if(!b || b.disabled) return;
  if(b.dataset.edit != null){
    const meeting=currentMeeting();
    const part=segments(meeting).find(s=>String(s.seq)===b.dataset.edit);
    if(!part) return;
    const revised=window.prompt('修改这段转写。已生成的纪要会根据修改重新整理。', part.text || '');
    if(revised === null || !revised.trim()) return;
    busy=true;render();
    api('/api/meetings/'+encodeURIComponent(meeting.id)+'/segments/'+encodeURIComponent(part.seq),'POST',{text:revised})
      .then(()=>refresh(true)).catch(err=>showNotice(err.message)).finally(()=>{busy=false;render();});
    return;
  }
  if(b.dataset.meeting != null){choose(b.dataset.meeting);return;}
  if(b.dataset.tab){tab=b.dataset.tab;render();return;}
  if(b.dataset.ref != null){
    tab='transcript';render();const target=el('segment-'+b.dataset.ref);
    if(target){target.classList.add('flash');target.focus({preventScroll:true});target.scrollIntoView({block:'center'});setTimeout(()=>target.classList.remove('flash'),1800);}
    return;
  }
  switch(b.dataset.action){
    case 'simulation':stopSimulation();selected=simulationID;simulationStage=0;showNotice('');closeMobileMenu();render();break;
    case 'simulation-next':stopSimulation();setSimulationStage(simulationStage+1);break;
    case 'simulation-reset':stopSimulation();setSimulationStage(0);break;
    case 'simulation-play':
      if(simulationTimer !== null){stopSimulation();render();break;}
      if(simulationStage === 4) simulationStage=0;
      simulationTimer=setInterval(()=>setSimulationStage(simulationStage+1),2200);
      render();break;
    case 'new':{
      el('new-error').textContent='';el('meeting-title').value='';
      el('new-dialog').showModal();el('meeting-title').focus();break;
    }
    case 'cancel-new':el('new-dialog').close();break;
    case 'sample':choose(demoID);break;
    case 'end':void mutate('end');break;
    case 'finalize':if(window.confirm('确定只用已收到的录音生成纪要？未上传的片段可能无法计入。'))void mutate('finalize');break;
    case 'retry':void mutate('retry');break;
  }
});
el('menu-toggle').addEventListener('click',()=>{
  const open=el('side-content').classList.toggle('expanded');
  el('menu-toggle').setAttribute('aria-expanded',String(open));
});
el('new-form').addEventListener('submit',async e=>{
  e.preventDefault();if(busy) return;
  const title=el('meeting-title').value.trim();if(!title){el('new-error').textContent='请输入会议名称。';return;}
  el('create-submit').disabled=true;busy=true;
  try{
    const created=await api('/api/meetings','POST',{title});
    await refresh(true);const id=created.id ?? created.meeting?.id ?? state.active_id;
    el('new-dialog').close();
    if(id!=null)choose(String(id));else render();
  }catch(err){el('new-error').textContent=err.message;}
  finally{busy=false;el('create-submit').disabled=false;render();}
});
document.addEventListener('input',e=>{if(e.target.id==='question') drafts.set(selected,e.target.value);});
document.addEventListener('submit',async e=>{
  if(e.target.id!=='ask-form') return;
  e.preventDefault();const id=selected;const q=(drafts.get(id)||'').trim();if(!q || busy)return;
  busy=true;showNotice('');render();
  try{
    const reply=await api('/api/meetings/'+encodeURIComponent(id)+'/ask','POST',{question:q});
    answers.set(id,{...reply,question:q});drafts.delete(id);
  }catch(err){ showNotice(err.message); }
  finally{busy=false;render();}
});
el('today').textContent=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric',weekday:'short'}).format(new Date());
void refresh(true);
setInterval(()=>{if(!document.hidden)void refresh();},2500);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
