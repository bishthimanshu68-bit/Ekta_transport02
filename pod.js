/* =============================================================
 EKTA TRANSPORT — POD MODULE 01
 Existing trips remain source-of-truth. Same Trip IDs continue into POD.
 POD worksheet grouping/filter = loading_date.
============================================================= */
(function(){
"use strict";

const S=window.supabaseClient || (window.parent!==window ? window.parent.supabaseClient : null) || (()=>{try{return window.opener?.supabaseClient||null}catch(e){return null}})();
const T={trips:"trips",trucks:"trucks",parties:"parties"};
const $=id=>document.getElementById(id);
let trips=[],trucks=[],parties=[],unloadingRows=[],unloadingError=null;
let marketVehicleIndex=new Map();
// Market trips remain in their own table; never create a duplicate fleet trip.
function tableFor(t){return t?._market?"market_trips":T.trips}
function tripTruck(t){return t?._market?{truck_number:t._marketTruck}:truck(t.truck_id)}
// Market customer type comes from the customer master, never the vehicle owner.
function partyNorm(v){return clean(v).normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()}
function partyMode(v){const n=partyNorm(v);return /BILLING/.test(n)?'BILLING':/TRANSPORTER/.test(n)?'TRANSPORTER':''}
function tripParty(t){
 if(!t._market)return party(t.party_id);
 const name=clean(t.party_name),key=partyNorm(name),direct=party(t.party_id);
 if(direct)return direct;
 // Match the complete master code at a token boundary; longest code wins for UNIT branches.
 const coded=parties.map(p=>({p,code:partyNorm(p.party_code)})).filter(x=>x.code&&(key===x.code||key.startsWith(x.code+' ')));
 const longest=Math.max(0,...coded.map(x=>x.code.length));
 const exact=parties.filter(p=>key&&(partyNorm(p.name)===key||partyNorm(`${p.party_code} ${p.name}`)===key||partyNorm(`${p.party_code} ${p.name} ${p.city||''}`)===key));
 const matches=longest?coded.filter(x=>x.code.length===longest).map(x=>x.p):exact;
 // Do not silently choose another branch when an explicit UNIT code is unmatched.
 const unknownUnit=/^\d+ UNIT(?: |$)/.test(key)&&!coded.some(x=>x.code.includes(' UNIT '));
 return !unknownUnit&&matches.length===1?{...matches[0],name}:{name:name||'—',party_type:'',zone:'—'};
}
const marketUploadModes=new Map();
function marketMode(t){return partyMode(tripParty(t)?.party_type)||marketUploadModes.get(String(t.id))||partyMode(getNote(t.notes,'POD_UPLOAD_PARTY_MODE'))||''}
function transporterParty(t){return t._market?marketMode(t)==='TRANSPORTER':clean(tripParty(t)?.party_type).toLowerCase()==='transporter';}
function marketTruckCell(t){return `<div class="pod-market-box"><span class="truck" onclick="window.EktaPOD.openTrip('${esc(t.id)}')">${esc(t._marketTruck||"—")}</span><span class="pod-market-tag">MARKET</span><span class="pod-market-owner" title="${esc(t._marketOwner||"")}">${esc(t._marketOwner||"Owner not recorded")}</span></div>`}


function clean(v){return String(v??"").trim()}
function esc(v){return String(v??"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#039;"}[m]))}
function dateOnly(v){return v?String(v).slice(0,10):""}
function today(){const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`}
function fmt(v){if(!v)return "—";const d=new Date(dateOnly(v)+"T00:00:00");return isNaN(d)?"—":d.toLocaleDateString("en-IN",{day:"2-digit",month:"short",year:"numeric"})}
function fmtDT(v){if(!v)return "—";const d=new Date(v);return isNaN(d)?"—":d.toLocaleString("en-IN",{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"})}
// Cache by exact notes text: edits automatically use a new cache key.
const noteCache=new Map();
function getNote(notes,key){
 const text=clean(notes);let parsed=noteCache.get(text);
 if(!parsed){parsed=new Map();for(const m of text.matchAll(/\[TRACKING:([^=\]]+)=([^\]]+)\]/gi)){const k=m[1].toUpperCase();if(!parsed.has(k))parsed.set(k,m[2]);}if(noteCache.size>=4000)noteCache.delete(noteCache.keys().next().value);noteCache.set(text,parsed);}
 return parsed.get(String(key).toUpperCase())||"";
}
function putNote(notes,key,val){
 const tag=`[TRACKING:${key}=${val}]`;
 const re=new RegExp(`\\[TRACKING:${key}=[^\\]]*\\]`,`i`);
 return re.test(clean(notes))?clean(notes).replace(re,tag):(clean(notes)?clean(notes)+"\n":"")+tag;
}
function podDocPath(t){return getNote(t.notes,"POD_DOC_PATH")||""}
function podPaths(t){return Array.from({length:100},(_,i)=>getNote(t.notes,i?`POD_DOC_PATH_${i+1}`:"POD_DOC_PATH")).filter(Boolean)}
function podSlot(t){return Array.from({length:100},(_,i)=>i?`POD_DOC_PATH_${i+1}`:"POD_DOC_PATH").find(k=>!getNote(t.notes,k))||null}
// Mobile scanner saves OCR per document in notes; preserve any manually set trip LR.
function mobilePODValue(t,key){
 const notes=clean(t.notes);
 for(let i=1;i<=100;i++){
  const value=getNote(notes,`${key}_DOC_${i}`);
  if(value)return value;
 }
 return getNote(notes,key);
}
function displayLRNumber(t){return clean(t.lr_number)||mobilePODValue(t,"POD_LR_NUMBER")||(transporterParty(t)&&podPaths(t).length?transportRef(t):"")}
function worksheetLRNumbers(t){
 if(transporterParty(t)&&podPaths(t).length&&displayLRNumber(t))return [displayLRNumber(t)];
 const values=[];for(let i=1;i<=100;i++){if(!getNote(t.notes,i===1?'POD_DOC_PATH':`POD_DOC_PATH_${i}`))continue;const v=clean(getNote(t.notes,`POD_LR_NUMBER_DOC_${i}`)).toUpperCase();if(v&&!values.includes(v))values.push(v);}
 return values.length?values:[displayLRNumber(t)].filter(Boolean);
}
function attachVehicleLookup(input,t){
 if(!input)return;const norm=v=>clean(v).toUpperCase().replace(/[^A-Z0-9]/g,'');
 const selected=clean(tripTruck(t)?.truck_number).toUpperCase();const numbers=[...new Set([selected,...trucks.map(x=>clean(x.truck_number).toUpperCase()),...Array.from(marketVehicleIndex.values(),x=>clean(x.truck_number).toUpperCase())].filter(Boolean))];
 const list=document.createElement('div');list.style.cssText='display:none;position:absolute;top:100%;left:0;right:0;z-index:20;background:white;border:1px solid #b9c9d9;border-radius:6px;max-height:150px;overflow:auto;box-shadow:0 4px 12px #0002';input.parentElement.style.position='relative';input.parentElement.append(list);input.autocomplete='off';
 const show=()=>{const q=norm(input.value);const matches=q.length>=4?numbers.filter(n=>norm(n).includes(q)&&norm(n)!==q):[];list.replaceChildren();for(const n of matches.slice(0,30)){const b=document.createElement('button');b.type='button';b.textContent=n+(n===selected?' — SELECTED TRIP':'');b.style.cssText='display:block;width:100%;text-align:left;padding:7px;border:0;background:white;cursor:pointer';b.onmousedown=e=>e.preventDefault();b.onclick=()=>{input.value=n;input.dispatchEvent(new Event('input',{bubbles:true}));list.style.display='none';input.focus();};list.append(b);}list.style.display=matches.length?'block':'none';};
 input.addEventListener('input',show);input.addEventListener('focus',show);input.addEventListener('blur',()=>{list.style.display='none'});input.addEventListener('keydown',e=>{if(e.key==='Escape')list.style.display='none';if(e.key==='Enter'&&list.style.display!=='none'&&list.children.length===1){e.preventDefault();list.firstElementChild.click();}});
}
function podDocumentDetail(t,index){
 const slot=index+1;
 const fields=[["LR","POD_LR_NUMBER"],["Qty","POD_QTY"],["Consignee","POD_CONSIGNEE"],["Invoice","POD_INVOICE_NO"]];
 return fields.map(([label,key])=>{
  const value=getNote(t.notes,`${key}_DOC_${slot}`);
  return value?`<span class="mini"><b>${label}:</b> ${esc(value)}</span>`:"";
 }).filter(Boolean).join(" · ");
}


function available(){return S&&typeof S.from==="function"}
let truckIndex=new Map(),partyIndex=new Map();
function truck(id){return truckIndex.get(String(id))||null}
function party(id){return partyIndex.get(String(id))||null}
function podStatus(t){return clean(getNote(t.notes,"POD_STATUS")||"PENDING").toUpperCase()}
function physicalStatus(t){return getNote(t.notes,"POD_PHYSICAL_STATUS")||podStatus(t)}
let quickFilter="ALL",quickLastQuery="";
function openQuickReceiving(){ $("podQuickModal").classList.add("show");quickSearch();$("podQuickTruck").focus(); }
function quickSelect(status){quickFilter=status;quickSearch();}
function quickRemark(t){try{return decodeURIComponent(getNote(t.notes,"POD_MISSING_REMARK"));}catch(e){return getNote(t.notes,"POD_MISSING_REMARK");}}
let missingTripId=null;
function openMissingRemark(id){const t=trips.find(x=>String(x.id)===String(id));if(!t||quickBusy)return;missingTripId=id;$("podMissingInfo").textContent=(tripTruck(t)?.truck_number||"")+" · "+(t.trip_number||"");$("podMissingRemark").value=quickRemark(t);$("podMissingModal").classList.add("show");$("podMissingRemark").focus();}
async function submitMissingRemark(e){e.preventDefault();const remark=$("podMissingRemark").value.trim();if(!remark)return;await quickSave(missingTripId,"MISSING",$("podMissingSave"),remark);}
function quickSearch(){
 const q=clean($("podQuickTruck").value).toUpperCase().replace(/[^A-Z0-9]/g,"");
 const host=$("podQuickResults"); if(q!==quickLastQuery){quickFilter="ALL";quickLastQuery=q;} if(!q){host.innerHTML="";return;}
 if(q.length<4){host.textContent="Enter at least 4 vehicle characters.";return;}
 const list=podRecords().filter(t=>clean(tripTruck(t)?.truck_number).toUpperCase().replace(/[^A-Z0-9]/g,"").includes(q)).sort((a,b)=>dateOnly(b.loading_date).localeCompare(dateOnly(a.loading_date)));
 const bucket=t=>{const st=physicalStatus(t);return st==="VERIFIED"?"RECEIVED":["RECEIVED","MISSING","DIRECT"].includes(st)?st:"PENDING";};
 const groups=[["ALL","TOTAL POD"],["RECEIVED","RECEIVED"],["MISSING","MISSING"],["DIRECT","DIRECT"],["PENDING","PENDING"]];
 const summary=`<div class="pod-quick-counts">${groups.map(([st,label])=>`<button type="button" class="pod-quick-count q-${st}" aria-pressed="${quickFilter===st}" onclick="EktaPOD.quickSelect('${st}')"><small>${label}</small><strong>${st==="ALL"?list.length:list.filter(t=>bucket(t)===st).length}</strong></button>`).join("")}</div><div class="mini">${esc([...new Set(list.map(t=>tripTruck(t)?.truck_number||"Unknown"))].join(" · "))} · Trip-wise POD count</div>`;
 const visible=list.filter(t=>quickFilter==="ALL"||bucket(t)===quickFilter);
 host.innerHTML=summary+`<div class="pod-quick-list">`+(visible.map(t=>`<div class="pod-quick-row state-${esc(bucket(t))}"><div class="pod-quick-info"><b>${esc(tripTruck(t)?.truck_number)} · ${esc(t.trip_number)}</b><div class="pod-quick-route">${esc(t.loading_point||t.from_location)} → ${esc(t.destination||t.to_location)}</div><div>${esc(tripParty(t)?.name)}</div><small>Loading: ${fmt(t.loading_date)} · Unloading: ${fmt(t.unloading_date||t.end_date)} · ${esc(physicalStatus(t))}${getNote(t.notes,"POD_PHYSICAL_STATUS_AT")?" · "+esc(fmtDT(getNote(t.notes,"POD_PHYSICAL_STATUS_AT"))):""}</small>${bucket(t)==="MISSING"&&quickRemark(t)?`<div class="pod-missing-note">Remark: ${esc(quickRemark(t))}</div>`:""}</div><div class="pod-quick-actions">${["MISSING","RECEIVED","DIRECT"].map(st=>`<button type="button" class="btn q-${st}" ${physicalStatus(t)===st&&st!=="MISSING"?"disabled":""} onclick="EktaPOD.quickSave('${esc(t.id)}','${st}',this)">${st}</button>`).join("")}</div></div>`).join("")||"No matching POD trips.")+"</div>";
}
let quickBusy=false;
async function quickSave(id,status,button,remark){
 if(quickBusy||!["MISSING","RECEIVED","DIRECT"].includes(status))return;
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 if(status==="MISSING"&&remark===undefined){openMissingRemark(id);return;}
 if(status==="MISSING"&&!clean(remark))return;
 quickBusy=true;button.disabled=true;
 try{
 const latest=await S.from(tableFor(t)).select("notes").eq("id",id).single();if(latest.error)throw latest.error;
 const old=latest.data.notes;let notes=old||"";
 if(status!=="MISSING"&&getNote(notes,"POD_PHYSICAL_STATUS")===status)throw new Error("Already marked "+status);
 notes=putNote(putNote(notes,"POD_PHYSICAL_STATUS",status),"POD_PHYSICAL_STATUS_AT",new Date().toISOString());
 if(status==="MISSING")notes=putNote(notes,"POD_MISSING_REMARK",encodeURIComponent(remark));
 if(status==="RECEIVED"){
 if(getNote(notes,"POD_STATUS")!=="VERIFIED")notes=putNote(notes,"POD_STATUS","RECEIVED");
 notes=putNote(putNote(notes,"POD_RECEIVED_DATE",today()),"POD_RECEIVED_AT",new Date().toISOString());
 }
 let q=S.from(tableFor(t)).update({notes}).eq("id",id);q=old==null?q.is("notes",null):q.eq("notes",old);
 const r=await q.select("id");if(r.error)throw r.error;if(!r.data?.length)throw new Error("Save not confirmed; refresh and retry.");
 t.notes=notes;render();quickSearch();if(status==="MISSING")closeModal("podMissingModal");
 }catch(e){alert("POD status not saved: "+e.message);}finally{quickBusy=false;button.disabled=false;}
}
function podSent(t){return clean(getNote(t.notes,"POD_SENT")).toUpperCase()==="YES"}
function podSentAt(t){return getNote(t.notes,"POD_SENT_AT")||""}
function num(v){const n=Number(String(v??"").replace(/,/g,""));return Number.isFinite(n)?n:0}
async function loadUnloading(){
 unloadingRows=[];unloadingError=null;paymentIndex.clear();
 try{for(let offset=0;;offset+=500){const {data,error}=await S.from('account_transactions').select('id,trip_id,truck_id,party_id,market_vehicle_id,market_trip_id,transaction_date,debit,credit,reference_number,bank_account_name').eq('category','UNLOADING').eq('posting_status','CONFIRMED').order('id').range(offset,offset+499);if(error)throw error;unloadingRows.push(...(data||[]));if((data||[]).length<500)break;}}catch(e){unloadingRows=[];unloadingError=e.message||String(e);}
 for(const r of unloadingRows){const k=r.market_vehicle_id?marketPaymentKey(r.market_trip_id,r.market_vehicle_id):paymentKey(r.trip_id,r.truck_id,r.party_id);if(!paymentIndex.has(k))paymentIndex.set(k,[]);paymentIndex.get(k).push(r);}
}
const paymentIndex=new Map();
const paymentKey=(trip,truck,party)=>JSON.stringify([String(trip),String(truck),String(party)]);
const marketPaymentKey=(trip,vehicle)=>JSON.stringify(["MARKET",String(trip),String(vehicle)]);
function tripPayments(t){return t._market?(paymentIndex.get(marketPaymentKey(t.id,t.vehicle_id))||[]):paymentIndex.get(paymentKey(t.id,t.truck_id,t.party_id))||[];}
function actualUnloading(t){return tripPayments(t).reduce((sum,r)=>sum+Math.round((num(r.debit)-num(r.credit))*100),0)/100;}
function unloadingCharge(t){const override=getNote(t.notes,'POD_UNLOADING_CHARGE');return override!==''?num(override):t.unloading_charge!=null?num(t.unloading_charge):actualUnloading(t);}
function unloadingPanel(t){const rows=tripPayments(t);return `<div class="full pod-unload-panel"><b>Accounts · Unloading payments (read only)</b><p>${unloadingError?'Accounts unavailable: '+esc(unloadingError):'Actual paid: ₹'+actualUnloading(t).toFixed(2)+' · '+rows.length+' payment(s)'} · ${getNote(t.notes,'POD_UNLOADING_CHARGE')!==''?'Manual billing override':'Automatic billing default'}</p>${rows.map(r=>`<div>${esc(fmt(r.transaction_date))} · ${esc(r.bank_account_name||'Bank')} · ${esc(r.reference_number||'—')} · ₹${(num(r.debit)-num(r.credit)).toFixed(2)}</div>`).join('')}<small>Editing the charge below never changes the bank statement.</small></div>`;}
let financeFilter="";
function selectStatus(status){financeFilter="";$("podStatus").value=status;render();}
function selectFinance(kind){financeFilter=financeFilter===kind?"":kind;render();}
function showPendingMapping(){const rows=unloadingRows.filter(r=>!r.market_trip_id&&!r.trip_id);const host=$("podMappingRows");host.replaceChildren();for(const r of rows){const line=document.createElement('div');line.style.cssText='padding:9px;border-bottom:1px solid #dce5ef';line.append(document.createTextNode(fmt(r.transaction_date)+' · '));const b=document.createElement('button');b.type='button';b.className='btn';b.textContent=r.market_vehicle_id?((marketVehicleIndex.get(String(r.market_vehicle_id))?.truck_number||'Market vehicle')+' (MKT)'):truck(r.truck_id)?.truck_number||'Unknown truck';b.disabled=!(r.truck_id||r.market_vehicle_id);b.onclick=()=>r.market_vehicle_id?showMarketUnloadingTrips(r):showUnloadingTrips(r);line.append(b,document.createTextNode(' · ₹'+num(r.debit).toLocaleString('en-IN')+' · '+clean(r.reference_number||'—')));host.append(line);}if(!rows.length)host.textContent='No pending payments';$("podMappingModal").classList.add('show');}
let mappingBusy=false;
async function linkUnloading(r,t){
 if(mappingBusy||!t.party_id||!t.loading_date)return;
 if(!confirm(`Link ₹${(num(r.debit)-num(r.credit)).toLocaleString("en-IN")} to ${t.trip_number} · ${party(t.party_id)?.name||t.party_id}?`))return;
 mappingBusy=true;
 try{
 const fresh=await S.from(T.trips).select("id,truck_id,party_id,loading_date").eq("id",t.id).single();if(fresh.error)throw fresh.error;
 if(String(fresh.data.truck_id)!==String(r.truck_id)||String(fresh.data.party_id)!==String(t.party_id)||!fresh.data.loading_date)throw Error("Trip changed. Refresh and retry.");
 let q=S.from("account_transactions").update({trip_id:t.id,party_id:t.party_id}).eq("id",r.id).eq("truck_id",r.truck_id).eq("category","UNLOADING").eq("posting_status","CONFIRMED").is("trip_id",null).eq("debit",r.debit).eq("transaction_date",r.transaction_date);
 q=r.credit==null?q.is("credit",null):q.eq("credit",r.credit);q=r.party_id==null?q.is("party_id",null):q.eq("party_id",r.party_id);
 const saved=await q.select("id,trip_id,party_id");if(saved.error)throw saved.error;if(saved.data?.length!==1)throw Error("Mapping not confirmed. Refresh before retrying.");
 r.trip_id=t.id;r.party_id=t.party_id;await loadUnloading();render();closeModal("podMappingTripModal");showPendingMapping();alert("Unloading payment linked successfully.");
 }catch(e){alert("Mapping: "+e.message);}finally{mappingBusy=false;}
}
async function showUnloadingTrips(r){const host=$('podMappingTripRows');$('podMappingTripTitle').textContent=(truck(r.truck_id)?.truck_number||'Unknown truck')+' · Payment '+fmt(r.transaction_date)+' · ₹'+num(r.debit).toLocaleString('en-IN');host.textContent='Loading trips…';$('podMappingTripModal').classList.add('show');const token=String(r.id);host.dataset.request=token;try{const result=await S.from(T.trips).select('*').eq('truck_id',r.truck_id).not('loading_date','is',null).order('loading_date',{ascending:false}).limit(6);if(result.error)throw result.error;const old=await S.from(T.trips).select('*').eq('truck_id',r.truck_id).lte('loading_date',dateOnly(r.transaction_date)).order('loading_date',{ascending:false}).limit(6);if(old.error)throw old.error;if(host.dataset.request!==token)return;const latest=result.data||[],seen=new Set(latest.map(t=>String(t.id)));const nearby=(old.data||[]).filter(t=>!seen.has(String(t.id)));const row=t=>{const d=dateOnly(r.transaction_date),a=dateOnly(t.loading_date),z=dateOnly(t.unloading_date||t.end_date);const match=a&&z&&a<=d&&d<=z;return `<div style="padding:10px;border-bottom:1px solid #dce5ef;${match?'background:#e7f6ed':''}"><b>${esc(t.trip_number||'—')} · ${esc(party(t.party_id)?.name||'—')}</b>${match?' · Payment within trip dates':''}<div>${esc(t.loading_point||t.from_location||'—')} → ${esc(t.destination||t.to_location||'—')}</div><div>Loading: ${fmt(t.loading_date)} · Reporting: ${fmt(t.reporting_date)} · Unloading: ${fmt(t.unloading_date||t.end_date)}</div><div>Linked unloading: ₹${actualUnloading(t).toLocaleString('en-IN')} · Billing charge: ₹${unloadingCharge(t).toLocaleString('en-IN')}</div><button type="button" class="btn green" data-link-trip="${esc(t.id)}" ${!t.party_id||!t.loading_date?"disabled":""}>Select &amp; Link</button></div>`};host.innerHTML='<b>Latest 6 trips</b>'+ (latest.map(row).join('')||'<p>No loaded trips found.</p>')+(nearby.length?'<h4>Older trips near payment date</h4>'+nearby.map(row).join(''):'');for(const b of host.querySelectorAll('[data-link-trip]')){const t=[...latest,...nearby].find(x=>String(x.id)===b.dataset.linkTrip);if(t)b.onclick=()=>linkUnloading(r,t);}}catch(e){if(host.dataset.request===token)host.textContent='Could not load trips: '+e.message;}}

async function showMarketUnloadingTrips(r){
 const host=$('podMappingTripRows');$('podMappingTripTitle').textContent='Market unloading · '+fmt(r.transaction_date);host.textContent='Loading trips…';$('podMappingTripModal').classList.add('show');const token='market:'+r.id;host.dataset.request=token;
 try{const result=await S.from('market_trips').select('*').eq('vehicle_id',r.market_vehicle_id).not('loading_date','is',null).order('loading_date',{ascending:false}).limit(50);if(result.error)throw result.error;if(host.dataset.request!==token)return;host.replaceChildren();for(const t of result.data||[]){if(['CANCELLED','CANCELED'].includes(clean(t.trip_status).toUpperCase()))continue;const line=document.createElement('div');line.style.padding='10px';line.textContent=`${t.trip_number} · ${t.party_name} · ${t.from_location} → ${t.to_location} · Reporting ${fmt(t.reporting_date)} · Unloading ${fmt(t.unloading_date)} `;const b=document.createElement('button');b.className='btn green';b.textContent='Select & Link';b.onclick=async()=>{if(mappingBusy||!confirm('Link this payment to '+t.trip_number+'?'))return;mappingBusy=true;b.disabled=true;try{const fresh=await S.from('market_trips').select('id,vehicle_id,trip_status,loading_date').eq('id',t.id).single();if(fresh.error)throw fresh.error;if(String(fresh.data.vehicle_id)!==String(r.market_vehicle_id)||!fresh.data.loading_date||['CANCELLED','CANCELED'].includes(clean(fresh.data.trip_status).toUpperCase()))throw Error('Trip changed');let q=S.from('account_transactions').update({market_trip_id:t.id}).eq('id',r.id).eq('market_vehicle_id',r.market_vehicle_id).is('market_trip_id',null).is('truck_id',null).is('trip_id',null).eq('category','UNLOADING').eq('posting_status','CONFIRMED').eq('debit',r.debit).eq('transaction_date',r.transaction_date);q=r.credit==null?q.is('credit',null):q.eq('credit',r.credit);const saved=await q.select('id');if(saved.error)throw saved.error;if(saved.data?.length!==1)throw Error('Mapping not confirmed');await loadUnloading();render();closeModal('podMappingTripModal');showPendingMapping();}catch(e){alert(e.message)}finally{mappingBusy=false;b.disabled=false}};line.append(b);host.append(line);}if(!host.children.length)host.textContent='No eligible market trips';}catch(e){if(host.dataset.request===token)host.textContent=e.message;}
}
function renderUnloadingSummary(list){const host=$('podUnloadingSummary');if(!host)return;const own=list;const paid=own.reduce((n,t)=>n+actualUnloading(t),0);const charge=own.reduce((n,t)=>n+unloadingCharge(t),0);const pending=unloadingRows.filter(r=>!r.market_trip_id&&!r.trip_id);const rs=n=>'₹'+n.toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});host.innerHTML=unloadingError?`<b>Unloading ledger unavailable</b> · ${esc(unloadingError)}`:`<button type="button" aria-pressed="${financeFilter==='paid'}" onclick="EktaPOD.selectFinance('paid')"><small>ACTUAL PAID · FILTERED POD</small><strong>${rs(paid)}</strong></button><button type="button" aria-pressed="${financeFilter==='charge'}" onclick="EktaPOD.selectFinance('charge')"><small>BILLING CHARGE · FILTERED POD</small><strong>${rs(charge)}</strong></button><button type="button" onclick="EktaPOD.showPendingMapping()"><small>UNLINKED PAYMENTS · ALL ACCOUNTS</small><strong>${pending.length}</strong></button>`;}
function daysBetween(a,b){
 if(!a||!b)return 0;
 const x=new Date(dateOnly(a)+"T00:00:00"),y=new Date(dateOnly(b)+"T00:00:00");
 if(isNaN(x)||isNaN(y))return 0;
 return Math.max(0,Math.ceil((y-x)/86400000));
}
function loadingDetentionDays(t){return Math.max(0,daysBetween(t.program_date,t.loading_date)-1)}
function unloadingDetentionDays(t){return Math.max(0,daysBetween(t.reporting_date,t.unloading_date||t.end_date)-1)}
function loadingDetentionCharge(t){return num(t.detention_charge||getNote(t.notes,"LOADING_DETENTION_CHARGE"))}
function unloadingDetentionCharge(t){return num(getNote(t.notes,"UNLOADING_DETENTION_CHARGE"))}
function courierName(t){return clean(t.courier_name||"")}
function courierAwb(t){return clean(t.courier_awb_number||"")}
function courierDate(t){return t.courier_date||getNote(t.notes,"POD_COURIER_DATE")||""}
function courierDeliveredDate(t){return t.courier_delivered_date||getNote(t.notes,"POD_COURIER_RECEIVED_DATE")||""}
function podReceivedDate(t){
 return getNote(t.notes,"POD_RECEIVED_DATE") || dateOnly(getNote(t.notes,"POD_RECEIVED_AT")) || "";
}
function markEditDirty(){window.__podEditDirty=true}
function directFieldHtml(t,kind,value,type="text"){
 const cls=kind==="lr_number"?"pod-direct-field lrno":"pod-direct-field";
 return `<input class="${cls}" type="${type}" value="${esc(value||"")}"
   onfocus="this.dataset.old=this.value"
   onchange="window.EktaPOD.saveDirectField('${esc(t.id)}','${kind}',this.value,this)">`;
}

let ngtRate=null;
const NGT_TABLE="pod_ngt_settings";
function delhiEndpoint(v){return /(^|[^a-z])(?:new\s+delhi|delhi)(?=$|[^a-z])/i.test(clean(v))}
function ngtEligible(t){return delhiEndpoint(t.loading_point||t.from_location)||delhiEndpoint(t.destination||t.to_location)}
function ngtAmount(t){
 const noted=getNote(t.notes,"NGT");
 // A legacy trips.ngt=0 must not mask a positive value already saved in notes.
 if(noted!=="")return num(noted);
 return num(t.ngt);
}
function hasNGTDecision(t){
 // Ignore the obsolete NGT_MANUAL=YES marker; it was written by older
 // versions even when users edited unrelated fields. Explicit new overrides
 // (including a deliberate zero) are stored separately.
 return getNote(t.notes,"NGT_OVERRIDE")==="YES" || ngtAmount(t)!==0;
}
async function loadNGTRate(){
 const r=await S.from(NGT_TABLE).select("rate").eq("id",1).maybeSingle();
 if(r.error){ngtRate=null;console.warn("[POD] NGT settings unavailable",r.error.message);return}
 ngtRate=r.data?num(r.data.rate):null;
}
let ngtErrors=[];
async function applyNGTAutomatically(){
 ngtErrors=[];
 if(ngtRate===null)return;
 for(const t of podRecords()){
  if(t._market)continue; // Market NGT auto-posting requires separate approval.
   if(!ngtEligible(t)||hasNGTDecision(t))continue;
  let notes=putNote(putNote(t.notes,"NGT",ngtRate),"NGT_AUTO","YES");
  // Retire legacy false-positive marker on successfully auto-applied trips.
  notes=clean(notes).replace(/\[TRACKING:NGT_MANUAL=[^\]]*\]/gi,"").trim();
  const payload={notes};
  if(Object.prototype.hasOwnProperty.call(t,"ngt"))payload.ngt=ngtRate;
  let q=S.from(T.trips).update(payload).eq("id",t.id);
  q=t.notes==null?q.is("notes",null):q.eq("notes",t.notes);
  const r=await q.select("id");
  if(r.error){console.warn("[POD] NGT auto-apply failed for",t.trip_number,r.error.message);ngtErrors.push(`${t.trip_number||t.id}: ${r.error.message}`);continue}
  if(r.data?.length){t.notes=notes;if("ngt" in payload)t.ngt=ngtRate}
  else ngtErrors.push(`${t.trip_number||t.id}: Supabase did not update this trip (check trips UPDATE RLS).`)
 }
}
function openNGTRate(){if(ngtRate!==null)$("podNGTRate").value=ngtRate;$("podNGTMessage").textContent=ngtRate===null?"Enter a rate. Supabase settings table must be configured.":"Current saved rate: ₹"+ngtRate.toFixed(2);$("podNGTModal").classList.add("show")}
async function saveNGTRate(){
 const raw=$("podNGTRate").value,rate=Number(raw),button=$("podNGTSave");
 if(raw.trim()===""||!Number.isFinite(rate)||rate<0){alert("Enter a valid NGT rate (₹0 or higher).");return}
 button.disabled=true;
 try{
  const r=await S.from(NGT_TABLE).upsert({id:1,rate},{onConflict:"id"});if(r.error)throw r.error;
  ngtRate=rate;closeModal("podNGTModal");await applyNGTAutomatically();render();if($("podQuickTruck"))quickSearch();if(ngtErrors.length)alert("NGT Rate saved, but some trips could not be updated. Check browser console / trips RLS. First error: "+ngtErrors[0]);
 }catch(e){$("podNGTMessage").textContent="Rate was NOT saved: "+e.message;alert("NGT settings save failed: "+e.message)}
 finally{button.disabled=false}
}
let podEditingTripId=null;
let podQueue=[];
function editInput(id,type,value,extra=""){
 return `<input id="${id}" class="pod-edit-input" type="${type}" value="${esc(value??"")}" ${extra}>`;
}
function truckSelect(t){
 return `<select id="podEditTruck" class="pod-edit-select">${trucks.slice().sort((a,b)=>String(a.truck_number||"").localeCompare(String(b.truck_number||""))).map(x=>`<option value="${esc(x.id)}" ${String(x.id)===String(t.truck_id)?"selected":""}>${esc(x.truck_number||"Truck")}</option>`).join("")}</select>`;
}
function partySelect(t){
 return `<select id="podEditParty" class="pod-edit-select" onchange="window.EktaPOD.refreshEditDerived()">${parties.slice().sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""))).map(x=>`<option value="${esc(x.id)}" ${String(x.id)===String(t.party_id)?"selected":""}>${esc(x.name||"Party")}</option>`).join("")}</select>`;
}
function podActionsCell(t){
 const has=podPaths(t).length>0;
 return `<div class="pod-actions">
  <button class="pod-icon upload" title="${has?"Add another POD":"Upload POD"}" onclick="window.EktaPOD.openPODUpload('${esc(t.id)}')">⬆</button>
  <button class="pod-icon view" title="View Combined POD PDF" ${has?`onclick="window.EktaPOD.viewAllPODs('${esc(t.id)}')"`:"disabled"}>👁</button>
  <button class="pod-icon download" title="Download POD" ${has?`onclick="window.EktaPOD.downloadAllPODs('${esc(t.id)}')"`:"disabled"}>⬇</button>
 </div>`;
}


// Backfill only uploaded transporter PODs with no existing LR reference.
async function backfillTransporterLR(){
 const failures=[];
 for(const t of trips){
  if(!transporterParty(t)||!podPaths(t).length||!transportRef(t)||clean(t.lr_number)||mobilePODValue(t,"POD_LR_NUMBER"))continue;
  try{
   const latest=await S.from(tableFor(t)).select("*").eq("id",t.id).single();if(latest.error)throw latest.error;
   const fresh={...t,...latest.data};
   if(!transporterParty(fresh)||!podPaths(fresh).length||clean(fresh.lr_number)||mobilePODValue(fresh,"POD_LR_NUMBER"))continue;
   const ref=transportRef(fresh);if(!ref)continue;
   const notes=putNote(fresh.notes,"POD_LR_NUMBER",ref),payload={notes};
   const hasLR=Object.prototype.hasOwnProperty.call(latest.data,"lr_number");
   if(hasLR)payload.lr_number=ref;
   let q=S.from(tableFor(t)).update(payload).eq("id",t.id);
   q=fresh.notes==null?q.is("notes",null):q.eq("notes",fresh.notes);
   if(hasLR)q=fresh.lr_number==null?q.is("lr_number",null):q.eq("lr_number",fresh.lr_number);
   const r=await q.select("id");if(r.error)throw r.error;if(!r.data?.length)throw Error("Update not confirmed; retry on refresh");
   Object.assign(t,payload);
  }catch(e){failures.push(`${t.trip_number||t.id}: ${e.message}`);}
 }
 if(failures.length){console.warn("[POD] Transporter LR backfill",failures);alert("Transporter LR auto-save: "+failures.length+" record(s) not confirmed. First: "+failures[0]);}
}
async function readPages(table,columns,sort="id",ascending=true){
 const data=[];for(let offset=0;;offset+=500){let q=S.from(table).select(columns).order(sort,{ascending});if(sort!=="id")q=q.order("id");const r=await q.range(offset,offset+499);if(r.error)return r;data.push(...(r.data||[]));if((r.data||[]).length<500)return {data,error:null};}
}
async function loadAll(){
 if(!available()){renderError("Supabase client not available. Make sure db.js loads before POD.");return}
 try{
  const [tr,tk,pt]=await Promise.all([
    (new URLSearchParams(location.search).get("ledger_embed")==="1" ? S.from(T.trips).select("*").eq("id",new URLSearchParams(location.search).get("trip_id")) : readPages(T.trips,"*","created_at",false)),
    readPages(T.trucks,"id,truck_number,status"),
    readPages(T.parties,"id,party_code,name,party_type,city,zone,status")
  ]);
   if(tr.error)throw tr.error;if(tk.error)throw tk.error;if(pt.error)throw pt.error;
   trips=tr.data||[];trucks=tk.data||[];parties=pt.data||[];truckIndex=new Map(trucks.map(x=>[String(x.id),x]));partyIndex=new Map(parties.map(x=>[String(x.id),x]));
   if(new URLSearchParams(location.search).get("ledger_embed")==="1")return;
   // Market read failures must not hide or interrupt original POD records.
   try{
    const [mr,mv,mo]=await Promise.all([
     readPages("market_trips","*"),
     readPages("market_vehicles","id,truck_number,transporter_id"),
     readPages("market_transporters","id,transporter_name")
    ]);
    for(const r of [mr,mv,mo])if(r.error)throw r.error;
    const vehicles=new Map((mv.data||[]).map(x=>[String(x.id),x]));
    marketVehicleIndex=vehicles;
    const owners=new Map((mo.data||[]).map(x=>[String(x.id),x.transporter_name]));
    const market=(mr.data||[]).filter(x=>podSent(x)).map(x=>{
     const v=vehicles.get(String(x.vehicle_id));
     return {...x,_market:true,_marketTruck:v?.truck_number||"",_marketOwner:owners.get(String(x.transporter_id||v?.transporter_id))||""};
    });
    trips.push(...market);
   }catch(e){console.warn("[POD] Market records unavailable; own-fleet POD remains usable",e)}
  await Promise.all([backfillTransporterLR(),loadUnloading(),loadNGTRate()]);await applyNGTAutomatically();render();if($("podQuickTruck"))quickSearch();
   if(ngtErrors.length){console.warn("[POD] NGT auto-apply issues:",ngtErrors);const bar=$("podNGTWarning");if(bar){bar.hidden=false;bar.textContent="NGT auto-save blocked for "+ngtErrors.length+" trip(s). First: "+ngtErrors[0]}}else{const bar=$("podNGTWarning");if(bar)bar.hidden=true;}
   if(ngtErrors.length)console.warn("[POD] NGT auto-apply problems",ngtErrors);
 }catch(err){
  console.error("[EKTA POD] Load error:",err);
  renderError("POD data could not be loaded: "+(err.message||"Database error"));
 }
}

function podRecords(){return trips.filter(t=>podSent(t))}
function filtered(ignoreFinance=false){
 const q=clean($("podSearch")?.value).toLowerCase(),from=$("podFromDate")?.value||"",to=$("podToDate")?.value||"",sf=$("podStatus")?.value||"";
 const partyQuery=clean($("podSearchParty")?.value).toLowerCase(),fromQuery=clean($("podSearchFrom")?.value).toLowerCase(),toQuery=clean($("podSearchTo")?.value).toLowerCase();
 const vehicleType=$("podVehicleType")?.value||"";
 return podRecords().filter(t=>{
  const tr=tripTruck(t),p=tripParty(t),ld=dateOnly(t.loading_date);
  const matches=(query,values)=>!query||values.join(" ").toLowerCase().includes(query);
  if(!matches(q,[t.trip_number,tr?.truck_number]))return false;
  if(!matches(partyQuery,[p?.name,p?.party_code,t._marketOwner]))return false;
  if(!matches(fromQuery,[t.loading_point,t.from_location]))return false;
  if(!matches(toQuery,[t.destination,t.to_location]))return false;
  if(from&&ld<from)return false;
  if(to&&ld>to)return false;
  if(vehicleType==="MARKET"&&!t._market)return false;
  if(vehicleType==="OWN"&&t._market)return false;
  if(sf&&physicalStatus(t)!==sf)return false;
  if(!ignoreFinance&&financeFilter==="paid"&&(!tripPayments(t).length))return false;
  if(!ignoreFinance&&financeFilter==="charge"&&(unloadingCharge(t)===0))return false;
  return true;
 }).sort((a,b)=>{
  const ad=dateOnly(a.loading_date),bd=dateOnly(b.loading_date);
  if(ad!==bd)return String(bd).localeCompare(String(ad));
  return String(a.trip_number||"").localeCompare(String(b.trip_number||""));
 });
}

function badge(status){
 const s=clean(status).toUpperCase(),cls=s==="MISSING"?"q-MISSING":s==="DIRECT"?"q-DIRECT":s==="VERIFIED"?"b-verified":s==="RECEIVED"?"b-received":"b-pending";
 return `<span class="badge ${cls}">${esc(s||"PENDING")}</span>`;
}

function render(){
 const list=filtered(),all=podRecords(),from=$("podFromDate")?.value||"",to=$("podToDate")?.value||"";
 renderUnloadingSummary(filtered(true));
 document.querySelectorAll("[data-pod-status]").forEach(el=>el.setAttribute("aria-pressed",String(el.dataset.podStatus===($("podStatus").value||""))));
 $("podNTotal").textContent=all.length;
 $("podNPending").textContent=all.filter(t=>physicalStatus(t)==="PENDING").length;
 $("podNReceived").textContent=all.filter(t=>physicalStatus(t)==="RECEIVED").length;


 $("podNMissing").textContent=all.filter(t=>physicalStatus(t)==="MISSING").length;
 $("podNDirect").textContent=all.filter(t=>physicalStatus(t)==="DIRECT").length;
 $("podNVerified").textContent=all.filter(t=>physicalStatus(t)==="VERIFIED").length;
 $("podDateText").textContent=from||to?`Loading Date: ${from?fmt(from):"Any"} — ${to?fmt(to):"Any"}`:"All PODs";
 $("podCountText").textContent=`${list.length} record(s)`;

 if(podEditingTripId&&!list.some(t=>String(t.id)===String(podEditingTripId)))podEditingTripId=null;

 $("podRows").innerHTML=list.length?list.map(t=>{
  const tr=tripTruck(t),p=tripParty(t);
   const ld=loadingDetentionDays(t),ud=unloadingDetentionDays(t);
  const lc=loadingDetentionCharge(t),uc=unloadingDetentionCharge(t);
  const editing=!t._market&&String(podEditingTripId)===String(t.id);

  if(editing){
   return `<tr class="pod-inline-edit-row" data-pod-edit-row="${esc(t.id)}"
      oninput="window.EktaPOD.markEditDirty()"
      onchange="window.EktaPOD.markEditDirty()">
    <td>${editInput("podEditTripNo","text",t.trip_number||"")}</td>
    <td>${truckSelect(t)}</td>
    <td>${esc(fmt(t.program_date))}</td>
    <td>${editInput("podEditLoadingDate","date",dateOnly(t.loading_date))}</td>
    <td>${partySelect(t)}</td>
    <td id="podEditPartyType">${esc(p?.party_type||"—")}</td>
    <td id="podEditPartyZone">${esc(p?.zone||"—")}</td>
    <td>${editInput("podEditFrom","text",t.loading_point||t.from_location||"")}</td>
    <td>${editInput("podEditTo","text",t.destination||t.to_location||"")}</td>
    <td>${editInput("podEditReportingDate","date",dateOnly(t.reporting_date))}</td>
    <td>${editInput("podEditUnloadingDate","date",dateOnly(t.unloading_date||t.end_date))}</td>
    <td>${ld}</td>
    <td>${editInput("podEditLoadDet","number",lc,'min="0" step="1"')}</td>
    <td>${ud}</td>
    <td>${editInput("podEditUnloadDet","number",uc,'min="0" step="1"')}</td>
    <td>${editInput("podEditUnloadingCharge","number",unloadingCharge(t),'min="0" step="0.01"')}</td>
    <td>${editInput("podEditOther","number",num(t.other_charge??getNote(t.notes,"OTHER_CHARGE")),'min="0" step="0.01"')}</td>
    <td>${editInput("podEditNGT","number",ngtAmount(t),'min="0" step="0.01"')}</td>
    <td>${badge(physicalStatus(t))}${physicalStatus(t)==="MISSING"?`<span class="pod-missing-detail">${esc(quickRemark(t))}${getNote(t.notes,"POD_PHYSICAL_STATUS_AT")?"<br>"+esc(fmtDT(getNote(t.notes,"POD_PHYSICAL_STATUS_AT"))):""}</span>`:""}</td>
    <td>${podActionsCell(t)}</td>
    <td>${editInput("podEditPODReceivedDate","date",dateOnly(podReceivedDate(t)))}</td>
    <td>${editInput("podEditLRNumber","text",displayLRNumber(t))}</td>
    <td>${editInput("podEditCourierName","text",courierName(t))}</td>
    <td>${editInput("podEditCourierAwb","text",courierAwb(t))}</td>
    <td>${editInput("podEditCourierDate","date",dateOnly(courierDate(t)))}</td>
    <td>${editInput("podEditCourierDeliveredDate","date",dateOnly(courierDeliveredDate(t)))}</td>
    <td><div style="display:flex;gap:5px">
      <button class="btn green" onclick="window.EktaPOD.saveInlineEdit('${esc(t.id)}')">Save</button>
      <button class="btn" onclick="window.EktaPOD.cancelInlineEdit()">Cancel</button>
    </div></td>
   </tr>
   `;
  }

  return `<tr ondblclick="window.EktaPOD.handleRowDoubleClick(event,'${esc(t.id)}')" title="Double-click row to edit">
   <td>${esc(t.trip_number||"—")}</td>
   <td class="pod-physical-${esc(physicalStatus(t))}">${t._market?marketTruckCell(t):`<span class="truck" onclick="window.EktaPOD.openTrip('${esc(t.id)}')">${esc(tr?.truck_number||"—")}</span>`}</td>
   <td>${esc(fmt(t.program_date))}</td>
   <td>${esc(fmt(t.loading_date))}</td>
   <td>${esc(p?.name||"—")}</td>
   <td>${esc(p?.party_type||"—")}</td>
   <td>${esc(p?.zone||"—")}</td>
   <td>${esc(t.loading_point||t.from_location||"—")}</td>
   <td>${esc(t.destination||t.to_location||"—")}</td>
   <td>${esc(fmt(t.reporting_date))}</td>
   <td>${esc(fmt(t.unloading_date||t.end_date))}</td>
   <td>${ld}</td>
   <td class="pod-money">₹${lc.toFixed(2)}</td>
   <td>${ud}</td>
   <td class="pod-money">₹${uc.toFixed(2)}</td>
   <td class="pod-money">₹${unloadingCharge(t).toFixed(2)}</td>
   <td class="pod-money">₹${num(t.other_charge??getNote(t.notes,"OTHER_CHARGE")).toFixed(2)}</td>
   <td class="pod-money">₹${ngtAmount(t).toFixed(2)}</td>
   <td>${badge(physicalStatus(t))}${physicalStatus(t)==="MISSING"?`<span class="pod-missing-detail">${esc(quickRemark(t))}${getNote(t.notes,"POD_PHYSICAL_STATUS_AT")?"<br>"+esc(fmtDT(getNote(t.notes,"POD_PHYSICAL_STATUS_AT"))):""}</span>`:""}</td>
   <td>${podActionsCell(t)}</td>
   <td>${esc(fmt(podReceivedDate(t)))}</td>
   <td>${worksheetLRNumbers(t).map(v=>`<div style="white-space:nowrap">${esc(v)}</div>`).join('')||"—"}</td>
   <td>${esc(courierName(t)||"—")}</td>
   <td>${esc(courierAwb(t)||"—")}</td>
   <td>${esc(fmt(courierDate(t)))}</td>
   <td>${courierDeliveredDate(t)?`<span class="badge b-verified">${esc(fmt(courierDeliveredDate(t)))}</span>`:"—"}</td>
   <td>${t._market?`<button class="btn" onclick="event.stopPropagation();window.EktaPOD.openTrip('${esc(t.id)}')">View</button>`:`<button class="btn" onclick="event.stopPropagation();window.EktaPOD.openInlineEdit('${esc(t.id)}')">Edit</button>`}</td>
  </tr>`;
 }).join(""):`<tr><td colspan="27" class="empty">${from||to?"No POD records in selected date range.":"No POD records available."}</td></tr>`;
}
async function saveDirectField(tripId,kind,value,el){
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return;

 try{
  let payload={};

  if(kind==="lr_date"){
   payload.lr_date=value||null;
   payload.start_date=value||null;
  }else if(kind==="lr_number"){
   payload.lr_number=clean(value)||null;
  }else if(kind==="pod_received_date"){
   let notes=clean(t.notes)||"";
   notes=putNote(notes,"POD_RECEIVED_DATE",value||"");
   payload.notes=notes;
  }else if(kind==="courier_name"){
   payload.courier_name=clean(value)||null;
  }else if(kind==="courier_awb_number"){
   payload.courier_awb_number=clean(value)||null;
  }else if(kind==="courier_date"){
   payload.courier_date=value||null;
  }else if(kind==="courier_delivered_date"){
   payload.courier_delivered_date=value||null;
  }else{
   return;
  }

  const r=await S.from(tableFor(t)).update(payload).eq("id",tripId);
  if(r.error)throw r.error;

  Object.assign(t,payload);
  if(el){
   el.classList.remove("pod-save-flash");
   void el.offsetWidth;
   el.classList.add("pod-save-flash");
  }
 }catch(err){
  console.error("[EKTA POD] Direct field save failed:",err);
  if(el&&el.dataset.old!==undefined)el.value=el.dataset.old;
  alert("Save failed: "+(err.message||"Database error"));
 }
}


function handleRowDoubleClick(e,id){
 const interactive=e.target.closest("button,input,select,textarea,a,.pod-actions");
 if(interactive)return;
   if(trips.find(x=>String(x.id)===String(id))?._market)return;
  openInlineEdit(id);
}

function openInlineEdit(id){openTrip(id)}
function cancelInlineEdit(){podEditingTripId=null;window.__podEditDirty=false;render()}
function refreshEditDerived(){
 const p=party($("podEditParty")?.value);
 if($("podEditPartyType"))$("podEditPartyType").textContent=p?.party_type||"—";
 if($("podEditPartyZone"))$("podEditPartyZone").textContent=p?.zone||"—";
 if($("podEditPartyTypeZone"))$("podEditPartyTypeZone").value=(p?.party_type||"—")+" / "+(p?.zone||"—");
}
function podInlineMaterialInput(t,key,id,label,numeric=false){
 const value=getNote(t.notes,key);
 return `<label class="pod-material-inline-field"><span>${label}</span><input id="${id}" class="pod-edit-input" ${numeric?'type="number" min="0" step="1"':'type="text"'} value="${esc(value)}" placeholder="Not entered"></label>`;
}
function podInlineMaterialValues(){
 const fields=[
  ["POD_VEHICLE_TYPE","podEditMaterialVehicleType"],
  ["POD_QTY","podEditMaterialQty"],
  ["POD_INVOICE_NO","podEditMaterialInvoice"],
  ["POD_PACKING_DAMAGE_QTY","podEditMaterialDamage"],
  ["POD_SHORT_QTY","podEditMaterialShort"]
 ];
 return fields.map(([key,id])=>{
  const value=clean($(id)?.value ?? $({podEditMaterialVehicleType:"podMaterialVehicleType",podEditMaterialQty:"podMaterialQty",podEditMaterialInvoice:"podMaterialInvoice",podEditMaterialDamage:"podMaterialDamage",podEditMaterialShort:"podMaterialShort"}[id])?.value);
  if(["POD_QTY","POD_PACKING_DAMAGE_QTY","POD_SHORT_QTY"].includes(key)&&value!==""&&(!Number.isInteger(Number(value))||Number(value)<0))throw Error("Qty, Packing Damage Qty and Short Qty must be non-negative whole numbers.");
  if(/[\[\]\r\n]/.test(value))throw Error("Material details cannot contain brackets or line breaks.");
  return [key,value];
 });
}
function mergePODMaterialNotes(notes,values){
 for(const [key,value] of values){
  notes=notes.replace(new RegExp(`\\[TRACKING:${key}=[^\\]]*\\]`,"gi"),"").trim();
  if(value!=="")notes=putNote(notes,key,value);
 }
 return notes;
}
async function saveInlineEdit(tripId){
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return;

 const loadingDate=$("podEditLoadingDate").value||null;

 const reporting=$("podEditReportingDate").value||null;
 const unloading=$("podEditUnloadingDate").value||null;
 const podReceived=$("podEditPODReceivedDate").value||"";

 let materialValues;
 try{materialValues=podInlineMaterialValues()}catch(e){alert(e.message);return}
 let notes=mergePODMaterialNotes(clean(t.notes)||"",materialValues);
 notes=putNote(notes,"OTHER_CHARGE",num($("podEditOther").value));
 const enteredNGT=num($("podEditNGT").value);
 const ngtChanged=Math.abs(enteredNGT-ngtAmount(t))>0.001;
 if(ngtChanged){
  notes=putNote(notes,"NGT",enteredNGT);
  notes=putNote(notes,"NGT_OVERRIDE","YES");
  notes=clean(notes).replace(/\[TRACKING:NGT_MANUAL=[^\]]*\]/gi,"").trim();
 }
 notes=putNote(notes,"LOADING_DETENTION_CHARGE",num($("podEditLoadDet").value));
 notes=putNote(notes,"UNLOADING_DETENTION_CHARGE",num($("podEditUnloadDet").value));
 notes=putNote(notes,"UNLOADING_DETENTION_DAYS",Math.max(0,daysBetween(reporting,unloading)-1));
 notes=putNote(notes,"POD_RECEIVED_DATE",podReceived);

 const payload={
  trip_number:clean($("podEditTripNo").value),
  truck_id:$("podEditTruck").value||t.truck_id,
  party_id:$("podEditParty").value||t.party_id,
  loading_date:loadingDate,
  lr_number:clean($("podEditLRNumber").value)||null,
  from_location:clean($("podEditFrom").value),
  loading_point:clean($("podEditFrom").value),
  to_location:clean($("podEditTo").value),
  destination:clean($("podEditTo").value),
  reporting_date:reporting,
  unloading_date:unloading,
  end_date:unloading,
  courier_name:clean($("podEditCourierName").value)||null,
  courier_awb_number:clean($("podEditCourierAwb").value)||null,
  courier_date:$("podEditCourierDate").value||null,
  courier_delivered_date:$("podEditCourierDeliveredDate").value||null,
  notes
 };

 if(Object.prototype.hasOwnProperty.call(t,"detention_charge"))payload.detention_charge=num($("podEditLoadDet").value);
 const rawCharge=$("podEditUnloadingCharge").value;
 if(rawCharge===''||!Number.isFinite(Number(rawCharge))||Number(rawCharge)<0){alert('Enter a valid unloading charge.');return;}
 if(Math.abs(Number(rawCharge)-unloadingCharge(t))>0.001){payload.notes=putNote(payload.notes,'POD_UNLOADING_CHARGE',Number(rawCharge));}
 if(Object.prototype.hasOwnProperty.call(t,"other_charge"))payload.other_charge=num($("podEditOther").value);
 if(Object.prototype.hasOwnProperty.call(t,"ngt") && ngtChanged)payload.ngt=enteredNGT;

 if(!payload.trip_number){alert("Trip No. cannot be blank.");return}

 try{
  let q=S.from(T.trips).update(payload).eq("id",tripId);
  q=t.notes==null?q.is("notes",null):q.eq("notes",t.notes);
  const r=await q.select("id");
  if(r.error)throw r.error;
  if(!r.data?.length)throw Error("Trip details changed elsewhere. Refresh and retry to avoid overwriting new POD data.");

  podEditingTripId=null;
  window.__podEditDirty=false;
  closeModal("podTripModal");
  await loadAll();
 }catch(err){
  console.error("[EKTA POD] Inline edit failed:",err);
  alert("POD update failed: "+(err.message||"Database error"));
 }
}
function renderError(msg){$("podRows").innerHTML=`<tr><td colspan="14" class="empty" style="color:#c52031">⚠ ${esc(msg)}</td></tr>`}


function safeName(name){
 return clean(name||"pod-document")
  .replace(/[^A-Za-z0-9._-]+/g,"-")
  .replace(/-+/g,"-")
  .replace(/^-|-$/g,"") || "pod-document";
}

let replacement=null;
async function replacePOD(id,slot){
 if(ocrBusy||podSaving)return;const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 try{const key=slot===1?'POD_DOC_PATH':`POD_DOC_PATH_${slot}`;const path=getNote(t.notes,key);if(!path)throw Error('POD missing');
 const group=documentGroups(t).find(d=>d.paths.includes(path));if(group?.paths.length>1||podPaths(t).filter(x=>x===path).length>1)throw Error('Combined or shared POD: replacement blocked to protect other pages/LRs.');
 if(!confirm('Replace selected POD? Old file will be retained.'))return;openPODUpload(id,true);if(!$('podUploadModal').classList.contains('show'))return;replacement={id:String(id),slot,key,path};$('podUploadTitle').textContent='REPLACE POD — '+(t.trip_number||'');$('podUploadNote').textContent='Select one replacement POD and verify before saving.';$('podUploadFile').disabled=false;$('podSaveAll').disabled=false;
 }catch(e){alert('Replace POD: '+e.message);}
}
async function showPODList(t){
 const panel=$("podExistingDocs");if(!panel)return;
 const paths=podPaths(t);
 panel.innerHTML=`<b>Uploaded PODs (${paths.length})</b> <button type="button" class="btn" ${paths.length?"":"disabled"} onclick="window.EktaPOD.viewAllPODs('${esc(t.id)}')">👁 View All as PDF</button> <button type="button" class="btn" ${paths.length?"":"disabled"} onclick="window.EktaPOD.downloadAllPODs('${esc(t.id)}')">⬇ Download All as PDF</button>`+(paths.length?paths.map((path,i)=>`<div class="pod-doc"><b>POD ${i+1}<span style="display:block;font-weight:400;white-space:normal;margin-top:3px">${podDocumentDetail(t,i)}</span></b><button type="button" class="btn" onclick="window.EktaPOD.viewPOD('${esc(t.id)}',${i})">View</button><button type="button" class="btn" onclick="window.EktaPOD.downloadPOD('${esc(t.id)}',${i})">Download</button><button type="button" class="btn" onclick="window.EktaPOD.replacePOD('${esc(t.id)}',${Array.from({length:100},(_,j)=>j+1).filter(j=>getNote(t.notes,j===1?"POD_DOC_PATH":`POD_DOC_PATH_${j}`))[i]})">Replace</button></div>`).join(""):"<p class='mini'>No POD uploaded yet.</p>");
 const full=paths.length>=100;
 $("podUploadFile").disabled=full;
 const submit=$("podUploadModal").querySelector('button[type="submit"]');if(submit)submit.disabled=full;
 if(full)$("podUploadNote").textContent="All 100 POD slots are occupied. Existing files remain safe.";
}
function openPODUpload(id,documentOnly=false){
 if(ocrBusy||podSaving)return;replacement=null;
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 if(t._market&&!documentOnly){
  marketUploadModes.delete(String(t.id));
  if(!marketMode(t)){
   const answer=prompt('Market customer: '+clean(t.party_name)+'\nParty type could not be verified. Enter 1 for Billing Party (OCR), or 2 for Transporter (normal upload). Cancel to stop.','');
   if(answer===null)return;
   if(!['1','2'].includes(answer.trim())){alert('Select 1 or 2 before uploading.');return;}
   marketUploadModes.set(String(t.id),answer.trim()==='1'?'BILLING':'TRANSPORTER');
  }
 }
 const tr=tripTruck(t);
 $("podUploadTripId").value=t.id;
 $("podUploadTripNo").value=t.trip_number||"";
 $("podUploadTruckNo").value=tr?.truck_number||"";
 $("podUploadFile").value="";
 podQueue=[];podSelected=0;
 $("podUploadNote").textContent=(billingOCR(t)?"Billing Party · OCR review":transporterParty(t)?"Transporter · Normal upload":"Normal upload")+" — New PODs are added without replacing existing PODs.";
 $("podUploadTitle").textContent=`UPLOAD POD — ${t.trip_number||""}`;
  showPODList(t);renderPODQueue();
 $("podUploadModal").classList.add("show");
}

let podSelected=0,podPreviewURL=null;
function releasePodPreview(){if(podPreviewURL){URL.revokeObjectURL(podPreviewURL);podPreviewURL=null}}
function renderPODQueue(){
 const el=$("podQueuedDocs"),t=trips.find(x=>String(x.id)===String($("podUploadTripId")?.value));if(!el||!t)return;
 $("podUploadModal").classList.toggle("has-pod-review",podQueue.length>0);releasePodPreview();podSelected=Math.max(0,Math.min(podSelected,podQueue.length-1));
 el.innerHTML=`<div class="pod-review-tabs"><b>New PODs (${podQueue.length})</b>${podQueue.map((f,i)=>`<button type="button" class="btn ${i===podSelected?'green':''}" data-pod-index="${i}">POD ${i+1} · ${esc(f.ocr?.LR_NUMBER||f.name)} ${f.verified?'✓':''}</button>`).join('')}</div>`;
 el.querySelectorAll('[data-pod-index]').forEach(x=>x.onclick=()=>{podSelected=Number(x.dataset.podIndex);renderPODQueue()});
 const f=podQueue[podSelected];if(f){const panel=document.createElement('div');panel.className='pod-review-layout';
 const groups=[['LR & vehicle',['LR_NUMBER','LR_DATE','VEHICLE','VEHICLE_TYPE']],['Party & route',['CONSIGNOR','CONSIGNEE','FROM','TO']],['Material & invoice',['QTY','WEIGHT','INVOICE_NO','PACKING_DAMAGE_QTY','SHORT_QTY']]];const fields=Object.fromEntries([...docFields,['VEHICLE','Vehicle Number'],['FROM','From'],['TO','To']]);
 panel.innerHTML=`<section class="pod-review-preview"><div class="pod-review-head"><b>POD PREVIEW · PAGES ${esc(f.pageRange||'All')}</b><button type="button" class="btn" id="podReviewRemove">Remove</button></div><div id="podReviewMedia"></div></section><section class="pod-review-fields"><div class="pod-review-head"><b>POD DETAILS · ${podSelected+1}</b></div><div id="podReviewWarning"></div>${f.ocr?groups.map(([label,keys])=>`<div class="pod-review-section"><b>${label}</b><div class="grid2">${keys.map(k=>popupField(fields[k],`ocr_${podSelected}_${k}`,f.ocr[k]||'',k==='LR_DATE'?'date':'text')).join('')}</div></div>`).join('')+`<label class="pod-review-confirm"><input type="checkbox" id="podReviewConfirm" ${f.verified?'checked':''}> CONFIRM POD DETAILS & PAGES</label>`:(replacement?'<p>Document only. Check the vehicle, LR and all pages against the original before saving.</p><label><input type="checkbox" id="podReplaceConfirm"> Confirm same POD and complete pages</label>':transporterParty(t)?`<p>Automatic LR Number: <b>${esc(transportRef(t)||'Loading date / vehicle missing')}</b></p>`:'<p>Document ready for normal upload.</p>')}</section>`;el.append(panel);
 podPreviewURL=URL.createObjectURL(f);const media=document.createElement(f.type.startsWith('image/')?'img':'iframe');media.src=podPreviewURL+(media.tagName==='IFRAME'?'#view=Fit':'');media.title='Original POD';$('podReviewMedia').append(media);$('podReviewRemove').onclick=()=>removeQueuedPOD(podSelected);
 const norm=v=>String(v||'').replace(/[^a-z0-9]/gi,'').toUpperCase();const update=()=>{const mismatch=f.ocr&&norm(f.ocr.VEHICLE)!==norm(tripTruck(t)?.truck_number);$('podReviewWarning').textContent=mismatch?'Vehicle mismatch — selected trip '+tripTruck(t)?.truck_number+' / document '+f.ocr.VEHICLE:f.uncertain?'Review required: check fields and page grouping.':'';if(f.ocr){$('podReviewConfirm').disabled=!!mismatch;if(mismatch){f.verified=false;$('podReviewConfirm').checked=false}}$('podSaveAll').disabled=ocrBusy||podSaving||!podQueue.length||(!replacement&&billingOCR(t)&&podQueue.some(x=>!x.verified));};
 if(f.ocr){panel.querySelectorAll('input:not([type=checkbox])').forEach(x=>x.oninput=()=>{if(x.type!=="date"){const a=x.selectionStart,b=x.selectionEnd;x.value=x.value.toUpperCase();if(a!==null)x.setSelectionRange(a,b)}f.ocr[x.id.replace(`ocr_${podSelected}_`,'')]=x.value;f.verified=false;$('podReviewConfirm').checked=false;update()});$('podReviewConfirm').onchange=e=>{f.verified=e.target.checked;update()};attachVehicleLookup($(`ocr_${podSelected}_VEHICLE`),t);
 const invoice=$(`ocr_${podSelected}_INVOICE_NO`);const invoiceHost=invoice.parentElement;invoice.type='hidden';const list=document.createElement('div');invoiceHost.append(list);const add=document.createElement('button');add.type='button';add.className='btn';add.textContent='+ Add Invoice';invoiceHost.append(add);let numbers=String(f.ocr.INVOICE_NO||'').split(/[,;\n]+/).map(x=>x.trim()).filter(Boolean);if(!numbers.length)numbers=[''];
 const sync=()=>{invoice.value=numbers.map(x=>x.trim()).filter(Boolean).join(', ');invoice.dispatchEvent(new Event('input'));};
 const draw=()=>{list.replaceChildren();numbers.forEach((v,i)=>{const row=document.createElement('div');row.style.cssText='display:flex;gap:5px;margin-bottom:5px';const input=document.createElement('input');input.value=v;input.placeholder='Invoice number';input.oninput=()=>{numbers[i]=input.value.toUpperCase();sync()};const del=document.createElement('button');del.type='button';del.className='btn';del.textContent='×';del.onclick=()=>{numbers.splice(i,1);if(!numbers.length)numbers.push('');sync();draw()};row.append(input,del);list.append(row)})};add.onclick=()=>{numbers.push('');draw();list.lastElementChild.firstElementChild.focus()};draw();
 const more=document.createElement('button');more.type='button';more.className='btn green';more.style.cssText='margin:8px;min-height:34px';more.textContent='+ Add POD Entry (same PDF)';panel.querySelector('.pod-review-fields').append(more);more.hidden=!!replacement;more.onclick=()=>{if(replacement||ocrBusy||podSaving)return;if(podPaths(t).length+podQueue.length>=100)return alert('Maximum 100 POD entries per trip');const source=f.sharedSource||f;const first=podQueue.find(x=>(x.sharedSource||x)===source)||f;const copy=new File([source],source.name,{type:source.type});copy.sharedSource=source;copy.pageRange=source.pageRange;copy.ocr={...first.ocr};for(const k of ['LR_NUMBER','INVOICE_NO','QTY','WEIGHT','PACKING_DAMAGE_QTY','SHORT_QTY'])copy.ocr[k]='';copy.verified=false;podQueue.push(copy);podSelected=podQueue.length-1;renderPODQueue()};
 }update();
 if(replacement){const check=$('podReplaceConfirm');if(check){$('podSaveAll').disabled=true;check.onchange=()=>{$('podSaveAll').disabled=!check.checked||podSaving;};}}
 }else $('podSaveAll').disabled=true;
}
let ocrBusy=false, podSaving=false;
function billingOCR(t){return t._market?marketMode(t)==='BILLING':/billing/i.test(tripParty(t)?.party_type||"")}
// Browser-only POD reader. Documents stay in browser memory until existing Save.
let podPdfPromise,podWorkerPromise;
function podScript(url,ready){return new Promise((resolve,reject)=>{if(ready())return resolve();const s=document.createElement('script');s.src=url;s.onload=()=>ready()?resolve():reject(Error('OCR library unavailable'));s.onerror=()=>{s.remove();reject(Error('Cannot download OCR library; check internet connection.'))};document.head.append(s);});}
function podPdf(){return podPdfPromise ||= (async()=>{await podScript('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',()=>!!window.pdfjsLib);window.pdfjsLib.GlobalWorkerOptions.workerSrc='https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';return window.pdfjsLib;})().catch(e=>{podPdfPromise=null;throw e});}
function podWorker(){return podWorkerPromise ||= (async()=>{await podScript('https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js',()=>!!window.Tesseract);return window.Tesseract.createWorker('eng',1,{logger:m=>{if(m.status==='recognizing text'&&ocrBusy)$('podUploadNote').textContent='Browser OCR: '+Math.round(m.progress*100)+'%';}});})().catch(e=>{podWorkerPromise=null;throw e});}
function podCompact(s){return s.toUpperCase().replace(/[^A-Z]/g,'')}
function podMain(s){const c=podCompact(s);return c.includes('EKTATRANSPORT')&&c.includes('LRNO')&&(c.includes('FREIGHTDETAIL')||c.includes('RECEIVERSACKNOWLEDGEMENT'))&&!c.includes('TAXINVOICE')}
function podInvoice(s){const c=podCompact(s);return c.includes('TAXINVOICE')&&!c.includes('EKTATRANSPORT')}
function podSpace(s){return s.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/\b[A-Za-z0-9]{5,}\b/g,t=>{let r=t,a=[];const re=/(REFRIGERATOR|APPLIANCES|INDUSTRIES|ELECTRONICS|TRANSPORT|LOGISTICS|PRIVATE|LIMITED|FACTORY|TRADERS|ENTERPRISES|HAIER|INDIA|JAIPUR|KHASRA|NOIDA|GREATER|PUNE|PVT|LTD|HIL|SHOP|AKASH|GANGA|ROAD|SECTOR|NAGAR|MARKET|WAREHOUSE|\d+)$/i;while(r){const m=r.match(re);if(!m)break;a.unshift(m[0]);r=r.slice(0,-m[0].length)}return r&&r.length<3?t:[r,...a].filter(Boolean).join(' ')}).replace(/SHOP\s*NO\s*\.\s*/gi,'SHOP NO. ').trim()}
function podExtract(text){const f={LR_NUMBER:'',LR_DATE:'',CONSIGNOR:'',CONSIGNEE:'',VEHICLE_TYPE:'',QTY:'',INVOICE_NO:'',VEHICLE:'',FROM:'',TO:'',WEIGHT:''};const lines=text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);const set=(k,v)=>{if(v&&!f[k])f[k]=v.trim()};for(let i=0;i<lines.length;i++){const l=lines[i],n=lines[i+1]||'',s=l+' '+n;let m;
if((m=s.match(/\bLR\s*NO\.?\s*[:.]?\s*(\d{4}[/-]\d{1,2}[/-]\d{4,10}|ET\s*-\s*\d{4,12})/i)))set('LR_NUMBER',m[1].replace(/\s+/g,''));
if((m=s.match(/\bLR\s*DATE\s*[:.]?\s*(\d{1,4}[./-]\d{1,2}[./-]\d{2,4})/i))){let a=m[1].split(/[./-]/);if(a[0].length!==4)a.reverse();if(a[0].length===2)a[0]='20'+a[0];const d=a.map((x,j)=>j?x.padStart(2,'0'):x).join('-');if(/^\d{4}-\d{2}-\d{2}$/.test(d)&&!isNaN(Date.parse(d)))set('LR_DATE',d)}
if((m=s.match(/(?:VEHICLE|TRUCK|LORRY)\s*(?:NO\.?|NUMBER)\s*:?\s*([A-Z]{2}\s*\d{1,2}\s*[A-Z]{1,3}\s*\d{4})/i)))set('VEHICLE',m[1].replace(/\s/g,'').toUpperCase());
if((m=s.match(/VEHICLE\s*(?:TYPE|SIZE)\s*:?\s*(\d{2}\s*FT[A-Z0-9-]*)/i)))set('VEHICLE_TYPE',m[1].replace(/\s/g,''));
for(const k of ['FROM','TO','CONSIGNOR','CONSIGNEE']){m=l.match(new RegExp('\\b'+k+'\\s*[:.]\\s*(.*)','i'));if(m){let v=(m[1]||n).split(/\b(?:FROM|TO|CONSIGNOR|CONSIGNEE|LR\s*(?:NO|DATE)|VEHICLE\s*(?:NO|TYPE))\s*:/i)[0];set(k,podSpace(v.split(/\||\bCONSIGNEE\s*COPY\b|\bINSURANC[A-Z]*\b/i)[0]).replace(/[|]+$/g,'').trim())}}
if((m=s.match(/TOTAL\s*(?:QUANTITY|QTY)\s*:?\s*(\d{1,6})\b/i)))set('QTY',m[1]);
if((m=l.match(/GROSS\s*WEIGHT\s*(?:\(KGS?\))?\s*:?\s*([\d,]+)/i)))set('WEIGHT',m[1].replace(/,/g,''));
if(/INVOICE\s*(?:NO\.?|NUMBER)/i.test(l)){m=s.match(/INVOICE\s*(?:NO\.?|NUMBER)\s*:?\s*(\d{6,16})\b/i);const v=m?.[1]||lines.slice(i+1,i+13).find(x=>/^\d{8,14}$/.test(x));if(v)f.INVOICE_NO=[...new Set([...f.INVOICE_NO.split(', ').filter(Boolean),v])].join(', ')}
}return f}
async function podBrowserRead(file){if(!file.size||file.size>25000000)throw Error('File must be 1 byte to 25 MB');const start=performance.now(),groups=[];let doc;const workerRead=async canvas=>(await (await podWorker()).recognize(canvas)).data.text;function add(text,i){const fields=podExtract(text);const prev=groups.at(-1);if(prev&&(!podMain(text)||!fields.LR_NUMBER||fields.LR_NUMBER===prev.fields.LR_NUMBER)){prev.end=i;if(!podInvoice(text))prev.uncertain=true;return}groups.push({start:i,end:i,fields,uncertain:!podMain(text)||!fields.LR_NUMBER||!fields.QTY||!fields.VEHICLE})}
try{if(/\.pdf$/i.test(file.name)||file.type==='application/pdf'){doc=await (await podPdf()).getDocument({data:await file.arrayBuffer(),isEvalSupported:false}).promise;if(doc.numPages>50)throw Error('Maximum 50 pages');for(let i=1;i<=doc.numPages;i++){const p=await doc.getPage(i);const items=(await p.getTextContent()).items;let text='',y=null;for(const x of items){if(!x.str)continue;const ny=x.transform[5];text+=(y!==null&&Math.abs(ny-y)>3?'\n':' ')+x.str;y=ny;if(x.hasEOL){text+='\n';y=null}}if(i>1&&podInvoice(text)){groups.at(-1).end=i;continue}if(!(podMain(text)&&podExtract(text).LR_NUMBER&&podExtract(text).QTY&&podExtract(text).VEHICLE)){const v=p.getViewport({scale:2});const c=document.createElement('canvas');c.width=Math.ceil(v.width);c.height=Math.ceil(v.height);await p.render({canvasContext:c.getContext('2d'),viewport:v}).promise;if(i>1){const h=document.createElement('canvas');h.width=c.width;h.height=Math.ceil(c.height*.15);h.getContext('2d').drawImage(c,0,0,h.width,h.height,0,0,h.width,h.height);const title=await workerRead(h);if(podInvoice(title)){groups.at(-1).end=i;continue}}text=await workerRead(c);if(podMain(text)&&c.width/c.height>1.25&&c.width/c.height<1.55){const crop=async(x,y,w,h)=>{const a=document.createElement('canvas');a.width=Math.round(c.width*w*2);a.height=Math.round(c.height*h*2);a.getContext('2d').drawImage(c,c.width*x,c.height*y,c.width*w,c.height*h,0,0,a.width,a.height);return (await (await podWorker()).recognize(a)).data.text.trim()};const q=await crop(.235,.718,.045,.033), item=await crop(.225,.515,.055,.035), inv=await crop(.008,.255,.15,.13);const qty=q.match(/^\s*(\d{1,6})\s*$/), iq=item.match(/^\s*(\d{1,6})\s*$/);const invoices=[...new Set(inv.match(/\b\d{8,14}\b/g)||[])];add(text,i);const g=groups.at(-1);if(g.start===i){g.fields.QTY=qty&&iq&&qty[1]===iq[1]?qty[1]:'';if(invoices.length)g.fields.INVOICE_NO=invoices.join(', ');g.uncertain=true}p.cleanup();continue}}add(text,i);p.cleanup()} }else if(file.type.startsWith('image/')){add(await workerRead(file),1)}else throw Error('Only PDF or image files allowed');return {groups,seconds:(performance.now()-start)/1000};}finally{if(doc)await doc.destroy()}}

function transportRef(t){const d=dateOnly(t.loading_date),v=clean(tripTruck(t)?.truck_number).toUpperCase();const last=v.match(/\d{4}$/)?.[0];if(!/^\d{4}-\d{2}-\d{2}$/.test(d)||!last)return '';return d.split('-').reverse().join('-')+' ('+last+')';}
function namedPOD(t,lr){const v=clean(tripTruck(t)?.truck_number).toUpperCase();if(transporterParty(t)&&transportRef(t))return transportRef(t)+'.pdf';const n=clean(lr).split('/').pop().replace(/[^A-Z0-9_-]/gi,'');return (n?'LR NO.'+n:'POD-'+safeName(t.trip_number))+' ('+v+').pdf';}
async function mergeQueuedPDF(files){const lib=await loadPdfLib(),out=await lib.PDFDocument.create();for(const f of files){if(f.type==='application/pdf'||/\.pdf$/i.test(f.name)){const pdf=await lib.PDFDocument.load(await f.arrayBuffer());for(const page of await out.copyPages(pdf,pdf.getPageIndices()))out.addPage(page);}else{const bitmap=await createImageBitmap(f),c=document.createElement('canvas');c.width=bitmap.width;c.height=bitmap.height;c.getContext('2d').drawImage(bitmap,0,0);bitmap.close();const b=await new Promise((resolve,reject)=>c.toBlob(x=>x?resolve(x):reject(Error('Image conversion failed')),'image/jpeg',.95));const img=await out.embedJpg(await b.arrayBuffer()),page=out.addPage([img.width,img.height]);page.drawImage(img,{x:0,y:0,width:img.width,height:img.height});}}return out.save();}
async function queuePODFiles(){
 const input=$("podUploadFile"),t=trips.find(x=>String(x.id)===String($("podUploadTripId")?.value));
 if(!t)return;
 const chosen=Array.from(input.files||[]);
 if(ocrBusy||podSaving)return;
 if(replacement&&(chosen.length!==1||podQueue.length)){alert("Select one replacement file only.");input.value="";return;}
 if(!replacement&&billingOCR(t)){
  ocrBusy=true; input.disabled=true; $("podSaveAll").disabled=true;
  try{for(const file of chosen){
   $("podUploadNote").textContent="Reading all pages: "+file.name;
   const result=await podBrowserRead(file);
   console.info("[POD Browser OCR]",result.seconds.toFixed(2),"seconds");
   if($("podUploadTripId").value!==String(t.id)||!$("podUploadModal").classList.contains("show"))throw Error("Upload form changed; select again.");
   const lib=await loadPdfLib(); const pdf=/\.pdf$/i.test(file.name)||file.type==="application/pdf"?await lib.PDFDocument.load(await file.arrayBuffer()):null;
   if(replacement&&result.groups.length!==1)throw Error("Replacement must contain one LR group.");
   if(podPaths(t).length+podQueue.length+result.groups.length-(replacement?1:0)>100)throw Error("Maximum 100 PODs per trip.");
   for(const g of result.groups){let f=file;if(pdf){const out=await lib.PDFDocument.create();const pages=await out.copyPages(pdf,Array.from({length:g.end-g.start+1},(_,i)=>g.start-1+i));pages.forEach(p=>out.addPage(p));f=new File([await out.save()],safeName(file.name.replace(/\.pdf$/i, ""))+"-POD-"+g.start+".pdf",{type:"application/pdf"});} f.ocr=Object.fromEntries(Object.entries(g.fields).map(([k,v])=>[k,String(v??"").trim().toUpperCase()]));f.pageRange=g.start+"–"+g.end;f.uncertain=g.uncertain;podQueue.push(f);}
  } $("podUploadNote").textContent="Verify LR boundaries and all fields before saving.";
  }catch(e){$("podUploadNote").textContent="OCR failed: "+e.message;alert("Browser OCR failed. Check internet and retry. "+e.message)}finally{ocrBusy=false;input.disabled=false;input.value="";renderPODQueue()}return;
 }
 const capacity=100-podPaths(t).length-podQueue.length+(replacement?1:0);
 if(chosen.length>capacity){alert(`Only ${Math.max(0,capacity)} more POD(s) can be added to this trip.`);input.value="";return}
 for(const file of chosen){
  if(!file.type.startsWith("image/")&&file.type!=="application/pdf"&&!/\.pdf$/i.test(file.name)){alert("Only image and PDF documents are allowed.");continue}
  podQueue.push(file);
 }
 input.value="";renderPODQueue();
}
function removeQueuedPOD(i){if(ocrBusy||podSaving)return;podQueue.splice(i,1);renderPODQueue()}
function chooseMorePOD(){const t=trips.find(x=>String(x.id)===String($("podUploadTripId")?.value));if(!t)return;
 if(podPaths(t).length+podQueue.length-(replacement?1:0)>=100){alert("Maximum 100 POD documents per trip.");return}
 $("podUploadFile").click();
}
async function savePODDocument(e){
 e.preventDefault();
 const tripId=clean($("podUploadTripId").value),t=trips.find(x=>String(x.id)===String(tripId));
 if(ocrBusy||podSaving)return false;
 if(!t||!podQueue.length){alert("Please add a POD first.");return false}
 if(replacement&&(replacement.id!==String(tripId)||podQueue.length!==1)){alert("Select exactly one replacement POD.");return false;}
 if(podPaths(t).length+podQueue.length-(replacement?1:0)>100){alert("Maximum 100 PODs per trip.");return false}
 if(replacement&&!$("podReplaceConfirm")?.checked){alert("Confirm the replacement document first.");return false;}
 if(!replacement&&billingOCR(t)){const seen=new Set();for(const f of podQueue){if(!f.verified||!f.ocr?.LR_NUMBER||!f.ocr?.QTY||!f.ocr?.VEHICLE){alert("Verify each POD, LR, vehicle and quantity first.");return false}if(f.ocr.VEHICLE.replace(/[^a-z0-9]/gi,'').toUpperCase()!==String(tripTruck(t)?.truck_number||'').replace(/[^a-z0-9]/gi,'').toUpperCase()){alert("Vehicle mismatch");return false}for(const [k,v] of Object.entries(f.ocr)){if(/[\[\]\r\n]/.test(v)||v.length>1500||(['QTY','SHORT_QTY','PACKING_DAMAGE_QTY'].includes(k)&&v!==''&&!/^\d+$/.test(v))){alert("Invalid OCR field: "+k);return false}}const invoices=String(f.ocr.INVOICE_NO||'').split(',').map(x=>x.trim()).filter(Boolean);if(new Set(invoices).size!==invoices.length){alert("Duplicate invoice number in POD");return false}const lr=f.ocr.LR_NUMBER.trim().toUpperCase();if(seen.has(lr)){alert("Duplicate LR in selection");return false}seen.add(lr)}}
 const btn=$("podSaveAll");btn.disabled=true;podSaving=true;
 const uploaded=[];let committed=false;
 try{
  if(replacement){podQueue=[new File([await mergeQueuedPDF(podQueue)],"replacement-pod.pdf",{type:"application/pdf"})];}
  else if(!billingOCR(t)){const ref=transporterParty(t)?transportRef(t):'';if(transporterParty(t)&&!ref)throw Error('Original loading date and last four vehicle digits required');const f=new File([await mergeQueuedPDF(podQueue)],namedPOD(t),{type:'application/pdf'});f.ocr={LR_NUMBER:ref,VEHICLE:clean(tripTruck(t)?.truck_number).toUpperCase()};podQueue=[f];}
  // Fetch latest notes before saving so concurrent uploads cannot silently overwrite a slot.
  const latest=await S.from(tableFor(t)).select("notes").eq("id",tripId).single();
  if(latest.error)throw latest.error;
  let notes=latest.data.notes||"";
  if(!replacement&&t._market&&marketUploadModes.has(String(t.id)))notes=putNote(notes,"POD_UPLOAD_PARTY_MODE",marketMode(t));
  const keys=Array.from({length:100},(_,i)=>i?`POD_DOC_PATH_${i+1}`:"POD_DOC_PATH");
  if(replacement){if(getNote(notes,replacement.key)!==replacement.path)throw Error('Original POD changed; reopen replacement.');const group=documentGroups({...t,notes}).find(d=>d.paths.includes(replacement.path));if(group?.paths.length>1||keys.filter(k=>getNote(notes,k)===replacement.path).length>1)throw Error('Shared POD cannot be replaced safely.');

  }
  const slots=replacement?[replacement.key]:keys.filter(k=>!getNote(notes,k));
  if(slots.length<podQueue.length)throw new Error("POD slots changed. Refresh and try again.");
  if(!replacement&&billingOCR(t)){const existing=new Set(keys.flatMap((key,i)=>{if(!getNote(notes,key)|| (replacement&&key===replacement.key))return [];return [clean(getNote(notes,`POD_LR_NUMBER_DOC_${i+1}`)).toUpperCase()].filter(Boolean);}));if(podQueue.some(f=>existing.has(clean(f.ocr.LR_NUMBER).toUpperCase())))throw Error("LR already uploaded. Existing document remains safe; use original combined PDF for initial upload.");}
  const sharedUploads=new Map();
  for(let i=0;i<podQueue.length;i++){
   const source=podQueue[i].sharedSource||podQueue[i];
   let file=podQueue[i];if(!replacement&&billingOCR(t)&&!sharedUploads.has(source)){const original=file;file=new File([await mergeQueuedPDF([original])],namedPOD(t,original.ocr.LR_NUMBER),{type:"application/pdf"});file.ocr=original.ocr;}$("podUploadNote").textContent=`Uploading ${i+1}/${podQueue.length}: ${file.name}`;
   let savedPath=sharedUploads.get(source);
   if(!savedPath){const path=`${t._market?"market/":""}${tripId}/${Date.now()}-${i}-${Math.random().toString(36).slice(2,10)}-${safeName(file.name)}`;
   const up=await S.storage.from("pod-documents").upload(path,file,{cacheControl:"3600",upsert:false,contentType:file.type||undefined});if(up.error)throw up.error;savedPath=up.data?.path||path;uploaded.push(savedPath);sharedUploads.set(source,savedPath);}
   notes=replacement?notes.replace(new RegExp(`\\[TRACKING:${replacement.key}=[^\\]]*\\]`,"i"),()=>`[TRACKING:${replacement.key}=${savedPath}]`):putNote(notes,slots[i],savedPath);
   if(file.ocr){const slot=keys.indexOf(slots[i])+1;for(const [k,v] of Object.entries(file.ocr)){if(!v)continue;notes=putNote(notes,`POD_${k}_DOC_${slot}`,String(v).trim().toUpperCase());if(!getNote(notes,`POD_${k}`))notes=putNote(notes,`POD_${k}`,String(v).trim().toUpperCase());} }
  }
  if(!replacement){
  if(transporterParty(t))notes=putNote(notes,"POD_LR_NUMBER",transportRef(t));
  notes=putNote(notes,"POD_STATUS","RECEIVED");
  notes=putNote(notes,"POD_RECEIVED_AT",new Date().toISOString());
  if(!getNote(notes,"POD_RECEIVED_DATE"))notes=putNote(notes,"POD_RECEIVED_DATE",today());
  }
  let q=S.from(tableFor(t)).update({notes}).eq("id",tripId);
  q=latest.data.notes==null?q.is("notes",null):q.eq("notes",latest.data.notes);
  const r=await q.select("id");
  if(r.error)throw r.error;
  if(!r.data?.length)throw new Error("POD record changed during upload. Please retry.");
  committed=true;const wasReplacement=!!replacement;replacement=null;try{if(new URLSearchParams(location.search).get("ledger_embed")==="1")window.opener?.postMessage({type:"ekta-pod-saved",tripId},location.origin)}catch(e){}const count=podQueue.length;podQueue=[];
  if(wasReplacement){t.notes=notes;if(new URLSearchParams(location.search).get("ledger_embed")!=="1")render();}else await loadAll();
  const fresh=trips.find(x=>String(x.id)===String(tripId));if(fresh)showPODList(fresh);
  $("podUploadNote").textContent=`${count} POD(s) saved successfully. Add more without closing this form.`;
  alert(wasReplacement?"POD replaced successfully. Only the new PDF is linked.":`${count} POD(s) saved successfully.`);
 }catch(err){
  // Uploaded files are removed if the trip record could not be saved.
  if(!committed&&uploaded.length&&!replacement){const cleanup=await S.storage.from("pod-documents").remove(uploaded);if(cleanup.error)console.warn("POD cleanup required:",uploaded,cleanup.error)}
  console.error("[EKTA POD] Upload failed:",err);$("podUploadNote").textContent="Upload failed: "+err.message;
  alert("POD upload failed: "+err.message);
 }finally{podSaving=false;btn.disabled=false;renderPODQueue()}
 return false;
}
function loadPdfLib(){
 if(window.PDFLib?.PDFDocument)return Promise.resolve(window.PDFLib);
 if(!window.__ektaPodPdfLib)window.__ektaPodPdfLib=new Promise((resolve,reject)=>{
  const sc=document.createElement("script");sc.src="https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js";
  sc.onload=()=>window.PDFLib?.PDFDocument?resolve(window.PDFLib):reject(new Error("PDF merge library unavailable"));
  sc.onerror=()=>reject(new Error("PDF merge library could not load"));document.head.appendChild(sc);
 }).catch(e=>{window.__ektaPodPdfLib=null;throw e});
 return window.__ektaPodPdfLib;
}
let podPreviewSession=0,podPreviewUrl=null;
function closePODPreview(){
 podPreviewSession++;const modal=$("podPreviewModal");if(modal)modal.remove();
 if(podPreviewUrl){URL.revokeObjectURL(podPreviewUrl);podPreviewUrl=null;}
}
function openPODPreview(title){
 closePODPreview();const modal=document.createElement('div');modal.id='podPreviewModal';modal.className='modal show';
 modal.innerHTML=`<div class="pod-preview-box" role="dialog" aria-modal="true" aria-label="POD preview"><div class="pod-preview-head"><b>${esc(title)}</b><div><button class="btn" id="podPreviewDownload" disabled>Download PDF</button> <button class="btn" id="podPreviewClose">✕ Close</button></div></div><div id="podPreviewBody" class="pod-preview-body">Preparing combined PDF…</div></div>`;
 document.body.appendChild(modal);$("podPreviewClose").onclick=closePODPreview;modal.onclick=e=>{if(e.target===modal)closePODPreview()};$("podPreviewClose").focus();return podPreviewSession;
}
function downloadPDFBlob(blob,name){const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);}
async function combinedPODs(id,preview=false,slot=null,singleIndex=null){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 const group=slot===null?null:documentGroups(t).find(d=>d.slot===slot);
 const paths=[...new Set(singleIndex!==null?[podPaths(t)[singleIndex]].filter(Boolean):slot===null?podPaths(t):group?.paths||[])];
 if(!paths.length){alert('No POD documents found.');return;}
 const name=namedPOD(t,group?.values.LR_NUMBER||displayLRNumber(t));
 const session=preview?openPODPreview(`POD Preview · ${tripTruck(t)?.truck_number||''} · ${group?.values.LR_NUMBER||t.trip_number||''}`):null;
 try{
  const lib=await loadPdfLib(),out=await lib.PDFDocument.create();
  for(let i=0;i<paths.length;i++){
   const path=paths[i],url=await signedPODUrl(t,podPaths(t).indexOf(path)),res=await fetch(url);
   if(!res.ok)throw new Error(`Cannot read POD ${i+1} (${res.status})`);
   const bytes=await res.arrayBuffer();
   if(/\.pdf(?:$|\?)/i.test(path)||res.headers.get("content-type")?.includes("application/pdf")){
    const pdf=await lib.PDFDocument.load(bytes);const pages=await out.copyPages(pdf,pdf.getPageIndices());pages.forEach(p=>out.addPage(p));
   }else{
    const blob=new Blob([bytes]);const bitmap=await createImageBitmap(blob);
    const canvas=document.createElement("canvas");canvas.width=bitmap.width;canvas.height=bitmap.height;
    canvas.getContext("2d").drawImage(bitmap,0,0);bitmap.close?.();
    const jpg=await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error("Image conversion failed")),"image/jpeg",0.9));
    canvas.width=canvas.height=0;
    const img=await out.embedJpg(await jpg.arrayBuffer());const page=out.addPage([img.width,img.height]);page.drawImage(img,{x:0,y:0,width:img.width,height:img.height});
   }
  }
  const blob=new Blob([await out.save()],{type:'application/pdf'});
  if(!preview){downloadPDFBlob(blob,name);return;}
  if(session!==podPreviewSession)return;
  podPreviewUrl=URL.createObjectURL(blob);const frame=document.createElement('iframe');frame.title='Combined POD PDF';frame.src=podPreviewUrl+'#page=1&view=Fit';
  $("podPreviewBody").replaceChildren(frame);$("podPreviewDownload").disabled=false;$("podPreviewDownload").onclick=()=>slot===null&&billingOCR(t)&&documentGroups(t).length>1?downloadAllPODs(id):downloadPDFBlob(blob,name);
 }catch(err){console.error('[EKTA POD] PDF failed',err);if(preview){if(session===podPreviewSession)$("podPreviewBody").textContent='Unable to open POD: '+err.message;}else alert('Download failed: '+err.message);}
}
async function downloadAllPODs(id){const t=trips.find(x=>String(x.id)===String(id));if(!t)return;if(!billingOCR(t))return combinedPODs(id,false);for(const d of documentGroups(t))await combinedPODs(id,false,d.slot);}
function viewAllPODs(id){return combinedPODs(id,true)}
function viewDocumentGroup(id,slot){return combinedPODs(id,true,slot)}
function downloadDocumentGroup(id,slot){return combinedPODs(id,false,slot)}
async function signedPODUrl(t,index=0){
 const path=podPaths(t)[index];
 if(!path)throw new Error("No POD document uploaded.");
 if(/^https?:\/\//i.test(path))return path;
 const r=await S.storage.from("pod-documents").createSignedUrl(path,60*60);
 if(r.error)throw r.error;
 if(!r.data?.signedUrl)throw new Error("Signed URL not created.");
 return r.data.signedUrl;
}

function viewPOD(id,index=0){return combinedPODs(id,true,null,index)}
async function downloadPOD(id,index=0){const t=trips.find(x=>String(x.id)===String(id));if(!t)return;if(!billingOCR(t))return combinedPODs(id,false);const d=documentGroups(t).find(x=>x.paths.includes(podPaths(t)[index]));if(d)return combinedPODs(id,false,d.slot);}

// POD material fields are persisted in the existing trip notes, without schema/RLS changes.
const POD_MATERIAL_FIELDS=[
 ["POD_VEHICLE_TYPE","podMaterialVehicleType"],
 ["POD_QTY","podMaterialQty"],
 ["POD_INVOICE_NO","podMaterialInvoice"],
 ["POD_PACKING_DAMAGE_QTY","podMaterialDamage"],
 ["POD_SHORT_QTY","podMaterialShort"]
];
function podMaterialInput(t,key,id,label,numeric=false){
 const value=getNote(t.notes,key);
 return `<div class="field"><label>${label}</label><input id="${id}" ${numeric?'type="number" min="0" step="1"':'type="text"'} value="${esc(value)}" placeholder="Not entered"></div>`;
}
async function savePODMaterial(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 const button=$("podMaterialSave");if(button)button.disabled=true;
 try{
  const values=POD_MATERIAL_FIELDS.map(([key,fieldId])=>{
   const raw=clean($(fieldId)?.value);
   if(["POD_QTY","POD_PACKING_DAMAGE_QTY","POD_SHORT_QTY"].includes(key)&&raw!==""&&(!Number.isFinite(Number(raw))||Number(raw)<0||!Number.isInteger(Number(raw))))throw Error("Quantity must be a non-negative whole number.");
   if(/[\[\]\r\n]/.test(raw))throw Error("Please remove brackets or line breaks from material fields.");
   return [key,raw];
  });
  const latest=await S.from(tableFor(t)).select("notes").eq("id",id).single();
  if(latest.error)throw latest.error;
  let notes=latest.data.notes||"";
  for(const [key,value] of values){
   // Empty means unknown; remove the tag rather than converting to zero.
   const re=new RegExp(`\\[TRACKING:${key}=[^\\]]*\\]`,"gi");
   notes=notes.replace(re,"").trim();
   if(value!=="")notes=putNote(notes,key,value);
  }
  let q=S.from(tableFor(t)).update({notes}).eq("id",id);
  q=latest.data.notes==null?q.is("notes",null):q.eq("notes",latest.data.notes);
  const result=await q.select("id");
  if(result.error)throw result.error;
  if(!result.data?.length)throw Error("Trip was updated elsewhere. Please reopen and try again.");
  t.notes=notes;
  $("podMaterialMessage").textContent="Saved to Supabase successfully.";
  alert("POD Material Details saved successfully.");
 }catch(err){console.error("[POD] Material save failed",err);$("podMaterialMessage").textContent="Not saved: "+err.message;alert("POD material save failed: "+err.message)}
 finally{if(button)button.disabled=false}
}

function popupField(label,id,value,type="text",extra=""){
 return `<div class="field"><label>${label}</label><input id="${id}" type="${type}" value="${esc(value??"")}" ${extra}></div>`;
}
function popupSelect(label,id,items,selected){
 return `<div class="field"><label>${label}</label><select id="${id}" class="pod-edit-select ${id==="podEditTruck"?"pod-popup-truck":""}" style="width:100%;padding:10px;border-radius:8px" ${id==="podEditParty"?'onchange="window.EktaPOD.refreshEditDerived()"':""}>${items.map(x=>`<option value="${esc(x.id)}" ${String(x.id)===String(selected)?"selected":""}>${esc(x.name)}</option>`).join("")}</select></div>`;
}

const docFields=[['LR_NUMBER','LR Number'],['LR_DATE','LR Date'],['CONSIGNOR','Consignor'],['CONSIGNEE','Consignee'],['VEHICLE_TYPE','Vehicle Type'],['QTY','Quantity'],['WEIGHT','Weight (kg)'],['INVOICE_NO','Invoice Numbers'],['PACKING_DAMAGE_QTY','Packing Damage Qty'],['SHORT_QTY','Short Qty'],['VEHICLE','Vehicle Number'],['FROM','From'],['TO','To']];
function documentGroups(t){
 const groups=[]; for(let slot=1;slot<=100;slot++){
 const path=getNote(t.notes,slot===1?'POD_DOC_PATH':`POD_DOC_PATH_${slot}`);if(!path)continue;
 const mobile=path.match(/\/(pod_[^/]+?)-page_\d+-/);const lr=clean(getNote(t.notes,`POD_LR_NUMBER_DOC_${slot}`)).toUpperCase();const key=lr?`lr-${lr}`:mobile?mobile[1]:`slot-${slot}`;
 let d=groups.find(x=>x.key===key);if(!d){d={key,slot,paths:[],values:{}};groups.push(d);for(const [k] of docFields)d.values[k]=getNote(t.notes,`POD_${k}_DOC_${slot}`);}
 if(t._market!==undefined||t.party_id){if(transporterParty(t)&&transportRef(t))d.values.LR_NUMBER=transportRef(t);}d.paths.push(path);
 }return groups;
}
function docCategory(v){const norm=x=>clean(x).normalize('NFKD').replace(/[\u0300-\u036f]/g,'');const a=norm(v.CONSIGNOR),b=norm(v.CONSIGNEE);if(!a||!b)return 'REVIEW REQUIRED';const x=/\bhaier\b/i.test(a),y=/\bhaier\b/i.test(b);return x&&y?'HAIER TO HAIER':x?'HAIER TO OTHER':y?'OTHER TO HAIER':'REVIEW REQUIRED';}
function docPanel(t){const ds=documentGroups(t);if(!ds.length)return '<div class="full mini">No uploaded POD documents.</div>';const haier=!t._market&&/\bhaier\b/i.test(tripParty(t)?.name||'');const totals=['QTY','WEIGHT','PACKING_DAMAGE_QTY','SHORT_QTY'].map(k=>{const known=ds.filter(d=>d.values[k]!==''&&Number.isFinite(Number(d.values[k])));return `${docFields.find(f=>f[0]===k)[1]}: ${known.length?known.reduce((a,d)=>a+Number(d.values[k]),0):'—'}${known.length<ds.length?' (incomplete)':''}`});const cats=new Set(ds.map(d=>docCategory(d.values)));return `<div class="full pod-doc-panel"><div class="pod-doc-summary"><b>${ds.length} POD(s)</b> · ${totals.map(esc).join(' · ')}${haier?`<br><b>Trip category: ${cats.size===1?esc([...cats][0]):'REVIEW REQUIRED — mixed categories'}</b>`:''}</div>${ds.map((d,i)=>`<details class="pod-doc-detail" ${i===0?'open':''}><summary>POD ${i+1} · ${d.paths.length} page(s) · ${esc(d.values.LR_NUMBER||'LR not entered')}${haier?' · '+esc(docCategory(d.values)):''}</summary><div class="grid2 pod-popup-grid">${docFields.map(([k,label])=>popupField(label,`podDoc_${d.slot}_${k}`,d.values[k],k==='LR_DATE'?'date':['QTY','WEIGHT','PACKING_DAMAGE_QTY','SHORT_QTY'].includes(k)?'number':'text',k==='WEIGHT'?'min="0" step="any"':['QTY','PACKING_DAMAGE_QTY','SHORT_QTY'].includes(k)?'min="0" step="1"':'')).join('')}</div><div class="footer"><button class="btn" onclick="window.EktaPOD.viewDocumentGroup('${esc(t.id)}',${d.slot})">View POD</button><button class="btn" onclick="window.EktaPOD.downloadDocumentGroup('${esc(t.id)}',${d.slot})">Download PDF</button><button class="btn green" onclick="window.EktaPOD.saveDocumentFields('${esc(t.id)}',${d.slot},this)">Save POD ${i+1}</button></div></details>`).join('')}</div>`;}
async function saveDocumentFields(id,slot,button){const t=trips.find(x=>String(x.id)===String(id));if(!t)return;button.disabled=true;try{const d=documentGroups(t).find(x=>x.slot===slot);if(!d)throw Error('Document missing');const values={};for(const [k] of docFields){const v=clean($(`podDoc_${slot}_${k}`).value).toUpperCase();if(/[\[\]\r\n]/.test(v))throw Error('Remove brackets and line breaks');if(['QTY','WEIGHT','PACKING_DAMAGE_QTY','SHORT_QTY'].includes(k)&&v!==''&&(!Number.isFinite(Number(v))||Number(v)<0||(k!=='WEIGHT'&&!Number.isInteger(Number(v)))))throw Error('Invalid quantity or weight');values[k]=v;}let notes=t.notes||'';for(const [k] of docFields)notes=putNote(notes,`POD_${k}_DOC_${slot}`,values[k]);const ds=documentGroups({...t,notes});const haier=!t._market&&/\bhaier\b/i.test(tripParty(t)?.name||'');if(haier){const cats=new Set(ds.map(x=>docCategory(x.values)));notes=putNote(notes,'POD_TRIP_CATEGORY',cats.size===1?[...cats][0]:'REVIEW REQUIRED');}let q=S.from(tableFor(t)).update({notes}).eq('id',id);q=t.notes==null?q.is('notes',null):q.eq('notes',t.notes);const r=await q.select('id');if(r.error)throw r.error;if(!r.data?.length)throw Error('Trip changed elsewhere. Refresh and retry.');t.notes=notes;render();openTrip(id);alert('POD details saved.');}catch(e){alert('POD save failed: '+e.message);}finally{button.disabled=false;}}

function openTrip(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 const tr=tripTruck(t),p=tripParty(t),market=!!t._market;
 const ld=loadingDetentionDays(t),ud=unloadingDetentionDays(t);
 const field=(label,id,value,type="text",extra="")=>popupField(label,id,value,type,extra);
 const read=(label,value)=>`<div class="field"><label>${label}</label><input readonly value="${esc(value??"—")}"></div>`;
 $("podTripTitle").textContent=`POD Trip — ${t.trip_number||""}`;
 $("podTripBody").innerHTML=`<div class="grid2 pod-popup-grid">
 <div class="pod-popup-section full">Trip & Party Details</div>
 ${market?read("Trip No.",t.trip_number):field("Trip No.","podEditTripNo",t.trip_number)}
 ${market?read("Truck",tr?.truck_number):popupSelect("Truck","podEditTruck",trucks.map(x=>({id:x.id,name:x.truck_number||"Truck"})).sort((a,b)=>a.name.localeCompare(b.name)),t.truck_id)}
 ${market?read("Party / Client",p?.name):popupSelect("Party / Client","podEditParty",parties.map(x=>({id:x.id,name:x.name||"Party"})).sort((a,b)=>a.name.localeCompare(b.name)),t.party_id)}
 <div class="field"><label>Party Type / Zone</label><input id="podEditPartyTypeZone" readonly value="${esc((p?.party_type||"—")+" / "+(p?.zone||"—"))}"></div>
 ${market?read("Loading Date",fmt(t.loading_date)):field("Loading Date","podEditLoadingDate",dateOnly(t.loading_date),"date")}
 ${read("Program Date",fmt(t.program_date))}
 ${market?read("LR Number",displayLRNumber(t)):field("LR Number","podEditLRNumber",displayLRNumber(t))}
 <div class="pod-popup-section full">Document-wise POD Details</div>
 ${docPanel(t)}
 <div class="pod-popup-section full">Legacy Trip Material Details (existing fields)</div>
 ${podMaterialInput(t,"POD_VEHICLE_TYPE","podMaterialVehicleType","Vehicle Type")}
 ${podMaterialInput(t,"POD_QTY","podMaterialQty","Qty",true)}
 ${podMaterialInput(t,"POD_INVOICE_NO","podMaterialInvoice","Invoice No.")}
 ${podMaterialInput(t,"POD_PACKING_DAMAGE_QTY","podMaterialDamage","Packing Damage Qty",true)}
 ${podMaterialInput(t,"POD_SHORT_QTY","podMaterialShort","Short Qty",true)}
 <div class="pod-popup-empty" aria-hidden="true"></div>
 <div class="pod-popup-section full">Trip Movement & Route</div>
 ${market?read("Reporting Date",fmt(t.reporting_date)):field("Reporting Date","podEditReportingDate",dateOnly(t.reporting_date),"date")}
 ${market?read("Unloading Date",fmt(t.unloading_date||t.end_date)):field("Unloading Date","podEditUnloadingDate",dateOnly(t.unloading_date||t.end_date),"date")}
 ${market?read("From",t.loading_point||t.from_location):field("From","podEditFrom",t.loading_point||t.from_location)}
 ${market?read("To",t.destination||t.to_location):field("To","podEditTo",t.destination||t.to_location)}
 <div class="pod-popup-section full">Charges & Detention</div>
 ${read("Loading Detention Days",ld)}
 ${market?read("Loading Detention ₹",loadingDetentionCharge(t)):field("Loading Detention ₹","podEditLoadDet",loadingDetentionCharge(t),"number",'min="0" step="0.01"')}
 ${read("Unloading Detention Days",ud)}
 ${market?read("Unloading Detention ₹",unloadingDetentionCharge(t)):field("Unloading Detention ₹","podEditUnloadDet",unloadingDetentionCharge(t),"number",'min="0" step="0.01"')}
 ${unloadingPanel(t)}
 ${market?read("Unloading Charge ₹",unloadingCharge(t)):field("Unloading Charge ₹","podEditUnloadingCharge",unloadingCharge(t),"number",'min="0" step="0.01"')}
 ${market?read("Other ₹",num(t.other_charge??getNote(t.notes,"OTHER_CHARGE"))):field("Other ₹","podEditOther",num(t.other_charge??getNote(t.notes,"OTHER_CHARGE")),"number",'min="0" step="0.01"')}
 ${market?read("NGT ₹",ngtAmount(t)):field("NGT ₹","podEditNGT",ngtAmount(t),"number",'min="0" step="0.01"')}
 <div class="pod-popup-section full">POD & Courier Details</div>
 ${read("POD Status",podStatus(t))}
 ${market?read("POD Received Date",fmt(podReceivedDate(t))):field("POD Received Date","podEditPODReceivedDate",dateOnly(podReceivedDate(t)),"date")}
 ${market?read("Courier Name",courierName(t)):field("Courier Name","podEditCourierName",courierName(t))}
 ${market?read("AWB / Tracking No.",courierAwb(t)):field("AWB / Tracking No.","podEditCourierAwb",courierAwb(t))}
 ${market?read("Courier Date",fmt(courierDate(t))):field("Courier Date","podEditCourierDate",dateOnly(courierDate(t)),"date")}
 ${market?read("Courier Delivered Date",fmt(courierDeliveredDate(t))):field("Courier Delivered Date","podEditCourierDeliveredDate",dateOnly(courierDeliveredDate(t)),"date")}
 </div><div class="footer" style="align-items:center;flex-wrap:wrap">
 ${podActionsCell(t)}<span id="podMaterialMessage" class="mini">Blank material quantities mean not reported.</span>
 <button class="btn" onclick="window.EktaPOD.closeModal('podTripModal')">Cancel / Close</button>
 ${market?`<button id="podMaterialSave" class="btn green" onclick="window.EktaPOD.savePODMaterial('${esc(t.id)}')">Save Material Details</button>`:`<button id="podPopupSave" class="btn green" onclick="window.EktaPOD.savePopupTrip('${esc(t.id)}')">Save All Details</button>`}
 </div>`;
 for(const d of documentGroups(t))attachVehicleLookup($(`podDoc_${d.slot}_VEHICLE`),t);
 $("podTripModal").classList.add("show");
}
async function savePopupTrip(id){
 const btn=$("podPopupSave");if(btn)btn.disabled=true;
 try{await saveInlineEdit(id)}finally{if(btn&&document.contains(btn))btn.disabled=false}
}
function closeModal(id){if(id==="podUploadModal"&&(ocrBusy||podSaving))return;if(id==="podUploadModal"){replacement=null;releasePodPreview();}$(id)?.classList.remove("show")}
function shiftDate(n){}
function setToday(){}
async function refresh(){await loadAll()}
function scrollPage(direction){$("podModule")?.scrollBy({top:Math.max(320,Math.round(window.innerHeight*.72))*Number(direction||1),behavior:"smooth"})}


function showAllDates(){
 $("podFromDate").value="";$("podToDate").value="";
 render();
}

async function closePOD(){
 closePODPreview();
 closeModal("podMissingModal");closeModal("podQuickModal");
 closeModal("podTripModal");document.body.style.overflow="";
 try{
  if(typeof window.loadDefaultDashboardHome==="function"){await window.loadDefaultDashboardHome();return}
  if(typeof window.loadModule==="function"){await window.loadModule("dashboard-home.html");return}
  if($("podModule"))$("podModule").style.display="none";
 }catch(err){
  console.error("[EKTA POD] Dashboard return failed:",err);
  if($("podModule"))$("podModule").style.display="none";
 }
}


document.addEventListener("keydown",function(e){
 if(e.key==="Escape"&&$("podPreviewModal")){e.preventDefault();closePODPreview();return;}
 if(e.key==="Escape"&&$("podMissingModal")?.classList.contains("show")){e.preventDefault();if(!quickBusy)closeModal("podMissingModal");return;}
 if(e.key==="Escape"&&$("podQuickModal")?.classList.contains("show")){e.preventDefault();closeModal("podQuickModal");return;}
 if(!["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"].includes(e.key)||e.altKey||e.ctrlKey||e.metaKey)return;
 if(!$("podModule")||$("podModule").style.display==="none")return;
 if(document.querySelector(".modal.show"))return;
 if(e.target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"]'))return;
 const table=document.querySelector("#podModule .tablewrap"),page=$("podModule");
 if(e.key==="ArrowLeft"||e.key==="ArrowRight"){
  if(!table||table.scrollWidth<=table.clientWidth)return;
  e.preventDefault();table.scrollBy({left:e.key==="ArrowRight"?190:-190,behavior:"smooth"});
 }else{e.preventDefault();page.scrollBy({top:e.key==="ArrowDown"?140:-140,behavior:"smooth"})}
});
document.addEventListener("mousedown",function(e){
 if(!podEditingTripId)return;

 const row=document.querySelector(`[data-pod-edit-row="${CSS.escape(String(podEditingTripId))}"]`);
 if(!row)return;

 if(row.contains(e.target))return;
 if(e.target.closest(".modal"))return;
 if(e.target.closest(".scrollctl"))return;

 // Navigation / filter / POD action buttons should not unexpectedly end edit mode.
 if(e.target.closest(".toolbar,.actions,.pod-actions"))return;

 if(window.__podEditDirty){
  const id=podEditingTripId;
  setTimeout(()=>saveInlineEdit(id),0);
 }else{
  podEditingTripId=null;
  render();
 }
});

window.EktaPOD={replacePOD,submitMissingRemark,openQuickReceiving,quickSelect,quickSearch,quickSave,viewDocumentGroup,downloadDocumentGroup,selectStatus,selectFinance,showPendingMapping,saveDocumentFields,init:()=>{},render,refresh,openNGTRate,saveNGTRate,shiftDate,setToday,showAllDates,openPODUpload,savePODDocument,queuePODFiles,removeQueuedPOD,chooseMorePOD,downloadAllPODs,viewAllPODs,viewPOD,downloadPOD,saveDirectField,markEditDirty,handleRowDoubleClick,openTrip,savePODMaterial,savePopupTrip,openInlineEdit,cancelInlineEdit,saveInlineEdit,refreshEditDerived,closeModal,closePOD,scrollPage};

async function init(){
 if(!$("podModule"))return;
 const params=new URLSearchParams(window.location.search);
 const embedded=params.get("ledger_embed")==="1";
 if(embedded){
  $("podModule").style.display="none";
  document.body.style.background="#eef3f8";
  const back=document.createElement("button");back.textContent="Back to Party Ledger";back.style.cssText="position:fixed;bottom:8px;right:8px;padding:10px;z-index:2147483647;background:#173653;color:white;border:0;border-radius:6px;cursor:pointer";back.onclick=()=>{if(!ocrBusy&&!podSaving)window.close()};document.body.append(back);
  const tripId=params.get("trip_id");
  await loadAll();
  if(tripId){
   if(!trips.some(t=>String(t.id)===String(tripId))){
    document.body.insertAdjacentHTML("beforeend",'<p style="padding:25px;color:#b91c1c">POD Trip not found or cannot be loaded.</p>');
   }else if(params.get("ledger_action")==="view") { await viewAllPODs(tripId); } else openPODUpload(tripId);
  }
  return;
 }
 document.body.style.overflow="hidden";$("podFromDate").value="";$("podToDate").value="";await loadAll();
}
// Courier dispatch: separate from accounting and POD OCR.
let courierAddresses=[], courierHistory=[], courierItems=[], courierPreview=[], courierBusy=false;
const courierParties=()=>parties.filter(p=>clean(p.party_type).toLowerCase().replace(/[^a-z]/g,'')==='transporter');
const ckey=v=>clean(v).toLowerCase().replace(/\s+/g,' ');
async function courierRead(table){let out=[];for(let i=0;;i+=500){const r=await S.from(table).select('*').order(table==='pod_courier_items'?'trip_id':table==='pod_courier_addresses'?'party_id':'id').range(i,i+499);if(r.error)throw r.error;out.push(...r.data);if(r.data.length<500)return out;}}
function courierMessage(s){$('courierMsg').textContent=s;}
let courierSenderBusy=false;
async function courierSenderLoad(){
 $('courierSender').value='';
 const r=await S.from('pod_courier_sender_settings').select('sender').eq('id',1).maybeSingle();
 if(r.error)throw r.error;
 $('courierSender').value=r.data?.sender||'';
}
function courierSenderOpen(){ $('courierSenderPopup').hidden=false; $('courierSenderEdit').value=$('courierSender').value; $('courierSenderStatus').textContent=''; $('courierSenderEdit').focus(); }
function courierSenderClose(){if(!courierSenderBusy)$('courierSenderPopup').hidden=true;}
async function courierSenderSave(){if(courierSenderBusy)return;const sender=clean($('courierSenderEdit').value);if(!sender){$('courierSenderStatus').textContent='Enter sender address and contact number.';return;}courierSenderBusy=true;$('courierSenderSave').disabled=true;try{const r=await S.from('pod_courier_sender_settings').upsert({id:1,sender}).select('sender').single();if(r.error||r.data?.sender!==sender)throw r.error||Error('Save not confirmed');$('courierSender').value=r.data.sender;$('courierSenderPopup').hidden=true;courierMessage('Permanent sender address saved.');}catch(e){$('courierSenderStatus').textContent='Save failed: '+e.message;}finally{courierSenderBusy=false;$('courierSenderSave').disabled=false;}}
function courierSearchParty(field){
 if($('courierParty').value){$('courierParty').value='';$(field==='code'?'courierSearchName':'courierSearchCode').value='';$('courierSelectedParty').textContent='Select a matching transporter.';courierRender();}
 const code=ckey($('courierSearchCode').value),name=ckey($('courierSearchName').value),host=$('courierSearchResults');
 host.replaceChildren();host.hidden=!(code||name);
 if(!code&&!name)return;
 const matches=courierParties().filter(p=>(!code||ckey(p.party_code).includes(code))&&(!name||ckey([p.name,p.city].join(' ')).includes(name))).sort((a,b)=>Number(ckey(b.party_code)===code)-Number(ckey(a.party_code)===code)||clean(a.name).localeCompare(clean(b.name)));
 if(!matches.length){host.textContent='No matching transporter / branch';return;}
 for(const p of matches){const b=document.createElement('button');b.type='button';b.textContent=[p.party_code,p.name,p.city].filter(Boolean).join(' · ');b.onclick=()=>{if(courierBusy)return;$('courierParty').value=String(p.id);$('courierSearchCode').value=clean(p.party_code);$('courierSearchName').value=clean(p.name);$('courierSelectedParty').textContent='Selected: '+b.textContent;host.hidden=true;courierRender();};host.append(b);}
}
async function courierOpen(){ $('courierModal').classList.add('show'); $('courierModal').querySelector('.mb').focus(); $('courierDate').value=today(); $('courierParty').value=''; $('courierSearchCode').value=''; $('courierSearchName').value=''; $('courierSearchResults').hidden=true; $('courierSearchResults').replaceChildren(); $('courierSelectedParty').textContent='Search by code or name and select a transporter.'; await courierReload(); try{await courierSenderLoad();}catch(e){courierMessage('Sender settings unavailable: '+e.message);} }
async function courierReload(){try{[courierAddresses,courierHistory,courierItems]=await Promise.all(['pod_courier_addresses','pod_courier_dispatches','pod_courier_items'].map(courierRead));courierMessage('');courierRender();}catch(e){courierMessage('Courier setup/read failed: '+e.message);$('courierTrips').innerHTML='';$('courierSave').disabled=true;}}
function courierRender(){const id=$('courierParty').value,a=courierAddresses.find(x=>x.party_id===id);$('courierAddress').value=a?.address||'';$('courierPhone').value=a?.phone||'';const used=new Set(courierItems.map(x=>x.trip_id));const eligible=podRecords().filter(t=>!t._market&&String(t.party_id)===id&&['RECEIVED','VERIFIED'].includes(podStatus(t))&&!used.has(t.id));$('courierTrips').innerHTML=eligible.map(t=>`<tr><td><input type="checkbox" class="courierPick" value="${esc(t.id)}"></td><td>${esc(tripTruck(t)?.truck_number)}</td><td>${esc(t.from_location)} → ${esc(t.to_location)}</td><td>${esc(fmt(t.loading_date))}</td><td><input type="number" min="1" value="${Math.max(1,documentGroups(t).length)}" data-count="${esc(t.id)}" style="width:65px"></td></tr>`).join('')||'<tr><td colspan="5">No eligible undispatched trips</td></tr>';$('courierSave').disabled=!eligible.length;$('courierHistory').innerHTML=courierHistory.slice().sort((a,b)=>b.created_at.localeCompare(a.created_at)).map(h=>`<tr><td>${esc(h.dispatch_date)}</td><td>${esc(h.recipient)}</td><td>${courierItems.filter(i=>i.dispatch_id===h.id).reduce((n,i)=>n+i.pod_count,0)}</td><td>${esc(h.docket||'—')}</td><td><button class="btn" onclick="EktaCourier.print('${esc(h.id)}')">Reprint</button></td></tr>`).join('');}
async function courierAddressSave(){try{const id=$('courierParty').value,address=clean($('courierAddress').value);if(!id||!address)throw Error('Select transporter and enter address');const r=await S.from('pod_courier_addresses').upsert({party_id:id,address,phone:clean($('courierPhone').value),updated_at:new Date().toISOString()}).select();if(r.error||!r.data?.length)throw r.error||Error('Save not confirmed');await courierReload();courierMessage('Address saved');}catch(e){courierMessage(e.message);}}
function courierValidate(){
 for(const r of courierPreview){r.reason=!r.address?'Address missing':!r.p?(r.codeError||'Enter party code'):courierPreview.filter(x=>x.p?.id===r.p.id).length>1?'Duplicate party selection':'';}
 for(const [i,r] of courierPreview.entries()){const status=$('courierResult'+i);if(status)status.textContent=r.reason||(r.suggested?'Suggested — review':courierAddresses.some(a=>a.party_id===r.p.id)?'Update existing':'Ready');}
 $('courierImportSave').disabled=!courierPreview.some(r=>!r.reason);courierMessage(`${courierPreview.filter(r=>!r.reason).length} ready / ${courierPreview.length} rows. Review and save matched addresses.`);
}
function courierImportRender(){
 $('courierImportRows').innerHTML=courierPreview.map((r,i)=>`<tr><td>${r.row}</td><td>${esc(r.name)}</td><td><input class="courierCode" aria-label="Party code row ${r.row}" value="${esc(r.code??r.p?.party_code??'')}" oninput="EktaCourier.code(${i},this.value)" autocomplete="off"></td><td id="courierPartyMatch${i}"></td><td>${esc(r.address)}<br>${esc(r.phone)}</td><td id="courierResult${i}"></td></tr>`).join('');
 courierPreview.forEach((r,i)=>courierMatchDisplay(i));courierValidate();
}
function courierMatchDisplay(i){const r=courierPreview[i],el=$('courierPartyMatch'+i);if(!el)return;el.innerHTML=r.p?esc(r.p.name)+' · '+esc(r.p.city):r.choices?.length>1?`<select aria-label="Choose branch" onchange="EktaCourier.match(${i},this.value)"><option value="">Choose branch</option>${r.choices.map(p=>`<option value="${esc(p.id)}">${esc(p.name)} · ${esc(p.city)}</option>`).join('')}</select>`:'—';}
function courierCode(i,value){const r=courierPreview[i];if(!r)return;r.code=value;r.suggested=false;r.choices=courierParties().filter(p=>clean(value)&&ckey(p.party_code)===ckey(value));r.p=r.choices.length===1?r.choices[0]:null;r.codeError=r.choices.length>1?'Choose branch':clean(value)?'Code not found':'Enter party code';courierMatchDisplay(i);courierValidate();}
function courierMatch(i,id){const r=courierPreview[i];if(!r)return;r.p=(r.choices||[]).find(p=>String(p.id)===id)||null;courierValidate();}
function courierKeys(e){if(!$('courierSenderPopup')?.hidden){e.stopImmediatePropagation();if(e.key==='Escape'){e.preventDefault();courierSenderClose();}if(e.key==='Tab'){const f=[...$('courierSenderPopup').querySelectorAll('textarea,button')].filter(x=>!x.disabled);if((e.shiftKey&&e.target===f[0])||(!e.shiftKey&&e.target===f.at(-1))){e.preventDefault();(e.shiftKey?f.at(-1):f[0]).focus();}}return;}const m=$('courierModal');if(!m?.classList.contains('show'))return;const keys=['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','PageUp','PageDown','Home','End','Tab','Enter',' '];if(!keys.includes(e.key))return;const t=e.target,inside=m.contains(t);e.stopImmediatePropagation();if(inside&&t.matches?.('.courierCode')&&['ArrowUp','ArrowDown','Enter'].includes(e.key)){e.preventDefault();const inputs=[...m.querySelectorAll('.courierCode')],next=inputs[inputs.indexOf(t)+(e.key==='ArrowUp'?-1:1)];if(next){next.focus();next.select();}return;}if(e.key==='Tab'){const f=[...m.querySelectorAll('button,input,select,textarea,summary,[tabindex="0"]')].filter(x=>!x.disabled&&x.getClientRects().length);if(f.length&&(!inside||(!e.shiftKey&&t===f.at(-1))||(e.shiftKey&&t===f[0]))){e.preventDefault();(e.shiftKey?f.at(-1):f[0]).focus();}return;}if(inside&&t.matches?.('input,select,textarea,button,summary'))return;if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(e.key)){e.preventDefault();const b=m.querySelector('.mb');if(e.key==='Home')b.scrollTop=0;else if(e.key==='End')b.scrollTop=b.scrollHeight;else b.scrollBy({top:(['ArrowUp','PageUp'].includes(e.key)?-1:1)*(e.key.startsWith('Arrow')?65:b.clientHeight*.8)});}else if(!inside)e.preventDefault();}
window.addEventListener('keydown',courierKeys,true);
function courierMatchName(v){return ckey(v).replace(/^\d+\s*[-.:]?\s*/, '').replace(/\([^)]*\)/g,' ').replace(/\br\s*\/\s*l\b/g,'roadline').replace(/\broad\s*lines?\b/g,'roadline').replace(/\broadlines\b/g,'roadline').replace(/\btransport(?:ation)?\b/g,'tpt').replace(/\blogistics\b/g,'logistic').replace(/[^a-z0-9]+/g,' ').trim();}
function courierSuggest(name,city,code){
 const n=courierMatchName(name), pool=courierParties().filter(p=>!city||ckey(p.city)===ckey(city));
 if(code){const choices=pool.filter(p=>ckey(p.party_code)===ckey(code));return {code,choices,p:choices.length===1?choices[0]:null,codeError:choices.length>1?'Choose branch':'Code not found'};}
 if(!n)return {};
 const scored=pool.map(p=>{const a=courierMatchName(p.name),b=courierMatchName(p.name+' '+(p.city||''));const score=[a,b].reduce((best,x)=>{if(!x)return best;if(x===n)return 100;const nt=n.split(' '),xt=x.split(' ');const common=nt.filter(t=>xt.includes(t)).length;return Math.max(best,common>=2?80*common/Math.max(nt.length,xt.length):0);},0);return {p,score};}).sort((a,b)=>b.score-a.score);
 const top=scored[0];if(!top||top.score<65)return {};
 const close=scored.filter(x=>x.score>=top.score-8);if(close.length!==1)return {codeError:'Multiple name matches — enter code'};
 return {p:top.p,code:top.p.party_code,suggested:true};
}
async function courierImport(){try{courierPreview=[];$('courierImportRows').innerHTML='';$('courierImportSave').disabled=true;const f=$('courierFile').files[0];if(!f||!window.XLSX)throw Error('Select Excel file; Excel reader must be available');const w=XLSX.read(await f.arrayBuffer(),{type:'array'});const sheet=w.SheetNames.find(n=>ckey(n)==='sheet2')||w.SheetNames[0];const rows=XLSX.utils.sheet_to_json(w.Sheets[sheet],{defval:'',raw:false});courierPreview=rows.map((r,i)=>{const m=Object.fromEntries(Object.entries(r).map(([k,v])=>[ckey(k).replace(/[^a-z]/g,''),clean(v)]));const code=m.partycode||m.code,city=m.city||m.branch,name=m.transporter||m.transportername||m.partyname||'';const match=courierSuggest(name,city,code);return {row:i+2,name,...match,address:[m.address,m.pincode].filter(Boolean).join(', '),phone:m.contacts||m.contact||m.mobile||m.phone||''};}).filter(r=>r.name||r.address||r.phone);if(!courierPreview.length)throw Error('No address rows found');courierImportRender();}catch(e){$('courierImportSave').disabled=true;courierMessage(e.message);}}
async function courierImportSave(){try{const rows=courierPreview.filter(r=>!r.reason).map(r=>({party_id:r.p.id,address:r.address,phone:r.phone,updated_at:new Date().toISOString()}));if(!rows.length||!confirm('Save '+rows.length+' matched addresses, including replacements?'))return;const r=await S.from('pod_courier_addresses').upsert(rows).select();if(r.error||r.data?.length!==rows.length)throw r.error||Error('Import not confirmed');courierPreview=courierPreview.filter(r=>r.reason);await courierReload();courierImportRender();courierMessage('Saved '+rows.length+' addresses. '+courierPreview.length+' rows still pending.');}catch(e){courierMessage(e.message);}}
async function courierSave(){if(courierBusy)return;courierBusy=true;$('courierSave').disabled=true;try{const p=courierParties().find(p=>p.id===$('courierParty').value),a=courierAddresses.find(a=>a.party_id===p?.id),sender=clean($('courierSender').value);if(!p||!a||!sender||!$('courierDate').value)throw Error('Save recipient address and enter sender address/date first');if(clean($('courierAddress').value)!==a.address||clean($('courierPhone').value)!==clean(a.phone))throw Error('Save address changes first');const items=[...document.querySelectorAll('.courierPick:checked')].map(e=>{const t=trips.find(t=>t.id===e.value),n=Number(document.querySelector(`[data-count="${e.value}"]`).value);if(!Number.isInteger(n)||n<1)throw Error('Invalid physical POD count');return {trip_id:t.id,vehicle:tripTruck(t)?.truck_number||'',origin:t.from_location||'',destination:t.to_location||'',program_date:dateOnly(t.program_date),pod_count:n};});if(!items.length||items.some(i=>!i.vehicle))throw Error('Select valid POD trips');if(!confirm('Confirm physical dispatch of '+items.reduce((n,i)=>n+i.pod_count,0)+' PODs?'))return;const r=await S.rpc('save_pod_courier_dispatch',{p_header:{party_id:p.id,recipient:p.name,address:a.address,phone:a.phone,sender,courier:clean($('courierCompany').value),docket:clean($('courierDocket').value),dispatch_date:$('courierDate').value},p_items:items});if(r.error||!r.data)throw r.error||Error('Dispatch not confirmed');await courierReload();courierMessage('Dispatch saved. Use Reprint for receipt and label.');}catch(e){courierMessage(e.message);}finally{courierBusy=false;$('courierSave').disabled=false;}}
function courierPrint(id){const h=courierHistory.find(x=>x.id===id),items=courierItems.filter(x=>x.dispatch_id===id);if(!h||!items.length)return;const w=window.open('','_blank');if(!w){courierMessage('Allow print popup');return;}w.document.write(`<html><head><title>POD Dispatch</title><style>body{font:13px Arial;color:#111;margin:24px}h2,h3{text-align:center}table{border-collapse:collapse;width:100%}td,th{border:1px solid #444;padding:7px;text-align:left}.label{box-sizing:border-box;width:100mm;max-width:100%;border:1.5px solid #111;padding:4mm;margin-top:8mm;break-inside:avoid;page-break-inside:avoid;white-space:pre-line;overflow-wrap:anywhere;word-break:normal;font:12px/1.4 Arial,sans-serif;text-align:left}.label hr{border:0;border-top:1px solid #999;margin:2mm 0} @media print{button{display:none}}</style></head><body><button onclick="window.print()">Print</button><h2>EKTA TRANSPORT</h2><h3>POD DISPATCH RECEIPT</h3><p>Ref: ${esc(h.id)} | Date: ${esc(h.dispatch_date)}</p><p>To: ${esc(h.recipient)} | Courier: ${esc(h.courier||'—')} | Docket: ${esc(h.docket||'—')}</p><table><tr><th>Sr.</th><th>Vehicle</th><th>From</th><th>To</th><th>Loading Date</th><th>PODs</th></tr>${items.map((i,n)=>`<tr><td>${n+1}</td><td>${esc(i.vehicle)}</td><td>${esc(i.origin)}</td><td>${esc(i.destination)}</td><td>${esc(dateOnly(trips.find(t=>String(t.id)===String(i.trip_id))?.loading_date)||"—")}</td><td>${i.pod_count}</td></tr>`).join('')}</table><p>Total PODs: ${items.reduce((n,i)=>n+i.pod_count,0)}</p><p>Prepared by: ____________ &nbsp; Received by: ____________</p><div class="label"><b>TO: ${esc(h.recipient)}</b>\n${esc(h.address)}\nMobile: ${esc(h.phone||'—')}\n<hr><b>FROM: EKTA TRANSPORT</b>\n${esc(h.sender)}\n<hr>Ref: ${esc(h.id)}</div></body></html>`);w.document.close();w.focus();}
window.EktaCourier={senderOpen:courierSenderOpen,senderClose:courierSenderClose,senderSave:courierSenderSave,open:courierOpen,searchParty:courierSearchParty,render:courierRender,addressSave:courierAddressSave,importPreview:courierImport,code:courierCode,match:courierMatch,importSave:courierImportSave,save:courierSave,print:courierPrint};

init();
})();