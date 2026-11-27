import {
  DURATION_LABELS, summarize, filterOrders, buildDailyTrend, buildHourly,
  buildArrivalHourly, reportDay, groupBy, average, median, percentile,
  rate, canonicalBrand
} from './analytics.js';

const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtInt = (v) => Number.isFinite(Number(v)) ? Number(v).toLocaleString('en-US',{maximumFractionDigits:0}) : '—';
const fmtNum = (v,d=1) => Number.isFinite(Number(v)) ? Number(v).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d}) : '—';
const fmtPct = (v,d=1) => Number.isFinite(Number(v)) ? `${(Number(v)*100).toFixed(d)}%` : '—';
const fmtMin = (v) => Number.isFinite(Number(v)) ? `${fmtNum(v,1)} min` : '—';
const niceDate = (s) => s ? new Date(`${s}T00:00:00`).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}) : '—';
const shortDay = (s) => s ? new Date(`${s}T12:00:00`).toLocaleDateString('en-GB',{day:'2-digit',month:'short'}) : s;
const shiftCalendarDate = (date, days) => { const [y,m,d]=String(date).split('-').map(Number); return new Date(Date.UTC(y,m-1,d+days)).toISOString().slice(0,10); };
const sortText = (a,b) => String(a??'').localeCompare(String(b??''),undefined,{numeric:true,sensitivity:'base'});
const unique = (values) => [...new Set(values.filter((v) => v !== null && v !== undefined && String(v).trim() !== ''))];
const statusAliases = {
  cancelled:['cancelled','canceled','provider_cancelled'], rejected:['rejected'], returned:['returned'],
  partial:['partial-delivered','partially_delivered','partial delivered'], transferred:['transferred','transfer','transferred_out','transferred-out']
};

const state = {
  me:null, bootstrap:null, orders:[], ready:false, currentView:'overview',
  slaRules:{}, companyRules:{prefixAliases:{},providerAliases:{},prefixStartsWith:{C:'Captain Hub'}},
  branchDirectory:[], brandAliases:{}, customGroups:[], visibleMetrics:[], exportColumns:[],
  customRows:[], customFilters:null, reportRows:[], reportFrom:'2026-11-12', reportTo:'2026-11-18'
};

const metricDefs = [
  {key:'total',label:'Total orders',type:'count',direction:'neutral'},
  {key:'delivered',label:'Delivered orders',type:'count',direction:'neutral'},
  {key:'deliveredRate',label:'Delivery rate',type:'rate',direction:'up'},
  {key:'cancelled',label:'Cancelled orders',type:'count',direction:'down'},
  {key:'cancelRate',label:'Cancellation rate',type:'rate',direction:'down'},
  {key:'rejected',label:'Rejected orders',type:'count',direction:'down'},
  {key:'rejectionRate',label:'Rejection rate',type:'rate',direction:'down'},
  {key:'returned',label:'Returned orders',type:'count',direction:'down'},
  {key:'partial',label:'Partial deliveries',type:'count',direction:'neutral'},
  {key:'transferred',label:'Transferred orders',type:'count',direction:'down'},
  {key:'avgTrip',label:'Average delivery time',type:'minutes',direction:'down'},
  {key:'medianTrip',label:'Median delivery time',type:'minutes',direction:'down'},
  {key:'p90Trip',label:'P90 delivery time',type:'minutes',direction:'down'},
  {key:'unassigned_duration',label:'Average unassigned time',type:'stage',direction:'down'},
  {key:'to_pickup_duration',label:'Average to pickup time',type:'stage',direction:'down'},
  {key:'at_pickup_duration',label:'Average at pickup / branch wait',type:'stage',direction:'down'},
  {key:'picked_up_duration',label:'Average pickup handoff time',type:'stage',direction:'down'},
  {key:'in_delivery_duration',label:'Average in-delivery time',type:'stage',direction:'down'},
  {key:'at_delivery_duration',label:'Average at-delivery time',type:'stage',direction:'down'},
  {key:'trip_duration',label:'Average trip duration',type:'stage',direction:'down'},
  {key:'avgTimeExWait',label:'Average delivery time excluding branch wait',type:'minutes',direction:'down'},
  {key:'waitingShare',label:'Branch wait share of trip',type:'rate',direction:'down'},
  {key:'onTimeRate',label:'Service efficiency · on-time SLA',type:'rate',direction:'up'},
  {key:'lateRate',label:'Late delivery rate',type:'rate',direction:'down'},
  {key:'uniform30Rate',label:'Delivered within 30 minutes',type:'rate',direction:'up'},
  {key:'onTimeExWaitRate',label:'On-time rate excluding branch wait',type:'rate',direction:'up'},
  {key:'lateOnlyBecauseWait',label:'Late only because of branch wait',type:'count',direction:'down'},
  {key:'drivers',label:'Unique drivers',type:'count',direction:'neutral'},
  {key:'companies',label:'Active companies',type:'count',direction:'neutral'},
  {key:'brands',label:'Active brands',type:'count',direction:'neutral'},
  {key:'branches',label:'Active branches',type:'count',direction:'neutral'}
];
const defaultVisibleMetrics = ['total','delivered','deliveredRate','cancelled','cancelRate','transferred','avgTrip','to_pickup_duration','at_pickup_duration','in_delivery_duration','onTimeRate','drivers'];
const defaultExportColumns = ['order_date','created_time','status','brand','company','branch','city','driver','trip_duration','to_pickup_duration','at_pickup_duration','in_delivery_duration','at_delivery_duration','delivered_at'];
const exportColumnDefs = [
 ['order_date','Creation date'],['created_time','Creation time'],['ext_id','External order ID'],['order_id','Order ID'],['status','Order status'],['brand','Brand / restaurant'],['company','Delivery company'],['provider','Raw provider field'],['branch','Branch'],['city','City'],['region','Region'],['region_code','Region code'],['driver','Driver'],
 ['trip_duration','Total delivery duration'],['unassigned_duration','Unassigned duration'],['to_pickup_duration','To pickup duration'],['at_pickup_duration','At pickup / waiting duration'],['picked_up_duration','Pickup handoff duration'],['in_delivery_duration','In delivery duration'],['at_delivery_duration','At delivery duration'],
 ['unassigned_at','Unassigned timestamp'],['accepted_at','Accepted timestamp'],['to_pickup_at','To pickup timestamp'],['at_pickup_at','At pickup timestamp'],['picked_up_at','Picked up timestamp'],['in_delivery_at','In delivery timestamp'],['at_delivery_at','At delivery timestamp'],['delivered_at','Delivered / arrival timestamp'],['cancelled_at','Cancellation timestamp'],['source_file','Source CSV']
];

function toast(message, type='') {
  const node=document.createElement('div'); node.className=`toast ${type}`; node.textContent=message;
  $('toastStack')?.appendChild(node); setTimeout(()=>node.remove(),4600);
}
function showLogin(show=true) { $('loginScreen').style.display=show?'grid':'none'; document.querySelector('.app-shell').style.display=show?'none':'block'; }
function setBootMessage(message) { const node=$('bootMessage'); if(node) node.textContent=message; }
function showBootLoading(message='Checking your account…') {
  showLogin(false); const overlay=$('bootOverlay'); if(overlay) overlay.hidden=false; setBootMessage(message);
}
function hideBootLoading() { const overlay=$('bootOverlay'); if(overlay) overlay.hidden=true; }
function setBusy(message) { if ($('topDataStatus')) $('topDataStatus').textContent=message; setBootMessage(message); }
async function api(path, options={}) {
  const opts={credentials:'same-origin',...options};
  if (opts.body && !(opts.body instanceof FormData) && typeof opts.body!=='string') { opts.headers={...(opts.headers||{}),'Content-Type':'application/json'}; opts.body=JSON.stringify(opts.body); }
  const res=await fetch(path,opts);
  const ct=res.headers.get('content-type')||'';
  const data=ct.includes('application/json')?await res.json():null;
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

async function streamOrders() {
  const res=await fetch('/api/orders',{credentials:'same-origin',cache:'no-store'});
  if (!res.ok) throw new Error('Could not load the operational order database.');
  const reader=res.body.getReader(); const decoder=new TextDecoder(); let pending=''; const rows=[]; let chunkCount=0;
  while(true) {
    const {value,done}=await reader.read();
    if(done) break;
    pending+=decoder.decode(value,{stream:true});
    let cut;
    while((cut=pending.indexOf('\n'))>=0) {
      const line=pending.slice(0,cut); pending=pending.slice(cut+1);
      if(line.trim()) rows.push(JSON.parse(line));
    }
    chunkCount++;
    if(chunkCount%2===0) setBusy(`Loading historical orders · ${fmtInt(rows.length)} loaded…`);
  }
  pending+=decoder.decode(); if(pending.trim()) rows.push(JSON.parse(pending));
  return rows;
}

async function bootWorkspace() {
  showBootLoading('Connecting securely to the database…');
  try {
    setBusy('Connecting to SQLite…');
    const meta=await api('/api/bootstrap');
    state.bootstrap=meta; state.me=meta.user; state.slaRules=meta.slaRules||{};
    state.companyRules=meta.companyRules||{prefixAliases:{},providerAliases:{},prefixStartsWith:{}};
    state.branchDirectory=meta.branchDirectory||[]; state.brandAliases=meta.brandAliases||{}; state.customGroups=meta.customGroups||[];
    state.visibleMetrics=JSON.parse(localStorage.getItem('northstar_visible_metrics')||'null')||defaultVisibleMetrics.slice();
    state.exportColumns=JSON.parse(localStorage.getItem('northstar_export_columns')||'null')||defaultExportColumns.slice();

    // Show the authenticated workspace before downloading the full 200k+ order history.
    // This prevents a successful sign-in from looking like a rejected login or a frozen page.
    state.orders=[]; state.ready=true;
    hideBootLoading(); showLogin(false); applyRoleAccess();
    setupFilterOptions(); setupCustomControls(); setupExportControls(); setupAdminPage(); setupMetricToggles();
    setDefaultDates(); updateAll();
    setUserControls();
    if(state.me.mustChange) openPasswordModal(true);

    setBusy(`Signed in · preparing ${fmtInt(meta.ordersCount||0)} historical orders…`);
    try {
      state.orders=await streamOrders();
      updateAll(); setUserControls();
      $('topDataStatus').textContent=`${fmtInt(state.orders.length)} orders · SQLite`;
      toast(`${fmtInt(state.orders.length)} operational orders loaded from SQLite.`,'success');
    } catch(loadErr) {
      console.error('Historical order load failed after sign-in:', loadErr);
      setBusy('Signed in · order history could not be loaded');
      toast(`You are signed in, but historical data did not finish loading: ${loadErr.message||loadErr}`,'error');
    }
  } catch(err) {
    hideBootLoading(); state.ready=false; showLogin(true);
    const message=String(err?.message||err);
    $('loginError').textContent=message.includes('Failed to fetch') || message.includes('NetworkError')
      ? 'The dashboard server could not be reached. Close other dashboard windows, start the updated run_dashboard.bat, and open http://127.0.0.1:8000.'
      : `Your credentials were accepted, but workspace setup failed: ${message}`;
    toast(message,'error');
  }
}

function setUserControls() {
  $('rolePill').textContent=state.me.role==='admin'?'ADMIN':'REVIEWER · READ ONLY';
  $('topDataStatus').textContent=`${fmtInt(state.orders.length)} orders · SQLite`;
  $('databaseCountChip').textContent=`${fmtInt(state.orders.length)} stored orders`;
}
function applyRoleAccess() {
  const admin=state.me?.role==='admin';
  document.querySelectorAll('.admin-only').forEach(n=>{n.hidden=!admin;});
  document.querySelectorAll('[data-view="admin"],[data-view="data"]').forEach(n=>{n.hidden=!admin;});
  if(!admin && ['admin','data'].includes(state.currentView)) navigate('review');
}
function openPasswordModal(required=false) {
  $('passwordModal').hidden=false; $('cancelPassword').hidden=required;
  $('currentPassword').value=''; $('newPassword').value=''; $('confirmPassword').value='';
  $('passwordModal').dataset.required=required?'1':'0';
}
function closePasswordModal() { if($('passwordModal').dataset.required==='1') return; $('passwordModal').hidden=true; }

async function handleLogin(ev) {
  ev.preventDefault(); $('loginError').textContent=''; $('loginSubmit').disabled=true; $('loginSubmit').textContent='Checking…';
  try {
    const result=await api('/api/login',{method:'POST',body:{username:$('loginUsername').value.trim(),password:$('loginPassword').value}});
    state.me=result.user; showBootLoading('Your account is verified. Preparing your workspace…'); await bootWorkspace();
  } catch(err) {
    const message=String(err?.message||err);
    $('loginError').textContent=message.includes('Failed to fetch') || message.includes('NetworkError')
      ? 'Cannot contact the dashboard server. Start run_dashboard.bat, then open http://127.0.0.1:8000.'
      : message;
  }
  finally {$('loginSubmit').disabled=false; $('loginSubmit').textContent='Sign in →';}
}
async function handleLogout() {
  try { await api('/api/logout',{method:'POST',body:{}}); } catch(_){}
  state.me=null;state.orders=[];state.ready=false;showLogin(true);$('loginPassword').value='';$('loginUsername').focus();
}
async function handlePasswordChange(ev) {
  ev.preventDefault(); const n=$('newPassword').value;
  if(n!==$('confirmPassword').value){toast('The new passwords do not match.','error');return;}
  try { await api('/api/change-password',{method:'POST',body:{oldPassword:$('currentPassword').value,newPassword:n}}); state.me.mustChange=false; $('passwordModal').hidden=true;$('passwordModal').dataset.required='0';toast('Password updated.','success'); }
  catch(err){toast(err.message,'error');}
}

function optionFill(select, values, firstLabel='All') {
  if(!select)return;
  const current=select.value;
  select.innerHTML=`<option value="">${escapeHtml(firstLabel)}</option>`+values.map(v=>`<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
  if(values.includes(current))select.value=current;
}
function multiFill(select, values, selected=[]) {
  if(!select)return;
  select.innerHTML=values.map(v=>`<option value="${escapeHtml(v)}" ${selected.includes(v)?'selected':''}>${escapeHtml(v)}</option>`).join('');
}
function selectedValues(select) { return select?[...select.selectedOptions].map(o=>o.value):[]; }
function hourOptions(select, include24=false) {
  if(!select)return;
  select.innerHTML=Array.from({length:include24?25:24},(_,i)=>`<option value="${i}">${i===24?'24:00':String(i).padStart(2,'0')+':00'}</option>`).join('');
}
function setupFilterOptions() {
  const d=state.bootstrap.dimensions||{};
  optionFill($('filterBrand'),d.brands||[],'All brands'); optionFill($('filterCompany'),d.companies||[],'All companies');
  optionFill($('filterBranch'),d.branches||[],'All branches'); optionFill($('filterDriver'),d.drivers||[],'All drivers'); optionFill($('filterStatus'),d.statuses||[],'All statuses');
  hourOptions($('filterHourFrom'));hourOptions($('filterHourTo'),true);$('filterHourTo').value='24';
  $('brandCount').textContent=fmtInt((d.brands||[]).length);$('companyCount').textContent=fmtInt((d.companies||[]).length);
  $('branchCount').textContent=fmtInt((d.branches||[]).length);$('driverCount').textContent=fmtInt((d.drivers||[]).length);
  optionFill($('brandEntitySelect'),d.brands||[],'All brands');optionFill($('companyEntitySelect'),d.companies||[],'All companies');
  optionFill($('branchEntitySelect'),d.branches||[],'All branches');optionFill($('driverEntitySelect'),d.drivers||[],'All drivers');
  const statuses=d.statuses||[];
  optionFill($('exportBrand'),d.brands||[],'All brands');optionFill($('exportCompany'),d.companies||[],'All companies');
  optionFill($('exportBranch'),d.branches||[],'All branches');optionFill($('exportStatus'),statuses,'All statuses');
  multiFill($('customBrands'),d.brands||[]);multiFill($('customCompanies'),d.companies||[]);multiFill($('customBranches'),d.branches||[]);multiFill($('customStatuses'),statuses);
  fillEntityCompareOptions();
}
function setDefaultDates() {
  const min=state.bootstrap.dateRange?.min_date||'2026-10-01',max=state.bootstrap.dateRange?.max_date||'2026-11-26';
  ['filterFrom','periodAFrom','periodBFrom','reportFrom','customFrom','exportFrom'].forEach(id=>{if($(id))$(id).min=min;});
  ['filterTo','periodATo','periodBTo','reportTo','customTo','exportTo'].forEach(id=>{if($(id))$(id).max=max;});
  if(!$('filterFrom').value)$('filterFrom').value=min;if(!$('filterTo').value)$('filterTo').value=max;
  $('periodAFrom').value='2026-10-01';$('periodATo').value='2026-10-31';$('periodBFrom').value='2026-11-01';$('periodBTo').value=max;
  $('customFrom').value=min;$('customTo').value=max;$('exportFrom').value=min;$('exportTo').value=max;
  $('exportHourFrom').value='0';$('exportHourTo').value='24';
  ['customHourFrom','exportHourFrom'].forEach(id=>hourOptions($(id)));
  ['customHourTo','exportHourTo'].forEach(id=>hourOptions($(id),true));
  $('customHourTo').value='24';$('exportHourTo').value='24';
}
function setupCustomControls() {
  const group=$('savedGroupSelect');group.innerHTML='<option value="">Load saved group…</option>'+(state.customGroups||[]).map(g=>`<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join('');
}
function setupExportControls() {
  const wrap=$('exportColumnToggles');wrap.innerHTML=exportColumnDefs.map(([key,label])=>`<label class="toggle-choice"><input type="checkbox" data-export-column="${key}" ${state.exportColumns.includes(key)?'checked':''}><span>${escapeHtml(label)}</span></label>`).join('');
}
function setupMetricToggles() {
  $('metricToggles').innerHTML=metricDefs.map(m=>`<label class="toggle-choice"><input type="checkbox" data-metric="${m.key}" ${state.visibleMetrics.includes(m.key)?'checked':''}><span>${escapeHtml(m.label)}</span></label>`).join('');
}

function getGlobalFilters() {
  return {from:$('filterFrom').value,to:$('filterTo').value,hourFrom:Number($('filterHourFrom').value||0),hourTo:Number($('filterHourTo').value||24),brand:$('filterBrand').value,company:$('filterCompany').value,branch:$('filterBranch').value,driver:$('filterDriver').value,status:$('filterStatus').value};
}
function applyFilters(rows, filters={}) {
  const f=filters; const arr=(k)=>Array.isArray(f[k])?f[k]:(f[k]?[f[k]]:[]);
  const brands=arr('brands').length?arr('brands'):(f.brand?[f.brand]:[]);
  const companies=arr('companies').length?arr('companies'):(f.company?[f.company]:[]);
  const branches=arr('branches').length?arr('branches'):(f.branch?[f.branch]:[]);
  const drivers=arr('drivers').length?arr('drivers'):(f.driver?[f.driver]:[]);
  const statuses=arr('statuses').length?arr('statuses'):(f.status?[f.status]:[]);
  const hf=Number.isFinite(Number(f.hourFrom))?Number(f.hourFrom):0, ht=Number.isFinite(Number(f.hourTo))?Number(f.hourTo):24;
  return rows.filter(o=>{
    if(f.from && o.date<f.from)return false;if(f.to && o.date>f.to)return false;
    // All date/hour filtering is based only on createdAtDate + createdAtTime.
    if(o.minute<hf*60 || o.minute>=ht*60)return false;
    if(brands.length&&!brands.includes(o.brand))return false;if(companies.length&&!companies.includes(o.company))return false;
    if(branches.length&&!branches.includes(o.branch))return false;if(drivers.length&&!drivers.includes(o.driver))return false;
    if(statuses.length&&!statuses.includes(o.status))return false;
    return true;
  });
}
function baseFilteredRows() { return applyFilters(state.orders,getGlobalFilters()); }
function sum(rows) { return summarize(rows,state.slaRules); }
function groupRows(rows,keyFn) {
  const getKey=typeof keyFn==='function'?keyFn:(row)=>row?.[keyFn];
  const m=new Map();for(const row of rows){const key=getKey(row);if(key===null||key===undefined||key==='')continue;if(!m.has(key))m.set(key,[]);m.get(key).push(row);}return m;
}
function aggregate(rows,keyFn,labelFn=(x)=>x) {
  return [...groupRows(rows,keyFn)].map(([key,items])=>({key,label:labelFn(key,items),rows:items,...sum(items)})).sort((a,b)=>b.total-a.total||sortText(a.label,b.label));
}
function getMetric(summary,key,type) { return type==='stage' ? summary.avgByStage?.[key]??null : summary[key]??null; }
function metricValue(summary,key) { const def=metricDefs.find(x=>x.key===key);return def?getMetric(summary,key,def.type):null; }
function formatMetric(value,type) { if(value===null||value===undefined||!Number.isFinite(Number(value)))return '—';if(type==='rate')return fmtPct(value,1);if(type==='minutes'||type==='stage')return fmtMin(value);return fmtInt(value); }
function kpiCard(label,value,meta='',tone='') {return `<article class="kpi-card ${tone}"><div class="kpi-label">${escapeHtml(label)}</div><div class="kpi-value">${escapeHtml(value)}</div><div class="kpi-meta">${escapeHtml(meta)}</div></article>`;}
function renderKpis(container, rows) { if(!container)return;container.innerHTML=rows.map(x=>kpiCard(x[0],x[1],x[2]||'',x[3]||'')).join(''); }
function makeOverviewKpis(s) {
  return [
    ['Total orders',fmtInt(s.total),`${fmtInt(s.brands)} brands · ${fmtInt(s.branches)} branches`,''],
    ['Delivered orders',fmtInt(s.delivered),`${fmtPct(s.deliveredRate)} delivery rate`,'good'],
    ['Cancelled orders',fmtInt(s.cancelled),`${fmtPct(s.cancelRate)} of all orders`,''],
    ['Transferred orders',fmtInt(s.transferred),'Statuses mapped as transfer / transferred',''],
    ['Average delivery time',fmtMin(s.avgTrip),'Created → delivered · delivered orders only',''],
    ['Service efficiency',fmtPct(s.onTimeRate),'Delivered within brand SLA','good'],
    ['Average to pickup',fmtMin(s.avgByStage.to_pickup_duration),'Driver travelling to branch',''],
    ['Average at pickup / wait',fmtMin(s.avgByStage.at_pickup_duration),'Waiting at branch before pickup',''],
    ['Average in delivery',fmtMin(s.avgByStage.in_delivery_duration),'Branch → customer stage',''],
    ['Average at delivery',fmtMin(s.avgByStage.at_delivery_duration),'Final delivery stage',''],
    ['Average unassigned',fmtMin(s.avgByStage.unassigned_duration),'Waiting for a driver to accept',''],
    ['Unique drivers',fmtInt(s.drivers),`${fmtInt(s.companies)} delivery partners`,'']
  ];
}
function renderTable(headEl,bodyEl,headers,rows,empty='No matching records') {
  if(headEl)headEl.innerHTML='<tr>'+headers.map(h=>`<th>${escapeHtml(h)}</th>`).join('')+'</tr>';
  if(bodyEl)bodyEl.innerHTML=rows.length?rows.map(row=>'<tr>'+row.map(v=>`<td>${v===null||v===undefined?'—':v}</td>`).join('')+'</tr>').join(''):`<tr><td colspan="${headers.length}" class="empty-cell">${escapeHtml(empty)}</td></tr>`;
}
function renderOverview() {
  const rows=baseFilteredRows(), s=sum(rows);
  renderKpis($('overviewKpis'),makeOverviewKpis(s));
  $('overviewSubtitle').textContent=`${fmtInt(rows.length)} orders within the selected creation-date and time filters.`;
  $('lastRefreshed').textContent=new Date().toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});
  $('activeRangeChip').textContent=`${niceDate(getGlobalFilters().from)} – ${niceDate(getGlobalFilters().to)}`;
  drawDailyChart('ordersTrendChart',buildDailyTrend(rows).map(x=>x.date),buildDailyTrend(rows).map(x=>x.total),'Orders');
  const statuses=Object.entries(s.statusCounts||{}).sort((a,b)=>b[1]-a[1]);drawDonut('statusChart',statuses.map(x=>x[0]),statuses.map(x=>x[1]),'statusLegend');$('statusDonutCenter').innerHTML=`<strong>${fmtInt(s.total)}</strong><span>orders</span>`;
  const hrs=buildHourly(rows);drawBarChart('hourlyOrdersChart',hrs.map(x=>`${String(x.hour).padStart(2,'0')}:00`),hrs.map(x=>x.orders),'Orders');
  drawLineChart('hourlyDeliveryChart',hrs.map(x=>`${String(x.hour).padStart(2,'0')}`),hrs.map(x=>x.avgDelivery),'Minutes');
  const arrival=buildArrivalHourly(rows);drawBarChart('arrivalHourlyChart',arrival.map(x=>`${String(x.hour).padStart(2,'0')}:00`),arrival.map(x=>x.arrivals),'Delivered arrivals');
  const companies=aggregate(rows.filter(o=>o.company),'company').slice(0,12);
  renderTable(null,$('companyPerformanceTable'),['DELIVERY COMPANY','ORDERS','DELIVERED','CANCEL RATE','AVG DELIVERY','SERVICE EFFICIENCY'],companies.map(x=>[escapeHtml(x.label),fmtInt(x.total),fmtInt(x.delivered),fmtPct(x.cancelRate),fmtMin(x.avgTrip),fmtPct(x.onTimeRate)]));
  const brands=aggregate(rows.filter(o=>o.brand),'brand').slice(0,12);
  renderTable(null,$('brandPerformanceTable'),['BRAND / RESTAURANT','ORDERS','DELIVERED','CANCELLED','AVG DELIVERY','CANCEL RATE'],brands.map(x=>[escapeHtml(x.label),fmtInt(x.total),fmtInt(x.delivered),fmtInt(x.cancelled),fmtMin(x.avgTrip),fmtPct(x.cancelRate)]));
  $('topDataStatus').textContent=`${fmtInt(state.orders.length)} orders · SQLite`;
}

function drawCanvasBase(id) {
  const canvas=$(id);if(!canvas)return null;
  const rect=canvas.getBoundingClientRect();const w=Math.max(280,rect.width||320),h=Math.max(155,rect.height||190),ratio=window.devicePixelRatio||1;
  canvas.width=Math.round(w*ratio);canvas.height=Math.round(h*ratio);const ctx=canvas.getContext('2d');ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,w,h);return {ctx,w,h};
}
function drawBarChart(id, labels, values, yLabel='') {
  const b=drawCanvasBase(id);if(!b)return;const {ctx,w,h}=b;const left=38,right=12,top=12,bottom=34,usableW=w-left-right,usableH=h-top-bottom;const arr=values.map(v=>Number.isFinite(v)?v:0);const max=Math.max(1,...arr)*1.12;
  ctx.strokeStyle='#edf1f4';ctx.lineWidth=1;for(let i=0;i<=4;i++){const y=top+usableH*i/4;ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(w-right,y);ctx.stroke();ctx.fillStyle='#9aa6b3';ctx.font='9px Arial';ctx.textAlign='right';ctx.fillText(fmtInt(max*(1-i/4)),left-7,y+3);}
  const step=usableW/Math.max(1,arr.length),bw=Math.max(3,Math.min(24,step*.62));arr.forEach((v,i)=>{const bh=v/max*usableH,x=left+i*step+(step-bw)/2,y=top+usableH-bh;ctx.fillStyle='#25988d';ctx.beginPath();ctx.roundRect(x,y,bw,bh,3);ctx.fill();});
  const every=arr.length>18?3:arr.length>12?2:1;ctx.fillStyle='#8391a2';ctx.font='9px Arial';ctx.textAlign='center';labels.forEach((l,i)=>{if(i%every===0||i===labels.length-1)ctx.fillText(String(l).slice(0,8),left+i*step+step/2,h-12);});
}
function drawLineChart(id, labels, values, yLabel='') {
  const b=drawCanvasBase(id);if(!b)return;const {ctx,w,h}=b;const left=40,right=12,top=14,bottom=34,uw=w-left-right,uh=h-top-bottom;const vals=values.filter(v=>Number.isFinite(v));const max=Math.max(1,...vals)*1.15;
  ctx.strokeStyle='#edf1f4';for(let i=0;i<=4;i++){const y=top+uh*i/4;ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(w-right,y);ctx.stroke();ctx.fillStyle='#9aa6b3';ctx.font='9px Arial';ctx.textAlign='right';ctx.fillText(fmtNum(max*(1-i/4),0),left-7,y+3);}
  const pts=values.map((v,i)=>v===null||!Number.isFinite(v)?null:{x:left+(values.length<=1?uw/2:i*uw/(values.length-1)),y:top+uh-(v/max*uh)});
  ctx.beginPath();let started=false;pts.forEach(p=>{if(!p){started=false;return;}if(!started){ctx.moveTo(p.x,p.y);started=true;}else ctx.lineTo(p.x,p.y);});ctx.strokeStyle='#168d83';ctx.lineWidth=2.2;ctx.stroke();
  pts.forEach(p=>{if(!p)return;ctx.beginPath();ctx.arc(p.x,p.y,2.8,0,Math.PI*2);ctx.fillStyle='#168d83';ctx.fill();});
  const every=values.length>18?3:values.length>12?2:1;ctx.fillStyle='#8391a2';ctx.font='9px Arial';ctx.textAlign='center';labels.forEach((l,i)=>{if(i%every===0||i===labels.length-1)ctx.fillText(String(l).slice(5,10)||String(l).slice(0,6),left+(values.length<=1?uw/2:i*uw/(values.length-1)),h-12);});
}
function drawDonut(id, labels, values, legendId) {
  const b=drawCanvasBase(id);if(!b)return;const {ctx,w,h}=b;const total=values.reduce((a,v)=>a+(Number(v)||0),0);const colors=['#208e83','#d4a65b','#bd6970','#6885a7','#9b85b1','#72a5a0','#9ba7b4'];
  const cx=w/2,cy=h/2,r=Math.min(w,h)*.34,inner=r*.64;let start=-Math.PI/2;
  if(total){values.forEach((v,i)=>{const end=start+(v/total)*Math.PI*2;ctx.beginPath();ctx.moveTo(cx,cy);ctx.arc(cx,cy,r,start,end);ctx.closePath();ctx.fillStyle=colors[i%colors.length];ctx.fill();start=end;});ctx.beginPath();ctx.arc(cx,cy,inner,0,Math.PI*2);ctx.fillStyle='#fff';ctx.fill();}
  if($(legendId))$(legendId).innerHTML=labels.map((l,i)=>`<span><i style="background:${colors[i%colors.length]}"></i>${escapeHtml(l)} <b>${fmtInt(values[i])}</b></span>`).join('');
}
function drawDailyChart(id,labels,values) { drawLineChart(id,labels,values,'Orders'); }

const compareDefs=[
 ['Total orders','total','count','neutral'],['Delivered orders','delivered','count','neutral'],['Delivery rate','deliveredRate','rate','up'],
 ['Cancelled orders','cancelled','count','down'],['Cancellation rate','cancelRate','rate','down'],['Rejected orders','rejected','count','down'],['Rejection rate','rejectionRate','rate','down'],['Transferred orders','transferred','count','down'],
 ['Average delivery time','avgTrip','minutes','down'],['Median delivery time','medianTrip','minutes','down'],['P90 delivery time','p90Trip','minutes','down'],
 ['Average unassigned time','unassigned_duration','stage','down'],['Average to pickup time','to_pickup_duration','stage','down'],['Average at pickup / wait','at_pickup_duration','stage','down'],['Average pickup handoff time','picked_up_duration','stage','down'],['Average in delivery time','in_delivery_duration','stage','down'],['Average at delivery time','at_delivery_duration','stage','down'],
 ['Average time excluding branch wait','avgTimeExWait','minutes','down'],['Branch wait share of trip','waitingShare','rate','down'],['Service efficiency · on-time SLA','onTimeRate','rate','up'],['Late rate','lateRate','rate','down'],['Uniform 30-minute rate','uniform30Rate','rate','up'],['On-time excluding wait','onTimeExWaitRate','rate','up'],['Late only because of branch wait','lateOnlyBecauseWait','count','down'],['Unique drivers','drivers','count','neutral']
];
function compareRows(a,b) {
  return compareDefs.map(([label,key,type,direction])=>{
    const av=type==='stage'?a.avgByStage?.[key]??null:a[key]??null;const bv=type==='stage'?b.avgByStage?.[key]??null:b[key]??null;
    const delta=av===null||bv===null?null:bv-av;const rel=delta===null||av===0?null:delta/Math.abs(av);
    let impact='neutral';if(delta!==null&&Math.abs(delta)>1e-9&&direction!=='neutral')impact=(delta>0)===(direction==='up')?'good':'bad';
    return {label,type,av,bv,delta,rel,impact,direction};
  });
}
function renderComparison() {
  const filters=getGlobalFilters();const base={...filters,from:'',to:''};
  const aRows=applyFilters(state.orders,{...base,from:$('periodAFrom').value,to:$('periodATo').value});
  const bRows=applyFilters(state.orders,{...base,from:$('periodBFrom').value,to:$('periodBTo').value});
  const a=sum(aRows),b=sum(bRows),diff=b.total-a.total;
  $('comparisonSummary').innerHTML=[
    `<article><span>PERIOD A · BASELINE</span><strong>${fmtInt(a.total)}</strong><small>${niceDate($('periodAFrom').value)} → ${niceDate($('periodATo').value)}</small></article>`,
    `<article><span>PERIOD B · COMPARISON</span><strong>${fmtInt(b.total)}</strong><small>${niceDate($('periodBFrom').value)} → ${niceDate($('periodBTo').value)}</small></article>`,
    `<article><span>ORDER VOLUME CHANGE</span><strong class="${diff>0?'positive-value':diff<0?'negative-value':''}">${diff>0?'+':''}${fmtInt(diff)}</strong><small>${a.total?`${diff>0?'+':''}${fmtPct(diff/a.total,1)} relative movement`:'No baseline'}</small></article>`,
    `<article><span>DELIVERY TIME CHANGE</span><strong class="${b.avgTrip<a.avgTrip?'positive-value':b.avgTrip>a.avgTrip?'negative-value':''}">${a.avgTrip!==null&&b.avgTrip!==null?`${b.avgTrip-a.avgTrip>0?'+':''}${fmtNum(b.avgTrip-a.avgTrip,1)} min`:'—'}</strong><small>Lower delivery time is better</small></article>`
  ].join('');
  const rows=compareRows(a,b).map(x=>{
    const abs=x.delta===null?'—':(x.type==='rate'?`${x.delta>0?'+':''}${(x.delta*100).toFixed(2)} pp`:x.type==='minutes'||x.type==='stage'?`${x.delta>0?'+':''}${fmtNum(x.delta,1)} min`:`${x.delta>0?'+':''}${fmtInt(x.delta)}`);
    const rel=x.rel===null?'—':`${x.rel>0?'+':''}${fmtPct(x.rel,1)}`;
    const impact=x.impact==='good'?'Improved':x.impact==='bad'?'Deteriorated':'Neutral';
    return [escapeHtml(x.label),formatMetric(x.av,x.type),formatMetric(x.bv,x.type),abs,rel,`<span class="impact ${x.impact}">${impact}</span>`];
  });
  renderTable(null,$('comparisonTable'),['METRIC','PERIOD A','PERIOD B','ABSOLUTE CHANGE','RELATIVE CHANGE','PERFORMANCE IMPACT'],rows);
}

function renderEntityPage(type) {
  const select=$(type+'EntitySelect');const choice=select?.value||'';const rows=baseFilteredRows().filter(o=>o[type]!==''&&o[type]!=null&&(!choice||o[type]===choice));
  const summary=sum(rows);const name=choice||`All ${type==='brand'?'brands':type==='company'?'companies':type==='branch'?'branches':'drivers'}`;
  let splitKey=type==='brand'?'branch':type==='company'?'brand':type==='branch'?'company':'branch';
  const groups=aggregate(rows.filter(o=>o[splitKey]),splitKey).slice(0,18);
  const trends=buildDailyTrend(rows);
  let body=`<div class="entity-kpis">${[
    ['Orders',fmtInt(summary.total)],['Delivered',fmtInt(summary.delivered)],['Average delivery',fmtMin(summary.avgTrip)],['Cancellation rate',fmtPct(summary.cancelRate)],
    ['On-time SLA',fmtPct(summary.onTimeRate)],['Avg to pickup',fmtMin(summary.avgByStage.to_pickup_duration)],['Branch wait',fmtMin(summary.avgByStage.at_pickup_duration)],['Drivers',fmtInt(summary.drivers)]
  ].map(x=>`<div class="entity-kpi"><span>${x[0]}</span><strong>${x[1]}</strong></div>`).join('')}</div>`;
  body+=`<div class="entity-detail-grid"><article class="panel chart-panel"><div class="panel-head"><div><h3>${escapeHtml(name)} · daily orders</h3><span>Order creation date</span></div></div><div class="chart-canvas-wrap"><canvas id="entityTrendChart_${type}"></canvas></div></article><article class="panel entity-list-panel"><div class="panel-head"><div><h3>Performance by ${escapeHtml(splitKey)}</h3><span>Current filters</span></div></div><div class="entity-list">${groups.slice(0,12).map(x=>`<div class="entity-list-row"><strong>${escapeHtml(x.label)}</strong><span>${fmtInt(x.total)} orders</span><b>${fmtMin(x.avgTrip)}</b></div>`).join('')||'<div class="empty-cell">No grouped records</div>'}</div></article></div>`;
  body+=`<article class="panel table-panel"><div class="panel-head"><div><h3>${escapeHtml(name)} · trends and service stages</h3><span>Rates are recalculated from the filtered orders</span></div></div><div class="table-scroll"><table><thead><tr><th>PERIOD</th><th>ORDERS</th><th>DELIVERED</th><th>DELIVERY %</th><th>AVG TIME</th><th>ON-TIME %</th><th>CANCEL %</th><th>TO PICKUP</th><th>AT PICKUP</th><th>IN DELIVERY</th><th>AT DELIVERY</th><th>P90</th></tr></thead><tbody>${trends.map(x=>{const ss=sum(rows.filter(o=>o.date===x.date));return `<tr><td>${niceDate(x.date)}</td><td>${fmtInt(ss.total)}</td><td>${fmtInt(ss.delivered)}</td><td>${fmtPct(ss.deliveredRate)}</td><td>${fmtMin(ss.avgTrip)}</td><td>${fmtPct(ss.onTimeRate)}</td><td>${fmtPct(ss.cancelRate)}</td><td>${fmtMin(ss.avgByStage.to_pickup_duration)}</td><td>${fmtMin(ss.avgByStage.at_pickup_duration)}</td><td>${fmtMin(ss.avgByStage.in_delivery_duration)}</td><td>${fmtMin(ss.avgByStage.at_delivery_duration)}</td><td>${fmtMin(ss.p90Trip)}</td></tr>`;}).join('')||'<tr><td colspan="12" class="empty-cell">No matching orders</td></tr>'}</tbody></table></div></article>`;
  const target=$(type+'EntityContent');if(target)target.innerHTML=body;
  drawLineChart(`entityTrendChart_${type}`,trends.map(x=>shortDay(x.date)),trends.map(x=>x.total),'Orders');
}

function setupEntityListeners() {
  ['brand','company','branch','driver'].forEach(type=>$(type+'EntitySelect')?.addEventListener('change',()=>renderEntityPage(type)));
}

function reportPeriodRows() {
  const from=$('reportFrom').value,to=$('reportTo').value;
  // The report's calendar uses its operational 07:00–04:00 business day,
  // while global dimensions and creation-hour selections still apply.
  const global=getGlobalFilters();
  const selected=applyFilters(state.orders,{...global,from:'',to:''});
  return selected.filter(o=>{const d=reportDay(o);return d && d>=from && d<=to;});
}
function renderWeeklyReport() {
  const rows=reportPeriodRows();state.reportRows=rows;const s=sum(rows);
  const deliveredRows=rows.filter(o=>o.status==='delivered');
  const assigned=rows.filter(o=>o.company);
  const dom=rows.filter(o=>/domino/i.test(o.brand||''));
  const cityNames=unique(rows.map(o=>o.city).filter(c=>c&&c!=='Unmapped'));
  const uniqueBranchNames=unique(rows.map(o=>o.branch).filter(Boolean));
  $('weeklyKpis').innerHTML=[
    ['TOTAL ORDERS',fmtInt(s.total),'All brands / locations'],['DELIVERED',fmtInt(s.delivered),`${fmtPct(s.deliveredRate)} delivered`],['AVERAGE TIME',fmtMin(s.avgTrip),'Delivered orders only'],
    ['ON-TIME',fmtPct(s.onTimeRate),'Brand-specific SLA'],['LATE',fmtPct(s.lateRate),'Delivered after SLA'],["DOMINO'S REJECTED",fmtPct(s.dominoRejectionRate),`${fmtInt(s.dominoRejected)} of ${fmtInt(s.dominoOrders)}`],
    ['UNIQUE DRIVERS',fmtInt(s.drivers),'At least one order'],['COMPANIES',fmtInt(unique(assigned.map(o=>o.company)).length),`${fmtInt(unique(rows.map(o=>o.brand).filter(Boolean)).length)} brands · ${fmtInt(cityNames.length)} mapped cities`]
  ].map(x=>`<article class="kpi-card report-kpi"><div class="kpi-label">${x[0]}</div><div class="kpi-value">${x[1]}</div><div class="kpi-meta">${x[2]}</div></article>`).join('');
  const brandAgg=aggregate(rows.filter(o=>o.brand),'brand');
  const branchAgg=aggregate(rows.filter(o=>o.brand&&o.branch),(o)=>`${o.brand}||${o.branch}`,(k,rs)=>`${rs[0].brand}||${rs[0].branch}`);
  const companyAgg=aggregate(assigned,'company');
  const cityAgg=aggregate(rows.filter(o=>o.city&&o.city!=='Unmapped'),'city');
  const brandCityAgg=aggregate(rows.filter(o=>o.brand&&o.city&&o.city!=='Unmapped'),o=>`${o.brand}||${o.city}`,(k,rs)=>`${rs[0].brand}||${rs[0].city}`);
  const companyBranchAgg=aggregate(assigned.filter(o=>o.brand&&o.branch),o=>`${o.company}||${o.brand}||${o.branch}`,(k,rs)=>`${rs[0].company}||${rs[0].brand}||${rs[0].branch}`);
  const common=(x)=>[
    fmtInt(x.total),fmtInt(x.delivered),fmtPct(x.deliveredRate),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtPct(x.lateRate),fmtMin(x.medianTrip),fmtMin(x.p90Trip),fmtPct(x.uniform30Rate),fmtMin(x.avgByStage.at_pickup_duration),fmtMin(x.avgTimeExWait),fmtPct(x.waitingShare),fmtPct(x.cancelRate),fmtPct(x.dominoRejectionRate),fmtInt(state.slaRules[x.rows?.[0]?.brand]??(x.rows?.[0]?.brand==='Panda'||x.rows?.[0]?.brand==='Danube'||x.rows?.[0]?.brand==='Othaim'?40:30)),fmtInt(x.drivers)
  ];
  renderTable(null,$('weeklyBrandTable'),['BRAND','ORDERS','DELIVERED','DELIVERED %','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90','≤30 MIN','AVG WAIT','ADT EX-WAIT','WAIT %','CANCEL %',"DOMINO'S REJECT %",'SLA','DRIVERS'],brandAgg.map(x=>[escapeHtml(x.label),...common(x)]));
  const branchTable=branchAgg.map(x=>{const [brand,branch]=x.key.split('||');return [escapeHtml(brand),escapeHtml(branch),escapeHtml(x.rows[0].city||'Unmapped'),escapeHtml(x.rows[0].regionCode||'—'),escapeHtml(x.rows[0].region||'—'),...common(x)];});
  renderTable(null,$('weeklyBranchTable'),['BRAND','BRANCH','CITY','REGION CODE','REGION','ORDERS','DELIVERED','DELIVERED %','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90','≤30 MIN','AVG WAIT','ADT EX-WAIT','WAIT %','CANCEL %',"DOMINO'S REJECT %",'SLA','DRIVERS'],branchTable);
  const assignedTotal=assigned.length;
  renderTable(null,$('weeklyCompanyTable'),['COMPANY','ORDERS','SHARE','DELIVERED','DELIVERED %','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90','≤30 MIN','DRIVERS','ORDERS / DRIVER'],companyAgg.map(x=>[escapeHtml(x.label),fmtInt(x.total),fmtPct(rate(x.total,assignedTotal)),fmtInt(x.delivered),fmtPct(x.deliveredRate),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtPct(x.lateRate),fmtMin(x.medianTrip),fmtMin(x.p90Trip),fmtPct(x.uniform30Rate),fmtInt(x.drivers),x.drivers?fmtNum(x.total/x.drivers,1):'—']));
  renderTable(null,$('weeklyCityTable'),['CITY','ORDERS','DELIVERED','DELIVERED %','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90','≤30 MIN',"DOMINO'S ORDERS","DOMINO'S REJECT %",'DRIVERS','BRANCHES','BRANDS'],cityAgg.map(x=>{const domCity=x.rows.filter(o=>/domino/i.test(o.brand||''));return [escapeHtml(x.label),fmtInt(x.total),fmtInt(x.delivered),fmtPct(x.deliveredRate),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtPct(x.lateRate),fmtMin(x.medianTrip),fmtMin(x.p90Trip),fmtPct(x.uniform30Rate),fmtInt(domCity.length),fmtPct(rate(domCity.filter(o=>o.status==='rejected').length,domCity.length)),fmtInt(x.drivers),fmtInt(unique(x.rows.map(o=>o.branch)).length),fmtInt(unique(x.rows.map(o=>o.brand)).length)];}));
  const regionAgg=aggregate(rows.filter(o=>o.regionCode||o.region),o=>`${o.regionCode||''}||${o.region||''}`,(k,rs)=>k);
  renderTable(null,$('weeklyRegionTable'),['REGION CODE','REGION','ORDERS','DELIVERED','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90',"DOMINO'S ORDERS","DOMINO'S REJECT %",'DRIVERS','BRANCHES'],regionAgg.map(x=>{const [code,region]=x.key.split('||');const domRows=x.rows.filter(o=>/domino/i.test(o.brand||''));return [escapeHtml(code||'—'),escapeHtml(region||'—'),fmtInt(x.total),fmtInt(x.delivered),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtPct(x.lateRate),fmtMin(x.medianTrip),fmtMin(x.p90Trip),fmtInt(domRows.length),fmtPct(rate(domRows.filter(o=>o.status==='rejected').length,domRows.length)),fmtInt(x.drivers),fmtInt(unique(x.rows.map(o=>o.branch)).length)];}));
  renderTable(null,$('weeklyCompanyBranchTable'),['COMPANY','BRAND','BRANCH','CITY','REGION','COMPANY ORDERS','BRANCH ORDERS','BRANCH SHARE','DRIVERS','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90','≤30 MIN'],companyBranchAgg.map(x=>{const [company,brand,branch]=x.key.split('||');const branchRows=rows.filter(o=>o.brand===brand&&o.branch===branch);return [escapeHtml(company),escapeHtml(brand),escapeHtml(branch),escapeHtml(x.rows[0].city||'Unmapped'),escapeHtml(x.rows[0].region||'—'),fmtInt(x.total),fmtInt(branchRows.length),fmtPct(rate(x.total,branchRows.length)),fmtInt(x.drivers),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtPct(x.lateRate),fmtMin(x.medianTrip),fmtMin(x.p90Trip),fmtPct(x.uniform30Rate)];}));
  // Delivery step analysis: one row for every brand and every brand / branch pair.
  const stageGroups=[...brandAgg.map(x=>({label:`Brand · ${x.label}`,rows:x.rows,summary:x})),...branchAgg.map(x=>({label:`Branch · ${x.key.replace('||',' / ')}`,rows:x.rows,summary:x}))];
  const steps=stageGroups.map(g=>{const x=g.summary;const delivered=g.rows.filter(o=>o.status==='delivered');const withTrip=delivered.filter(o=>o.dur?.trip_duration!=null&&o.dur.trip_duration>=0);const trips=withTrip.map(o=>o.dur.trip_duration);const waits=delivered.map(o=>o.dur?.at_pickup_duration).filter(v=>Number.isFinite(v)&&v>=0);let onEx=0,lateWait=0,u30Ex=0;for(const o of withTrip){const wait=o.dur?.at_pickup_duration;const sla=Number(state.slaRules[o.brand]??(o.brand==='Panda'||o.brand==='Danube'||o.brand==='Othaim'?40:30));if(Number.isFinite(wait)&&wait>=0){if(o.dur.trip_duration-wait<=sla)onEx++;if(o.dur.trip_duration>sla&&o.dur.trip_duration-wait<=sla)lateWait++;if(o.dur.trip_duration-wait<=30)u30Ex++;}}
    const stage=v=>{const a=delivered.map(o=>o.dur?.[v]).filter(t=>Number.isFinite(t)&&t>=0);return average(a);};
    return [escapeHtml(g.label),fmtInt(delivered.length),fmtMin(stage('unassigned_duration')),fmtMin(stage('to_pickup_duration')),fmtMin(stage('at_pickup_duration')),fmtMin(stage('picked_up_duration')),fmtMin(stage('in_delivery_duration')),fmtMin(stage('at_delivery_duration')),fmtMin(average(trips)),fmtMin(average(trips)-average(waits)),fmtPct(rate(average(waits),average(trips))),fmtPct(rate(withTrip.filter(o=>o.dur.trip_duration<=Number(state.slaRules[o.brand]??(o.brand==='Panda'||o.brand==='Danube'||o.brand==='Othaim'?40:30))).length,withTrip.length)),fmtPct(rate(onEx,withTrip.length)),fmtInt(lateWait),fmtMin(median(trips)),fmtMin(percentile(trips,.9)),fmtMin(median(waits)),fmtMin(percentile(waits,.9)),fmtPct(rate(withTrip.filter(o=>o.dur.trip_duration<=30).length,withTrip.length)),fmtPct(rate(u30Ex,withTrip.length))];
  });
  renderTable(null,$('weeklyStepsTable'),['GROUP','DELIVERED','UNASSIGNED','TO PICKUP','AT PICKUP / WAIT','PICKUP HANDOFF','IN DELIVERY','AT DELIVERY','ADT INCL WAIT','ADT EX-WAIT','WAIT %','ON-TIME INCL WAIT','ON-TIME EX-WAIT','LATE DUE TO WAIT','MEDIAN ADT','P90 ADT','MEDIAN WAIT','P90 WAIT','≤30 INCL WAIT','≤30 EX-WAIT'],steps);
  // Daily table uses business/report days (07:00 to 04:00 next calendar day).
  const from=$('reportFrom').value,to=$('reportTo').value,days=[];for(let day=from;day&&day<=to;day=shiftCalendarDate(day,1))days.push(day);
  const dayAgg=days.map(day=>{const dr=rows.filter(o=>reportDay(o)===day);return {day,rows:dr,s:sum(dr)};});
  renderTable(null,$('weeklyDailyTable'),['REPORT DAY','ORDERS','DELIVERED','DELIVERED %','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90','≤30 MIN','AVG WAIT','ADT EX-WAIT','WAIT %','DRIVERS'],dayAgg.map(x=>[niceDate(x.day),fmtInt(x.s.total),fmtInt(x.s.delivered),fmtPct(x.s.deliveredRate),fmtMin(x.s.avgTrip),fmtPct(x.s.onTimeRate),fmtPct(x.s.lateRate),fmtMin(x.s.medianTrip),fmtMin(x.s.p90Trip),fmtPct(x.s.uniform30Rate),fmtMin(x.s.avgWait),fmtMin(x.s.avgTimeExWait),fmtPct(x.s.waitingShare),fmtInt(x.s.drivers)]));
  const companies=companyAgg.map(x=>x.label);const matrix=companies.map(c=>{const counts=dayAgg.map(d=>unique(d.rows.filter(o=>o.company===c).map(o=>o.driver)).length);return {c,counts,avg:average(counts),min:Math.min(...counts),max:Math.max(...counts)};}).sort((a,b)=>b.max-a.max);
  $('weeklyDriverHead').innerHTML='<tr><th>COMPANY</th>'+days.map(d=>`<th>${shortDay(d)}</th>`).join('')+'<th>AVG</th><th>MAX</th><th>MIN</th></tr>';
  $('weeklyDriverMatrix').innerHTML=matrix.map(x=>`<tr><td>${escapeHtml(x.c)}</td>${x.counts.map(n=>`<td>${fmtInt(n)}</td>`).join('')}<td>${fmtNum(x.avg,1)}</td><td>${fmtInt(x.max)}</td><td>${fmtInt(x.min)}</td></tr>`).join('');
  renderTable(null,$('weeklyBrandCityTable'),['BRAND','CITY','ORDERS','DELIVERED','DELIVERED %','AVG TIME','ON-TIME %','LATE %','MEDIAN','P90','≤30 MIN',"DOMINO'S REJECT %",'DRIVERS'],brandCityAgg.map(x=>{const [brand,city]=x.key.split('||');return [escapeHtml(brand),escapeHtml(city),fmtInt(x.total),fmtInt(x.delivered),fmtPct(x.deliveredRate),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtPct(x.lateRate),fmtMin(x.medianTrip),fmtMin(x.p90Trip),fmtPct(x.uniform30Rate),fmtPct(x.dominoRejectionRate),fmtInt(x.drivers)];}));
  const branchRanks=[];for(const brand of unique(rows.map(o=>o.brand).filter(Boolean))){const arr=aggregate(rows.filter(o=>o.brand===brand&&o.branch),'branch').filter(x=>x.delivered>=15&&x.avgTrip!==null).sort((a,b)=>a.avgTrip-b.avgTrip);arr.slice(0,5).forEach((x,i)=>branchRanks.push([`Fastest ${i+1}`,escapeHtml(brand),escapeHtml(x.label),escapeHtml(x.rows[0].city||'Unmapped'),fmtInt(x.delivered),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtMin(x.p90Trip)]));arr.slice(-5).reverse().forEach((x,i)=>branchRanks.push([`Slowest ${i+1}`,escapeHtml(brand),escapeHtml(x.label),escapeHtml(x.rows[0].city||'Unmapped'),fmtInt(x.delivered),fmtMin(x.avgTrip),fmtPct(x.onTimeRate),fmtMin(x.p90Trip)]));}
  renderTable(null,$('weeklyBestWorstTable'),['RANKING','BRAND','BRANCH','CITY','DELIVERED','AVG TIME','ON-TIME %','P90'],branchRanks);
  const longestWait=branchAgg.filter(x=>x.delivered>=10&&x.avgByStage.at_pickup_duration!==null).sort((a,b)=>b.avgByStage.at_pickup_duration-a.avgByStage.at_pickup_duration).slice(0,20);
  renderTable(null,$('weeklyWaitTable'),['BRAND','BRANCH','CITY','DELIVERED','AVG WAIT','MEDIAN WAIT','P90 WAIT','WAIT % OF TRIP','AVG DELIVERY TIME'],longestWait.map(x=>{const [brand,branch]=x.key.split('||');return [escapeHtml(brand),escapeHtml(branch),escapeHtml(x.rows[0].city||'Unmapped'),fmtInt(x.delivered),fmtMin(x.avgWait),fmtMin(x.medianWait),fmtMin(x.p90Wait),fmtPct(x.waitingShare),fmtMin(x.avgTrip)];}));
  const rankedBrands=brandAgg.filter(x=>x.delivered>=50&&x.onTimeRate!==null);
  const bestBrand=rankedBrands.slice().sort((a,b)=>b.onTimeRate-a.onTimeRate)[0];const worstBrand=rankedBrands.slice().sort((a,b)=>a.onTimeRate-b.onTimeRate)[0];
  const rankedCompanies=companyAgg.filter(x=>x.delivered>=50&&x.onTimeRate!==null);
  const bestCompany=rankedCompanies.slice().sort((a,b)=>b.onTimeRate-a.onTimeRate)[0];const worstCompany=rankedCompanies.slice().sort((a,b)=>a.onTimeRate-b.onTimeRate)[0];
  const rankedCities=cityAgg.filter(x=>x.delivered>=50&&x.onTimeRate!==null);
  const bestCity=rankedCities.slice().sort((a,b)=>b.onTimeRate-a.onTimeRate)[0];const worstCity=rankedCities.slice().sort((a,b)=>a.onTimeRate-b.onTimeRate)[0];
  const rankedRegions=regionAgg.filter(x=>x.delivered>=50&&x.onTimeRate!==null);
  const bestRegion=rankedRegions.slice().sort((a,b)=>b.onTimeRate-a.onTimeRate)[0];const worstRegion=rankedRegions.slice().sort((a,b)=>a.onTimeRate-b.onTimeRate)[0];
  const domRegions=regionAgg.map(x=>({x,dom:x.rows.filter(o=>/domino/i.test(o.brand||''))})).filter(v=>v.dom.length>=10).map(v=>({label:v.x.label,rate:rate(v.dom.filter(o=>o.status==='rejected').length,v.dom.length),total:v.dom.length})).sort((a,b)=>b.rate-a.rate);
  const daysByLate=dayAgg.filter(x=>x.s.delivered>0&&x.s.lateRate!==null);
  const worstDay=daysByLate.slice().sort((a,b)=>b.s.lateRate-a.s.lateRate)[0];const bestDay=daysByLate.slice().sort((a,b)=>a.s.lateRate-b.s.lateRate)[0];
  $('weeklyFindings').innerHTML=[
    ['Service level',`Average delivery was ${fmtMin(s.avgTrip)}; median ${fmtMin(s.medianTrip)} and P90 ${fmtMin(s.p90Trip)}. ${fmtPct(s.onTimeRate)} of delivered orders were within their brand SLA (${fmtPct(s.lateRate)} late). Delivery rate was ${fmtPct(s.deliveredRate)}.`],
    ['Uniform 30-minute benchmark',`${fmtPct(s.uniform30Rate)} of delivered orders arrived within 30 minutes; ${fmtPct(s.onTimeExWaitRate)} would have met the brand SLA if branch waiting time were excluded.`],
    ['Branch waiting',`Average wait was ${fmtMin(s.avgWait)} and accounted for ${fmtPct(s.waitingShare)} of delivery time. ${fmtInt(s.lateOnlyBecauseWait)} delivered orders were late only because of branch waiting.`],
    ['Best / weakest brand',`${bestBrand?bestBrand.label+' led on SLA performance at '+fmtPct(bestBrand.onTimeRate)+'. ':''}${worstBrand?worstBrand.label+' had the lowest SLA performance among brands with 50+ delivered orders ('+fmtPct(worstBrand.onTimeRate)+').':''}`],
    ['Company performance',`${bestCompany?bestCompany.label+' led among companies with 50+ deliveries ('+fmtPct(bestCompany.onTimeRate)+' on time). ':''}${worstCompany?worstCompany.label+' was lowest ('+fmtPct(worstCompany.onTimeRate)+').':''}`],
    ['City gap',`${bestCity?bestCity.label+' was strongest among cities with 50+ delivered orders ('+fmtPct(bestCity.onTimeRate)+' on time). ':''}${worstCity?worstCity.label+' was weakest ('+fmtPct(worstCity.onTimeRate)+').':''}`],
    ['Regional performance',`${bestRegion?bestRegion.label.split('||').filter(Boolean).join(' / ')+' was strongest ('+fmtPct(bestRegion.onTimeRate)+'). ':''}${worstRegion?worstRegion.label.split('||').filter(Boolean).join(' / ')+' was weakest ('+fmtPct(worstRegion.onTimeRate)+').':''}${domRegions[0]?' Highest Domino’s rejection was '+domRegions[0].label.split('||').filter(Boolean).join(' / ')+' ('+fmtPct(domRegions[0].rate)+').':''}`],
    ['Best / worst day',`${bestDay?niceDate(bestDay.day)+' had the lowest late rate ('+fmtPct(bestDay.s.lateRate)+'). ':''}${worstDay?niceDate(worstDay.day)+' had the highest ('+fmtPct(worstDay.s.lateRate)+').':''}`],
    ["Domino's rejection",`${fmtInt(s.dominoRejected)} rejected orders out of ${fmtInt(s.dominoOrders)} Domino’s orders (${fmtPct(s.dominoRejectionRate)}).`],
    ['Longest branch waits',longestWait.length?`${longestWait.slice(0,3).map(x=>x.rows[0].branch+' ('+fmtMin(x.avgWait)+')').join('; ')} — longest average waits among branches with at least 10 deliveries.`:'No branch has enough delivered orders for the waiting-time ranking.'],
    ['Coverage',`${fmtInt(s.drivers)} unique drivers, ${fmtInt(companyAgg.length)} identified companies, ${fmtInt(uniqueBranchNames.length)} branch names and ${fmtInt(cityNames.length)} mapped cities.`]
  ].map(x=>`<div class="finding-item"><strong>${escapeHtml(x[0])}</strong><p>${escapeHtml(x[1])}</p></div>`).join('');
}

function getCustomFilters() {
  return {from:$('customFrom').value,to:$('customTo').value,hourFrom:Number($('customHourFrom').value||0),hourTo:Number($('customHourTo').value||24),brands:selectedValues($('customBrands')),companies:selectedValues($('customCompanies')),branches:selectedValues($('customBranches')),statuses:selectedValues($('customStatuses'))};
}
function renderCustomAnalysis() {
  const f=getCustomFilters(), rows=applyFilters(state.orders,f);state.customRows=rows;state.customFilters=f;const s=sum(rows);
  const chosen=state.visibleMetrics.map(k=>metricDefs.find(m=>m.key===k)).filter(Boolean);
  renderKpis($('customKpis'),chosen.map(m=>[m.label,formatMetric(getMetric(s,m.key,m.type),m.type),m.type==='rate'?'Calculated as a rate from selected orders':m.type==='stage'?'Delivered orders with valid stage duration':'Selected period']));
  $('customResultSubtitle').textContent=`${fmtInt(rows.length)} orders · ${niceDate(f.from)} to ${niceDate(f.to)} · ${selectedValues($('customBrands')).length+selectedValues($('customCompanies')).length+selectedValues($('customBranches')).length} selected dimension values`;
  const key=$('customGroupBy').value;const groups=aggregate(rows.filter(o=>o[key]),key).slice(0,30);
  drawBarChart('customEntityChart',groups.map(x=>String(x.label).slice(0,12)),groups.map(x=>x.total),'Orders');
  const stageKeys=['unassigned_duration','to_pickup_duration','at_pickup_duration','picked_up_duration','in_delivery_duration','at_delivery_duration','trip_duration'];
  drawBarChart('customStageChart',stageKeys.map(k=>({unassigned_duration:'Unassigned',to_pickup_duration:'To pickup',at_pickup_duration:'At pickup',picked_up_duration:'Handoff',in_delivery_duration:'In delivery',at_delivery_duration:'At delivery',trip_duration:'Trip'}[k])),stageKeys.map(k=>s.avgByStage[k]),'Minutes');
  const h=['ENTITY',...chosen.map(x=>x.label.toUpperCase())];
  const body=groups.map(g=>[escapeHtml(g.label),...chosen.map(m=>formatMetric(getMetric(g,m.key,m.type),m.type))]);
  renderTable($('customTableHead'),$('customTableBody'),h,body,'No records match this custom selection');
  fillEntityCompareOptions();
}
function fillEntityCompareOptions() {
  const type=$('entityCompareType')?.value||'brand';const vals=state.bootstrap?.dimensions?.[type==='brand'?'brands':type==='company'?'companies':type==='branch'?'branches':'drivers']||[];
  optionFill($('entityCompareA'),vals,'Select entity A');optionFill($('entityCompareB'),vals,'Select entity B');
  if(vals.length>1){$('entityCompareA').value=vals[0];$('entityCompareB').value=vals[1];}
}
function renderEntityComparison() {
  const type=$('entityCompareType').value,aName=$('entityCompareA').value,bName=$('entityCompareB').value;
  if(!aName||!bName){toast('Choose both entities before comparing.','error');return;}
  const rows=state.customRows.length?state.customRows:applyFilters(state.orders,getCustomFilters());
  const a=sum(rows.filter(o=>o[type]===aName)),b=sum(rows.filter(o=>o[type]===bName));
  const out=compareRows(a,b).map(x=>{const delta=x.delta;const abs=delta===null?'—':x.type==='rate'?`${delta>0?'+':''}${(delta*100).toFixed(2)} pp`:x.type==='minutes'||x.type==='stage'?`${delta>0?'+':''}${fmtNum(delta,1)} min`:`${delta>0?'+':''}${fmtInt(delta)}`;return [escapeHtml(x.label),formatMetric(x.av,x.type),formatMetric(x.bv,x.type),abs,x.rel===null?'—':fmtPct(x.rel,1),`<span class="impact ${x.impact}">${x.impact==='good'?'Improved':x.impact==='bad'?'Deteriorated':'Neutral'}</span>`];});
  renderTable(null,$('entityCompareTable'),['METRIC',escapeHtml(aName),escapeHtml(bName),'ABSOLUTE CHANGE','RELATIVE CHANGE','IMPACT'],out);
}

function renderReview() {
  const rows=baseFilteredRows(),s=sum(rows);renderKpis($('reviewKpis'),makeOverviewKpis(s));
  const trend=buildDailyTrend(rows);drawLineChart('reviewTrendChart',trend.map(x=>shortDay(x.date)),trend.map(x=>x.total),'Orders');
  const companies=aggregate(rows.filter(o=>o.company),'company').slice(0,12);drawBarChart('reviewCompanyChart',companies.map(x=>x.label.slice(0,12)),companies.map(x=>x.total),'Orders');
  const notes=[];
  notes.push(`Selected population contains ${fmtInt(rows.length)} orders, including ${fmtInt(s.delivered)} delivered.`);
  notes.push(`Average creation-to-delivery time is ${fmtMin(s.avgTrip)}. SLA service efficiency is ${fmtPct(s.onTimeRate)}.`);
  notes.push(`Cancellation rate is ${fmtPct(s.cancelRate)}; rejection rate is ${fmtPct(s.rejectionRate)}.`);
  if(s.avgWait!==null)notes.push(`Branch waiting averages ${fmtMin(s.avgWait)} and is ${fmtPct(s.waitingShare)} of the complete trip.`);
  const companyMissing=rows.filter(o=>!o.company).length;if(companyMissing)notes.push(`${fmtInt(companyMissing)} selected orders have no delivery-company assignment and are excluded from company ranking.`);
  $('reviewNotes').innerHTML=notes.map(n=>`<div class="review-note-row"><span>•</span>${escapeHtml(n)}</div>`).join('');
}

function renderDataPage() {
  const m=state.bootstrap.manifest||{};const health=state.bootstrap.health||{};const source=m.sourceFiles||{};
  const checks=[
    ['Unique stored orders',fmtInt(health.uniqueOrders),'good'],
    ['Missing brand',fmtInt(health.withoutBrand??m.ordersWithoutBrand??0),(health.withoutBrand??m.ordersWithoutBrand??0)?'warn':'good'],
    ['Missing delivery company',fmtInt(health.withoutCompany??m.ordersWithoutDerivedCompany??0),(health.withoutCompany??m.ordersWithoutDerivedCompany??0)?'warn':'good'],
    ['Missing creation timestamp',fmtInt(health.withoutCreationTimestamp??m.ordersWithoutValidCreationTimestamp??0),(health.withoutCreationTimestamp??m.ordersWithoutValidCreationTimestamp??0)?'bad':'good'],
    ['Missing ext_id (fallback key used)',fmtInt(health.missingExtId??m.missingExtIdTotal??10),(health.missingExtId??m.fallbackIdentifiersStoredTotal??10)?'warn':'good'],
    ['Fallback identifiers stored',fmtInt(health.fallbackIdentifiers??m.fallbackIdentifiersStoredTotal??10),'good'],
    ['Negative stage durations',fmtInt(health.negativeDurations??m.negativeDurationValues??0),(health.negativeDurations??m.negativeDurationValues??0)?'warn':'good'],
    ['Malformed stage durations',fmtInt(m.nonNumericDurationValues||0),(m.nonNumericDurationValues||0)?'bad':'good'],
    ['Duplicate ext_id rows across files',fmtInt(m.crossFileDuplicateExtIdRows||0),(m.crossFileDuplicateExtIdRows||0)?'warn':'good']
  ];
  $('healthStatus').textContent=checks.some(x=>x[2]==='bad')?'CHECK DATA':checks.some(x=>x[2]==='warn')?'REVIEW WARNINGS':'HEALTHY';
  $('healthStatus').className='health-status '+(checks.some(x=>x[2]==='bad')?'warn':'good');
  $('healthScore').innerHTML=`<strong>${checks.filter(x=>x[2]==='good').length}/${checks.length}</strong><span>checks passed / clean</span>`;
  $('healthList').innerHTML=checks.map(x=>`<div class="health-row"><span class="health-indicator ${x[2]}"></span><span>${escapeHtml(x[0])}</span><b>${escapeHtml(x[1])}</b></div>`).join('');
  const history=[];
  Object.entries(source).forEach(([name,x])=>history.push({filename:name,imported_at:'Initial historical load',rows_read:x.rowsRead,inserted:x.uniqueOrdersStored??x.rowsRead,updated:0,duplicate_rows:x.duplicateExtIdRows||0,skipped:x.blankExtAliasRowsLinked||0,user:'System'}));
  (state.bootstrap.imports||[]).forEach(x=>history.push(x));
  $('importHistoryTable').innerHTML=history.slice(0,100).map(x=>`<tr><td>${escapeHtml(x.filename)}</td><td>${escapeHtml(x.imported_at)}</td><td>${fmtInt(x.rows_read)}</td><td>${fmtInt(x.inserted)}</td><td>${fmtInt(x.updated||x.duplicate_rows)}</td><td>${fmtInt(x.skipped||0)}</td><td><span class="impact good">Stored</span></td></tr>`).join('');
  $('historyEmpty').style.display=history.length?'none':'flex';
  const sourceHeaders=source['Oct_Data.csv']?.headers||[];const aliases=[['ext_id','External order ID'],['createdAtDate','Creation date'],['createdAtTime','Creation time'],['merchant','Brand'],['third_party_logistics','Provider field'],['driver','Driver / company prefix'],['pickup_name','Branch'],['trip_duration','Delivery duration']];
  $('mappingGrid').innerHTML=aliases.map(([key,label])=>`<div class="mapping-item"><span>${escapeHtml(label)}</span><select disabled><option>${sourceHeaders.includes(key)?key:'Alias will be detected at upload'}</option></select></div>`).join('');
  $('databaseCountChip').textContent=`${fmtInt(state.orders.length)} stored orders`;
}

function uploadXHR(file,onProgress) {
  return new Promise((resolve,reject)=>{
    const form=new FormData();form.append('file',file,file.name);const xhr=new XMLHttpRequest();xhr.open('POST','/api/import');xhr.withCredentials=true;
    xhr.upload.onprogress=e=>{if(e.lengthComputable)onProgress(e.loaded/e.total);};
    xhr.onload=()=>{let d={};try{d=JSON.parse(xhr.responseText);}catch(_){}if(xhr.status>=200&&xhr.status<300)resolve(d);else reject(new Error(d.error||`Upload failed (${xhr.status})`));};
    xhr.onerror=()=>reject(new Error('Network error while uploading the CSV.'));xhr.send(form);
  });
}
async function handleUploads(files) {
  if(state.me?.role!=='admin'){toast('Only administrators can upload CSV files.','error');return;}
  const arr=[...files].filter(f=>f.name.toLowerCase().endsWith('.csv'));if(!arr.length){toast('Choose one or more CSV files.','error');return;}
  $('uploadProgress').hidden=false;$('importResult').hidden=true;let results=[];
  try {
    for(let i=0;i<arr.length;i++){
      const file=arr[i];$('progressTitle').textContent=`Uploading ${file.name} (${i+1}/${arr.length})`;
      const result=await uploadXHR(file,p=>{$('progressText').textContent=`${Math.round((i+p)/arr.length*100)}%`;$('progressFill').style.width=`${(i+p)/arr.length*100}%`;$('progressSub').textContent=`${fmtInt(file.size/1024/1024)} MB · Server validates ext_id and upserts existing orders.`;});
      results.push(...(result.results||[]));
    }
    $('progressTitle').textContent='Refreshing dashboard';$('progressText').textContent='100%';$('progressFill').style.width='100%';
    await refreshWorkspaceData();
    const ins=results.reduce((a,x)=>a+x.inserted,0),upd=results.reduce((a,x)=>a+x.updated,0),dup=results.reduce((a,x)=>a+x.duplicateRows,0),skip=results.reduce((a,x)=>a+x.skipped,0);
    $('importResult').hidden=false;$('importResult').className='import-result';$('importResult').innerHTML=`<strong>Import complete.</strong> ${fmtInt(ins)} new orders · ${fmtInt(upd)} existing records updated · ${fmtInt(dup)} duplicate rows skipped · ${fmtInt(skip)} invalid rows skipped. Historical records were preserved.`;
    toast('CSV import completed and the dashboard has refreshed.','success');
  } catch(err) { $('importResult').hidden=false;$('importResult').className='import-result error';$('importResult').textContent=err.message;toast(err.message,'error'); }
}
async function refreshWorkspaceData() {
  const oldRange=state.bootstrap?.dateRange||{};
  state.bootstrap=await api('/api/bootstrap');state.slaRules=state.bootstrap.slaRules||{};state.companyRules=state.bootstrap.companyRules||state.companyRules;state.branchDirectory=state.bootstrap.branchDirectory||[];state.brandAliases=state.bootstrap.brandAliases||{};state.customGroups=state.bootstrap.customGroups||[];
  state.orders=await streamOrders();setupFilterOptions();
  const range=state.bootstrap.dateRange||{};
  const fromIds=['filterFrom','periodAFrom','periodBFrom','reportFrom','customFrom','exportFrom'];
  const toIds=['filterTo','periodATo','periodBTo','reportTo','customTo','exportTo'];
  [...fromIds,...toIds].forEach(id=>{if($(id)){ $(id).min=range.min_date||''; $(id).max=range.max_date||''; }});
  toIds.forEach(id=>{if($(id)&&(!$(id).value||($(id).value===oldRange.max_date)))$(id).value=range.max_date||$(id).value;});
  fromIds.forEach(id=>{if($(id)&&!$(id).value)$(id).value=range.min_date||'';});
  setupCustomControls();setupExportControls();renderDataPage();updateAll();
}

function customFilterToApi(filters) {
  return {from:filters.from,to:filters.to,hourFrom:filters.hourFrom,hourTo:filters.hourTo,brands:filters.brands,companies:filters.companies,branches:filters.branches,statuses:filters.statuses};
}
function exportFilters() {
  return {from:$('exportFrom').value,to:$('exportTo').value,hourFrom:Number($('exportHourFrom').value||0),hourTo:Number($('exportHourTo').value||24),brands:$('exportBrand').value?[$('exportBrand').value]:[],companies:$('exportCompany').value?[$('exportCompany').value]:[],branches:$('exportBranch').value?[$('exportBranch').value]:[],statuses:$('exportStatus').value?[$('exportStatus').value]:[]};
}
function exportPreviewRows() {
  const rows=applyFilters(state.orders,exportFilters());const columns=state.exportColumns.length?state.exportColumns:defaultExportColumns;
  return {rows,columns};
}
function renderExportPreview() {
  const {rows,columns}=exportPreviewRows();const show=rows.slice(0,100);
  const labelMap=Object.fromEntries(exportColumnDefs);
  const head=columns.map(k=>labelMap[k]||k.toUpperCase());
  const body=show.map(o=>columns.map(k=>{
    const v=k==='order_date'?o.date:k==='created_time'?o.time:k==='company'?o.company:k==='branch'?o.branch:k==='city'?o.city:k==='region_code'?o.regionCode:k==='source_file'?o.sourceFile:k==='order_id'?o.orderId:k==='ext_id'?o.extId:k==='unassigned_at'?o.milestones?.unassigned:k==='accepted_at'?o.milestones?.accepted:k==='to_pickup_at'?o.milestones?.to_pickup:k==='at_pickup_at'?o.milestones?.at_pickup:k==='picked_up_at'?o.milestones?.picked_up:k==='in_delivery_at'?o.milestones?.in_delivery:k==='at_delivery_at'?o.milestones?.at_delivery:k==='delivered_at'?o.milestones?.delivered:k==='cancelled_at'?o.milestones?.cancelled:k==='trip_duration'?o.dur?.trip_duration:k.endsWith('_duration')?o.dur?.[k]:o[k];return escapeHtml(v??'—');}));
  renderTable($('exportPreviewHead'),$('exportPreviewBody'),head,body,'No rows match these filters');
  $('exportPreview').innerHTML=`<strong>${fmtInt(rows.length)} matching orders</strong><span>Preview shows ${fmtInt(show.length)} rows · ${fmtInt(columns.length)} selected fields · Excel workbook has Summary and Order Details sheets.</span>`;
}
async function downloadExcel() {
  const columns=state.exportColumns.length?state.exportColumns:defaultExportColumns;
  try {
    $('downloadExcel').disabled=true;$('exportStatus').textContent='Building Excel workbook…';
    const res=await fetch('/api/export.xlsx',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({filters:exportFilters(),columns})});
    if(!res.ok){const x=await res.json();throw new Error(x.error||'Excel export failed.');}
    const blob=await res.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=(res.headers.get('Content-Disposition')?.match(/filename="?([^";]+)"?/i)?.[1])||'Logistics_Report.xlsx';document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);
    $('exportStatus').textContent='Excel file downloaded.';toast('Excel report downloaded.','success');
  } catch(err){$('exportStatus').textContent=err.message;toast(err.message,'error');}
  finally {$('downloadExcel').disabled=false;}
}

function setupAdminPage() { if(state.me?.role!=='admin')return;renderAdmin(); }
function renderAdmin() {
  const rules=state.companyRules;const prefixes=Object.entries(rules.prefixAliases||{}).sort((a,b)=>sortText(a[0],b[0]));
  $('companyAliasesTable').innerHTML=prefixes.map(([p,c])=>`<tr><td><strong>${escapeHtml(p)}-</strong></td><td>${escapeHtml(c)}</td><td>${fmtInt(state.orders.filter(o=>{const m=String(o.driver||'').match(/^([A-Za-z]+)-/);return m&&m[1].toUpperCase()===p;}).length)}</td><td><button class="text-button" data-edit-prefix="${escapeHtml(p)}">Edit</button></td></tr>`).join('');
  const providers=Object.entries(rules.providerAliases||{}).sort((a,b)=>sortText(a[0],b[0]));
  $('providerAliasesTable').innerHTML=providers.map(([p,c])=>`<tr><td>${escapeHtml(p)}</td><td>${escapeHtml(c)}</td><td><button class="text-button" data-edit-provider="${escapeHtml(p)}">Edit</button></td></tr>`).join('');
  const search=($('branchSearch').value||'').toLowerCase();const branches=state.branchDirectory.filter(b=>`${b.brand} ${b.branch} ${b.city}`.toLowerCase().includes(search)).slice(0,400);
  $('branchDirectoryCount').textContent=`${fmtInt(state.branchDirectory.length)} branch / store records`;
  $('branchDirectoryTable').innerHTML=branches.map(b=>{const idx=state.branchDirectory.indexOf(b);return `<tr><td>${escapeHtml(b.brand||'—')}</td><td>${escapeHtml(b.branch||'—')}</td><td>${escapeHtml(b.city||'Unmapped')}</td><td>${escapeHtml(b.region||'—')}</td><td>${escapeHtml(b.regionCode||'—')}</td><td><button class="text-button" data-edit-branch="${idx}">Edit</button></td></tr>`;}).join('');
  const aliasRows=Object.entries(state.brandAliases||{}).map(([a,b])=>`<tr><td>Brand alias</td><td>${escapeHtml(a)}</td><td>${escapeHtml(b)}</td><td><button class="text-button" data-edit-brand-alias="${escapeHtml(a)}">Edit</button></td></tr>`);
  const slaRows=Object.entries(state.slaRules||{}).map(([b,v])=>`<tr><td>SLA target</td><td>${escapeHtml(b)}</td><td>${fmtNum(v,0)} minutes</td><td><button class="text-button" data-edit-sla="${escapeHtml(b)}">Edit</button></td></tr>`);
  $('brandSlaTable').innerHTML=aliasRows.concat(slaRows).join('')||'<tr><td colspan="4">No custom aliases or SLA targets.</td></tr>';
  $('usersTable').innerHTML=(state.bootstrap.users||[]).map(u=>`<tr><td>${escapeHtml(u.username)}</td><td>${u.role==='admin'?'Admin':'Reviewer · read only'}</td><td>${u.active?'Active':'Disabled'}${u.mustChange?' · must change password':''}</td><td>${escapeHtml(u.createdAt)}</td><td>${u.username===state.me.username?'Current account':u.active?`<button class="text-button danger-text" data-disable-user="${escapeHtml(u.username)}">Disable</button>`:'Disabled'}</td></tr>`).join('');
}
async function saveSetting(key,value) { await api('/api/settings/'+key,{method:'PUT',body:value});const fresh=await api('/api/bootstrap');state.bootstrap=fresh;state.companyRules=fresh.companyRules;state.branchDirectory=fresh.branchDirectory;state.slaRules=fresh.slaRules;state.brandAliases=fresh.brandAliases;state.customGroups=fresh.customGroups;state.orders=await streamOrders();setupFilterOptions();renderAdmin();updateAll();toast('Settings saved and historical records reclassified.','success'); }

function updateAll() {
  if(!state.ready)return;
  renderOverview();renderComparison();renderEntityPage('brand');renderEntityPage('company');renderEntityPage('branch');renderEntityPage('driver');
  renderWeeklyReport();renderCustomAnalysis();renderReview();renderDataPage();
  if(state.me?.role==='admin')renderAdmin();
}
function navigate(view) {
  if(!state.ready)return;
  if(view==='admin'&&state.me?.role!=='admin'){toast('Admin access is required.','error');return;}
  if(view==='data'&&state.me?.role!=='admin'){toast('Admin access is required.','error');return;}
  state.currentView=view;
  document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id===`page-${view}`));
  document.querySelectorAll('.nav-item[data-view]').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
  $('breadcrumbCurrent').textContent=({overview:'Overview',comparison:'Period comparison',report:'Weekly report detail',brands:'Brands & restaurants',companies:'Delivery companies',branches:'Branches',drivers:'Drivers',data:'Data & uploads',custom:'Custom analysis',builder:'Report builder & export',review:'Review workspace',admin:'Admin & setup'})[view]||view;
  $('globalFilters').style.display=['builder','admin','data'].includes(view)?'none':'flex';
  $('sidebar').classList.remove('open');
  // Redraw canvases after the selected page becomes visible.
  if(view==='overview')renderOverview();if(view==='report')renderWeeklyReport();if(view==='custom')renderCustomAnalysis();if(view==='review')renderReview();
  if(['brands','companies','branches','drivers'].includes(view))renderEntityPage(({brands:'brand',companies:'company',branches:'branch',drivers:'driver'})[view]);
}

function bindEvents() {
  $('loginForm').addEventListener('submit',handleLogin);$('logoutBtn').addEventListener('click',handleLogout);
  $('changePasswordBtn').addEventListener('click',()=>openPasswordModal(false));$('passwordForm').addEventListener('submit',handlePasswordChange);$('cancelPassword').addEventListener('click',closePasswordModal);
  document.querySelectorAll('.nav-item[data-view]').forEach(btn=>btn.addEventListener('click',()=>navigate(btn.dataset.view)));
  document.querySelectorAll('[data-goto]').forEach(btn=>btn.addEventListener('click',()=>navigate(btn.dataset.goto)));
  $('mobileMenu').addEventListener('click',()=>$('sidebar').classList.toggle('open'));
  $('topUpload').addEventListener('click',()=>$('hiddenCsvInput').click());
  $('hiddenCsvInput').addEventListener('change',e=>{handleUploads(e.target.files);e.target.value='';});
  $('csvInput').addEventListener('change',e=>{handleUploads(e.target.files);e.target.value='';});
  const drop=$('dropzone');drop.addEventListener('dragover',e=>{e.preventDefault();drop.classList.add('dragover');});drop.addEventListener('dragleave',()=>drop.classList.remove('dragover'));drop.addEventListener('drop',e=>{e.preventDefault();drop.classList.remove('dragover');handleUploads(e.dataTransfer.files);});
  ['filterFrom','filterTo','filterHourFrom','filterHourTo','filterBrand','filterCompany','filterBranch','filterDriver','filterStatus'].forEach(id=>$(id).addEventListener('change',updateAll));
  $('clearFilters').addEventListener('click',()=>{const d=state.bootstrap.dateRange;$('filterFrom').value=d.min_date||'';$('filterTo').value=d.max_date||'';$('filterHourFrom').value='0';$('filterHourTo').value='24';['filterBrand','filterCompany','filterBranch','filterDriver','filterStatus'].forEach(id=>$(id).value='');updateAll();});
  $('runComparison').addEventListener('click',renderComparison);$('runWeeklyReport').addEventListener('click',renderWeeklyReport);
  setupEntityListeners();
  $('runCustomAnalysis').addEventListener('click',renderCustomAnalysis);$('customGroupBy').addEventListener('change',renderCustomAnalysis);
  $('selectAllMetrics').addEventListener('click',()=>{const all=state.visibleMetrics.length<metricDefs.length;state.visibleMetrics=all?metricDefs.map(m=>m.key):[];localStorage.setItem('northstar_visible_metrics',JSON.stringify(state.visibleMetrics));setupMetricToggles();renderCustomAnalysis();});
  $('metricToggles').addEventListener('change',e=>{const key=e.target.dataset.metric;if(!key)return;state.visibleMetrics=e.target.checked?unique([...state.visibleMetrics,key]):state.visibleMetrics.filter(x=>x!==key);localStorage.setItem('northstar_visible_metrics',JSON.stringify(state.visibleMetrics));renderCustomAnalysis();});
  $('entityCompareType').addEventListener('change',fillEntityCompareOptions);$('runEntityComparison').addEventListener('click',renderEntityComparison);
  $('saveGroup').addEventListener('click',async()=>{const name=$('groupName').value.trim();if(!name){toast('Enter a name for this group.','error');return;}try{const data=await api('/api/groups',{method:'POST',body:{name,definition:getCustomFilters()}});state.customGroups=data.groups;setupCustomControls();$('groupName').value='';toast('Custom group saved.','success');}catch(e){toast(e.message,'error');}});
  $('loadGroup').addEventListener('click',()=>{const id=$('savedGroupSelect').value;const g=state.customGroups.find(x=>x.id===id);if(!g)return;const f=g.definition||{};['customFrom','customTo','customHourFrom','customHourTo'].forEach((id,i)=>{const k=['from','to','hourFrom','hourTo'][i];if(f[k]!==undefined)$(id).value=f[k];});multiFill($('customBrands'),state.bootstrap.dimensions.brands||[],f.brands||[]);multiFill($('customCompanies'),state.bootstrap.dimensions.companies||[],f.companies||[]);multiFill($('customBranches'),state.bootstrap.dimensions.branches||[],f.branches||[]);multiFill($('customStatuses'),state.bootstrap.dimensions.statuses||[],f.statuses||[]);renderCustomAnalysis();});
  $('previewExport').addEventListener('click',renderExportPreview);$('downloadExcel').addEventListener('click',downloadExcel);
  $('exportColumnToggles').addEventListener('change',e=>{const key=e.target.dataset.exportColumn;if(!key)return;state.exportColumns=e.target.checked?unique([...state.exportColumns,key]):state.exportColumns.filter(x=>x!==key);localStorage.setItem('northstar_export_columns',JSON.stringify(state.exportColumns));renderExportPreview();});
  $('selectAllColumns').addEventListener('click',()=>{state.exportColumns=state.exportColumns.length<exportColumnDefs.length?exportColumnDefs.map(x=>x[0]):[];localStorage.setItem('northstar_export_columns',JSON.stringify(state.exportColumns));setupExportControls();renderExportPreview();});
  $('exportFrom').addEventListener('change',renderExportPreview);$('exportTo').addEventListener('change',renderExportPreview);['exportHourFrom','exportHourTo','exportBrand','exportCompany','exportBranch','exportStatus'].forEach(id=>$(id).addEventListener('change',renderExportPreview));
  $('branchSearch').addEventListener('input',renderAdmin);
  $('addCompanyAlias').addEventListener('click',async()=>{const p=$('newPrefix').value.trim().replace(/-$/,'').toUpperCase(),name=$('newCompanyName').value.trim();if(!p||!name){toast('Enter both a username prefix and a company name.','error');return;}const rules=structuredClone(state.companyRules);rules.prefixAliases[p]=name;try{await saveSetting('companyRules',rules);$('newPrefix').value='';$('newCompanyName').value='';}catch(e){toast(e.message,'error');}});
  $('addProviderAlias').addEventListener('click',async()=>{const p=$('newProviderAlias').value.trim(),name=$('newProviderCompany').value.trim();if(!p||!name){toast('Enter the provider field and company name.','error');return;}const rules=structuredClone(state.companyRules);rules.providerAliases[p]=name;try{await saveSetting('companyRules',rules);$('newProviderAlias').value='';$('newProviderCompany').value='';}catch(e){toast(e.message,'error');}});
  $('companyAliasesTable').addEventListener('click',async e=>{const p=e.target.dataset.editPrefix;if(!p)return;const val=prompt(`Company display name for ${p}-`,state.companyRules.prefixAliases[p]);if(val===null||!val.trim())return;const rules=structuredClone(state.companyRules);rules.prefixAliases[p]=val.trim();try{await saveSetting('companyRules',rules);}catch(err){toast(err.message,'error');}});
  $('providerAliasesTable').addEventListener('click',async e=>{const p=e.target.dataset.editProvider;if(!p)return;const val=prompt(`Display name for provider ${p}`,state.companyRules.providerAliases[p]);if(val===null||!val.trim())return;const rules=structuredClone(state.companyRules);rules.providerAliases[p]=val.trim();try{await saveSetting('companyRules',rules);}catch(err){toast(err.message,'error');}});
  $('addBranch').addEventListener('click',async()=>{const b={brand:$('branchBrand').value.trim(),branch:$('branchName').value.trim(),city:$('branchCity').value.trim(),region:$('branchRegion').value.trim(),regionCode:$('branchRegionCode').value.trim(),aliases:[$('branchName').value.trim(),$('branchStoreCode').value.trim()].filter(Boolean),source:'Admin entry'};if(!b.branch||!b.city){toast('Branch name and city are required. Leave brand blank for a generic branch mapping.','error');return;}const arr=structuredClone(state.branchDirectory);arr.push(b);try{await saveSetting('branchDirectory',arr);['branchBrand','branchName','branchCity','branchRegion','branchRegionCode','branchStoreCode'].forEach(id=>$(id).value='');}catch(e){toast(e.message,'error');}});
  $('branchDirectoryTable').addEventListener('click',async e=>{const raw=e.target.dataset.editBranch;if(raw===undefined)return;const index=Number(raw),item=state.branchDirectory[index];if(!item)return;const updated={...item};for(const [key,label] of [['brand','Brand (blank = generic)'],['branch','Branch name'],['city','City'],['region','Region'],['regionCode','Region code']]){const value=prompt(`${label}:`,updated[key]||'');if(value===null)return;updated[key]=value.trim();}if(!updated.branch||!updated.city){toast('Branch name and city are required.','error');return;}const arr=structuredClone(state.branchDirectory);arr[index]=updated;try{await saveSetting('branchDirectory',arr);}catch(err){toast(err.message,'error');}});
  $('brandSlaTable').addEventListener('click',async e=>{const alias=e.target.dataset.editBrandAlias;if(alias!==undefined){const value=prompt(`Canonical brand for ${alias}:`,state.brandAliases[alias]||'');if(value===null||!value.trim())return;const aliases=structuredClone(state.brandAliases);aliases[alias]=value.trim();try{await saveSetting('brandAliases',aliases);}catch(err){toast(err.message,'error');}return;}const brand=e.target.dataset.editSla;if(brand!==undefined){const value=Number(prompt(`SLA target in minutes for ${brand}:`,state.slaRules[brand]));if(!Number.isFinite(value)||value<=0||value>240){toast('Enter an SLA from 1 to 240 minutes.','error');return;}const rules=structuredClone(state.slaRules);rules[brand]=value;try{await saveSetting('slaRules',rules);}catch(err){toast(err.message,'error');}}});
  $('addBrandAlias').addEventListener('click',async()=>{const a=$('brandAliasSource').value.trim(),b=$('brandAliasTarget').value.trim();if(!a||!b){toast('Enter both source and canonical brand.','error');return;}const aliases=structuredClone(state.brandAliases);aliases[a]=b;try{await saveSetting('brandAliases',aliases);$('brandAliasSource').value='';$('brandAliasTarget').value='';}catch(e){toast(e.message,'error');}});
  $('saveSla').addEventListener('click',async()=>{const b=$('slaBrand').value.trim(),v=Number($('slaMinutes').value);if(!b||!Number.isFinite(v)||v<=0||v>240){toast('Enter a brand and SLA from 1 to 240 minutes.','error');return;}const slas=structuredClone(state.slaRules);slas[b]=v;try{await saveSetting('slaRules',slas);$('slaBrand').value='';$('slaMinutes').value='';}catch(e){toast(e.message,'error');}});
  $('createUser').addEventListener('click',async()=>{const username=$('newUsername').value.trim(),password=$('newUserPassword').value,role=$('newUserRole').value;if(!username||!password){toast('Enter a username and temporary password.','error');return;}try{await api('/api/users',{method:'POST',body:{username,password,role}});state.bootstrap=await api('/api/bootstrap');renderAdmin();$('newUsername').value='';$('newUserPassword').value='';toast('Account created. The user must change the temporary password at first login.','success');}catch(e){toast(e.message,'error');}});
  $('usersTable').addEventListener('click',async e=>{const n=e.target.dataset.disableUser;if(!n)return;if(!confirm(`Disable account ${n}?`))return;try{await api('/api/users/'+encodeURIComponent(n),{method:'DELETE'});state.bootstrap=await api('/api/bootstrap');renderAdmin();toast('Account disabled.','success');}catch(err){toast(err.message,'error');}});
  document.querySelectorAll('.admin-tab').forEach(btn=>btn.addEventListener('click',()=>{document.querySelectorAll('.admin-tab').forEach(x=>x.classList.toggle('active',x===btn));document.querySelectorAll('.admin-panel').forEach(x=>x.classList.toggle('active',x.id==='admin-'+btn.dataset.adminTab));if(btn.dataset.adminTab==='audit')loadAudit();}));
  $('refreshAudit').addEventListener('click',loadAudit);
}
async function loadAudit(){try{const rows=await api('/api/audit');$('auditTable').innerHTML=rows.map(r=>`<tr><td>${escapeHtml(r.at)}</td><td>${escapeHtml(r.username)}</td><td>${escapeHtml(r.action)}</td><td>${escapeHtml(r.entity||'')}</td><td>${escapeHtml(r.details||'')}</td></tr>`).join('');}catch(e){toast(e.message,'error');}}

function setupDefaultControls() {
  bindEvents();
  api('/api/me').then(x=>{if(x.user){state.me=x.user;bootWorkspace();}else showLogin(true);}).catch(()=>{showLogin(true);$('loginError').textContent='Could not reach the dashboard server. Start run_dashboard.bat and open http://127.0.0.1:8000.';});
}
window.addEventListener('resize',()=>{if(!state.ready)return; if(state.currentView==='overview')renderOverview(); if(state.currentView==='review')renderReview();});
setupDefaultControls();
