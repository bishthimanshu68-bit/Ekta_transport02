/* EKTA TRANSPORT — Transporter Working Sheet: tracking-linked working register.
   Never infer advances, payments, TDS or balances from unverified sources.
   A trip is included only if trips.party_id points to a saved Transporter party.
   Pending/no party IDs are excluded, not displayed as pending assignments. */
(()=>{'use strict';
 const $=id=>document.getElementById(id);
 const db=()=>window.supabaseClient||(()=>{try{return window.opener&&!window.opener.closed?window.opener.supabaseClient:null;}catch(_){return null;}})();
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=v=>Number(v||0).toLocaleString('en-IN',{style:'currency',currency:'INR'});
 const text=v=>String(v??'').toLowerCase().replace(/[^a-z0-9]+/g,'');
 const note=(s,k)=>String(s||'').match(new RegExp('\\[TRACKING:'+k+'=([^\\]]+)\\]','i'))?.[1]||'';
 const date=v=>String(v||'').slice(0,10)||'—';
 const amount=v=>v==null||v===''?null:(Number.isFinite(Number(v))?Number(v):null);
 const drafts=new Map(), timers=new Map(), busy=new Set(), states=new Map(), unlocked=new Set(), invalid=new Set();
 const chargeKeys=['overloading','two_point','other'];
 const chargeLabels=['Overloading Charge','2 Point Charge','Other Charge'];
 const chargeParty=t=>!t._historical&&parties.some(p=>String(p.id)===String(t.party_id)&&['transporter','transporters'].includes(String(p.party_type||'').toLowerCase().replace(/[^a-z]/g,'')));
 const rowKey=(id)=>id+":"+receiptCategory;
 const hasSaved=(t)=>{const w=t.transporter_working||{};const keys=receiptCategory==='PARTY_ADVANCE'?['advance_payable','commission','tripal_extra','driver_advance','advance_tds','advance_other_deduction','advance_remarks']:['loading_detention','unloading_detention','unloading_charge','balance_tds','late_charge','damage','enam','balance_other_deduction','balance_remarks',...chargeKeys.flatMap(k=>['charge_'+k,'charge_'+k+'_remark'])];const filled=v=>v!=null&&String(v).trim()!=='';return keys.some(k=>filled(w[k]))||(receiptCategory==='PARTY_ADVANCE'&&!Object.prototype.hasOwnProperty.call(w,'advance_payable')&&filled(w.balance));};
 let returns=[],parties=[],trips=[],trucks=[],receipts=[],q='',ledgerParty='',loaded=false,receiptCategory=new URLSearchParams(location.search).get('work')==='balance'?'PARTY_BALANCE':'PARTY_ADVANCE';
 const daily=new URLSearchParams(location.search).get('daily')==='1';
 const runningDate=t=>{const stamp=note(t.notes,'TIMER_RUNNING_AT');if(stamp&&Number.isFinite(Date.parse(stamp)))return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(stamp));return date(t.lr_date||t.start_date);};
 const dailyDone=t=>t.transporter_working?._daily_advance_done===true;
 const dailyEligible=t=>/^\d{4}-\d{2}-\d{2}$/.test(date(t.loading_date))&&String(t.trip_status||'').trim().toLowerCase()!=='cancelled';
 const dailyScope=t=>{const d=date(t.loading_date),from=$('dailyFrom').value,to=$('dailyTo').value||from;return !!from&&from<=to&&dailyEligible(t)&&((d>=from&&d<=to)||($('dailyPending').checked&&d<from&&!dailyDone(t)));};
 const selectedPartyId=()=>new URLSearchParams(location.search).get('party_id')||'';
 async function readAll(make){
  const out=[];for(let offset=0;;offset+=500){const {data,error}=await make().order('id',{ascending:true}).range(offset,offset+499);if(error)throw error;out.push(...(data||[]));if((data||[]).length<500)return out;}
 }
 let historyCategory='PARTY_ADVANCE', workFilter='all';
 function pendingFor(t){return calculations(t,{...t.transporter_working,...drafts.get(String(t.id))})[receiptCategory==='PARTY_ADVANCE'?'pendingAdvance':'pendingBalance'];}
 function pendingContribution(t){const v=pendingFor(t)??0;return receiptCategory==='PARTY_ADVANCE'?v:Math.max(0,v);}
 function matchesWork(t){return workFilter==='all'||(workFilter==='received'?received(t,receiptCategory)>0:(receiptCategory==='PARTY_ADVANCE'?(pendingFor(t)??0)!==0:pendingFor(t)>0));}
 function searchTrips(){return trips.filter(t=>{const p=parties.find(p=>String(p.id)===String(t.party_id)),truck=trucks.find(x=>String(x.id)===String(t.truck_id));return p&&/^\d{4}-\d{2}-\d{2}$/.test(date(t.loading_date))&&(daily?dailyScope(t):String(t.party_id)===ledgerParty)&&(!q||text([p.party_code,p.name,p.city,truck?.truck_number,t.trip_number,t.lr_number,t.program_date,t.loading_point,t.destination].join(' ')).includes(text(q)));});}
 function renderLedger(){
  if(!loaded)return;
  const byParty=new Map(parties.map(p=>[String(p.id),p]));
  const byTrip=new Map(trips.map(t=>[String(t.id),t]));
  const rows=receipts.filter(r=>String(r.party_id)===ledgerParty).sort((a,b)=>String(a.transaction_date||'').localeCompare(String(b.transaction_date||''))||String(a.id).localeCompare(String(b.id)));
  const validTrip=r=>{const t=byTrip.get(String(r.trip_id));return t&&String(t.party_id)===String(r.party_id)?t:null;};
  const sum=rs=>rs.reduce((s,r)=>s+Number(r.credit||0),0);
  $('ledgerAdvance').textContent=money(sum(rows.filter(r=>r.category==='PARTY_ADVANCE')));
  $('ledgerBalance').textContent=money(sum(rows.filter(r=>r.category==='PARTY_BALANCE')));
  const rr=returns.filter(r=>String(r.party_id)===ledgerParty), returned=rr.reduce((a,r)=>a+Number(r.debit||0),0);
   $('ledgerTotal').textContent=money(sum(rows)-returned);
   $('ledgerTotal').title='Net receipts after returns: '+money(returned);
  $('ledgerUnlinked').textContent=money(rows.reduce((s,r)=>s+Number(r.credit)-allocated(r),0)-returned);
  const visible=rows.filter(r=>r.category===historyCategory);
  $('tabAdvance').setAttribute('aria-pressed',String(historyCategory==='PARTY_ADVANCE'));
  $('tabBalance').setAttribute('aria-pressed',String(historyCategory==='PARTY_BALANCE'));
  $('ledgerStatus').textContent='Total Returned: '+money(returned)+' · '+(historyCategory==='PARTY_ADVANCE'?'Advance':'Balance')+' Payment History · '+visible.length+' entries';
  $('ledgerRows').innerHTML=visible.map(r=>{const details=['Reference: '+(r.reference_number||'—'),'Remark: '+(r.user_remark||'—'),'Trips: '+allocations(r).length].join(' | ');return `<tr title="${esc(details)}">`+[date(r.transaction_date),r.bank_account_name||r.bank_name||'—',money(r.credit),money(allocated(r)),money(Number(r.credit)-allocated(r))].map(v=>'<td>'+esc(v)+'</td>').join('')+`<td><button class="allocate" data-receipt="${esc(r.id)}">Allocate / Edit</button></td></tr>`;}).join('')||'<tr><td colspan="6">No receipts found for this category.</td></tr>';
 }

 // Freeze the contiguous Vehicle-to-To block; preceding party columns scroll away.
 let freezeObserver, dailyLayoutObserver;
 function syncDailyLayout(){
  if(!daily)return;
  const wrap=$('rows')?.closest('.tablewrap');if(!wrap)return;
  if(!document.getElementById('ektaDailyResponsiveStyle')){
   const style=document.createElement('style');style.id='ektaDailyResponsiveStyle';style.textContent=`
   #rows .daily-group td{padding:7px 10px!important;background:#e7eef8!important;border-top:2px solid #36577d!important}
   #rows .daily-group-bar{position:sticky;left:10px;box-sizing:border-box;width:var(--daily-visible-width, 280px);max-width:none;display:flex;flex-direction:column;align-items:stretch;gap:5px;white-space:normal;overflow-wrap:anywhere;font:13px/1.4 system-ui,sans-serif}
   #rows .daily-group-bar strong{font-size:13px;color:#193754}
   #rows .daily-group-bar [data-group-summary]{font-size:12px;color:#41556e;flex-basis:auto}
   #rows .daily-receipt-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
   #rows .daily-receipt-actions button{width:auto;min-height:30px;padding:6px 10px!important;font:600 12px/1.3 system-ui,sans-serif;border-radius:6px;white-space:nowrap}
   #rows .daily-receipt-actions button[data-category="PARTY_BALANCE"]{background:#fff;color:#2459cf;border:1px solid #a8bde3}
   `;document.head.append(style);
  }
  const resize=()=>wrap.style.setProperty('--daily-visible-width',Math.max(0,wrap.clientWidth-24)+'px');resize();
  if(!dailyLayoutObserver&&typeof ResizeObserver!=='undefined'){dailyLayoutObserver=new ResizeObserver(resize);dailyLayoutObserver.observe(wrap);}
 }

 function freezeTripColumns(){
  const head=$('workHeaders'), body=$('rows');
  if(!head||!body)return;
  freezeObserver?.disconnect();
  const headers=Array.from(head.cells), start=headers.findIndex(h=>h.textContent==='Vehicle'), end=headers.findIndex(h=>h.textContent==='To');
  if(start<0||end<start)return;
  const pinned=headers.slice(start,end+1);
  const groups=pinned.map((h,i)=>[h,...Array.from(body.rows).filter(r=>r.dataset.trip).map(r=>r.cells[start+i]).filter(Boolean)]);
  groups.forEach((cells,i)=>cells.forEach((cell,j)=>{
   cell.style.position='sticky'; cell.style.zIndex=j===0?'6':'2';
   cell.style.boxShadow=i===groups.length-1?'3px 0 4px #203d6030':'none';
   if(j>0 && ['From','To','Trip'].includes(pinned[i].textContent)){
    cell.style.maxWidth='145px';cell.style.overflow='hidden';cell.style.textOverflow='ellipsis';cell.title=cell.textContent.trim();
   }
  }));
  const sync=()=>{let left=0;groups.forEach(cells=>{const offset=left+'px';cells.forEach(cell=>{if(cell.style.left!==offset)cell.style.left=offset;});left+=cells[0].getBoundingClientRect().width;});};
  sync();
  if(typeof ResizeObserver!=='undefined'){freezeObserver=new ResizeObserver(sync);pinned.forEach(h=>freezeObserver.observe(h));}
 }
 function render(){
  if(!loaded)return;
  const workScroll=$('rows').closest('.tablewrap'), scrollLeft=workScroll?.scrollLeft||0, scrollTop=workScroll?.scrollTop||0;
  if(!daily||ledgerParty)renderLedger();
  const openingParty=parties.find(p=>String(p.id)===ledgerParty);
  const openingPanel=$('partyOpeningSummary');
  if(openingPanel && openingParty && ['transporter','transporters'].includes(String(openingParty.party_type||'').toLowerCase().replace(/[^a-z]/g,''))){
 const p=openingParty;
 const card=(label,v)=>`<div class="opening-chip"><span>${esc(label)}</span><b>${v==null?'Not imported':esc(money(v))}</b></div>`;
 openingPanel.innerHTML=card('Opening Advance',p.transporter_opening_advance)+card('Opening Balance',p.transporter_opening_balance)+card('Opening Credit',p.transporter_opening_credit)+`<div class="opening-note">As of ${esc(p.transporter_opening_date||'Not set')} · Imported amounts before receipt adjustment. Legacy debit: ${esc(money(p.opening_debit))} · Legacy credit: ${esc(money(p.opening_credit))} · Legacy opening received: ${esc(money(receipts.filter(r=>String(r.party_id)===ledgerParty).reduce((a,r)=>a+Number(r.opening_balance_allocation||0),0)))}</div>`;
 }else if(openingPanel){const d=Number(openingParty?.opening_debit||0),c=Number(openingParty?.opening_credit||0);openingPanel.textContent=`Opening Balance · Date: ${openingParty?.opening_balance_date||'Not set'} · Debit: ${money(d)} · Credit: ${money(c)} · Net: ${money(Math.abs(d-c))} ${d>c?'Dr':c>d?'Cr':''} · Opening Received: ${money(receipts.filter(r=>String(r.party_id)===ledgerParty).reduce((a,r)=>a+Number(r.opening_balance_allocation||0),0))} · Remaining: ${money(Math.abs(d-c-receipts.filter(r=>String(r.party_id)===ledgerParty).reduce((a,r)=>a+Number(r.opening_balance_allocation||0),0)))} ${d-c-receipts.filter(r=>String(r.party_id)===ledgerParty).reduce((a,r)=>a+Number(r.opening_balance_allocation||0),0)>=0?'Dr':'Cr'}`;}
  $('workAdvance').setAttribute('aria-pressed',String(receiptCategory==='PARTY_ADVANCE'));
  $('workBalance').setAttribute('aria-pressed',String(receiptCategory==='PARTY_BALANCE'));
  const partyById=new Map(parties.map(p=>[String(p.id),p]));
  const truckById=new Map(trucks.map(t=>[String(t.id),t]));
  const scope=searchTrips(), filtered=scope.filter(matchesWork);
  for(const key of ['all','received','pending']) $('filter-'+key).setAttribute('aria-pressed',String(workFilter===key));
  // Display trips by Loading Date: oldest first, newest last in all working modes.
  // Missing loading dates go last; stable tie-breakers keep the order predictable.
  filtered.sort((a,b)=>{
   const da=String(a.loading_date||'').slice(0,10),db=String(b.loading_date||'').slice(0,10);
   if(!da&&db)return 1;
   if(da&&!db)return -1;
   return da.localeCompare(db)||(daily?String(a.party_id).localeCompare(String(b.party_id)):0)||String(a.trip_number||'').localeCompare(String(b.trip_number||''));
  });
  const advance=receiptCategory==='PARTY_ADVANCE';
  const base=['SN','Party Code','Party Name','City','Vehicle','Trip',...(daily?[]:['Program Date']),'Loading Date','From','To','Freight'];
  const extra=advance?['Advance Payable','Commission','Tripal Extra','Driver Advance','Diesel Litres','Diesel Amount','TDS','Other Deduction','Payment Received','Payment Mode','Received Date','Total Advance Adjusted','Pending Advance','Remarks']:['Balance','Reporting Date','Unloading Date','Detention Days','Loading Detention','Unloading Detention','Unloading Charge','TDS','Late Charge','Damage','Enam','Other Deduction','Total Balance','Payment Received','Payment Mode','Received Date','Pending Balance','Reminder','Remarks'];
  $('workingTitle').textContent=daily?(advance?'Daily Advance Working':'Daily Balance Working'):advance?'Advance Working Page':'Balance Working Page';
   if(daily){const done=scope.filter(dailyDone).length;$('dailySummary').textContent=`Trips: ${scope.length} · Transporters: ${new Set(scope.map(t=>t.party_id)).size} · Done: ${done} · Pending: ${scope.length-done}`;}
   const showCharges=parties.some(p=>['transporter','transporters'].includes(String(p.party_type||'').toLowerCase().replace(/[^a-z]/g,'')));
   if(showCharges)base.push(...chargeLabels);
  if(daily)extra.push(advance?'Pending Balance':'Pending Advance',advance?'Balance Received':'Advance Received');
  $('workHeaders').innerHTML=[...base,...extra,'Action'].map(h=>'<th>'+esc(h)+'</th>').join('');
  const sum=rs=>rs.reduce((v,r)=>v+Number(r.credit||0),0);
  let lastGroup='';
  const input=(key,value)=>`<input class="work-input" type="number" min="0" step="0.01" data-field="${key}" value="${esc(value??'')}" aria-label="${key}">`;
  const remarks=(key,value)=>`<input class="work-input" type="text" data-field="${key}" value="${esc(value??'')}" aria-label="Remarks">`;
  const balanceKeys=['loading_detention','unloading_detention','unloading_charge','balance_tds','late_charge','damage','enam','balance_other_deduction'];
  $('rows').innerHTML=filtered.map((t,i)=>{
   const p=partyById.get(String(t.party_id)),truck=truckById.get(String(t.truck_id)),w={...t.transporter_working,...drafts.get(String(t.id))};
   const freight=tripFreight(t), linked=tripReceipts(t,receiptCategory), c=calculations(t,w);
   const cells=[i+1,p.party_code,p.name,p.city,truck?.truck_number,t.trip_number,...(daily?[]:[date(t.program_date)]),date(t.loading_date),t.loading_point||t.from_location,t.destination||t.to_location,freight===null?'Rate pending':money(freight)].map(v=>'<td>'+esc(v??'—')+'</td>');
   if(!t._historical&&chargeParty(t)){cells[cells.length-1]=`<td>${esc(freight===null?'Rate pending':money(freight))}${daily?' <button type="button" data-freight-action="edit" title="Edit freight">✎</button>':''} ${note(t.notes,'FREIGHT_ACCOUNT_EDIT')?' <button type="button" data-freight-action="history" title="Freight edit history">History</button>':''}</td>`;}
   cells[4]=`<td><button type="button" class="quick-vehicle">${esc(truck?.truck_number??'—')}</button></td>`;
   const add=v=>cells.push('<td>'+v+'</td>');
    if(showCharges)for(const k of chargeKeys){
     const key='charge_'+k,label=chargeLabels[chargeKeys.indexOf(k)],remark=String(w[key+'_remark']??''),editable=chargeParty(t)&&!advance;
     if(!chargeParty(t)){add('—');continue;}
     const hint=label+' Remark: '+(remark.trim()||'No remark');
     add(`<span class="charge-remark-wrap" data-charge="${key}" title="${esc(hint)}" style="display:inline-flex;align-items:center;gap:4px">${editable?input(key,w[key]):`<button type="button" class="charge-remark-open" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">${esc(money(w[key]))}</button>`}${editable||remark.trim()?`<button type="button" class="charge-remark-open" aria-label="${esc(hint)}" style="background:none;border:0;padding:2px;color:#2458a6;cursor:pointer;font-size:13px">&#128172;</button>`:''}${editable?`<span style="display:none">${remarks(key+'_remark',remark)}</span>`:''}</span>`);
    }
   const calc=(key)=>add(`<b data-calc="${key}" data-state="${calcState(key,c[key])}">${esc(displayCalc(key,c[key]))}</b>`);
   const payment=()=>{add(linked.length?`<button type="button" class="payment-details" data-category="${esc(receiptCategory)}" style="background:none;color:#2458a6;padding:0;border:0;font:inherit;font-weight:700;text-decoration:underline;cursor:pointer" title="View allocated payment details">${esc(money(sum(linked)))}</button>`:'Not linked');add(esc([...new Set(linked.map(r=>r.bank_account_name||r.bank_name).filter(Boolean))].join(', ')||'—'));add(esc([...new Set(linked.map(r=>date(r.transaction_date)))].join(', ')||'—'));};
   if(advance){add(input('advance_payable',c.payable));['commission','tripal_extra','driver_advance'].forEach(k=>add(input(k,w[k])));add(esc(w.diesel_litres??'—'));add(esc(w.diesel_amount==null?'—':money(w.diesel_amount)));['advance_tds','advance_other_deduction'].forEach(k=>add(input(k,w[k])));payment();calc('adjusted');calc('pendingAdvance');add(remarks('advance_remarks',w.advance_remarks));}
   else {calc('balance');add(esc(date(reportDate(t))));add(esc(date(unloadDate(t))));add(detentionBadge(detentionDays(t)));balanceKeys.forEach(k=>add(input(k,w[k])));calc('totalBalance');payment();calc('pendingBalance');calc('reminder');add(remarks('balance_remarks',w.balance_remarks));}
   if(daily){calc(advance?'pendingBalance':'pendingAdvance');add(esc(money(received(t,advance?'PARTY_BALANCE':'PARTY_ADVANCE'))));}
   add('<button type="button" class="save-work">Edit</button>'+(daily&&advance?' <button type="button" class="daily-complete">Mark Done</button>':'')+'<small class="save-status"></small>');
   const group=date(t.loading_date)+'|'+t.party_id;let header='';if(daily&&group!==lastGroup){lastGroup=group;const ts=filtered.filter(x=>date(x.loading_date)+'|'+x.party_id===group);header=`<tr class="daily-group" data-group="${esc(group)}"><td colspan="${base.length+extra.length+1}"><div class="daily-group-bar"><strong>${esc(p.party_code)} · ${esc(p.name)} · ${esc(date(t.loading_date))} · ${ts.length} trips</strong><span data-group-summary></span><div class="daily-receipt-actions"><button data-party-receipts="${esc(p.id)}" data-category="PARTY_ADVANCE">Advance receipts</button><button data-party-receipts="${esc(p.id)}" data-category="PARTY_BALANCE">Balance receipts</button></div></div></td></tr>`;}
   return header+`<tr data-trip="${esc(t.id)}">${cells.join('')}</tr>`;
  }).join('')||`<tr><td colspan="${base.length+extra.length+1}">No trips found.</td></tr>`;
  for(const row of $('rows').querySelectorAll('tr[data-trip]')) paint(row);
  dailyGroupSummary();
  syncDailyLayout();
  freezeTripColumns();
  if(workScroll){workScroll.scrollLeft=scrollLeft;workScroll.scrollTop=scrollTop;}
  $('freightTotal').textContent=money(scope.reduce((s,t)=>note(t.notes,'FREIGHT_ENTERED_AT_PROGRAM')==='NO'?s:s+(amount(t.freight_amount??t.revenue)||0),0));
  $('pendingAdvanceTotal').textContent=money(scope.reduce((s,t)=>s+received(t,receiptCategory),0));
  $('pendingBalanceTotal').textContent=money(scope.reduce((s,t)=>s+pendingContribution(t),0)); $('pendingLabel').textContent=advance?'Live Pending Advance':'Live Pending Balance';
  $('linkedLabel').textContent=advance?'Linked Advance Received':'Linked Balance Received';
  $('notice').style.display='none';
 }

function freightDialog(title, content){if(!document.getElementById('etFreightModalStyle')){const s=document.createElement('style');s.id='etFreightModalStyle';s.textContent='dialog.et-freight-modal{box-sizing:border-box;width:min(560px,calc(100vw - 32px));max-width:none;max-height:85vh;overflow:auto;border:1px solid #e2e8f0;border-radius:20px;padding:26px;background:#fff;color:#172b45;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 24px 80px #0f172a40}dialog.et-freight-modal::backdrop{background:#0f172a66;backdrop-filter:blur(3px)}.et-freight-modal h3{font:700 23px/1.25 system-ui;margin:0 40px 6px 0}.et-freight-modal .ef-sub{color:#64748b;margin:0 0 22px}.et-freight-modal button{font:600 14px system-ui;cursor:pointer;border:0;border-radius:10px;padding:12px 18px}.et-freight-modal .ef-close{position:absolute;top:18px;right:18px;background:#f1f5f9;color:#475569;padding:8px 12px;font-size:20px}.et-freight-modal .ef-save{background:#2459cf;color:white;width:100%;min-height:46px}.et-freight-modal button:disabled{opacity:.55;cursor:wait}.et-freight-modal input,.et-freight-modal textarea{box-sizing:border-box;width:100%;font:500 15px system-ui;color:#172b45;background:#fff;border:1px solid #cbd5e1;border-radius:10px;padding:13px;outline:none}.et-freight-modal input:focus,.et-freight-modal textarea:focus{border-color:#2563eb;box-shadow:0 0 0 3px #2563eb20}.et-freight-modal textarea{min-height:100px;resize:vertical}.et-freight-modal label{font-weight:650;display:block;margin-top:4px}.et-freight-modal .ef-info{background:#f1f5f9;border-radius:12px;padding:16px;font-weight:600;overflow-wrap:anywhere}.et-freight-modal .ef-amount{font-size:25px;font-weight:750;display:block;margin-top:5px}.et-freight-modal .ef-diff{color:#475569;font-weight:600}.et-freight-modal .ef-history{border:1px solid #e2e8f0;border-radius:12px;padding:15px;margin:10px 0;white-space:pre-wrap;overflow-wrap:anywhere;background:#f8fafc}';document.head.append(s);}const d=document.createElement('dialog');d.className='et-freight-modal';d.setAttribute('aria-label',title);const heading=document.createElement('h3');heading.textContent=title;const sub=document.createElement('p');sub.className='ef-sub';sub.textContent=title==='Edit freight'?'Update trip freight with a recorded reason.':'Review recorded freight changes.';const close=document.createElement('button');close.className='ef-close';close.textContent='×';close.setAttribute('aria-label','Close');close.type='button';close.onclick=()=>d.close();d.append(heading,sub,close,content);d.addEventListener('close',()=>d.remove());document.body.append(d);d.showModal();return d;}
function freightHistoryContent(rows){const wrap=document.createElement('div');for(const r of rows){const item=document.createElement('div');item.className='ef-history';item.textContent=[r.party_name+' · '+r.vehicle_number,r.route_from+' → '+r.route_to,'₹'+r.old_freight+' → ₹'+r.new_freight,'Remark: '+r.reason,new Date(r.changed_at).toLocaleString('en-IN')].join('\n');wrap.append(item);}if(!rows.length)wrap.textContent='No freight edits found.';return wrap;}

 async function openFreightAction(id,action){const t=trips.find(x=>String(x.id)===id);if(!t||t._historical)return;try{if(action==='history'){const r=await db().rpc('ekta_read_freight_edits',{p_trip_id:id});if(r.error)throw r.error;freightDialog('Freight edit history',freightHistoryContent(r.data||[]));return;}if(!daily||!chargeParty(t)||busy.has(id)||drafts.has(id)||invalid.has(id)||fixedBusy)return alert('Finish pending working edits first.');const old=tripFreight(t);if(old===null)return alert('Confirm initial freight in Tracking first.');const form=document.createElement('form');form.style.cssText='display:grid;gap:12px;margin-bottom:12px';const info=document.createElement('div');info.className='ef-info';info.textContent=t.trip_number+' · '+(t.loading_point||t.from_location)+' → '+(t.destination||t.to_location);const oldLabel=document.createElement('div');oldLabel.textContent='Current freight';oldLabel.style.cssText='margin-top:12px;color:#64748b;font-size:12px';const oldAmount=document.createElement('span');oldAmount.className='ef-amount';oldAmount.textContent=money(old);info.append(oldLabel,oldAmount);const a=document.createElement('input');a.type='number';a.min='0.01';a.max='1000000000';a.step='0.01';a.required=true;a.value=String(old);a.setAttribute('aria-label','New freight');const reason=document.createElement('textarea');reason.required=true;reason.maxLength=1000;reason.placeholder='Reason for freight edit (required)';const save=document.createElement('button');save.type='submit';save.textContent='Save freight';save.className='ef-save';save.textContent='Save freight change';const al=document.createElement('label');al.textContent='New freight (₹)';al.append(a);const rl=document.createElement('label');rl.textContent='Reason for change *';rl.append(reason);const diff=document.createElement('div');diff.className='ef-diff';const updateDiff=()=>{const delta=Number(a.value)-old;diff.textContent=a.value&&Number.isFinite(delta)?'Difference: '+(delta>0?'+':'')+money(delta):'Enter new freight';};a.addEventListener('input',updateDiff);updateDiff();form.append(info,al,diff,rl,save);const d=freightDialog('Edit freight',form);form.onsubmit=async ev=>{ev.preventDefault();if(!reason.value.trim()||Number(a.value)===old)return alert('Enter changed freight and reason.');if(save.disabled)return;save.disabled=true;try{const r=await db().rpc('ekta_edit_transporter_freight',{p_trip_id:id,p_expected:old,p_new:Number(a.value),p_reason:reason.value.trim()});if(r.error)throw r.error;Object.assign(t,r.data);d.close();const wasQuick=$('quickDialog').open&&quickRow?.dataset.trip===id;render();if(wasQuick){const row=[...$('rows').querySelectorAll('tr[data-trip]')].find(el=>el.dataset.trip===id);if(row){quickRow=row;quickFreightInfo(t);quickSync();}else $('quickDialog').close();}}catch(err){alert(err.message||String(err));}finally{save.disabled=false;}};}catch(err){alert(err.message||String(err));}}
 $('rows').addEventListener('click',e=>{const b=e.target.closest('[data-freight-action]');if(b)openFreightAction(b.closest('tr').dataset.trip,b.dataset.freightAction);});
 function tripFreight(t){return note(t.notes,'FREIGHT_ENTERED_AT_PROGRAM')==='NO'?null:amount(t.freight_amount??t.revenue);}
 function allocations(r){return Array.isArray(r.transporter_allocations)?r.transporter_allocations:r.trip_id?[{trip_id:String(r.trip_id),amount:Number(r.credit)}]:[];}
 function allocated(r){return (allocations(r).reduce((s,a)=>s+Math.round(Number(a.amount)*100),0)+cents(r.opening_balance_allocation||0))/100;}
 function tripReceipts(t,category){return receipts.filter(r=>String(r.party_id)===String(t.party_id)&&r.category===category).flatMap(r=>allocations(r).filter(a=>String(a.trip_id)===String(t.id)).map(a=>({...r,credit:Number(a.amount)})));}
 // Read-only receipt breakdown; no allocation or database writes.
 function showPaymentDetails(t,category){
  const linked=tripReceipts(t,category).sort((a,b)=>String(a.transaction_date||'').localeCompare(String(b.transaction_date||''))||String(a.id).localeCompare(String(b.id)));
  let dialog=$('tripPaymentDetailsDialog');
  if(!dialog){dialog=document.createElement('dialog');dialog.id='tripPaymentDetailsDialog';dialog.style.cssText='position:fixed;inset:0;margin:auto;width:min(850px,94vw);max-height:85vh;overflow:auto;border:1px solid #cbd5e1;border-radius:14px;padding:24px;color:#18263d;background:white;box-shadow:0 20px 70px #14253d55';document.body.appendChild(dialog);const style=document.createElement('style');style.textContent='#tripPaymentDetailsDialog::backdrop{background:#14253d88}#tripPaymentDetailsDialog th,#tripPaymentDetailsDialog td{padding:10px;border-bottom:1px solid #e2e8f0;text-align:left}#tripPaymentDetailsDialog th{background:#e9eff8}';document.head.appendChild(style);}
  const truck=trucks.find(x=>String(x.id)===String(t.truck_id));
  const total=linked.reduce((sum,r)=>sum+Number(r.credit||0),0);
  dialog.innerHTML=`<div style="display:flex;justify-content:space-between;align-items:center;gap:12px"><h2 style="margin:0;font-size:20px">Payment Received Details</h2><button type="button" data-close style="background:#2458a6;color:white;border:0;border-radius:7px;padding:9px 15px;cursor:pointer">Close</button></div><p style="color:#64748b">${esc([truck?.truck_number,t.trip_number,category==='PARTY_ADVANCE'?'Advance Payment':'Balance Payment',linked.length+' allocations'].filter(Boolean).join(' · '))}</p><div style="overflow:auto"><table style="width:100%;border-collapse:collapse;white-space:nowrap"><thead><tr><th>Date</th><th>Bank</th><th>Reference Number</th><th>Allocated Amount</th></tr></thead><tbody>${linked.map(r=>'<tr>'+[date(r.transaction_date),r.bank_account_name||r.bank_name||'—',r.reference_number||'—',money(r.credit)].map(v=>'<td>'+esc(v)+'</td>').join('')+'</tr>').join('')}</tbody><tfoot><tr><td colspan="3"><b>Total Received</b></td><td><b>${esc(money(total))}</b></td></tr></tfoot></table></div><p style="font-size:12px;color:#64748b">Only amounts allocated to this trip are shown.</p>`;
  dialog.querySelector('[data-close]').onclick=()=>dialog.close();if(!dialog.open)dialog.showModal();
 }
 $('rows').addEventListener('click',e=>{const b=e.target.closest('.payment-details');if(!b)return;const t=trips.find(x=>String(x.id)===b.closest('tr[data-trip]')?.dataset.trip);if(t)showPaymentDetails(t,b.dataset.category);});
 function received(t,category){return tripReceipts(t,category).reduce((s,r)=>s+Number(r.credit||0),0);}
 function reportDate(t){return t.reporting_date||t.reported_date||t.reporting_at||t.reported_at||null;}
 function unloadDate(t){return t.unloading_date||t.unloaded_date||t.unloading_at||t.unloaded_at||null;}
 function detentionBadge(days){if(days===null)return '—';const level=Math.min(days,3);return `<span class="detention-badge detention-${level}">${days} ${days===1?'Day':'Days'}</span>`;}
 function detentionDays(t){const a=Date.parse(date(reportDate(t))+'T00:00:00Z'),b=Date.parse(date(unloadDate(t))+'T00:00:00Z');return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?Math.max(0,Math.round((b-a)/86400000)-1):null;}
 function calculations(t,w){const n=k=>Number(w[k]||0), round=v=>Math.round(v*100)/100,f=tripFreight(t),adjusted=round(n('commission')+n('tripal_extra')+n('driver_advance')+n('diesel_amount')+n('advance_tds')+n('advance_other_deduction')+received(t,'PARTY_ADVANCE')),payable=Object.prototype.hasOwnProperty.call(w,'advance_payable')?amount(w.advance_payable):f===null||w.balance==null?null:round(f-n('balance')),balance=f===null||payable===null?null:round(f-payable),pendingAdvance=payable===null?null:round(payable-adjusted),totalBalance=balance===null?null:round(balance+(chargeParty(t)?chargeKeys.reduce((s,k)=>s+n('charge_'+k),0):0)+n('loading_detention')+n('unloading_detention')+n('unloading_charge')-n('balance_tds')-n('late_charge')-n('damage')+n('enam')-n('balance_other_deduction')),pendingBalance=totalBalance===null?null:round(totalBalance-received(t,'PARTY_BALANCE'));return {payable,balance,adjusted,pendingAdvance,totalBalance,pendingBalance,reminder:pendingAdvance===null||pendingBalance===null?'Incomplete':pendingAdvance>0?'Collect Advance':pendingBalance>0?'Collect BALANCE':pendingAdvance<0||pendingBalance<0?'Review excess':'NIL'};}
 function calcState(k,v){return !['pendingAdvance','pendingBalance'].includes(k)||v==null?'':v>0?'due':v===0?'clear':'excess';}
 function displayCalc(k,v){return v==null?'Not calculated':k==='reminder'?v:money(v);}
 function rowValues(row){const out={};for(const el of row.querySelectorAll('[data-field]')){if(!el.checkValidity())throw Error('Enter a valid non-negative amount');out[el.dataset.field]=el.type==='text'?el.value:el.value===''?null:Number(el.value);}return out;}
 function updateRow(row,t,w){if(w.advance_payable!=null&&(tripFreight(t)==null||w.advance_payable>tripFreight(t)))throw Error("Invalid Advance Payable");const c=calculations(t,w);for(const el of row.querySelectorAll('[data-calc]')){el.textContent=displayCalc(el.dataset.calc,c[el.dataset.calc]);el.dataset.state=calcState(el.dataset.calc,c[el.dataset.calc]);}}
 function dailyGroupSummary(){if(!daily)return;for(const row of $('rows').querySelectorAll('[data-group]')){const [d,id]=row.dataset.group.split('|');const ts=searchTrips().filter(t=>date(t.loading_date)===d&&String(t.party_id)===id&&matchesWork(t));const cs=ts.map(t=>calculations(t,{...t.transporter_working,...drafts.get(String(t.id))}));const pending=k=>money(cs.reduce((a,c)=>a+(c[k]??0),0))+(cs.some(c=>c[k]==null)?' + uncalculated':'');const rs=receipts.filter(r=>String(r.party_id)===id);const receiptSummary=k=>{const rr=rs.filter(r=>r.category===k);return money(rr.reduce((a,r)=>a+Number(r.credit||0),0))+' / '+money(rr.reduce((a,r)=>a+Number(r.credit||0)-allocated(r),0));};row.querySelector('[data-group-summary]').textContent='Freight '+money(ts.reduce((a,t)=>a+(tripFreight(t)??0),0))+' · Pending advance '+pending('pendingAdvance')+' · Pending balance '+pending('pendingBalance')+' | Party receipts / unallocated (all dates): Advance '+receiptSummary('PARTY_ADVANCE')+' · Balance '+receiptSummary('PARTY_BALANCE');}}
 $('rows').addEventListener('click',e=>{const b=e.target.closest('[data-party-receipts]');if(!b)return;if(drafts.size||busy.size||invalid.size)return alert('Finish saving working edits first.');ledgerParty=b.dataset.partyReceipts;$('ledgerParty').textContent=parties.find(p=>String(p.id)===ledgerParty)?.name||'Transporter';openReceiptPanel(b.dataset.category);});
 function liveSummary(){dailyGroupSummary(); $('pendingBalanceTotal').textContent=money(searchTrips().reduce((s,t)=>s+pendingContribution(t),0)); }
 function paint(row){const id=row.dataset.trip,t=trips.find(x=>String(x.id)===id);if(!t)return;const locked=hasSaved(t)&&!unlocked.has(rowKey(id));for(const el of row.querySelectorAll('[data-field]'))el.readOnly=locked;const btn=row.querySelector('.save-work');btn.textContent=states.get(id)?.startsWith('Not saved')?'Retry':unlocked.has(rowKey(id))?'Done':'Edit';btn.disabled=busy.has(id);row.querySelector('.save-status').textContent=states.get(id)|| (daily?(dailyDone(t)?'Done':'Pending'):(locked?'Saved':''));if(daily&&!unlocked.has(rowKey(id))&&!busy.has(id)&&!states.get(id)?.startsWith('Not saved'))btn.textContent='Edit';}
 function paintId(id){const row=[...$('rows').querySelectorAll('tr[data-trip]')].find(r=>r.dataset.trip===id);if(row)paint(row);if(quickRow?.dataset.trip===id&&$('quickDialog').open)quickSync();}
 function schedule(id,delay=800){clearTimeout(timers.get(id));timers.set(id,setTimeout(()=>{timers.delete(id);persist(id);},delay));}
 async function persist(id){if(busy.has(id)||invalid.has(id)||!drafts.has(id))return;const t=trips.find(x=>String(x.id)===id);if(!t)return;const values={...drafts.get(id)},old=t.transporter_working;busy.add(id);states.set(id,'Saving…');paintId(id);try{const next={...(old||{}),...values};if(!Object.prototype.hasOwnProperty.call(values,'_daily_advance_done')&&!Object.prototype.hasOwnProperty.call(values,'_fixed_auto')&&Object.keys(values).some(k=>['advance_payable','commission','tripal_extra','driver_advance','advance_tds','advance_other_deduction','advance_remarks'].includes(k)))next._daily_advance_done=false;if(values.advance_payable!=null&&(tripFreight(t)==null||values.advance_payable>tripFreight(t)))throw Error('Invalid Advance Payable');if(!Object.prototype.hasOwnProperty.call(values,'_fixed_auto')){next._fixed_auto={...old?._fixed_auto};next._fixed_manual={...old?._fixed_manual};for(const k of ['advance_payable','commission','advance_tds'])if(Object.prototype.hasOwnProperty.call(values,k)){delete next._fixed_auto[k];next._fixed_manual[k]=true;}}if(Object.prototype.hasOwnProperty.call(values,'advance_payable'))next.balance=calculations(t,next).balance;let query=db().from(t._historical?'transporter_historical_trips':'trips').update({transporter_working:next}).eq('id',t.id).eq('party_id',t.party_id);query=old==null?query.is('transporter_working',null):query.eq('transporter_working',JSON.stringify(old));const {data,error}=await query.select('id,transporter_working').single();if(error||!data)throw error||Error('Save not confirmed');t.transporter_working=data.transporter_working;const remaining={...drafts.get(id)};for(const k of Object.keys(values))if(remaining[k]===values[k])delete remaining[k];if(Object.keys(remaining).length)drafts.set(id,remaining);else drafts.delete(id);states.set(id,drafts.has(id)?'Unsaved changes':'Saved');}catch(err){states.set(id,'Not saved: '+err.message);}finally{busy.delete(id);paintId(id);if(drafts.has(id)&&!states.get(id).startsWith('Not saved'))schedule(id);}}
 $('rows').addEventListener('input',e=>{const row=e.target.closest('tr[data-trip]');if(!row||!e.target.dataset.field)return;const id=row.dataset.trip,t=trips.find(x=>String(x.id)===id);if(!t)return;try{rowValues(row);const el=e.target,w={...drafts.get(id),[el.dataset.field]:el.type==='text'?el.value:el.value===''?null:Number(el.value)};updateRow(row,t,{...t.transporter_working,...w});invalid.delete(id);drafts.set(id,w);unlocked.add(rowKey(id));states.set(id,'Unsaved changes');liveSummary();paint(row);schedule(id);}catch(err){invalid.add(id);clearTimeout(timers.get(id));states.set(id,'Invalid amount');paint(row);}});
 $('rows').addEventListener('focusout',e=>{const row=e.target.closest('tr[data-trip]');if(row&&drafts.has(row.dataset.trip))schedule(row.dataset.trip,0);});
 $('rows').addEventListener('click',e=>{const btn=e.target.closest('.save-work');if(!btn)return;const row=btn.closest('tr'),id=row.dataset.trip;if(states.get(id)?.startsWith('Not saved')){persist(id);return;}if(unlocked.has(rowKey(id))){if(drafts.has(id))schedule(id,0);unlocked.delete(rowKey(id));}else unlocked.add(rowKey(id));paint(row);});

 // Unlock the selected field in place, without moving the sheet.
 $('rows').addEventListener('dblclick',e=>{
  const el=e.target.closest('input[data-field]'),row=el?.closest('tr[data-trip]');
  if(!row||el.disabled)return;
  unlocked.add(rowKey(row.dataset.trip));paint(row);
  el.focus({preventScroll:true});el.select();
 });

 // Charge remarks: compact display, same underlying working fields and save path.
 $('rows').addEventListener('click',e=>{
  const wrap=e.target.closest('.charge-remark-wrap');if(!wrap)return;
  if(!e.target.closest('.charge-remark-open'))return;
  const row=wrap.closest('tr[data-trip]'),t=trips.find(x=>String(x.id)===row?.dataset.trip);if(!t)return;
  const key=wrap.dataset.charge+'_remark',field=wrap.querySelector('[data-field="'+key+'"]'),w={...t.transporter_working,...drafts.get(String(t.id))};
  const label=chargeLabels[chargeKeys.indexOf(wrap.dataset.charge.slice(7))]+' Remark';
  const dlg=document.createElement('dialog');dlg.style.cssText='width:min(420px,90vw);border:1px solid #cbd5e1;border-radius:12px;padding:20px;color:#18263d';
  const editable=!!field&&!field.readOnly;
  dlg.innerHTML=`<h3 style="margin:0 0 12px">${esc(label)}</h3><textarea aria-label="${esc(label)}" style="width:100%;box-sizing:border-box;min-height:90px;white-space:pre-wrap" ${editable?'':'readonly'}></textarea><div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px"><button type="button" data-close>Close</button>${editable?'<button type="button" data-apply>Apply</button>':''}</div>`;
  const area=dlg.querySelector('textarea');area.value=field?field.value:String(w[key]??'');if(!editable&&!area.value)area.placeholder='No remark';
  dlg.querySelector('[data-close]').onclick=()=>dlg.close();
  if(editable)dlg.querySelector('[data-apply]').onclick=()=>{if(field.isConnected&&!field.readOnly){field.value=area.value;field.dispatchEvent(new Event('input',{bubbles:true}));}dlg.close();};
  dlg.addEventListener('close',()=>dlg.remove(),{once:true});document.body.appendChild(dlg);dlg.showModal();
 });
 $('rows').addEventListener('input',e=>{const wrap=e.target.closest('.charge-remark-wrap');if(!wrap||!e.target.dataset.field?.endsWith('_remark'))return;const hint=chargeLabels[chargeKeys.indexOf(wrap.dataset.charge.slice(7))]+' Remark: '+(e.target.value.trim()||'No remark');wrap.title=hint;wrap.querySelector('.charge-remark-open')?.setAttribute('aria-label',hint);});
 let quickRow=null, quickEditing=false;
 const quickLabels={advance_payable:'Advance Payable',commission:'Commission',tripal_extra:'Tripal Extra',driver_advance:'Driver Advance',advance_tds:'TDS',advance_other_deduction:'Other Deduction',advance_remarks:'Remarks',loading_detention:'Loading Detention',unloading_detention:'Unloading Detention',unloading_charge:'Unloading Charge',balance_tds:'TDS',late_charge:'Late Charge',damage:'Damage',enam:'Enam',balance_other_deduction:'Other Deduction',balance_remarks:'Remarks'};
 for(let i=0;i<chargeKeys.length;i++){quickLabels['charge_'+chargeKeys[i]]=chargeLabels[i];quickLabels['charge_'+chargeKeys[i]+'_remark']=chargeLabels[i]+' Remark';}
 function quickFreightInfo(t){
  $('quickInfo').textContent=[t.trip_number,date(t.loading_date),t.loading_point||t.from_location,t.destination||t.to_location,...(receiptCategory==='PARTY_BALANCE'?['Reporting: '+date(reportDate(t)),'Unloading: '+date(unloadDate(t)),'Detention: '+(detentionDays(t)??'—')+' days']:[])].join(' · ');
  const box=document.createElement('div');box.style.cssText='display:flex;align-items:center;gap:12px;flex-wrap:wrap;background:#eef4fb;border:1px solid #d6e2f0;border-radius:12px;padding:12px 16px;margin:12px 0';
  const amountBox=document.createElement('div');amountBox.style.flex='1';const label=document.createElement('div');label.textContent='Trip freight';label.style.cssText='font-size:12px;color:#64748b';const value=document.createElement('strong');value.textContent=tripFreight(t)===null?'Rate pending':money(tripFreight(t));value.style.cssText='font-size:22px;color:#173b63';amountBox.append(label,value);box.append(amountBox);
  const add=(text,action)=>{const button=document.createElement('button');button.type='button';button.textContent=text;button.dataset.quickFreight=action;button.style.cssText='border:0;border-radius:9px;padding:10px 14px;background:#2459cf;color:white;font-weight:600;cursor:pointer';button.onclick=()=>openFreightAction(String(t.id),action);box.append(button);};
  if(daily&&!t._historical&&chargeParty(t))add('✎ Edit freight','edit');if(note(t.notes,'FREIGHT_ACCOUNT_EDIT'))add('History','history');$('quickInfo').append(box);
 }
 function quickSync(){if(!quickRow)return;const id=quickRow.dataset.trip,t=trips.find(x=>String(x.id)===id);if(!t)return;const c=calculations(t,{...t.transporter_working,...drafts.get(id)}),adv=receiptCategory==='PARTY_ADVANCE';$('quickCalc').textContent=(adv?'Balance: '+displayCalc('balance',c.balance)+' · Pending Advance: '+displayCalc('pendingAdvance',c.pendingAdvance):'Balance: '+displayCalc('balance',c.balance)+' · Total Balance: '+displayCalc('totalBalance',c.totalBalance)+' · Pending Balance: '+displayCalc('pendingBalance',c.pendingBalance))+' · Received: '+money(received(t,receiptCategory));$('quickStatus').textContent=states.get(id)||'';$('quickSave').disabled=busy.has(id)||invalid.has(id);for(const el of $('quickFields').querySelectorAll('input'))el.readOnly=!quickEditing;}
 $('rows').addEventListener('click',e=>{if(!e.target.closest('.quick-vehicle'))return;quickRow=e.target.closest('tr');const t=trips.find(x=>String(x.id)===quickRow.dataset.trip);if(!t)return;quickEditing=!hasSaved(t)||unlocked.has(rowKey(String(t.id)));$('quickTitle').textContent=quickRow.cells[4].textContent+' · '+(receiptCategory==='PARTY_ADVANCE'?'Advance':'Balance');quickFreightInfo(t);$('quickFields').innerHTML=[...quickRow.querySelectorAll('[data-field]')].map(el=>`<label>${esc(quickLabels[el.dataset.field])}<input data-quick="${esc(el.dataset.field)}" type="${el.type}" ${el.type==='number'?'min="0" step="0.01"':''} value="${esc(el.value)}"></label>`).join('');quickSync();$('quickDialog').showModal();$('quickFields').querySelector('input:not([readonly])')?.focus();});
 $('quickEdit').onclick=()=>{quickEditing=true;unlocked.add(rowKey(quickRow.dataset.trip));paint(quickRow);quickSync();$('quickFields').querySelector('input')?.focus();};
 $('quickFields').addEventListener('input',e=>{const el=e.target;if(!el.dataset.quick||!quickEditing)return;const target=[...quickRow.querySelectorAll('[data-field]')].find(x=>x.dataset.field===el.dataset.quick);target.value=el.value;target.dispatchEvent(new Event('input',{bubbles:true}));quickSync();});
 $('quickSave').onclick=async()=>{const id=quickRow.dataset.trip;clearTimeout(timers.get(id));await persist(id);if(!drafts.has(id)&&!invalid.has(id)&&!busy.has(id)){quickEditing=false;unlocked.delete(rowKey(id));paint(quickRow);}quickSync();};
 $('quickClose').onclick=()=>{$('quickDialog').close();};
 $('quickDialog').addEventListener('close',()=>{if(quickRow&&drafts.has(quickRow.dataset.trip))schedule(quickRow.dataset.trip,0);quickRow=null;});
 $('quickDialog').addEventListener('keydown',e=>{if(e.key!=='Tab'&&e.key!=='Enter')return;const dialog=$('quickDialog');if(!dialog.open)return;const fields=[...$('quickFields').querySelectorAll('input:not([readonly]):not(:disabled)')];const buttons=[...$('quickInfo').querySelectorAll('button'),$('quickSave'),$('quickEdit'),$('quickClose')].filter(el=>!el.disabled);const order=[...fields,...buttons];if(!order.length)return;if(e.key==='Enter'&&e.target.tagName==='BUTTON')return;e.preventDefault();const i=order.indexOf(document.activeElement);const step=e.shiftKey?-1:1;const next=i<0?(step<0?order.length-1:0):(i+step+order.length)%order.length;order[next].focus();});
 $('rows').addEventListener('keydown',e=>{if(e.key!=='Enter'||!e.target.dataset.field)return;e.preventDefault();const fields=[...$('rows').querySelectorAll('input[data-field]:not([readonly])')].filter(el=>el.getClientRects().length),i=fields.indexOf(e.target);fields[i+1]?.focus();});
 window.addEventListener('beforeunload',e=>{if(drafts.size||busy.size||invalid.size){e.preventDefault();e.returnValue='';}});
 let activeReceipt=null, allocationDraft=new Map(), savingAllocation=false, openingDraft=0;
 function openingInfo(r){const p=parties.find(p=>String(p.id)===String(r.party_id));const net=cents(p?.opening_debit||0)-cents(p?.opening_credit||0);const other=receipts.filter(x=>String(x.party_id)===String(r.party_id)&&String(x.id)!==String(r.id)).reduce((a,x)=>a+cents(x.opening_balance_allocation||0),0);return {p,net,other,cap:p?.opening_balance_date&&r.transaction_date>=p.opening_balance_date?Math.max(0,net-other):0};}

 const cents=v=>Math.round(Number(v)*100);
 function allocationSummary(){const info=openingInfo(activeReceipt), total=cents(openingDraft||0)+[...allocationDraft.values()].reduce((s,v)=>s+cents(v||0),0), cap=cents(activeReceipt.credit);$('allocUsed').textContent=money(total/100);$('allocLeft').textContent=money((cap-total)/100);$('allocSave').disabled=savingAllocation||total>cap||!Number.isFinite(Number(openingDraft))||Number(openingDraft)<0||cents(openingDraft)>info.cap||Math.abs(Number(openingDraft)*100-cents(openingDraft))>0.00001||[...allocationDraft.values()].some(v=>!Number.isFinite(Number(v))||Number(v)<0||Math.abs(Number(v)*100-cents(v))>0.00001);}
 function allocationRows(){const r=activeReceipt, query=text($('allocSearch').value);const ts=trips.filter(t=>String(t.party_id)===String(r.party_id)).sort((a,b)=>{const da=String(a.loading_date||'').slice(0,10),db=String(b.loading_date||'').slice(0,10);const va=/^\d{4}-\d{2}-\d{2}$/.test(da),vb=/^\d{4}-\d{2}-\d{2}$/.test(db);return Number(vb)-Number(va)||(va&&vb?da.localeCompare(db):0)||String(a.trip_number||'').localeCompare(String(b.trip_number||''))||String(a.id).localeCompare(String(b.id));});$('allocRows').innerHTML=ts.filter(t=>!query||text([t.trip_number,trucks.find(x=>String(x.id)===String(t.truck_id))?.truck_number,t.loading_date].join(' ')).includes(query)).map(t=>{const id=String(t.id),truck=trucks.find(x=>String(x.id)===String(t.truck_id)),c=calculations(t,{...t.transporter_working,...drafts.get(id)}),adv=r.category==='PARTY_ADVANCE',prior=received(t,r.category),pending=adv?c.pendingAdvance:c.pendingBalance;return '<tr>'+[t.trip_number,truck?.truck_number,date(t.loading_date),money(tripFreight(t)),displayCalc('payable',adv?c.payable:c.totalBalance),money(prior),displayCalc('pending',pending)].map(v=>'<td>'+esc(v??'—')+'</td>').join('')+`<td><input class="work-input" type="number" min="0" step="0.01" data-alloc="${esc(id)}" value="${esc(allocationDraft.get(id)??'')}"></td></tr>`;}).join('');const info=openingInfo(r);$('allocRows').insertAdjacentHTML('afterbegin',`<tr style="background:#fff4d6"><td><b>Opening Balance</b></td><td>Old account</td><td>${esc(info.p?.opening_balance_date||'—')}</td><td>—</td><td>${money(info.net/100)}</td><td>${money((info.other+cents(r.opening_balance_allocation||0))/100)}</td><td>${money(Math.max(0,info.net-info.other-cents(r.opening_balance_allocation||0))/100)}</td><td><input class="work-input" type="number" min="0" step="0.01" data-opening="1" value="${esc(openingDraft)}"></td></tr>`);allocationSummary();}
 $('ledgerRows').addEventListener('click',e=>{const b=e.target.closest('[data-receipt]');if(!b)return;activeReceipt=receipts.find(r=>String(r.id)===b.dataset.receipt);if(!activeReceipt)return;if(daily&&allocations(activeReceipt).some(a=>!trips.some(t=>String(t.id)===String(a.trip_id)&&String(t.party_id)===String(activeReceipt.party_id))))return alert('This receipt has allocations outside live working. Edit it in Party Ledger to preserve those allocations.');if(drafts.size||busy.size||invalid.size)return alert('Finish saving working edits first.');openingDraft=Number(activeReceipt.opening_balance_allocation||0);allocationDraft=new Map(allocations(activeReceipt).map(a=>[String(a.trip_id),a.amount]));$('allocTitle').textContent=activeReceipt.category==='PARTY_ADVANCE'?'Allocate Advance Payment':'Allocate Balance Payment';$('allocInfo').textContent=[parties.find(p=>String(p.id)===String(activeReceipt.party_id))?.name,date(activeReceipt.transaction_date),activeReceipt.bank_account_name||activeReceipt.bank_name,activeReceipt.reference_number].filter(Boolean).join(' · ');$('allocCredit').textContent=money(activeReceipt.credit);$('allocSearch').value='';$('allocStatus').textContent='';allocationRows();$('allocDialog').showModal();});
 $('allocSearch').addEventListener('input',allocationRows);
 $('allocRows').addEventListener('input',e=>{if(e.target.dataset.opening){openingDraft=e.target.value;allocationSummary();return;}if(!e.target.dataset.alloc)return;allocationDraft.set(e.target.dataset.alloc,e.target.value);allocationSummary();});
 $('allocClose').addEventListener('click',()=>{if(!savingAllocation)$('allocDialog').close();});
 $('allocDialog').addEventListener('cancel',e=>{if(savingAllocation)e.preventDefault();});
 $('allocSave').addEventListener('click',async()=>{if(savingAllocation||$('allocSave').disabled)return;const r=activeReceipt; savingAllocation=true;allocationSummary();$('allocStatus').textContent='Saving…';try{const next=[...allocationDraft].filter(([id,v])=>Number(v)>0).map(([id,v])=>({trip_id:id,amount:cents(v)/100}));if(next.some(a=>!trips.some(t=>String(t.id)===a.trip_id&&String(t.party_id)===String(r.party_id))))throw Error('Allocation contains an unavailable trip. Review before saving.');for(const a of next){const t=trips.find(t=>String(t.id)===a.trip_id);if(!t._historical)continue;const previous=allocations(r).filter(x=>String(x.trip_id)===a.trip_id).reduce((n,x)=>n+cents(x.amount),0);if(cents(a.amount)<=previous)continue;if(drafts.has(a.trip_id)||busy.has(a.trip_id)||invalid.has(a.trip_id))throw Error('Finish historical trip edits before allocating.');if(String(r.transaction_date)<String(t.loading_date))throw Error('Historical payment precedes loading date; review manually.');const c=calculations(t,t.transporter_working||{}),pending=r.category==='PARTY_ADVANCE'?c.pendingAdvance:c.pendingBalance;if(pending==null||!Number.isFinite(Number(pending))||cents(a.amount)-previous>Math.max(0,cents(pending)))throw Error('Historical allocation exceeds pending amount or payable is unavailable.');}let query=db().from('account_transactions').update({transporter_allocations:next,opening_balance_allocation:cents(openingDraft||0)/100}).eq('id',r.id).eq('party_id',r.party_id).eq('category',r.category).eq('posting_status','CONFIRMED').eq('credit',r.credit).eq('opening_balance_allocation',r.opening_balance_allocation||0);query=r.transporter_allocations==null?query.is('transporter_allocations',null):query.eq('transporter_allocations',JSON.stringify(r.transporter_allocations));query=r.trip_id==null?query.is('trip_id',null):query.eq('trip_id',r.trip_id);const {data,error}=await query.select('id,transporter_allocations,opening_balance_allocation').single();if(error||!data)throw error||Error('Save not confirmed');r.transporter_allocations=data.transporter_allocations;r.opening_balance_allocation=data.opening_balance_allocation;$('allocDialog').close();render();}catch(e){$('allocStatus').textContent='Not saved: '+e.message+' — refresh before retrying if data changed.';}finally{savingAllocation=false;allocationSummary();}});
 let fixedBusy=false;
 const fixedKeys=['balance','commission','tds'];
 const fixedCards=[...document.querySelectorAll('[data-fixed]')];let fixedIndex=0;
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const fieldFor={balance:'advance_payable',commission:'commission',tds:'advance_tds'};
  function history(w,k){return Array.isArray(w?.history?.[k])?w.history[k]:[];}
  function applicable(w,k,d){return history(w,k).filter(x=>x.from<=d).sort((a,b)=>b.from.localeCompare(a.from))[0];}
  function showFixed(p){const w=p.transporter_working_defaults||{};fixedCards.forEach((el,i)=>{const k=fixedKeys[i],r=applicable(w,k,today()),v=r?r.value:w[k];$('fixedValue'+i).textContent=v==null?'Not set':i===2?v+'%':'₹'+Number(v).toLocaleString('en-IN');el.title=r?'Effective '+r.from:'No dated setting';el.disabled=false;});$('fixedStatus').textContent='Loading date based · click for history';}
  function fixedHistoryUI(){const k=fixedKeys[fixedIndex],w=parties[0].transporter_working_defaults||{},rs=history(w,k).slice().sort((a,b)=>b.from.localeCompare(a.from));$('fixedHistory').innerHTML=rs.map(r=>`<option value="${esc(r.from)}">${esc(r.from)} · ${esc(r.value==null?'Disabled':r.value)} · saved ${esc(r.saved_at||'')}</option>`).join('')||'<option value="">No dated history</option>';$('fixedHistory').disabled=$('fixedMode').value!=='correct';$('fixedDate').readOnly=$('fixedMode').value==='correct';if($('fixedMode').value==='correct')loadCorrection();}
  function loadCorrection(){const r=history(parties[0].transporter_working_defaults,fixedKeys[fixedIndex]).find(x=>x.from===$('fixedHistory').value);$('fixedDate').value=r?.from||'';$('fixedEntry').value=r?.value??'';}
  $('fixedMode').onchange=()=>{fixedHistoryUI();if($('fixedMode').value==='change')$('fixedDate').value=today();};$('fixedHistory').onchange=loadCorrection;
  fixedCards.forEach((el,i)=>el.onclick=()=>{if(!loaded||fixedBusy)return;fixedIndex=i;$('fixedTitle').textContent=['Fixed Balance','Fixed Commission','Fixed TDS'][i];$('fixedLabel').textContent=i===2?'Percentage (%)':'Amount (₹)';const input=$('fixedEntry'),w=parties[0].transporter_working_defaults||{},r=applicable(w,fixedKeys[i],today());input.value=(r?r.value:w[fixedKeys[i]])??'';if(i===2)input.max='100';else input.removeAttribute('max');$('fixedMode').value='change';$('fixedDate').value=today();fixedHistoryUI();$('fixedDialogStatus').textContent='';$('fixedDialog').showModal();input.focus();});
  $('fixedCancel').onclick=()=>{if(!fixedBusy)$('fixedDialog').close();};$('fixedDialog').addEventListener('cancel',e=>{if(fixedBusy)e.preventDefault();});
  async function applyFixed(p){let count=0,failed=0;const settings=p.transporter_working_defaults||{};for(const t of trips){if(t._historical||note(t.notes,'FREIGHT_ACCOUNT_EDIT'))continue;if(daily&&(String(t.party_id)!==String(p.id)||!dailyScope(t)))continue;const d=date(t.loading_date),f=tripFreight(t),w=t.transporter_working||{},patch={},meta={...w._fixed_auto};if(!/^\d{4}-\d{2}-\d{2}$/.test(d)||f==null||f<0||received(t,'PARTY_ADVANCE')||received(t,'PARTY_BALANCE'))continue;for(const k of fixedKeys){const r=applicable(settings,k,d),field=fieldFor[k],m=meta[field];if(!r)continue;const owned=m&&w[field]===m.value&&(k!=='balance'||w.balance===m.balance);const empty=w[field]==null||w[field]==='';if(!owned&&(!empty||(k==='balance'&&w.balance!=null)||(k==='tds'&&w.balance_tds!=null)||w._fixed_manual?.[field]))continue;const v=r.value==null?null:k==='balance'?(r.value<=f?Math.round((f-r.value)*100)/100:null):k==='tds'?Math.round(f*r.value)/100:r.value;if(k==='balance'&&r.value!=null&&r.value>f)continue;if(v===null&&!owned)continue;if(v===w[field]&&m?.from===r.from)continue;patch[field]=v;if(v===null)delete meta[field];else meta[field]={from:r.from,value:v,...(k==='balance'?{balance:Math.round((f-v)*100)/100}:{})};}if(!Object.keys(patch).length)continue;patch._fixed_auto=meta;const id=String(t.id);drafts.set(id,patch);await persist(id);if(drafts.has(id))failed++;else count++;}return {count,failed};}
  $('fixedSave').onclick=async()=>{if(!loaded||fixedBusy)return;if(drafts.size||busy.size||invalid.size||savingAllocation){$('fixedDialogStatus').textContent='Finish pending saves first.';return;}const p=parties[0],old=p.transporter_working_defaults,k=fixedKeys[fixedIndex],input=$('fixedEntry'),from=$('fixedDate').value,correct=$('fixedMode').value==='correct';if(!input.checkValidity()||!from){$('fixedDialogStatus').textContent='Enter a valid amount and date.';return;}const value=input.value===''?null:Number(input.value),rs=history(old,k),prior=rs.find(r=>r.from===from);if(correct?!prior:!!prior||from<today()||rs.some(r=>r.from>from)){$('fixedDialogStatus').textContent=correct?'Select an existing dated setting.':'Use a new date, today or later, after the latest setting. For an existing date use Correct.';return;}if(correct&&!confirm('Correct this dated setting? Only identifiable automatic values without linked payments will change.'))return;const record={from,value,saved_at:new Date().toISOString(),...(prior?{previous:[...(prior.previous||[]),{value:prior.value,saved_at:prior.saved_at}]}:{})};const next={...(old||{}),history:{...old?.history,[k]:[...rs.filter(r=>r.from!==from),record]}};next[k]=applicable(next,k,today())?.value??null;fixedBusy=true;$('fixedSave').disabled=true;fixedCards.forEach(el=>el.disabled=true);try{let query=db().from('parties').update({transporter_working_defaults:next}).eq('id',p.id);query=old==null?query.is('transporter_working_defaults',null):query.eq('transporter_working_defaults',JSON.stringify(old));const {data,error}=await query.select('id,transporter_working_defaults').single();if(error||!data)throw error||Error('Settings save not confirmed');p.transporter_working_defaults=data.transporter_working_defaults;const {count,failed}=await applyFixed(p);render();showFixed(p);$('fixedDialog').close();$('fixedStatus').textContent=`Settings saved · ${count} trips updated · ${failed} failed`; }catch(e){$('fixedDialogStatus').textContent='Not saved: '+e.message;}finally{fixedBusy=false;$('fixedSave').disabled=false;fixedCards.forEach(el=>el.disabled=false);}};
 async function refresh(){
  if(fixedBusy||savingAllocation||drafts.size||busy.size||invalid.size){alert('Unsaved changes remain. Resolve or retry before refreshing.');return;}
  fixedCards.forEach(el=>el.disabled=true);loaded=false; ledgerParty=''; $('partyOpeningSummary').textContent='Opening — loading'; $('ledgerParty').textContent='Loading transporter…'; $('ledgerStatus').textContent='Loading receipts…'; $('ledgerRows').innerHTML=''; $('rows').innerHTML=''; for(const id of ['ledgerAdvance','ledgerBalance','ledgerTotal','ledgerUnlinked','freightTotal','pendingAdvanceTotal','pendingBalanceTotal'])$(id).textContent='—';
  const client=db();if(!client?.from){$('notice').style.display='block';$('ledgerParty').textContent='Transporter unavailable';$('ledgerStatus').textContent='Data unavailable';$('notice').textContent='Supabase client unavailable. Open from the Ekta Transport dashboard and keep the dashboard tab open.';return;}
  $('notice').style.display='none';$('notice').textContent='';
  try{
   const requested=selectedPartyId();
   if(!requested&&!daily)throw Error('Open a transporter from Party Ledger. Party ID is required.');
   const scoped=q=>daily?q:q.eq('party_id',requested);
   const load=async(label,make)=>{try{return await readAll(make);}catch(e){throw Error(label+': '+(e.message||String(e)));}};
   const a=await load('Parties',()=>{const q=client.from('parties').select('id,party_code,name,city,party_type,payment_process,transporter_working_defaults,opening_debit,opening_credit,opening_balance_date,transporter_opening_advance,transporter_opening_balance,transporter_opening_credit,transporter_opening_date');return daily?q:q.eq('id',requested);});
   const b=await load('Trips',()=>scoped(client.from('trips').select('id,party_id,truck_id,trip_number,trip_status,loading_date,program_date,lr_date,lr_number,start_date,reporting_date,unloading_date,from_location,to_location,loading_point,destination,freight_amount,revenue,notes,transporter_working')));
   const c=await load('Trucks',()=>client.from('trucks').select('id,truck_number'));
   const d=await load('Payments',()=>scoped(client.from('account_transactions').select('id,transaction_date,reference_number,credit,debit,category,posting_status,party_id,trip_id,bank_name,bank_account_name,user_remark,transporter_allocations,opening_balance_allocation').eq('posting_status','CONFIRMED').in('category',['PARTY_ADVANCE','PARTY_BALANCE','PARTY_ADVANCE_RETURN'])));
   parties=a.filter(p=>(['transporter','transporters'].includes(String(p.party_type||'').toLowerCase().replace(/[^a-z]/g,''))||(String(p.party_type||'').trim().toLowerCase()==='billing client'&&p.payment_process==='DIRECT'))&&(daily?['transporter','transporters'].includes(String(p.party_type||'').toLowerCase().replace(/[^a-z]/g,'')):String(p.id)===requested));
   const ids=new Set(parties.map(p=>String(p.id)));
   trips=b.filter(t=>t.party_id!=null&&ids.has(String(t.party_id))&&String(t.trip_status||'').trim().toLowerCase()!=='cancelled');
   const historicalParty=parties.find(p=>String(p.id)===requested&&['transporter','transporters'].includes(String(p.party_type||'').toLowerCase().replace(/[^a-z]/g,'')));
   const historical=(!daily&&historicalParty)?await load('Historical trips',()=>client.from('transporter_historical_trips').select('id,party_id,source_key,entry_number,entry_date,loading_date,vehicle_number,from_location,to_location,freight_amount,lr_number,reporting_date,unloading_date,transporter_working').eq('party_id',requested)):[];
   const liveIds=new Set(b.map(t=>String(t.id)));
   if(historical.some(t=>liveIds.has(String(t.id))))throw Error('Historical trip ID conflicts with live trip');
   trips.push(...historical.map(t=>({...t,_historical:true,truck_id:'history:'+t.id,trip_number:'HIST · '+(t.entry_number||t.source_key),program_date:t.entry_date||t.loading_date,loading_point:t.from_location,destination:t.to_location})));
   trucks=[...c,...historical.map(t=>({id:'history:'+t.id,truck_number:t.vehicle_number}))];
   returns=d.filter(r=>r.category==='PARTY_ADVANCE_RETURN'&&ids.has(String(r.party_id)));
    receipts=[...new Map(d.filter(r=>r.category!=='PARTY_ADVANCE_RETURN'&&ids.has(String(r.party_id))).map(r=>[String(r.id),r])).values()];
   if(!daily&&!ids.has(requested))throw Error('Transporter not found. Open the correct party from Party Ledger.');
   ledgerParty=requested;
   if(daily){$('ledgerParty').textContent='All Transporters';fixedBusy=true;try{let failed=0;for(const p of parties){const result=await applyFixed(p);failed+=result.failed;}loaded=true;render();if(failed){$('notice').style.display='block';$('notice').textContent=failed+' automatic saves failed; retry rows.';}}finally{fixedBusy=false;}return;}
   const p=parties[0], code=String(p.party_code??''), name=String(p.name??'').trim();
   $('ledgerParty').textContent=[code&&name.startsWith(code+' ')?name.slice(code.length+1):name,code].filter(Boolean).join(' · ');
   fixedBusy=true;try{const result=await applyFixed(p);loaded=true;showFixed(p);render();if(result.failed)$('fixedStatus').textContent=result.failed+' automatic saves failed; retry rows.';}finally{fixedBusy=false;}
   const requestedReceipt=new URLSearchParams(location.search).get('receipt_id');if(requestedReceipt&&!window.ektaReceiptOpened){window.ektaReceiptOpened=true;const receipt=receipts.find(r=>String(r.id)===requestedReceipt);if(receipt){window.openReceiptPanel(receipt.category);const button=[...$('ledgerRows').querySelectorAll('[data-receipt]')].find(b=>b.dataset.receipt===requestedReceipt);button?.click();}else alert('Receipt not found. Refresh payment history.');}
  }catch(e){$('ledgerParty').textContent='Transporter unavailable';$('ledgerStatus').textContent='Data unavailable — refresh required';$('notice').style.display='block';$('notice').textContent='Unable to load live data: '+e.message;console.error('[EKTA Transporter Working Sheet]',e);}
 }
 if(daily){$('dailyControls').hidden=false;$('dailyFrom').value=today();$('dailyTo').value='';$('fixedSettings').hidden=true;$('fixedSettings').style.display='none';$('tabAdvance').style.display=$('tabBalance').style.display=$('partyOpeningSummary').style.display='none';$('dailyApply').onclick=()=>{const from=$('dailyFrom').value,to=$('dailyTo').value||from;if(!from||from>to)return alert('Select valid dates');$('dailyTo').value=to;refresh();};$('rows').addEventListener('click',async e=>{const b=e.target.closest('.daily-complete');if(!b)return;const id=b.closest('tr').dataset.trip,t=trips.find(x=>String(x.id)===id);if(!t||busy.has(id)||invalid.has(id))return alert('Wait for saving or correct invalid amounts.');const w={...t.transporter_working,...drafts.get(id)};if(calculations(t,w).payable==null)return alert('Enter Advance Payable first.');clearTimeout(timers.get(id));drafts.set(id,{...drafts.get(id),_daily_advance_done:true});await persist(id);if(!drafts.has(id)){unlocked.delete(rowKey(id));render();}});}
 window.EktaTransporterSheet={refresh,historyTab(v){if(!['PARTY_ADVANCE','PARTY_BALANCE'].includes(v))return;historyCategory=v;renderLedger();},receiptTab(v){if(!['PARTY_ADVANCE','PARTY_BALANCE'].includes(v))return;receiptCategory=v;workFilter='all';render();},filter(v){if(!['all','received','pending'].includes(v))return;workFilter=v;render();},search(v){q=v;render();},open(){const tab=window.open(new URL('transporter-working-sheet.html',location.href).href,'_blank');if(!tab)alert('Please allow pop-ups to open the Transporter Working Sheet.');},close(){window.close();}};
})();

// Prevent accidental changes to numeric fields while retaining typing and Tab/Enter.
document.addEventListener('keydown',e=>{if(e.target instanceof HTMLInputElement&&e.target.type==='number'&&(e.key==='ArrowUp'||e.key==='ArrowDown'))e.preventDefault();},true);
document.addEventListener('wheel',e=>{if(e.target instanceof HTMLInputElement&&e.target.type==='number'&&document.activeElement===e.target)e.preventDefault();},{capture:true,passive:false});

;(()=>{

// Keyboard scrolling for the active sheet; never intercept editing or modal controls.
function installSheetArrows(container, scope, modal) {
 if (!container || !scope) return;
 container.tabIndex=0;
 container.setAttribute('aria-label','Working sheet: use arrow keys to scroll');
 container.addEventListener('pointerdown',e=>{
  if(!e.target.closest('input,textarea,select,button,a,[contenteditable]')) container.focus({preventScroll:true});
 });
 scope.addEventListener('keydown',e=>{
  if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return;
  if(e.target.closest?.('input,textarea,select,button,a,[contenteditable],[role="textbox"],[role="combobox"]'))return;
  if(!modal && document.querySelector('dialog[open]'))return;
  if(!container.isConnected||!container.getClientRects().length)return;
  const x=e.key==='ArrowLeft'?-100:e.key==='ArrowRight'?100:0;
  const y=e.key==='ArrowUp'?-48:e.key==='ArrowDown'?48:0;
  if(x && container.scrollWidth<=container.clientWidth)return;
  if(y && container.scrollHeight<=container.clientHeight)return;
  e.preventDefault();container.scrollBy({left:x,top:y,behavior:'instant'});
 });
}

installSheetArrows(document.getElementById('rows')?.closest('.tablewrap'),document,false);
})();
