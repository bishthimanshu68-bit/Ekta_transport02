/* EKTA TRANSPORT — PARTY LEDGER STEP 1: manual billing freight and invoice preview.
   Existing trips are read-only. Adjustments persist in party_trip_billing_rates. */
(function(){'use strict';
// Billing-only vehicle size normalization; preserve unknown categories and issued invoices.
function billingSize(value){return [...new Set(String(value??'').split(/\s*\/\s*/).map(s=>{const m=s.trim().match(/^(32|34)\s*(?:[- ]?\s*(?:FT\.?|FEET|FOOT|['′])\s*)?(?:[- ]?\s*(?:SXL(?:-N)?|HQ))?$/i);return m?m[1]+'HQ':s.trim();}))].join(' / ');}
const $=id=>document.getElementById(id),S=()=>window.supabaseClient;
let parties=[],trips=[],trucks=[],overrides={},type='Billing Client',selected=null,loading=false,rateTableReady=true,selectedTrips=new Set(),statusFilter='all',dropdownOpen=false,dropdownIndex=0,invoiceTripIds=new Set(),manualIssuedPods=new Map(),statementSearch='',summarySelection=null,haierVerified={},haierVerificationAvailable=false,haierSaving=new Set();
 const searchText=v=>String(v??'').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/haier/g,'hair').replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
 const matches=(q,fields)=>searchText(q).split(' ').filter(Boolean).every(term=>searchText(fields.join(' ')).includes(term));
const norm=v=>String(v??'').trim().toLowerCase(),safe=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=v=>'₹'+Number(v||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
// Cache exact note lookups by immutable source text; edits naturally use a new key.
const noteCache=new Map(), notePatterns=new Map();
const note=(s,k)=>{const raw=String(s||'');if(!raw)return '';let m=noteCache.get(raw);if(!m){if(noteCache.size>=5000)noteCache.clear();m=new Map();noteCache.set(raw,m);}if(m.has(k))return m.get(k);let re=notePatterns.get(k);if(!re){re=new RegExp('\\[TRACKING:'+k+'=([^\\]]+)\\]','i');notePatterns.set(k,re);}const v=raw.match(re)?.[1]||'';m.set(k,v);return v;};
const validTrip=t=>!!(t.loading_date||t.lr_date||note(t.notes,'LOADING_DATE'))&&norm(t.trip_status)!=='cancelled';
const ready=t=>['received','verified'].includes(norm(note(t.notes,'POD_STATUS')))&&norm(note(t.notes,'POD_SENT'))==='yes';
let billingRateMaster=[], billingInvoiceCheckOK=false, billingRateError="";
const routeKey=v=>norm(v).replace(/\s+/g,' ');
let indexedRatesSource=null,indexedRates=new Map();
function rateCandidates(id){if(indexedRatesSource!==billingRateMaster){indexedRatesSource=billingRateMaster;indexedRates=new Map();for(const r of billingRateMaster){const k=String(r.party_id);if(!indexedRates.has(k))indexedRates.set(k,[]);indexedRates.get(k).push(r);}}return indexedRates.get(String(id))||[];}
function automaticBillingRate(t){
 if(!billingInvoiceCheckOK||!rateTableReady||invoiceTripIds.has(String(t.id))||!validTrip(t))return 0;
 const p=parties.find(x=>String(x.id)===String(t.party_id));
 if(!p||workingParty(p)||norm(p.party_type)!=='billing client')return 0;
 const from=routeKey(t.loading_point||t.from_location),to=routeKey(t.destination||t.to_location);
 const date=ledgerDate(t.loading_date)||ledgerDate(t.lr_date)||ledgerDate(note(t.notes,'LOADING_DATE'));
 if(!from||!to||!date)return 0;
 let book='standard';
 if(/haier/i.test(p.name||'')){
  const route=haierVerified[String(t.id)]||haierRoute(t);
  if(!['haier','other'].includes(route))return 0;
  book=route==='haier'?'haier_to_haier':'haier_to_other';
 }
 const candidates=rateCandidates(t.party_id).filter(r=>String(r.party_id)===String(t.party_id)&&routeKey(r.from_location)===from&&routeKey(r.destination)===to&&(!r.status||norm(r.status)==='active')&&norm(r.rate_type||'STANDARD')===book&&(!r.effective_from||String(r.effective_from).slice(0,10)<=date)&&(!r.effective_to||String(r.effective_to).slice(0,10)>=date)&&Number(r.rate)>0);
 const category=r=>norm(r.vehicle_category).replace(/\s+/g,'');
 const sized=candidates.filter(r=>/^(?:34ft(?:sxl(?:-n)?|hq(?:-8\.5t)?)?|34feet|34foot|34)$/.test(category(r)));
 const marketSize=norm(t.vehicle_category).replace(/\s+/g,'');const marketMatches=candidates.filter(r=>category(r)===marketSize);const eligible=t._market?(marketMatches.length?marketMatches:candidates.filter(r=>['','rate','newrate'].includes(category(r)))):sized.length?sized:candidates.filter(r=>['','rate','newrate'].includes(category(r)));
 const latest=eligible.reduce((d,r)=>String(r.effective_from||'')>d?String(r.effective_from||''):d,'');
 const amounts=[...new Set(eligible.filter(r=>String(r.effective_from||'')===latest).map(r=>Number(r.rate)))];
 return amounts.length===1?amounts[0]:0;
}
const rate=t=>{const saved=note(t.notes,'BILLING_FREIGHT');if(isHaierTrip(t)&&saved!==''&&Number(saved)>0)return Number(saved);if(Object.prototype.hasOwnProperty.call(overrides,t.id)&&Number(overrides[t.id].freight_amount)!==0)return Number(overrides[t.id].freight_amount);const existing=Number(t.freight_amount||t.revenue||0);return Number.isFinite(existing)&&existing!==0?existing:automaticBillingRate(t);};
 const isHaierTrip=t=>/\bHAIER\b/i.test(parties.find(p=>String(p.id)===String(t.party_id))?.name||'');
 let unloadingPayments=[],unloadingAvailable=false;
 const chargeKeys=['freight','detention','labour','ngt','other','incentive'];
 const chargeLabels=['Freight','Detention','Labour','NGT','Other','Incentive'];
 function chargeNumber(v){const x=Number(String(v??'').replace(/,/g,''));return Number.isFinite(x)?x:0;}
 let detentionSlabs=[], detentionReadOK=false;
 let issuedByTrip=new Map();
 let issuedHaierLines=[];
 const lrKey=v=>String(v??'').trim().toUpperCase();
 function historicalMatches(t,rows){
  if(!isHaierTrip(t))return [];
  const lrs=new Set(podSummary(t).lrs.map(lrKey).filter(Boolean));
  const vehicle=lrKey(trucks.find(x=>String(x.id)===String(t.truck_id))?.truck_number);
  return rows.filter(x=>lrs.has(lrKey(x.line.lr))&&vehicle&&vehicle===lrKey(x.line.truck)&&billingPartyKey(x.invoice.party_id)===billingPartyKey(t.party_id));
 }

 function slabAmount(t){if(!detentionReadOK||!billingInvoiceCheckOK||invoiceTripIds.has(String(t.id)))return null;const date=reportingDate(t),days=unloadingDays(t);if(!date||!Number.isInteger(days)||!unloadingDate(t)||unloadingDate(t)<date)return null;const rows=detentionSlabs.filter(r=>String(r.party_id)===String(t.party_id)&&r.effective_from<=date);const latest=rows.reduce((a,r)=>r.effective_from>a?r.effective_from:a,'');const active=rows.filter(r=>r.effective_from===latest).sort((a,b)=>a.day_from-b.day_from);if(!active.length||active.some(r=>r.calculation_mode!=='AUTO'))return null;let next=1,total=0,unlimited=false;for(const r of active){const a=Number(r.day_from),b=r.day_to===null?Infinity:Number(r.day_to),rate=Number(r.rate_per_day);if(unlimited||a!==next||b<a||!Number.isFinite(rate)||rate<0)return null;total+=Math.max(0,Math.min(days,b)-a+1)*Math.round(rate*100);unlimited=b===Infinity;next=b+1;}return unlimited?total/100:null;}
 function tripUnloadingPayments(t){return unloadingPayments.filter(r=>t._market?!!r.market_trip_id&&!!r.market_vehicle_id&&String(r.market_trip_id)===String(t.id)&&String(r.market_vehicle_id)===String(t.vehicle_id):!!r.trip_id&&!!r.truck_id&&!!r.party_id&&!r.market_trip_id&&String(r.trip_id)===String(t.id)&&String(r.truck_id)===String(t.truck_id)&&String(r.party_id)===String(t.party_id));}
 function tripCharges(t){const tag=k=>note(t.notes,k);const actual=tripUnloadingPayments(t).reduce((a,r)=>a+Math.round((chargeNumber(r.debit)-chargeNumber(r.credit))*100),0)/100;const values={freight:rate(t),detention:chargeNumber(t.detention_charge||tag('LOADING_DETENTION_CHARGE'))+(slabAmount(t)??chargeNumber(tag('UNLOADING_DETENTION_CHARGE'))),labour:chargeNumber(tag('POD_UNLOADING_CHARGE')!==''?tag('POD_UNLOADING_CHARGE'):t.unloading_charge??actual),ngt:chargeNumber(tag('NGT')!==''?tag('NGT'):t.ngt),other:chargeNumber(t.other_charge??tag('OTHER_CHARGE')),incentive:0};for(const k of chargeKeys){const v=tag('BILLING_'+k.toUpperCase());if(v!=='')values[k]=chargeNumber(v);}return values;}
 async function saveTripCharges(t,values){if(!billingInvoiceCheckOK||await checkIssuedTripOnServer(t.id)||invoiceTripIds.has(String(t.id)))throw Error('Invoice locked or status unavailable');const table=t._market?'market_trips':'trips';const fresh=await S().from(table).select('notes').eq('id',t.id).single();if(fresh.error)throw fresh.error;if((fresh.data.notes||'')!==(t.notes||''))throw Error('Trip changed; refresh first');let notes=fresh.data.notes||'';for(const k of chargeKeys){const v=values[k];if(!Number.isFinite(v)||v<0||v>1e9||(k==='freight'&&v<=0))throw Error('Invalid '+k);const key='BILLING_'+k.toUpperCase();notes=notes.replace(new RegExp('\\[TRACKING:'+key+'=[^\\]]*\\]','gi'),'').trim()+' [TRACKING:'+key+'='+v+']';}let q=S().from(table).update({notes}).eq('id',t.id);q=fresh.data.notes==null?q.is('notes',null):q.eq('notes',fresh.data.notes);const r=await q.select('id,notes').single();if(r.error)throw r.error;if(r.data?.notes!==notes)throw Error('Save not confirmed');t.notes=notes;render();}
const partyLabel=p=>[p.party_code,p.name,p.city].filter(Boolean).join(' · ');
 // Read existing tracking dates only; no writes or changes to detention policy.
 const ledgerDate=v=>{const s=String(v??'').trim();return /^\d{4}-\d{2}-\d{2}/.test(s)?s.slice(0,10):'';};
 const reportingDate=t=>ledgerDate(t.reporting_date||note(t.notes,'REPORTING_DATE'));
 const unloadingDate=t=>ledgerDate(t.unloading_date||t.end_date);
 const billingDetentionDays=t=>{const v=note(t.notes,'BILLING_DETENTION_DAYS');return v!==''?Number(v):unloadingDays(t);};
 const unloadingDays=t=>{const a=reportingDate(t),b=unloadingDate(t);if(!a||!b)return '—';const diff=Math.round((Date.parse(b+'T00:00:00Z')-Date.parse(a+'T00:00:00Z'))/86400000);return Math.max(0,diff-1);};

// Verified OCR fields are stored per POD; never infer an LR or quantity.
 let podRowsCache=new WeakMap();
 function savedPODRows(t){
  const cached=podRowsCache.get(t);if(cached&&cached.notes===t.notes)return cached.rows;
  const rows=[], groups=new Map();
  const fields={'LR Number':'LR_NUMBER','LR Date':'LR_DATE','Consignee / Address':'CONSIGNEE','Consignor / Address':'CONSIGNOR','Quantity':'QTY','Vehicle Size':'VEHICLE_TYPE','Invoice Number':'INVOICE_NO','Weight':'WEIGHT','Packing Damage Qty':'PACKING_DAMAGE_QTY','Short Qty':'SHORT_QTY','Vehicle Number':'VEHICLE','From':'FROM','To':'TO'};
  for(let slot=1;slot<=100;slot++){
   const raw=note(t.notes,`POD_OCR_${slot}`); let d={};
   if(raw)try{d=JSON.parse(decodeURIComponent(raw))||{};}catch(e){console.warn('[EKTA LEDGER] Invalid saved POD OCR',slot,t.id);}
   for(const [label,key] of Object.entries(fields)){const v=note(t.notes,`POD_${key}_DOC_${slot}`);if(v)d[label]=v;}
   if(!Object.values(d).some(Boolean))continue;
   const path=note(t.notes,slot===1?'POD_DOC_PATH':`POD_DOC_PATH_${slot}`);
   const lr=String(d['LR Number']||'').trim().toUpperCase();
   const key=lr?'lr:'+lr:path.match(/\/(pod_[^/]+?)-page_\d+-/)?.[1]||`slot-${slot}`;
   if(!groups.has(key))groups.set(key,d);else{const old=groups.get(key);for(const [k,v] of Object.entries(d))if(!old[k]&&v)old[k]=v;}
  }
  rows.push(...groups.values());
  if(!rows.length)rows.push({});
  if(rows.length===1)for(const [label,key] of Object.entries(fields))if(!rows[0][label])rows[0][label]=note(t.notes,`POD_${key}`);
  const result=rows.filter(d=>Object.values(d).some(Boolean));podRowsCache.set(t,{notes:t.notes,rows:result});return result;
 }
 // Consignee is a display-only field: keep the original saved OCR text untouched.
 // Prefer the explicit Company(Location) heading, never append its postal address.
 function consigneeDisplay(value){
  const raw=String(value??'').trim();
  if(!raw)return '';
  const normalized=raw.replace(/\r/g,'\n').replace(/\s*\n\s*/g,'\n').trim();
  const heading=normalized.match(/^([^\n]*?\([^()\n]+\))/);
  if(heading)return heading[1].trim();
  // Some OCR results put the address after the name on a separate line.
  const firstLine=normalized.split('\n').map(x=>x.trim()).find(Boolean)||'';
  // Only remove an address if a clear address marker begins after a comma.
  const addressStart=firstLine.search(/,\s*(?:plot\s*(?:no\.?|number)?|survey\s*(?:no\.?|number)?|sector\s*[-:]?\s*\d|road\b|street\b|pin\s*(?:code)?|pincode\b|near\b|village\b|district\b)/i);
  return addressStart>=0?firstLine.slice(0,addressStart).trim():firstLine;
 }
 // HAIER-to-HAIER only: display full company name and verified delivery city,
 // never the postal address. This is display-only; no OCR data is rewritten.
 function haierConsignee(value, destination){
  const raw=String(value??'').replace(/\s+/g,' ').trim();
  // Display only: match Haier company heading in the POD, never change saved OCR.
  const match=/\b(HAIER\s+APPLIANCES\s+INDIA\s+PVT\s+(?:LIMITED|LTD))(?=\b|[A-Z])/i.exec(raw);
  if(!match)return consigneeDisplay(value);
  const company=match[1].trim().toUpperCase();
  const after=raw.slice(match.index+match[0].length);
  // OCR may join the city to LTD: "LTDGOA Plot no...". Read the city from
  // the POD heading itself; tracking To can differ and must not be used here.
  const heading=after.match(/^\s*[,—–-]?\s*\(?\s*([A-Za-z][A-Za-z .-]{1,55}?)\s*\)?(?=\s+(?:Plot\b|Survey\b|Road\b|Street\b|Sector\b|Industrial\b|Address\b|D\s*No\b)|[,;]|$)/i);
  if(heading){
   const city=heading[1].trim().replace(/[.\s-]+$/,'');
   if(city && !/^(?:plot|survey|road|street|sector|industrial|address)$/i.test(city))return company+' — '+city.toUpperCase();
  }
  // A clearly bracketed plant/city in the POD is also accepted.
  const bracket=/^\s*\(\s*([A-Za-z][A-Za-z\s-]{1,55}?)\s*\)/.exec(after);
  if(bracket)return company+' — '+bracket[1].trim().toUpperCase();
  // Do not expose address or invent a city if the OCR heading is ambiguous.
  return company;
 }

 // Inline display overrides are per trip, kept separate from the original POD OCR.
 // This is local browser storage only; no Supabase schema or POD record is changed.
 const consigneeKey=id=>'ekta_ledger_consignee_inline_v1_'+String(id);
 function readConsigneeOverride(id){try{return localStorage.getItem(consigneeKey(id));}catch(e){return null;}}
 function saveConsigneeInline(id,value){
  try{localStorage.setItem(consigneeKey(id),String(value??'').trim());}
  catch(e){alert('Consignee name could not be saved in this browser: '+e.message);}
 }
 function extractDeliveryHeading(value){
  const raw=String(value??'').replace(/\s+/g,' ').trim();
  // Some OCR records contain both parties in one field; use text after Consignee:.
  const part=raw.match(/\bConsignee\s*[:：-]\s*(.*)$/i)?.[1]||raw;
  const m=/\b(HAIER\s+APPLIANCES\s+INDIA\s+PVT\.?\s*(?:LIMITED|LTD)\.?)(?=\b|[A-Z])/i.exec(part);
  if(!m)return {company:'',city:'',raw:part};
  const rest=part.slice(m.index+m[0].length);
  // City immediately following LTD, including joined "LTDGOA"; stop at Plot No.
  const city=rest.match(/^\s*[,—–-]?\s*\(?\s*([A-Za-z][A-Za-z .-]{0,50}?)\s*\)?(?=\s+(?:Plot\b|Survey\b|Road\b|Street\b|Sector\b|Industrial\b|Address\b|D\s*No\b)|[,;]|$)/i)?.[1]
   ||rest.match(/^\s*\(\s*([A-Za-z][A-Za-z .-]{0,50}?)\s*\)/)?.[1]||'';
  return {company:m[1].replace(/\s+/g,' ').trim(),city:city.trim(),raw:part};
 }
 function savedConsigneeNames(t){
  return [...new Set(savedPODRows(t).map(d=>String(d['Consignee / Address']||d['Consignee']||d['Consignee Name']||'').trim()).filter(Boolean))];
 }
 function suggestedConsignee(t){
  const names=savedConsigneeNames(t);
  if(!names.length)return '';
  const suggestions=names.map(value=>{
   const parsed=extractDeliveryHeading(value);
   if(parsed.company && parsed.city){
    // Match company AND delivery city, never billing party code or tracking To.
    const match=parties.find(p=>/HAIER\s+APPLIANCES/i.test(String(p.name||'')) &&
      searchText([p.name,p.city].join(' ')).includes(searchText(parsed.city)));
    if(match)return String(match.name||'').trim();
    return parsed.company.toUpperCase()+' ('+parsed.city.toUpperCase()+')';
   }
   return parsed.company?parsed.company.toUpperCase():consigneeDisplay(value);
  });
  return [...new Set(suggestions.filter(Boolean))].join(' / ');
 }
 function consignorCheck(t,tripParty){
  const docs=savedPODRows(t);
  const raw=docs.map(d=>d['Consignor / Address']||d['Consignor']||d['Consignor Name']||'').find(Boolean);
  if(!raw)return '';
  const company=/HAIER\s+APPLIANCES\s+INDIA/i.test(String(raw));
  const billing=/HAIER\s+APPLIANCES\s+INDIA/i.test(String(tripParty?.name||''));
  const location=String(tripParty?.city||String(tripParty?.name||'').match(/\(([^)]+)\)/)?.[1]||'').trim();
  const locMatch=location && searchText(raw).includes(searchText(location));
  return company&&billing&&locMatch?'POD Consignor matches billing party company and location':'POD Consignor needs manual verification against billing party';
 }
 function podSummary(t){
  const docs=savedPODRows(t);
  const unique=values=>[...new Set(values.map(v=>String(v??'').trim()).filter(Boolean))];
  // Read the same persisted LR tags as the POD worksheet, not a generated reference.
  const modern=[];
  for(let slot=1;slot<=100;slot++){
   if(!note(t.notes,slot===1?'POD_DOC_PATH':`POD_DOC_PATH_${slot}`))continue;
   const value=note(t.notes,`POD_LR_NUMBER_DOC_${slot}`);
   if(value)modern.push(value);
  }
  const legacy=note(t.notes,'POD_LR_NUMBER');
  const party=parties.find(p=>String(p.id)===String(t.party_id));
  const transporter=norm(party?.party_type)==='transporter';
  const lrs=transporter
   ? unique([t.lr_number||modern[0]||legacy||docs.find(d=>d['LR Number'])?.['LR Number']])
   : unique([...modern,...docs.map(d=>d['LR Number']),...(!modern.length&&!docs.some(d=>d['LR Number'])?[legacy]:[])]);
  if(!lrs.length&&String(t.lr_number??'').trim())lrs.push(String(t.lr_number).trim());
  const dates=unique(docs.map(d=>d['LR Date']));
  const quantities=docs.map(d=>String(d['Quantity']??'').trim());
  const validQty=quantities.filter(v=>/^\d+(?:\.\d+)?$/.test(v));
  const qty=validQty.length&&validQty.length===quantities.length?String(validQty.reduce((n,v)=>n+Number(v),0)):'—';
  const consignees=unique(docs.map(d=>consigneeDisplay(d['Consignee / Address'])));
  const sizes=unique(docs.map(d=>billingSize(d['Vehicle Size'])));
  // Display the complete verified LR numbers. Never remove year/month or shorten digits.
  const displayLR=()=>lrs.length?lrs.join(' - '):(t.lr_number||'—');
  const values=k=>unique(docs.map(d=>d[k])).join(' / '); const total=k=>{const a=docs.map(d=>String(d[k]??'').trim());return a.length&&a.every(v=>/^\d+(?:\.\d+)?$/.test(v))?a.reduce((n,v)=>n+Number(v),0):'—';}; return {lrs,dates,qty,consignees,sizes,lrDisplay:displayLR(),vehicle:values('Vehicle Number'),from:values('From'),to:values('To'),invoices:unique(docs.flatMap(d=>String(d['Invoice Number']||d['Invoice No']||'').split(/[,;]+/))).join(', '),weight:total('Weight'),damage:total('Packing Damage Qty'),short:total('Short Qty'),unloading:note(t.notes,'POD_UNLOADING_CHARGE')||(t.unloading_charge??(unloadingAvailable?tripUnloadingPayments(t).reduce((sum,r)=>sum+Math.round((chargeNumber(r.debit)-chargeNumber(r.credit))*100),0)/100:'—'))};
 }
 const direct=p=>norm(p?.party_type)==='billing client'&&p.payment_process==='DIRECT';
 const ledgerKind=p=>p?.party_type;
 const workingParty=p=>direct(p)||norm(p?.party_type)==='transporter';
 const summaryKey=p=>workingParty(p)?'TRANSPORTER:'+String(p.id):summaryCompanyKey(p);
 function visible(){return parties.filter(p=>norm(ledgerKind(p))===norm(type)).sort((a,b)=>partyLabel(a).localeCompare(partyLabel(b)));}
function setType(t){type=t;selected=null;selectedTrips.clear();statusFilter='all';summarySelection=null;statementSearch='';if($('ledgerStatementSearch'))$('ledgerStatementSearch').value='';$('ledgerSearch').value='';dropdownOpen=false;render();}
 // Presentation-only summary. Original trip, invoice and POD records remain untouched.
 let ledgerReceipts=[],ledgerReceiptOK=false, pendingHistory=[],pendingHistoryOK=false;
 async function ledgerReadAll(make){const out=[];for(let i=0;;i+=500){const r=await make().order('id').range(i,i+499);if(r.error)throw r.error;out.push(...(r.data||[]));if((r.data||[]).length<500)return out;}}
 function showLedgerReceipts(r){const d=document.createElement('dialog');d.className='modern-dialog';d.innerHTML=`<h2>${safe(r.g.name)} · Bank Receipts</h2><p>Confirmed receipts, including unallocated amounts</p><div class="modern-scroll"><table class="modern-table"><thead><tr><th>Date</th><th>Bank</th><th>Reference</th><th>Amount</th></tr></thead><tbody>${r.rs.slice().sort((a,b)=>String(a.transaction_date).localeCompare(String(b.transaction_date))).map(x=>`<tr><td>${safe(x.transaction_date)}</td><td>${safe(x.bank_account_name||x.bank_name||'—')}</td><td>${safe(x.reference_number||'—')}</td><td>${money(Number(x.credit||0)-Number(x.debit||0))}${x.category==='PARTY_ADVANCE_RETURN'?' (Return)':''}</td></tr>`).join('')}</tbody></table></div><p><b>Total: ${money(r.received)}</b></p><button type="button">Close</button>`;document.body.append(d);d.querySelector('button').onclick=()=>d.close();d.onclose=()=>d.remove();d.showModal();}
 function modernFilters(){if(window.EKTA_BILLING_STANDALONE||$('modernFilters'))return;const old=$('ledgerSearchWrap');if(!old)return;old.style.display='none';const el=document.createElement('div');el.id='modernFilters';el.innerHTML=['Party Code','Party Name','City','Truck Number'].map((x,i)=>`<label>${x}<input id="modernFilter${i}" placeholder="${x}" autocomplete="off"></label>`).join('')+'<button type="button">Reset</button>';old.parentElement.after(el);el.querySelectorAll('input').forEach(x=>x.oninput=()=>render());el.querySelector('button').onclick=()=>{el.querySelectorAll('input').forEach(x=>x.value='');render();};const style=document.createElement('style');style.textContent=`#modernFilters{display:grid;grid-template-columns:repeat(4,minmax(0,1fr)) auto;gap:10px;align-items:end;padding:10px;background:#f1f5f9;border-radius:10px}#modernFilters label{font-size:12px;font-weight:700;color:#334155}#modernFilters input{display:block;width:100%;padding:9px;border:1px solid #cbd5e1;border-radius:7px;background:white;font-weight:400}#modernFilters button,.modern-dialog button{background:#24466c;color:white;padding:9px 16px;border-radius:7px}.modern-title{display:flex;justify-content:space-between;background:#203b5c;color:white;padding:13px 16px;font-size:14px}.modern-title span{font-size:12px}.modern-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;padding:12px}.modern-kpi{background:#edf3fc;border:1px solid #d7e3f0;border-radius:9px;padding:12px}.modern-kpi small,.modern-kpi strong{display:block}.modern-kpi strong{font-size:21px;color:#173b63}.modern-note{padding:0 12px 10px;color:#64748b;font-size:11px} .ekta-compact-kpis{grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;padding:8px}.ekta-compact-kpis .modern-kpi{min-width:0;padding:6px 10px;border-radius:6px;border-left:3px solid var(--accent);background:var(--tint);line-height:1.25}.ekta-compact-kpis .modern-kpi small{font-size:11px;color:#475569}.ekta-compact-kpis .modern-kpi strong{font-size:16px;color:var(--accent);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.ekta-compact-kpis .modern-kpi:nth-child(1){--accent:#1d4ed8;--tint:#eff6ff}.ekta-compact-kpis .modern-kpi:nth-child(2){--accent:#047857;--tint:#ecfdf5}.ekta-compact-kpis .modern-kpi:nth-child(3){--accent:#6d28d9;--tint:#f5f3ff}.ekta-compact-kpis .modern-kpi:nth-child(4){--accent:#a16207;--tint:#fefce8}.ekta-compact-kpis .modern-kpi:nth-child(5){--accent:#b91c1c;--tint:#fef2f2}.ekta-compact-kpis .modern-kpi:nth-child(6){--accent:#c2410c;--tint:#fff7ed}.ekta-compact-kpis .modern-kpi:nth-child(7){--accent:#0e7490;--tint:#ecfeff}.ekta-compact-kpis .modern-kpi:nth-child(8){--accent:#4338ca;--tint:#eef2ff}.ekta-compact-kpis button.modern-kpi:hover:not(:disabled){filter:brightness(.96)}.ekta-compact-kpis button.modern-kpi small:last-child{font-size:10px;color:var(--accent)}.ekta-compact-note{display:flow-root;padding:0 8px 7px;line-height:1.4}.ekta-compact-note #etPendingDetail{float:right;margin:0 0 3px 12px;background:#173653;color:white;border:0;border-radius:5px;padding:6px 12px;font-size:12px;font-weight:700;cursor:pointer}.ekta-compact-note #etPendingDetail:disabled{opacity:.5;cursor:default}@media(max-width:760px){.ekta-compact-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}} .modern-scroll{overflow:auto;max-height:65vh}.modern-table{width:100%;border-collapse:collapse;white-space:nowrap;font-size:13px}.modern-table th{position:sticky;top:0;background:#203b5c;color:white;text-align:left;padding:10px}.modern-table td{padding:9px 10px;border-bottom:1px solid #dce4ee}.modern-table tr:nth-child(even){background:#f1f5fa}.modern-table td small{display:block;color:#64748b}.modern-pay{color:#147849;font-weight:700;text-decoration:underline}.modern-dialog{margin:auto;padding:24px;border-radius:12px;border:1px solid #cbd5e1;max-width:95vw;max-height:90vh;background:white;color:#203b5c}.modern-dialog::backdrop{background:#14253d88}@media(max-width:750px){#modernFilters,.modern-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}`;document.head.append(style);}
 function ensureLedgerSummaryUI(){
  const heading=$('ledgerPartyHeading');
  if(!heading)return;
  let summary=$('ledgerPartySummary');
  if(!summary){
   summary=document.createElement('div');summary.id='ledgerPartySummary';
   summary.className='rounded-xl border border-slate-200 bg-white overflow-hidden';
   heading.parentElement.parentNode.insertBefore(summary,heading.parentElement);
  }
  if(!$('ledgerDetailArea')){
   const area=document.createElement('div');area.id='ledgerDetailArea';area.className='space-y-3';
   const parent=heading.parentElement.parentNode;
   const start=heading.parentElement;
   // Keep all existing invoice, search and table elements exactly as they are.
   const elements=[];let node=start;
   while(node){const next=node.nextElementSibling;elements.push(node);node=next;}
   parent.appendChild(area);elements.forEach(el=>area.appendChild(el));
   const back=document.createElement('button');back.type='button';back.id='ledgerBackToSummary';back.className='px-3 py-2 rounded-lg border border-blue-200 text-blue-700 bg-blue-50 text-xs font-bold';back.textContent='← Back to Party Summary';back.onclick=backToSummary;area.insertBefore(back,area.firstChild);
  }
 }
 function billingPartyKey(id){return String(id)==='bb5b538d-9129-40fa-b4fb-fe3b5e74ebaa'?'14fe536b-6ede-49d4-9e03-f05bbbce9534':String(id||'');}
 function summaryCompanyKey(p){return 'BRANCH:'+billingPartyKey(p.id);}
 function displayPartyCode(p){return String(p?.party_code||'').split(/__UNIT__|_UNIT_/i)[0];}
 function displayBranch(p){return p?.city||String(p?.party_code||'').split(/__UNIT__|_UNIT_/i)[1]||'—';}
 function summaryCompanyName(p){return String(p.name||'Unnamed Party').replace(/\s*\([^)]*\)\s*$/,'').trim();}
 // Classification is based on saved POD consignee only, never on the destination city.
 // Missing/ambiguous POD consignee stays in a separate review bucket.
 function haierIdentity(value){
  const v=String(value||'').trim();
  if(!v||/^(?:[-—]+|n\/?a|unknown|null|consignor|consignee)$/i.test(v))return null;
  const heading=v.split(/\b(?:plot|survey|sector|address|road|street|gstin)\b/i)[0];
  if(/\b(?:haier|hajer|hair)\s+appliances\b/i.test(heading)||/^\s*(?:haier|hajer|hair)\b/i.test(heading))return true;
  if(/\b(?:haier|hajer|hair)\b/i.test(v)||!/[a-z]{3}/i.test(heading))return null;
  return false;
 }
 function routeDocuments(t){
  const raw=String(t.notes||''),groups=new Map();
  for(let slot=1;slot<=100;slot++){
   const path=note(raw,slot===1?'POD_DOC_PATH':`POD_DOC_PATH_${slot}`);
   const key=path?.match(/\/(pod_[^/]+?)-page_\d+-/)?.[1]||`slot-${slot}`;
   const a=note(raw,`POD_CONSIGNOR_DOC_${slot}`),b=note(raw,`POD_CONSIGNEE_DOC_${slot}`),legacy=note(raw,`POD_OCR_${slot}`);
   if(!path&&!a&&!b&&!legacy)continue;
   let d={};try{if(legacy)d=JSON.parse(decodeURIComponent(legacy))||{};}catch(e){}
   const pair=[a||d['Consignor / Address']||d['Consignor']||d['Consignor Name']||'',b||d['Consignee / Address']||d['Consignee']||d['Consignee Name']||''];
   if(!groups.has(key))groups.set(key,[]);
   if(pair.some(Boolean))groups.get(key).push(pair);
  }
  const rows=[...groups.values()].map(pairs=>[0,1].map(i=>{
   const values=pairs.map(p=>p[i]).filter(Boolean),ids=new Set(values.map(haierIdentity));
   return ids.size>1?'':values[0]||'';
  }));
  const general=[note(raw,'POD_CONSIGNOR'),note(raw,'POD_CONSIGNEE')];
  if(rows.length===1) return [rows[0].map((v,i)=>v||general[i])];
  if(!rows.length&&general.some(Boolean))return [general];
  return rows;
 }
 function haierRouteInfo(t){
  const docs=routeDocuments(t),p=parties.find(x=>String(x.id)===String(t.party_id));
  let provisional=false;
  const categories=docs.map(([a,b])=>{
   let x=haierIdentity(a);const y=haierIdentity(b);
   if(!String(a||'').trim()&&y!==null&&haierIdentity(p?.name)===true){x=true;provisional=true;}
   return x===null||y===null?'review':x&&y?'haier':x?'other':y?'return':'review';
  });
  const route=categories.length&&categories.every(x=>x===categories[0])?categories[0]:'review';
  return {route,provisional:route!=='review'&&provisional};
 }
 function haierRoute(t){return haierRouteInfo(t).route;}
 // Route confirmation is HAIER-only and does not modify POD OCR or trip data.
 async function confirmHaierRoute(id,route){
  if(!['haier','other'].includes(route))return;
  const t=trips.find(x=>String(x.id)===String(id));
  const p=parties.find(x=>String(x.id)===String(t?.party_id));
  if(!t||!p||!/\bHAIER\s+APPLIANCES\b/i.test(String(p.name||''))){alert('Only HAIER trips can be verified here.');return;}
  if(t._market)return alert('Market route is derived from POD. Correct consignor/consignee in POD if needed.');
  if(!haierVerificationAvailable){alert('HAIER verification table is not available. Run the supplied SQL in Supabase first, then Refresh.');return;}
  if(haierSaving.has(String(id)))return;
  const label=route==='haier'?'Haier to Haier':'Haier to Other';
  if(!confirm('Confirm '+label+' for trip '+(t.trip_number||id)+'? This does not change the POD.'))return;
  haierSaving.add(String(id));
  try{
   const {data,error}=await S().from('party_haier_route_verifications').upsert({trip_id:String(id),route_category:route,verified_at:new Date().toISOString()},{onConflict:'trip_id'}).select('trip_id,route_category');
   if(error)throw error;
   if(!data?.some(x=>String(x.trip_id)===String(id)&&x.route_category===route))throw Error('Save was not confirmed by Supabase. Check RLS permissions.');
   haierVerified[String(id)]=route;
   render();
  }catch(e){alert('HAIER verification was NOT saved: '+e.message);console.error('[HAIER verification]',e);}
  finally{haierSaving.delete(String(id));}
 }
 function selectSummary(companyKey,route){
   if(String(companyKey).startsWith('TRANSPORTER:')){
    const id=String(companyKey).startsWith('TRANSPORTER:')?String(companyKey).slice(12):'';
    if(!id || !parties.some(p=>String(p.id)===id&&workingParty(p)&&norm(ledgerKind(p))===norm(type))){alert('Select a valid Transporter party.');return;}
    const url=new URL('transporter-working-sheet.html',window.location.href);
    url.searchParams.set('party_id',id);
    const tab=window.open(url.href,'_blank');
    if(!tab)alert('Please allow pop-ups to open the Transporter Working Sheet.');
    return;
   }
   if(!window.EKTA_BILLING_STANDALONE){
    const url=new URL('billing-working-sheet.html',window.location.href);
    url.searchParams.set('company',String(companyKey));
    url.searchParams.set('route',String(route));
    url.searchParams.set('status',statusFilter);
    const tab=window.open(url.href,'_blank');
    if(!tab)alert('Please allow pop-ups for this site to open the Billing Working Sheet.');
    return;
   }
   summarySelection={companyKey:String(companyKey),route:String(route)};
  selected=null;selectedTrips.clear();statementSearch='';dropdownOpen=false;
  if($('ledgerSearch'))$('ledgerSearch').value='';
  if($('ledgerStatementSearch'))$('ledgerStatementSearch').value='';
  render();
 }
 function transporterPending(row){
  const ids=new Set(row.ps.map(p=>String(p.id)));
  const scope=[...row.ts.filter(t=>!t._market),...pendingHistory.filter(t=>ids.has(String(t.party_id)))].filter(t=>/^\d{4}-\d{2}-\d{2}$/.test(String(t.loading_date||'').slice(0,10)));
  const chargeKeys=['overloading','two_point','other'];
  const chargeParty=t=>!t._historical;
  const amount=v=>v==null||v===''?null:(Number.isFinite(Number(v))?Number(v):null);
  const tripFreight=t=>note(t.notes,'FREIGHT_ENTERED_AT_PROGRAM')==='NO'?null:amount(t.freight_amount??t.revenue);
  const receiptMap=new Map();
  for(const r of row.rs){if(!['PARTY_ADVANCE','PARTY_BALANCE'].includes(r.category))continue;const allocations=Array.isArray(r.transporter_allocations)?r.transporter_allocations:r.trip_id?[{trip_id:String(r.trip_id),amount:Number(r.credit)}]:[];for(const a of allocations){const k=JSON.stringify([String(r.party_id),String(a.trip_id),r.category]);receiptMap.set(k,(receiptMap.get(k)||0)+Number(a.amount));}}
  const received=(t,c)=>receiptMap.get(JSON.stringify([String(t.party_id),String(t.id),c]))||0;
  function calculations(t,w){const n=k=>Number(w[k]||0), round=v=>Math.round(v*100)/100,f=tripFreight(t),adjusted=round(n('commission')+n('tripal_extra')+n('driver_advance')+n('diesel_amount')+n('advance_tds')+n('advance_other_deduction')+received(t,'PARTY_ADVANCE')),payable=Object.prototype.hasOwnProperty.call(w,'advance_payable')?amount(w.advance_payable):f===null||w.balance==null?null:round(f-n('balance')),balance=f===null||payable===null?null:round(f-payable),pendingAdvance=payable===null?null:round(payable-adjusted),totalBalance=balance===null?null:round(balance+(chargeParty(t)?chargeKeys.reduce((s,k)=>s+n('charge_'+k),0):0)+n('loading_detention')+n('unloading_detention')+n('unloading_charge')-n('balance_tds')-n('late_charge')-n('damage')+n('enam')-n('balance_other_deduction')),pendingBalance=totalBalance===null?null:round(totalBalance-received(t,'PARTY_BALANCE'));return {payable,balance,adjusted,pendingAdvance,totalBalance,pendingBalance,reminder:pendingAdvance===null||pendingBalance===null?'Incomplete':pendingAdvance>0?'Collect Advance':pendingBalance>0?'Collect BALANCE':pendingAdvance<0||pendingBalance<0?'Review excess':'NIL'};}
  let advance=0,balance=0,incomplete=0; const details=[];
  for(const t of scope){const c=calculations(t,t.transporter_working||{});advance+=(c.pendingAdvance??0);balance+=Math.max(0,c.pendingBalance??0);if(c.pendingAdvance===null||c.pendingBalance===null)incomplete++;details.push({t,c,freight:tripFreight(t),advanceReceived:received(t,"PARTY_ADVANCE"),balanceReceived:received(t,"PARTY_BALANCE")});}
  return {advance,balance,incomplete,details};
 }

 function openPendingDetail(rows){
  const d=document.createElement('dialog');d.className='modern-dialog';d.style.cssText='width:98vw;max-width:98vw;height:94vh;max-height:94vh;padding:16px';
  d.innerHTML=`<style>.epd-tools{display:flex;gap:10px;align-items:end;flex-wrap:wrap;margin:12px 0}.epd-tools label{display:grid;gap:4px;font-size:12px}.epd-tools input{border:1px solid #bccbdd;padding:8px;border-radius:5px}.epd-table{border-collapse:collapse;width:100%;font:12px Arial;color:#173653}.epd-table th,.epd-table td{border:1px solid #c3d0df;padding:6px;white-space:nowrap}.epd-table th{background:#203b5c;color:white}.epd-table .epd-party{background:#dce8f4;font-weight:bold;font-size:14px}.epd-table .epd-total{background:#e6eef8;font-weight:bold}.epd-table .epd-num{text-align:right}.epd-tools button[aria-pressed=true]{background:#147849}</style><div class="modern-title"><b>EKTA TRANSPORT · Pending Detail</b><button data-close>Close ×</button></div><div class="epd-tools"><button data-kind="advance" aria-pressed="true">Pending Advance</button><button data-kind="balance" aria-pressed="false">Pending Balance</button><label>Party / Vehicle<input data-search placeholder="Search"></label><label>Loading From<input type="date" data-from></label><label>Loading To<input type="date" data-to></label><button data-reset>Reset</button><button data-excel>Excel CSV</button><button data-print>PDF / Print</button></div><div data-summary style="padding:12px;background:#edf3fc;font-weight:bold"></div><p style="font-size:12px">Current saved working and confirmed allocations · Date filters apply to loading dates, not historical payment balances · Opening excluded · Refresh ledger for new entries.</p><div data-report style="overflow:auto;max-height:65vh"></div>`;
  document.body.append(d);let kind='advance',exportRows=[];const get=k=>d.querySelector('[data-'+k+']');

// Keyboard scrolling for the active sheet; never intercept editing or modal controls.


  installSheetArrows(get('report'),d,true);
  const base=['SN','Trip / Entry No.','Program / Entry Date','Loading Date','Vehicle','From','To','Freight'];
  const adv=['Advance Payable','Commission','Driver Advance','Diesel Amount','Tripal Extra','TDS','Other Deduction','Advance Received','Payment Mode','Payment Date','Total Adjusted','Pending Advance'];
  const bal=['Balance','Reporting Date','Unloading Date','Overloading','2 Point','Other Charge','Loading Detention','Unloading Detention','Unloading Charge','TDS','Late Charge','Damage','ENAM','Other Deduction','Total Balance','Balance Received','Payment Mode','Payment Date','Pending Balance'];
  function draw(){
   const isAdv=kind==='advance', headers=[...base,...(isAdv?adv:bal)], n=headers.length, q=get('search').value.trim(), from=get('from').value,to=get('to').value;
   exportRows=[];let total=0,count=0,groups=0,html='';
   if(from&&to&&from>to){get('summary').textContent='Invalid loading date range';get('report').innerHTML='';return;}
   for(const r of rows){let subtotal=0,body='';const p=r.ps[0],name=[r.g.name,p.mobile].filter(Boolean).join(' · ');const details=(r.details||[]).slice().sort((a,b)=>String(a.t.loading_date).localeCompare(String(b.t.loading_date))||String(a.t.trip_number||a.t.entry_number||'').localeCompare(String(b.t.trip_number||b.t.entry_number||'')));let data=[];
    for(const x of details){const {t,c}=x,w=t.transporter_working||{},pending=isAdv?c.pendingAdvance:c.pendingBalance,ld=ledgerDate(t.loading_date),vehicle=t.vehicle_number||trucks.find(v=>String(v.id)===String(t.truck_id))?.truck_number||'—';if(!(isAdv?Number.isFinite(pending)&&pending!==0:pending>0)||(from&&ld<from)||(to&&ld>to)||!matches(q,[name,p.party_code,vehicle,t.trip_number,t.entry_number]))continue;
     const linked=r.rs.filter(z=>z.category===(isAdv?'PARTY_ADVANCE':'PARTY_BALANCE')&&String(z.party_id)===String(t.party_id)&&(Array.isArray(z.transporter_allocations)?z.transporter_allocations:z.trip_id?[{trip_id:z.trip_id,amount:z.credit}]:[]).some(a=>String(a.trip_id)===String(t.id)&&Number(a.amount)>0));
     const banks=[...new Set(linked.map(z=>z.bank_account_name||z.bank_name).filter(Boolean))].join(', '),dates=[...new Set(linked.map(z=>z.transaction_date).filter(Boolean))].sort().join(', '),v=k=>Number(w[k]||0),charge=k=>t._historical?0:v(k);
     const cells=[++count,t.trip_number||t.entry_number||t.source_key||'—',ledgerDate(t.program_date||t.entry_date),ld,vehicle,t.loading_point||t.from_location||'',t.destination||t.to_location||'',x.freight??''];
     cells.push(...(isAdv?[c.payable,v('commission'),v('driver_advance'),v('diesel_amount'),v('tripal_extra'),v('advance_tds'),v('advance_other_deduction'),x.advanceReceived,banks,dates,c.adjusted,pending]:[c.balance,ledgerDate(t.reporting_date),ledgerDate(t.unloading_date),charge('charge_overloading'),charge('charge_two_point'),charge('charge_other'),v('loading_detention'),v('unloading_detention'),v('unloading_charge'),v('balance_tds'),v('late_charge'),v('damage'),v('enam'),v('balance_other_deduction'),c.totalBalance,x.balanceReceived,banks,dates,pending]));
     subtotal+=Math.round(pending*100);data.push(cells);body+='<tr>'+cells.map((z,i)=>`<td class="${typeof z==='number'?'epd-num':''}">${safe(typeof z==='number'&&i!==0?money(z):z)}</td>`).join('')+'</tr>';
    }
    if(!data.length)continue;groups++;total+=subtotal;exportRows.push([name],headers,...data,['TOTAL',...Array(n-2).fill(''),subtotal/100]);html+=`<tr><td class="epd-party" colspan="${n}">${safe(name)}</td></tr><tr>${headers.map(h=>'<th>'+safe(h)+'</th>').join('')}</tr>${body}<tr class="epd-total"><td colspan="${n-1}" style="text-align:right">TOTAL PENDING ${kind.toUpperCase()}</td><td>${money(subtotal/100)}</td></tr>`;
   }
   const title='EKTA TRANSPORT · TOTAL PENDING '+kind.toUpperCase()+' DETAILS';get('summary').textContent=title+' · '+money(total/100)+' · '+groups+' parties · '+count+' trips';get('report').innerHTML=html?'<table class="epd-table">'+html+'</table>':'No pending trips found.';exportRows.unshift([title,money(total/100)]);
  }
  d.querySelectorAll('[data-kind]').forEach(b=>b.onclick=()=>{kind=b.dataset.kind;d.querySelectorAll('[data-kind]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));draw();});['search','from','to'].forEach(k=>get(k).oninput=draw);get('reset').onclick=()=>{['search','from','to'].forEach(k=>get(k).value='');draw();};get('close').onclick=()=>d.close();d.onclose=()=>d.remove();
  get('excel').onclick=()=>{if(!exportRows.length)return;const csv=exportRows.map(r=>r.map(v=>'"'+String(typeof v==='string'&&/^[=+\-@\t\r]/.test(v)?"'"+v:v??'').replace(/"/g,'""')+'"').join(',')).join('\r\n');const url=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='Ekta_Pending_'+kind+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
  get('print').onclick=()=>{if(!exportRows.length)return;const win=window.open('','_blank');if(!win)return alert('Allow pop-ups for printing');win.document.write(`<!doctype html><html><head><title>Pending ${kind}</title><style>@page{size:A4 landscape;margin:7mm}body{font:10px Arial}h2{text-align:center;font-size:14px}table{border-collapse:collapse;width:100%;table-layout:auto}td,th{border:1px solid #555;padding:3px;font-size:7px;overflow-wrap:anywhere}th,.epd-party,.epd-total{background:#e5edf6;font-weight:bold}tr{break-inside:avoid}.epd-party{font-size:10px}.epd-num{text-align:right}*{print-color-adjust:exact}</style></head><body><h2>${safe(get('summary').textContent)}</h2>${get('report').innerHTML}</body></html>`);win.document.close();win.focus();win.print();};
  draw();d.showModal();
 }

 // Read-only receipt remainder; use the same allocation representation as Working Sheet.
 let receiptReturns=new Map(), receiptReturnUnknown=new Set();
 function unallocatedRows(rows,category){
  const result=[];let unknown=false;
  const cents=v=>Math.round(Number(v||0)*100);
  for(const row of rows)for(const r of row.rs){
   if(r.category!==category||!(Number(r.credit)>0))continue;
   if(receiptReturnUnknown.has(String(r.party_id))){unknown=true;continue;}
   const allocations=Array.isArray(r.transporter_allocations)?r.transporter_allocations:r.trip_id?[{amount:r.credit}]:[];
   const used=allocations.reduce((n,a)=>n+cents(a.amount),0)+cents(r.opening_balance_allocation);
   const returned=cents(receiptReturns.get(String(r.id)));
   const remaining=cents(r.credit)-used-returned;
   if(!Number.isFinite(remaining)){unknown=true;continue;}
   if(remaining>0)result.push({r,row,used:used/100,returned:returned/100,remaining:remaining/100});
  }
  return {items:result.sort((a,b)=>String(a.r.transaction_date).localeCompare(String(b.r.transaction_date))),unknown,total:result.reduce((n,x)=>n+cents(x.remaining),0)/100};
 }
 function openUnallocated(data,category){
  const d=document.createElement('dialog');d.className='modern-dialog';d.style.cssText='width:min(1200px,95vw);max-height:90vh;overflow:auto;margin:auto;background:white;padding:20px;border-radius:12px';
  d.innerHTML=`<h2>Unallocated ${category==='PARTY_ADVANCE'?'Advance':'Balance'} · ${data.unknown?'Partial data':money(data.total)}</h2><p>Confirmed receipts only. Opening allocations and verified returns deducted. ${data.unknown?'Some return-linked receipts could not be verified; excluded from this list.':''}</p><div class="modern-scroll"><table class="modern-table"><thead><tr>${['Party','Date','Bank','Reference / Remark','Received','Allocated','Returned','Remaining','Action'].map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody>${data.items.map((x,i)=>`<tr><td>${safe(x.row.g.name)}</td><td>${safe(x.r.transaction_date)}</td><td>${safe(x.r.bank_account_name||x.r.bank_name||'—')}</td><td>${safe([x.r.reference_number,x.r.user_remark].filter(Boolean).join(' / '))}</td><td>${money(x.r.credit)}</td><td>${money(x.used)}</td><td>${money(x.returned)}</td><td><b>${money(x.remaining)}</b></td><td><button data-open-receipt="${i}">Allocate / Edit →</button></td></tr>`).join('')||'<tr><td colspan="9">No verified unallocated receipts.</td></tr>'}</tbody></table></div><button data-close>Close</button>`;
  document.body.append(d);d.onclose=()=>d.remove();d.querySelector('[data-close]').onclick=()=>d.close();
  d.querySelectorAll('[data-open-receipt]').forEach(b=>b.onclick=()=>{const x=data.items[Number(b.dataset.openReceipt)],url=new URL('transporter-working-sheet.html',location.href);url.searchParams.set('party_id',String(x.r.party_id));url.searchParams.set('work',category==='PARTY_ADVANCE'?'advance':'balance');url.searchParams.set('receipt_id',String(x.r.id));if(window.open(url.href,'_blank')){d.close();refreshOnReturn=true;}else alert('Please allow pop-ups.');});d.showModal();
 }
 let refreshOnReturn=false;
 window.addEventListener('focus',()=>{if(refreshOnReturn){refreshOnReturn=false;refresh();}});
 function renderPartySummary(matching,filteredTrips){
  const holder=$('ledgerPartySummary');if(!holder)return;
  const allowed=new Set(matching.map(p=>String(p.id)));
  const groups=new Map();
  for(const p of matching){
   const key=summaryKey(p);
   if(!groups.has(key))groups.set(key,{key,name:summaryCompanyName(p),partyIds:new Set(),trips:[]});
   groups.get(key).partyIds.add(String(p.id));
  }
  for(const t of filteredTrips){
   if(!allowed.has(String(t.party_id)))continue;
   const party=matching.find(p=>String(p.id)===String(t.party_id));
   if(party)groups.get(summaryKey(party))?.trips.push(t);
  }
  const groupsList=[...groups.values()].filter(g=>g.trips.length||matching.some(p=>g.partyIds.has(String(p.id))&&(Number(p.opening_debit)||Number(p.opening_credit)||ledgerReceipts.some(r=>String(r.party_id)===String(p.id))))).sort((a,b)=>a.name.localeCompare(b.name));
  const labels=type!=='Billing Client'?{all:'All Trips',ready:'All Trips',pending:'All Trips',billed:'All Trips'}:{all:'All Trips',ready:'Ready for Billing',pending:'Pending for Billing',billed:'Billed'};
  const total=groupsList.reduce((sum,g)=>sum+g.trips.length,0);
  const btn=(g,route,label,count)=>`<button type="button" onclick="window.EktaPartyLedger.selectSummary('${safe(g.key)}','${route}')" class="border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-700 bg-white hover:bg-slate-50 hover:border-blue-300 text-left">${safe(label)} <span class="font-bold ml-2">${count}</span> →</button>`;
  const full=trips.filter(t=>ledgerDate(t.loading_date)&&norm(t.trip_status)!=='cancelled');
  const rows=groupsList.map(g=>{const ps=matching.filter(p=>g.partyIds.has(String(p.id))), ts=full.filter(t=>g.partyIds.has(String(t.party_id))), rs=ledgerReceipts.filter(r=>g.partyIds.has(String(r.party_id))), freight=ts.reduce((v,t)=>v+(workingParty(ps.find(p=>String(p.id)===String(t.party_id)))?Number(t.freight_amount??t.revenue??0):rate(t)),0), received=rs.reduce((v,r)=>v+Number(r.credit||0)-Number(r.debit||0),0), opening=ps.reduce((v,p)=>v+Number(p.opening_debit||0)-Number(p.opening_credit||0),0), adjusted=rs.reduce((v,r)=>v+Number(r.opening_balance_allocation||0),0);return {g,ps,ts,rs,freight,received,opening,adjusted};}).sort((a,b)=>String(a.ps[0]?.party_code||'').localeCompare(String(b.ps[0]?.party_code||''),undefined,{numeric:true}));
  const transporterView=norm(type)==='transporter';
  const pendingOK=ledgerReceiptOK&&pendingHistoryOK;
  if(transporterView&&pendingOK)for(const r of rows)Object.assign(r,transporterPending(r));
  if(transporterView&&pendingOK)rows.sort((a,b)=>Number(b.advance>0)-Number(a.advance>0)||b.advance-a.advance||Number(b.balance>0)-Number(a.balance>0)||b.balance-a.balance);
  const ua=transporterView?unallocatedRows(rows,'PARTY_ADVANCE'):null,ub=transporterView?unallocatedRows(rows,'PARTY_BALANCE'):null;
  const unallocatedCard=(id,label,data)=>`<button type="button" id="${id}" class="modern-kpi" style="text-align:left;cursor:pointer" ${ledgerReceiptOK?'':'disabled'}><small>${label}</small><strong>${!ledgerReceiptOK||data.unknown?'Unavailable':money(data.total)}</strong><small>View Details →</small></button>`;
  const fmt=v=>money(Math.abs(v))+(v<0?' Cr':v>0?' Dr':'');
  const sum=k=>rows.reduce((v,r)=>v+r[k],0);
  const card=(label,value)=>`<div class="modern-kpi"><small>${label}</small><strong>${value}</strong></div>`;
  holder.innerHTML=`<div class="modern-title"><b>Party Ledger · ${safe(type)}</b><span>${rows.length} parties · ${total} trips in selected status</span></div><div class="modern-kpis${transporterView?' ekta-compact-kpis':''}">${card('Total Freight',money(sum('freight')))}${card('Net Bank Receipts',ledgerReceiptOK?money(sum('received')):'Unavailable')}${card('Net Opening Balance',fmt(sum('opening')))}${card('Remaining Opening',ledgerReceiptOK?fmt(sum('opening')-sum('adjusted')):'Unavailable')}${transporterView?card('Total Pending Advance',pendingOK?money(sum('advance')):'Unavailable')+card('Total Pending Balance',pendingOK?money(sum('balance')):'Unavailable')+unallocatedCard('etUnallocatedAdvance','Unallocated Advance',ua)+unallocatedCard('etUnallocatedBalance','Unallocated Balance',ub)+`</div>`:'</div>'}<div class="modern-note${transporterView?' ekta-compact-note':''}">${transporterView?`<button type="button" id="etPendingDetail" ${pendingOK?'':'disabled'}>Pending Detail →</button>`:''}Financial totals cover all loaded trips for matching parties, regardless of billing status. Receipts include unallocated amounts. Final outstanding is not calculated until invoice and deduction reconciliation is verified.${transporterView?` Pending amounts use saved working values and confirmed trip allocations; opening balances excluded. ${pendingOK?sum('incomplete')+' trips with incomplete working.':'Pending data unavailable.'} Refresh after working changes.`:''}</div><div class="modern-scroll"><table class="modern-table"><thead><tr>${['Code','Party Name',...(transporterView?['Pending Advance','Pending Balance']:['Branch']),'Trips','Opening Dr / Cr','Total Freight','Net Payment Received','Remaining Opening','Working Sheet'].map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody>${rows.map((r,i)=>{const {g,ps,ts}=r;const isHaier=type==='Billing Client'&&!ps.some(direct)&&/HAIER\s+APPLIANCES/i.test(g.name);const actions=isHaier?['haier','other','return','review'].map((k,j)=>btn(g,k,['Haier to Haier','Haier to Other','Other to Haier','POD Review'][j],g.trips.filter(t=>haierRoute(t)===k).length)).join(' '):btn(g,'all','Open',g.trips.length);return `<tr><td>${safe(displayPartyCode(ps[0]))}</td><td><b>${safe(g.name)}</b></td>${transporterView?['advance','balance'].map(k=>`<td>${pendingOK?`<button type="button" class="modern-pay" data-pending="${i}" data-kind="${k}">${money(r[k])}</button>`:'Unavailable'}</td>`).join(''):`<td>${safe(ps.some(p=>String(p.id)==='14fe536b-6ede-49d4-9e03-f05bbbce9534')&&ps.some(p=>String(p.id)==='bb5b538d-9129-40fa-b4fb-fe3b5e74ebaa')?'Noida + Ghaziabad':displayBranch(ps[0]))}</td>`}<td><button type="button" data-trip-list="${i}" style="color:#1768b4;font-weight:750;text-decoration:underline;cursor:pointer">${ts.length}</button></td><td>${fmt(r.opening)}</td><td>${money(r.freight)}</td><td>${ledgerReceiptOK?`<button class="modern-pay" data-pay="${i}">${money(r.received)}</button>`:'Unavailable'}</td><td>${ledgerReceiptOK?fmt(r.opening-r.adjusted):'Unavailable'}</td><td>${actions}</td></tr>`;}).join('')}</tbody></table></div>`;
  if(transporterView){holder.querySelector('#etUnallocatedAdvance').onclick=()=>openUnallocated(ua,'PARTY_ADVANCE');holder.querySelector('#etUnallocatedBalance').onclick=()=>openUnallocated(ub,'PARTY_BALANCE');}
  if(holder.querySelector('#etPendingDetail'))holder.querySelector('#etPendingDetail').onclick=()=>openPendingDetail(rows);
  holder.querySelectorAll('[data-trip-list]').forEach(el=>el.onclick=()=>openPartyTrips(rows[Number(el.dataset.tripList)]));
  holder.querySelectorAll('[data-pending]').forEach(el=>el.onclick=()=>{const r=rows[Number(el.dataset.pending)];const url=new URL('transporter-working-sheet.html',location.href);url.searchParams.set('party_id',String(r.ps[0].id));url.searchParams.set('work',el.dataset.kind);if(!window.open(url.href,'_blank'))alert('Please allow pop-ups.');});
  holder.querySelectorAll('[data-pay]').forEach(el=>el.onclick=()=>showLedgerReceipts(rows[Number(el.dataset.pay)]));

 }

function openPartyTrips(row){
 const ids=new Set(row.ps.map(p=>String(p.id)));
 const d=document.createElement('dialog');d.style.cssText='width:96vw;max-width:1500px;max-height:92vh;margin:auto;padding:0;border:1px solid #cbd5e1;border-radius:12px;background:white;color:#173653';
 d.innerHTML=`<style>.et-trip-table{border-collapse:collapse;width:100%;font:13px Arial}.et-trip-table td,.et-trip-table th{padding:9px;border-bottom:1px solid #e2e8f0;text-align:left;white-space:nowrap}.et-trip-table th{position:sticky;top:0;background:#173653;color:white}.et-trip-table button{padding:6px 10px;border:1px solid #b8cce0;border-radius:5px;color:#175a99;background:white;cursor:pointer}</style><div style="display:flex;justify-content:space-between;background:#173653;color:white;padding:14px"><b>${safe(row.g.name)} — All Trips</b><button data-close>✕ Close</button></div><div style="padding:12px;display:flex;gap:10px;flex-wrap:wrap"><input data-vehicle placeholder="Vehicle Number" style="border:1px solid #cbd5e1;padding:8px"><input data-lr placeholder="LR Number" style="border:1px solid #cbd5e1;padding:8px"><select data-status style="border:1px solid #cbd5e1;padding:8px"><option value="all">All PODs</option><option value="pending">POD Pending</option><option value="received">POD Uploaded</option></select><button data-refresh>↻ Refresh</button><span data-count></span></div><div style="overflow:auto;max-height:70vh"><table class="et-trip-table"><thead><tr>${['Vehicle','Trip','Loading Date','LR No.','LR Date','From','To','Reporting','Unloading','Freight','POD Status','Billing','POD Action'].map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody></tbody></table></div>`;
 const q=k=>d.querySelector('[data-'+k+']');
 function draw(){const all=trips.filter(t=>ids.has(String(t.party_id))&&ledgerDate(t.loading_date)&&norm(t.trip_status)!=='cancelled');const count=t=>Array.from({length:100},(_,i)=>note(t.notes,i?'POD_DOC_PATH_'+(i+1):'POD_DOC_PATH')).filter(Boolean).length;const vehicle=t=>trucks.find(x=>String(x.id)===String(t.truck_id))?.truck_number||'';const list=all.filter(t=>matches(q('vehicle').value,[vehicle(t)])&&matches(q('lr').value,[podSummary(t).lrDisplay])&&(q('status').value==='all'||(q('status').value==='received')===!!count(t))).sort((a,b)=>String(b.loading_date).localeCompare(String(a.loading_date)));q('count').textContent=`${list.length} / ${all.length} trips · ${all.filter(t=>!count(t)).length} POD pending`;d.querySelector('tbody').innerHTML=list.map((t,i)=>{const n=count(t),locked=!billingInvoiceCheckOK||invoiceTripIds.has(String(t.id));return `<tr>${[vehicle(t),t.trip_number,ledgerDate(t.loading_date),podSummary(t).lrDisplay,podSummary(t).dates.join(', ')||ledgerDate(t.lr_date),t.loading_point||t.from_location,t.destination||t.to_location,reportingDate(t),unloadingDate(t),money(rate(t)),note(t.notes,'POD_STATUS')||'PENDING',!billingInvoiceCheckOK?'Unknown':invoiceTripIds.has(String(t.id))?'Billed':ready(t)&&rate(t)>0?'Ready':'Pending'].map(v=>`<td>${safe(v||'—')}</td>`).join('')}<td><button data-upload="${i}" ${locked?'disabled title="Issued invoice or billing status unavailable"':''}>${n?'Add POD':'Upload POD'}</button> ${n?`<button data-view="${i}">View (${n})</button>`:''}</td></tr>`}).join('')||'<tr><td colspan="13">No matching trips</td></tr>';d.querySelectorAll('[data-upload],[data-view]').forEach(b=>b.onclick=()=>{const t=list[Number(b.dataset.upload??b.dataset.view)];const url=new URL('pod.html',location.href);url.searchParams.set('ledger_embed','1');url.searchParams.set('trip_id',t.id);url.searchParams.set('ledger_action',b.hasAttribute('data-view')?'view':'upload');const child=window.open(url.href,'_blank');if(!child){alert('Allow pop-ups to open POD');return;}const notify=e=>{if(e.origin===location.origin&&e.source===child&&e.data?.type==='ekta-pod-saved'&&String(e.data.tripId)===String(t.id)&&d.isConnected)reload();};window.addEventListener('message',notify);const timer=setInterval(()=>{if(child.closed){clearInterval(timer);window.removeEventListener('message',notify);if(d.isConnected)reload();}},700);});}
 async function reload(){q('refresh').disabled=true;try{await refresh();if(d.isConnected)draw();}finally{q('refresh').disabled=false;}}
 q('close').onclick=()=>d.close();q('refresh').onclick=reload;for(const k of ['vehicle','lr','status'])q(k).oninput=draw;d.onclose=()=>d.remove();document.body.append(d);draw();d.showModal();
}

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

// Read-only report: snapshot the actual rendered worksheet, including offscreen columns.
const columnFilters=new Map();
const chargeColumns={'Detain ₹':'detention','Detention ₹':'detention','Unloading ₹':'unloading','Unloading Charge':'unloading','Box Damage Qty':'damage','Packing Damage Qty':'damage','Short Qty':'short'};
function reportCellNumber(cell){const c=cell.cloneNode(true);c.querySelectorAll('button').forEach(b=>b.remove());const s=c.textContent.trim().replace(/[₹,\s]/g,'');return s!==''&&Number.isFinite(Number(s))?Number(s):null;}
function clearColumnFilters(){columnFilters.clear();render();}
function installColumnFilters(ts,statusTs){
 if(!window.EKTA_BILLING_STANDALONE)return;
 const head=$('ledgerTripHead'),body=$('ledgerTripRows');if(!head||!body)return;
 const cols=[];head.querySelectorAll('th').forEach((th,i)=>{const label=th.textContent.trim(),key=chargeColumns[label];if(!key)return;cols.push({i,key});const b=document.createElement('button');b.type='button';b.className='billing-column-filter';b.textContent='▼';b.title='Filter '+label;b.setAttribute('aria-label',b.title);b.classList.toggle('active',columnFilters.has(key));th.append(' ',b);b.onclick=e=>{e.stopPropagation();document.getElementById('billingColumnMenu')?.remove();const m=document.createElement('div');m.id='billingColumnMenu';m.setAttribute('role','group');m.setAttribute('aria-label',label+' filter');for(const [value,text] of [['all','All vehicles'],['nonzero','With value'],['zero','Zero / blank']]){const opt=document.createElement('button');opt.type='button';opt.textContent=((columnFilters.get(key)||'all')===value?'✓  ':'')+text;opt.onclick=()=>{if(value==='all')columnFilters.delete(key);else columnFilters.set(key,value);m.remove();render();};m.append(opt);}document.body.append(m);const r=b.getBoundingClientRect();m.style.left=Math.max(4,Math.min(r.left,innerWidth-m.offsetWidth-4))+'px';m.style.top=Math.max(4,Math.min(r.bottom+3,innerHeight-m.offsetHeight-4))+'px';};});
 let count=0;Array.from(body.rows).forEach((row,i)=>{if(row.cells.length!==head.querySelectorAll('th').length)return;const show=cols.every(({i,key})=>{const mode=columnFilters.get(key),n=reportCellNumber(row.cells[i]);return !mode||(mode==='nonzero'?n!==null&&n!==0:n===null||n===0);});row.hidden=!show;if(!show){selectedTrips.delete(String(ts[i]?.id));const cb=row.querySelector('input[type=checkbox]');if(cb)cb.checked=false;}else{count++;row.cells[1].textContent=count;}});
 if($('ledgerStatementCount'))$('ledgerStatementCount').textContent=`${count} of ${statusTs.length} trips`;
}
document.addEventListener('click',e=>{if(!e.target.closest('#billingColumnMenu,.billing-column-filter'))$('billingColumnMenu')?.remove();});
document.addEventListener('keydown',e=>{if(e.key==='Escape')$('billingColumnMenu')?.remove();});

function openBillingReport(directAction){
 directAction=['excel','print'].includes(directAction)?directAction:null;
 if(!billingInvoiceCheckOK||(!selected&&!summarySelection))return alert('Select a billing party and wait for invoice status to load.');
 const kind=directAction?'all':$('billingReportType').value, label=directAction?'Working Sheet':$('billingReportType').selectedOptions[0].textContent;
 const headers=Array.from($('ledgerTripHead').querySelectorAll('th'),x=>{const c=x.cloneNode(true);c.querySelectorAll('button').forEach(b=>b.remove());return c.textContent.trim();});
 const aliases={unloading:['Unloading ₹','Unloading Charge'],detention:['Detain ₹','Detention ₹'],damage:['Box Damage Qty','Packing Damage Qty'],short:['Short Qty']};
 const index=kind==='all'?-1:headers.findIndex(x=>aliases[kind]?.includes(x));
 if(kind!=='all'&&index<0)return alert('Report column unavailable.');
 const cellText=td=>{const copy=td.cloneNode(true);for(const input of copy.querySelectorAll('input')){const original=td.querySelector('input');input.replaceWith(document.createTextNode(input.type==='checkbox'?(original.checked?'Yes':'No'):original.value));}for(const b of copy.querySelectorAll('button')){if(/^(Edit|Enter Rate)$/i.test(b.textContent.trim()))b.remove();else b.replaceWith(document.createTextNode(b.textContent+' '));}return copy.textContent.trim().replace(/\s+/g,' ');};
 const rows=Array.from($('ledgerTripRows').rows).filter(r=>!r.hidden&&r.cells.length===headers.length).map(r=>Array.from(r.cells,cellText)).filter(r=>index<0||Number(r[index].replace(/[₹,\s]/g,''))>0);
 const title=$('ledgerPartyHeading').textContent+' · '+label;
 const scope=($('ektaWorksheetBillingTabs')?.querySelector('[aria-pressed=true]')?.textContent||'Current view')+' · LR '+($('billingDateFrom')?.value||'Any')+' to '+($('billingDateTo')?.value||'Any');
 const table='<table><thead><tr>'+headers.map(x=>'<th>'+safe(x)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+safe(x)+'</td>').join('')+'</tr>').join('')+'</tbody></table>';
 const total=index<0?'': ' · Total: '+(kind==='damage'||kind==='short'?rows.reduce((s,r)=>s+Number(r[index].replace(/[₹,\s]/g,'')),0):money(rows.reduce((s,r)=>s+Number(r[index].replace(/[₹,\s]/g,'')),0)));
 const exportExcel=()=>{const csv=[headers,...rows].map(r=>r.map(v=>'"'+String(/^[\s]*[=+\-@\t\r]/.test(v)?"'"+v:v).replace(/"/g,'""')+'"').join(',')).join('\r\n');const url=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='Billing_'+kind+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
 const exportPrint=()=>{const w=window.open('','_blank');if(!w)return alert('Allow pop-ups for PDF.');w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${safe(title)}</title><style>@page{size:A3 landscape;margin:7mm}body{font:10px Arial}table{width:100%;border-collapse:collapse;table-layout:fixed}td,th{border:1px solid #777;padding:2px;font-size:7px;overflow-wrap:anywhere;word-break:break-word}th{background:#e2e8f0}thead{display:table-header-group}tr{break-inside:avoid}</style></head><body><h2>${safe(title)}</h2><p>${safe(scope)} · ${rows.length} trips${safe(total)}</p>${table}</body></html>`);w.document.close();w.focus();w.print();};
 if(directAction){if(!rows.length)return alert('No matching trips to export.');return directAction==='excel'?exportExcel():exportPrint();}
 const d=document.createElement('dialog');d.style.cssText='position:fixed;inset:0 0 0 auto;margin:0;width:min(1100px,96vw);max-width:96vw;height:100dvh;max-height:100dvh;background:white;border:0;box-shadow:-8px 0 35px #0003;padding:0;color:#173653';
 d.innerHTML=`<style>.ekta-report::backdrop{background:#0f172a55}.ekta-report table{border-collapse:collapse;white-space:nowrap;font-size:12px}.ekta-report td,.ekta-report th{border:1px solid #dbe3eb;padding:7px}.ekta-report th{position:sticky;top:0;background:#176579;color:white}.ekta-report tr:nth-child(even){background:#f1f5f9}.ekta-report button{padding:6px 10px;border-radius:5px;font-weight:700;font-size:12px}</style><div style="background:#16364e;color:white;padding:12px;display:flex;justify-content:space-between;align-items:center"><b>${safe(title)}</b><button data-close aria-label="Close">×</button></div><div style="padding:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button data-excel style="background:#15803d;color:white">Export Excel (CSV)</button><button data-pdf style="background:#b91c1c;color:white">Export PDF / Print</button><span>${rows.length} trips${safe(total)}</span></div><p style="padding:0 10px 8px;font-size:12px">${safe(scope)} · Current worksheet values; blank or unavailable charges excluded from charge filters.</p><div data-scroll style="overflow:auto;height:calc(100dvh - 125px)">${rows.length?table:'No matching trips.'}</div>`;
 d.className='ekta-report';document.body.append(d);d.onclose=()=>d.remove();d.querySelector('[data-close]').onclick=()=>d.close();
 d.querySelector('[data-excel]').disabled=!rows.length;d.querySelector('[data-pdf]').disabled=!rows.length;
 d.querySelector('[data-excel]').onclick=exportExcel;
 d.querySelector('[data-pdf]').onclick=exportPrint;
 installSheetArrows(d.querySelector('[data-scroll]'),d,true);d.showModal();
}

function render(){
 if(!$('ektaLedgerPage'))return;
 $('billingColumnMenu')?.remove();
 podRowsCache=new WeakMap();
 ensureLedgerSummaryUI();
 modernFilters();
 const ledgerPage=$('ektaLedgerPage');
 ledgerPage.querySelectorAll('button[onclick*="EktaInvoice.openHistory"]').forEach(b=>{b.style.display=norm(type)==='billing client'?'':'none';});
 $('ledgerBillingTab').className='px-4 py-2 rounded-lg text-xs font-bold '+(type==='Billing Client'?'bg-blue-600 text-white':'bg-slate-100');
 $('ledgerTransporterTab').className='px-4 py-2 rounded-lg text-xs font-bold '+(type==='Transporter'?'bg-orange-600 text-white':'bg-slate-100');
 const all=visible(),q=$('ledgerSearch').value,matching=all.filter(p=>[p.party_code,p.name,p.city].every((v,i)=>matches($("modernFilter"+i)?.value||"",[v]))&&(!$("modernFilter3")?.value||trips.some(t=>String(t.party_id)===String(p.id)&&matches($("modernFilter3").value,[trucks.find(x=>String(x.id)===String(t.truck_id))?.truck_number])))&&matches(q,[p.party_code,p.name,p.city,p.zone,p.mobile,p.gst_number,...trips.filter(t=>String(t.party_id)===String(p.id)).flatMap(t=>[t.trip_number,t.lr_number,trucks.find(x=>String(x.id)===String(t.truck_id))?.truck_number])]));
 if(selected&&!all.some(p=>String(p.id)===String(selected))) {selected=null;selectedTrips.clear();}
 const list=trips.filter(t=>(ledgerDate(t.loading_date)&&norm(t.trip_status)!=='cancelled')&&all.some(p=>String(p.id)===String(t.party_id)));
   const drop=$('ledgerDropdown');
  if(drop){const options=matching.slice(0,80);drop.innerHTML=options.length?options.map((p,i)=>`<button type="button" data-drop-index="${i}" onclick="window.EktaPartyLedger.select('${safe(p.id)}')" class="w-full text-left px-3 py-2 border-b hover:bg-blue-50 ${i===dropdownIndex?'bg-blue-50':''}"><b class="text-xs">${safe(partyLabel(p))}</b></button>`).join(''):'<p class="p-3 text-xs text-slate-500">No matching party</p>';drop.classList.toggle('hidden',!dropdownOpen);}
  $('ledgerBillingCards')?.classList.toggle('hidden',type!=='Billing Client');
  const podPaths=t=>[...new Set(Array.from({length:100},(_,i)=>note(t.notes,i?'POD_DOC_PATH_'+(i+1):'POD_DOC_PATH')).filter(Boolean))];
  const manualTrip=t=>parties.find(p=>String(p.id)===String(t.party_id))?.billing_mode==='MANUAL';
  const wholeBilled=t=>invoiceTripIds.has(String(t.id));
  const billed=t=>wholeBilled(t)||(manualTrip(t)&&billingInvoiceCheckOK&&podPaths(t).length>0&&(manualIssuedPods.get(String(t.id))||0)===podPaths(t).length);
  const invoiceEligible=t=>!direct(all.find(p=>String(p.id)===String(t.party_id)));
  const isReady=t=>invoiceEligible(t)&&!billed(t)&&ready(t)&&rate(t)>0;
  const counts={all:list.length,ready:list.filter(isReady).length,pending:list.filter(t=>invoiceEligible(t)&&!billed(t)&&!isReady(t)).length,billed:list.filter(t=>invoiceEligible(t)&&billed(t)).length};
  for(const [key,id] of Object.entries({all:'ledgerAllCount',ready:'ledgerReadyCount',pending:'ledgerPendingCount',billed:'ledgerBilledCount'}))if($(id))$(id).textContent=counts[key];
  document.querySelectorAll('[data-ledger-filter]').forEach(el=>el.classList.toggle('ring-2',el.dataset.ledgerFilter===statusFilter));
const p=all.find(x=>String(x.id)===String(selected));
 const activeGroup=summarySelection?[...all].filter(x=>!workingParty(x)&&summaryCompanyKey(x)===summarySelection.companyKey):[];
 $('ledgerPartyHeading').textContent=summarySelection?`${summaryCompanyName(activeGroup[0]||{})} · ${summarySelection.route==='haier'?'Haier to Haier':summarySelection.route==='other'?'Haier to Other':summarySelection.route==='return'?'Other to Haier':summarySelection.route==='review'?'Needs POD Verification':'All Trips'}`:p?`${partyLabel(p)} · Credit ${p.credit_days??0} days`:'All Billing Parties · Select a party to create an invoice';
 let openingPanel=$('ledgerOpeningPanel');
 if(!openingPanel){openingPanel=document.createElement('div');openingPanel.id='ledgerOpeningPanel';openingPanel.className='rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs';$('ledgerPartyHeading').parentElement.after(openingPanel);}
 const openingParties=summarySelection?activeGroup:p?[p]:[];
 openingPanel.hidden=!openingParties.length;
 openingPanel.innerHTML='<b>Opening Balance — party / branch (not trip or route specific)</b>'+openingParties.map(x=>`<div class="mt-2">${safe(partyLabel(x))} · Date: ${safe(x.opening_balance_date||'Not set')} · Debit: ${money(x.opening_debit)} · Credit: ${money(x.opening_credit)} · Net: ${money(Math.abs(Number(x.opening_debit||0)-Number(x.opening_credit||0)))} ${Number(x.opening_debit||0)>Number(x.opening_credit||0)?'Dr':Number(x.opening_credit||0)>Number(x.opening_debit||0)?'Cr':''}</div>`).join('');
 // The company/category is locked by the opening tab. Billing party is resolved
 // from each selected trip; no additional GST/location dropdown is needed.
 if(window.EKTA_BILLING_STANDALONE && summarySelection){
  const groupIds=new Set(activeGroup.map(x=>String(x.id)));
  if(selected && !groupIds.has(String(selected))){selected=null;selectedTrips.clear();}
 }
  const baseTs=summarySelection?list.filter(t=>activeGroup.some(x=>String(x.id)===String(t.party_id))&&(summarySelection.route==='all'||haierRoute(t)===summarySelection.route)):p?list.filter(t=>billingPartyKey(t.party_id)===billingPartyKey(p.id)):list;
 const worksheetTabs=!!(window.EKTA_BILLING_STANDALONE&&type==='Billing Client'&&(selected||summarySelection));
 const statusTs=worksheetTabs?(billingInvoiceCheckOK?baseTs.filter(t=>statusFilter==='billed'?billed(t):!billed(t)):[]):type!=='Billing Client'||statusFilter==='all'?baseTs:baseTs.filter(t=>invoiceEligible(t)&&(statusFilter==='billed'?billed(t):statusFilter==='ready'?isReady(t):!billed(t)&&!isReady(t)));
  const summaryTs=type!=='Billing Client'||statusFilter==='all'?list:list.filter(t=>invoiceEligible(t)&&(statusFilter==='billed'?billed(t):statusFilter==='ready'?isReady(t):!billed(t)&&!isReady(t)));
  const summaryMode=!selected&&!summarySelection;
  $('ledgerPartySummary')?.classList.toggle('hidden',!summaryMode);
  $('ledgerDetailArea')?.classList.toggle('hidden',summaryMode);
  if(summaryMode)renderPartySummary(matching,summaryTs);
 const searched=type!=='Billing Client'||!statementSearch.trim()?statusTs:statusTs.filter(t=>{
   const truck=trucks.find(x=>String(x.id)===String(t.truck_id));
   const dates=[t.lr_date,t.loading_date,t.start_date].filter(Boolean).flatMap(d=>{
     const iso=String(d).slice(0,10),m=iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
     return m?[iso,`${m[3]}-${m[2]}-${m[1]}`,`${m[3]}/${m[2]}/${m[1]}`]:[iso];
   });
   const pod=podSummary(t);const searchParty=parties.find(p=>String(p.id)===String(t.party_id));const fields=[searchParty?.party_code,String(searchParty?.party_code||'').split('__UNIT__')[0],searchParty?.name,searchParty?.city,truck?.truck_number,t.lr_number,pod.lrDisplay,...pod.lrs,...pod.dates,...pod.consignees,t.trip_number,t.loading_point,t.from_location,t.destination,t.to_location,...dates];
   const q=searchText(statementSearch),compact=v=>searchText(v).replace(/ /g,'');
   return matches(statementSearch,fields)||fields.some(v=>compact(v).includes(compact(q)));
 });
 const filterValue=id=>String($(id)?.value||'').trim();
 const vehicle=filterValue('billingVehicle'),lr=filterValue('billingLR'),consignee=filterValue('billingConsignee'),from=filterValue('billingDateFrom'),to=filterValue('billingDateTo');
 const compactFilter=v=>searchText(v).replace(/ /g,'');
 const includesFilter=(q,values)=>!q||values.some(v=>compactFilter(v).includes(compactFilter(q)));
 const isoFilter=v=>{const a=String(v||'').trim();let m=a.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:$|T| )/);if(m)return m[1]+'-'+m[2].padStart(2,'0')+'-'+m[3].padStart(2,'0');m=a.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/);return m?m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0'):'';};
 const ts=type!=='Billing Client'||!(vehicle||lr||consignee||from||to)?searched:searched.filter(t=>{
   const truck=trucks.find(x=>String(x.id)===String(t.truck_id)),pod=podSummary(t);
   const override=readConsigneeOverride(t.id);
   const names=override&&override.trim()?[override]:[suggestedConsignee(t),...savedConsigneeNames(t)];
   const dates=(pod.dates.length?pod.dates:[t.lr_date]).map(isoFilter).filter(Boolean);
   return includesFilter(vehicle,[truck?.truck_number])&&includesFilter(lr,[t.lr_number,...pod.lrs])&&includesFilter(consignee,names)&&(!(from||to)||dates.some(d=>(!from||d>=from)&&(!to||d<=to)));
 });
 $('ledgerStatementSearchWrap')?.classList.toggle('hidden',type!=='Billing Client');
 const tabHost=$('ledgerStatementSearchWrap');
 if(tabHost){let tabs=$('ektaWorksheetBillingTabs');if(!tabs){tabs=document.createElement('div');tabs.id='ektaWorksheetBillingTabs';tabs.style.cssText='display:flex;gap:6px;align-items:center;flex-wrap:wrap';tabHost.prepend(tabs);}tabs.hidden=!worksheetTabs;tabs.style.display=worksheetTabs?'flex':'none';if(worksheetTabs){tabs.replaceChildren();for(const [key,label] of [['unbilled','Unbilled'],['billed','Billed']]){const b=document.createElement('button');b.type='button';const active=key==='billed'?statusFilter==='billed':statusFilter!=='billed';b.textContent=label+' · '+(billingInvoiceCheckOK?baseTs.filter(t=>key==='billed'?billed(t):!billed(t)).length:'—');b.disabled=!billingInvoiceCheckOK;b.setAttribute('aria-pressed',String(active));b.style.cssText='padding:7px 12px;border-radius:6px;font-size:12px;font-weight:700;border:1px solid '+(key==='billed'?'#15803d':'#b45309')+';background:'+(active?(key==='billed'?'#15803d':'#b45309'):'#fff')+';color:'+(active?'#fff':key==='billed'?'#15803d':'#b45309');b.onclick=()=>{statusFilter=key;selectedTrips.clear();render();};tabs.append(b);}if(!billingInvoiceCheckOK){const warning=document.createElement('span');warning.textContent='Invoice status unavailable — refresh';tabs.append(warning);}}}
 if($('ledgerStatementCount'))$('ledgerStatementCount').textContent=`${ts.length} of ${statusTs.length} trips`;
 if(type==='Billing Client'){const sortDate=t=>(podSummary(t).dates.length?podSummary(t).dates:[t.lr_date]).map(isoFilter).filter(Boolean).sort()[0]||'9999-12-31';ts.sort((a,b)=>sortDate(a).localeCompare(sortDate(b))||String(podSummary(a).lrDisplay).localeCompare(String(podSummary(b).lrDisplay),undefined,{numeric:true}));}
 const active=new Set(ts.map(t=>String(t.id)));for(const id of selectedTrips)if(!active.has(id))selectedTrips.delete(id);
   const billing=type==='Billing Client';
  const head=$('ledgerTripHead');
  const haierLayout=!!(window.EKTA_BILLING_STANDALONE&&billing&&(summarySelection?activeGroup.length&&activeGroup.every(x=>/\bHAIER\b/i.test(x.name||'')):p&&/\bHAIER\b/i.test(p.name||'')));
  const haierHeaders=['Select','SN','Vehicle No.','LR No.','LR Date','Qty','From','Plant Name','To','Party Name','Size','POD Status','Remarks','Rep. Date','Unl. Date','Freight ₹','Days','Detain ₹','Unloading ₹','Unl. Bank','Unl. Payment Date','NGT ₹','Other ₹','Incentive ₹','Box Damage Qty','Total ₹','GST ₹','Grand Total ₹','Customer Invoice No.','Party Code','Billing','POD Documents','Weight (kg)','Short Qty','Bill No.','Bill Date'];
  $('billingScroll')?.classList.toggle('haier-sheet',haierLayout);
  if(head)head.innerHTML=haierLayout?`<tr>${haierHeaders.map(x=>`<th>${safe(x)}</th>`).join('')}</tr>`:billing?`<tr>${['Select','SN','Party Code','Vehicle No.','LR No.','LR Date','Qty','From','Party Name','To','Destination (Consignee)','Invoice No.','Size','POD Status','Remarks','Reporting Date','Unloading Date','Freight ₹','Days','Detention ₹','Billing','POD Documents','Weight (kg)','Packing Damage Qty','Short Qty','Unloading Charge','Bill No.','Bill Date'].map(x=>`<th class="p-2 text-left border-r border-slate-200">${x}</th>`).join('')}</tr>`:`<tr>${['Select','Trip','Truck','LR','Loading','Route','Freight ₹','POD','Billing'].map(x=>`<th class="p-2 text-left">${x}</th>`).join('')}</tr>`;
  $('ledgerBillingStatementHint')?.classList.toggle('hidden',!billing);
  $('ledgerTripRows').innerHTML=summaryMode?'':ts.length?ts.map((t,i)=>{
    const tr=trucks.find(x=>String(x.id)===String(t.truck_id));
    const pod=note(t.notes,'POD_STATUS')||'NOT SENT',r=rate(t),ok=isReady(t);
    const lockedPartyId=selectedTrips.size?String(trips.find(x=>String(x.id)===String(selectedTrips.values().next().value))?.party_id||''):String(selected||'');
    const canChoose=parties.find(p=>String(p.id)===String(t.party_id))?.billing_mode!=='MANUAL'&&ok&&!billed(t)&&(!lockedPartyId||billingPartyKey(t.party_id)===billingPartyKey(lockedPartyId));
    const select=`<input type="checkbox" ${selectedTrips.has(String(t.id))?'checked':''} ${canChoose?'':'disabled'} onchange="window.EktaPartyLedger.toggle('${safe(t.id)}',this.checked)">`;
    const billingState=manualTrip(t)?(wholeBilled(t)?'Billed (whole trip)':`${manualIssuedPods.get(String(t.id))||0}/${podPaths(t).length} POD billed · Open vehicle`):billed(t)?'Billed':ok?'Ready for billing':r<=0?'Rate pending':'POD pending';
    if(!billing)return `<tr class="border-t"><td class="p-2">${select}</td><td class="p-2">${safe(t.trip_number)}</td><td class="p-2">${safe(tr?.truck_number||'—')}${t._market?` <span style="display:inline-block;background:#ede9fe;color:#6d28d9;border:1px solid #c4b5fd;padding:2px 6px;border-radius:5px;font-size:10px;font-weight:700;vertical-align:middle;white-space:nowrap">MKT</span>`:''}</td><td class="p-2">${safe(podSummary(t).lrDisplay)}</td><td class="p-2">${safe(String(t.loading_date||'').slice(0,10)||'—')}</td><td class="p-2">${safe(t.loading_point||t.from_location||'—')} → ${safe(t.destination||t.to_location||'—')}</td><td class="p-2 text-right">${money(r)} ${isHaierTrip(t)?`<small style="display:block">Det ${money(tripCharges(t).detention)} · Labour ${money(tripCharges(t).labour)} · NGT ${money(tripCharges(t).ngt)} · Other ${money(tripCharges(t).other)} · Incentive ${money(tripCharges(t).incentive)}</small>`:''} ${billed(t)?'<span class="ml-2 text-slate-500">🔒 Locked</span>':`<button class="ml-2 text-blue-600 underline" onclick="window.EktaPartyLedger.editRate('${safe(t.id)}')">${r>0?'Edit':'Enter Rate'}</button>`}</td><td class="p-2">${safe(pod)}</td><td class="p-2">${billingState}</td></tr>`;
    // Only values actually present in current trip schema are shown. Consignee and Qty
    // require the verified per-POD record integration, not guessed from destination.
    const val=v=>safe(v==null||v===''?'—':v);
    const details=podSummary(t);
    const tripParty=parties.find(x=>String(x.id)===String(t.party_id));
    const consignees=/\bHAIER\b/i.test(tripParty?.name||'')?[suggestedConsignee(t)]:savedConsigneeNames(t).map(consigneeDisplay);
    const savedConsignee=readConsigneeOverride(t.id);
    const consigneeText=savedConsignee!==null&&savedConsignee.trim()!==''?savedConsignee:(consignees.join(' / ')||'');
    const inlineConsignee=`<input type="text" class="w-full min-w-[260px] bg-transparent border-b border-dashed border-slate-300 focus:border-blue-500 outline-none py-1" value="${safe(consigneeText)}" placeholder="Click and type consignee name" title="Click here; select/delete unwanted address. Saved when you leave this field (this browser only)." onchange="window.EktaPartyLedger.saveConsigneeInline('${safe(t.id)}',this.value)" onkeydown="if(event.key==='Enter'){this.blur()}">`;
     const cells=[select,i+1,tripParty?.party_code||'—',`<button style="color:#175a99;font-weight:bold;text-decoration:underline" onclick="window.EktaPartyLedger.openBillingEntry('${safe(t.id)}')">${safe((t._market?tr?.truck_number:details.vehicle)||tr?.truck_number||'—')}</button>${t._market?` <span style="display:inline-block;background:#ede9fe;color:#6d28d9;border:1px solid #c4b5fd;padding:2px 6px;border-radius:5px;font-size:10px;font-weight:700;vertical-align:middle;white-space:nowrap">MKT</span>`:''}${savedPODRows(t).length>1?` <span style="background:#fde68a;padding:3px 6px;border-radius:4px">${savedPODRows(t).length} POD</span>`:''}`,details.lrDisplay,details.dates.join(', ')||String(t.lr_date||'').slice(0,10),details.qty,details.from||t.loading_point||t.from_location,safe(tripParty?.name||'—'),details.to||t.destination||t.to_location,inlineConsignee,details.invoices,billingSize(details.sizes.join(' / ')||t.vehicle_category)||'—',pod,'—',reportingDate(t)||'—',unloadingDate(t)||'—',`${money(r)} ${billed(t)?'<span class="ml-2 text-slate-500" title="Issued invoice — freight locked">🔒 Locked</span>':`<button class="ml-2 text-blue-600 underline" onclick="window.EktaPartyLedger.editRate('${safe(t.id)}')">Edit</button>`}`,billingDetentionDays(t),billed(t)?'—':money(tripCharges(t).detention),billingState,`<button class="text-blue-600 underline mr-2" onclick="window.EktaPartyLedger.podAction('${safe(t.id)}','view')">View POD</button><button class="text-emerald-700 underline" onclick="window.EktaPartyLedger.podAction('${safe(t.id)}','download')">Download</button>`,details.weight,`${safe(details.damage)} ${billed(t)?'':`<button class="text-blue-600 underline" onclick="window.EktaPartyLedger.openBillingEntry('${safe(t.id)}')">Edit</button>`}`,details.short,isHaierTrip(t)||note(t.notes,'BILLING_LABOUR')!==''?money(tripCharges(t).labour):details.unloading];
    if(billing&&!haierLayout){const bills=billingInvoiceCheckOK?(issuedByTrip.get((t._market?'market:':'own:')+t.id)||[]).map(x=>x.invoice):[];cells.push([...new Set(bills.map(x=>x.invoice_no).filter(Boolean))].join(' / '),[...new Set(bills.map(x=>x.invoice_date).filter(Boolean))].join(' / '));}
    if(haierLayout){
     const links=billingInvoiceCheckOK?(issuedByTrip.get((t._market?'market:':'own:')+t.id)||[]):[];
     const bills=[...new Map(links.map(x=>[x.invoice.id,x.invoice])).values()];
     const issued=links.length>0, charges=issued?Object.fromEntries(chargeKeys.map(k=>[k,links.reduce((sum,x)=>sum+chargeNumber(x.line[k]),0)])):tripCharges(t);
     const payments=tripUnloadingPayments(t);
     const uniq=a=>[...new Set(a.filter(Boolean))].join(' / ');
     const plant=uniq(savedPODRows(t).map(d=>consigneeDisplay(d['Consignor / Address']||d['Consignor']||d['Consignor Name'])));
     const total=chargeKeys.reduce((sum,k)=>sum+charges[k],0);
     const amountOK=billingInvoiceCheckOK&&(!billed(t)||issued);
     const amt=k=>amountOK?money(charges[k]):'—';
     const a=[cells[0],cells[1],cells[3],cells[4],cells[5],cells[6],cells[7],plant,cells[9],cells[10],cells[12],cells[13],cells[14],cells[15],cells[16],issued?amt('freight'):cells[17],cells[18],amt('detention'),amt('labour'),unloadingAvailable?payments.map(x=>x.bank_account_name||'Bank').join(' / '):'Unavailable',unloadingAvailable?payments.map(x=>x.transaction_date||'—').join(' / '):'Unavailable',amt('ngt'),amt('other'),amt('incentive'),cells[23],amountOK&&!issued?money(total):'—','—','—',cells[11],cells[2],cells[20],cells[21],cells[22],cells[24],uniq(bills.map(x=>x.invoice_no)),uniq(bills.map(x=>x.invoice_date))];
     return `<tr class="border-t hover:bg-blue-50/40" title="Trip ${safe(t.trip_number)}">${a.map((v,j)=>`<td class="${j===16?'haier-days':j===30&&ok?'haier-ready':''}">${[0,2,9,15,24,31].includes(j)?v:val(v)}</td>`).join('')}</tr>`;
    }
    return `<tr class="border-t hover:bg-blue-50/40" title="Trip ${safe(t.trip_number)}">${cells.map((v,j)=>`<td class="p-2 border-r border-slate-100">${j===0||j===3||j===8||j===10||j===17||j===21||j===23?v:val(v)}</td>`).join('')}</tr>`;
  }).join(''):`<tr><td colspan="${haierLayout?haierHeaders.length:billing?28:9}" class="p-5 text-center text-slate-500">No loaded trips for this party.</td></tr>`;
installColumnFilters(ts,statusTs);
$('ledgerMessage').textContent=`${type==='Billing Client'?'Billing Parties':'Transporters'}: ${all.length} records · ${matching.length} visible${rateTableReady?'':' · ⚠ Billing rate overrides unavailable'}${unloadingAvailable?' · Unloading: '+unloadingPayments.length+' payments loaded':' · ⚠ Accounts unloading unavailable'}${billingRateError?' · Rate Master read failed: '+billingRateError:!billingInvoiceCheckOK?' · Automatic rate paused: invoice status unavailable':' · Rate Master: '+billingRateMaster.length+' rates loaded'}`;
 if($('billingReportView')){$('billingReportView').disabled=summaryMode||!billing||!billingInvoiceCheckOK;}
 $('ledgerSelection').textContent=`${selectedTrips.size} selected · ${money(ts.filter(t=>selectedTrips.has(String(t.id))).reduce((s,t)=>s+rate(t),0))}`;
}
async function refresh(){if(loading)return;loading=true;detentionReadOK=false;detentionSlabs=[];billingRateMaster=[];billingInvoiceCheckOK=false;billingRateError='';$('ledgerMessage').textContent='Loading live Supabase records...';try{if(!S()?.from)throw Error('Supabase client unavailable');const rateRead=ledgerReadAll(()=>S().from('party_rate_list').select('*')).then(data=>({data}),error=>({error}));const [a,b,c,d,e]=await Promise.all([ledgerReadAll(()=>S().from('parties').select('*')).then(data=>({data})),ledgerReadAll(()=>S().from('trips').select('*')).then(data=>({data})),ledgerReadAll(()=>S().from('trucks').select('id,truck_number')).then(data=>({data})),S().from('party_trip_billing_rates').select('trip_id,freight_amount,reason,updated_at'),S().from('party_haier_route_verifications').select('trip_id,route_category')]);for(const r of [a,b,c])if(r.error)throw r.error;parties=a.data||[];trips=b.data||[];trucks=c.data||[];const [mt,mv]=await Promise.all([ledgerReadAll(()=>S().from('market_trips').select('*')),ledgerReadAll(()=>S().from('market_vehicles').select('id,truck_number,vehicle_type'))]);const marketVehicles=new Map(mv.map(v=>[v.id,v]));for(const m of mt){if(!m.party_id||norm(m.trip_status)==='cancelled')continue;const v=marketVehicles.get(m.vehicle_id);if(!v)continue;const key='market:'+v.id; if(!trucks.some(x=>x.id===key))trucks.push({id:key,truck_number:v.truck_number});trips.push({...m,_market:true,truck_id:key,vehicle_category:v.vehicle_type,freight_amount:m.customer_freight});}rateTableReady=!d.error;haierVerificationAvailable=!e.error;haierVerified={};if(!e.error)for(const x of e.data||[])if(['haier','other'].includes(x.route_category))haierVerified[String(x.trip_id)]=x.route_category;else console.warn('[HAIER verification] Unknown category',x);if(e.error)console.warn('[HAIER verification] SQL setup or read permission required:',e.error);overrides={};if(!d.error)for(const x of d.data||[])overrides[x.trip_id]=x;
 unloadingAvailable=false;unloadingPayments=[];try{unloadingPayments=await ledgerReadAll(()=>S().from('account_transactions').select('id,trip_id,truck_id,party_id,market_trip_id,market_vehicle_id,debit,credit,bank_account_name,transaction_date,reference_number').eq('category','UNLOADING').eq('posting_status','CONFIRMED'));unloadingAvailable=true;}catch(e){console.warn('Unloading unavailable',e);}
 ledgerReceiptOK=false;ledgerReceipts=[];if(!window.EKTA_BILLING_STANDALONE){try{ledgerReceipts=await ledgerReadAll(()=>S().from('account_transactions').select('id,party_id,credit,debit,category,transaction_date,bank_name,bank_account_name,reference_number,user_remark,opening_balance_allocation,trip_id,transporter_allocations').eq('posting_status','CONFIRMED').in('category',['PARTY_ADVANCE','PARTY_BALANCE','PARTY_ADVANCE_RETURN']));ledgerReceiptOK=true;}catch(e){console.warn(e);}}
 receiptReturns=new Map();receiptReturnUnknown=new Set();
 if(ledgerReceiptOK){
  const affected=[...new Set(ledgerReceipts.filter(r=>r.category==='PARTY_ADVANCE_RETURN'&&workingParty(parties.find(p=>String(p.id)===String(r.party_id))||{})).map(r=>String(r.party_id)))];
  for(const id of affected){try{
   const {data,error}=await S().rpc('ekta_party_return_receipts',{p_party_id:id,p_through:'9999-12-31'});if(error||!Array.isArray(data))throw error||Error('Return data unavailable');
   const expected=ledgerReceipts.filter(r=>String(r.party_id)===id&&r.category==='PARTY_ADVANCE_RETURN').reduce((n,r)=>n+Math.round(Number(r.debit||0)*100),0);
   const verified=data.reduce((n,r)=>n+Math.round(Number(r.returned||0)*100),0);
   if(expected!==verified||data.some(r=>Number(r.returned)>0&&!ledgerReceipts.some(x=>String(x.id)===String(r.receipt_id)&&String(x.party_id)===id)))throw Error('Return reconciliation mismatch');
   for(const r of data)receiptReturns.set(String(r.receipt_id),Number(r.returned||0));
  }catch(e){receiptReturnUnknown.add(id);console.warn('Unallocated return verification unavailable',e);}}
 }
 pendingHistoryOK=false;pendingHistory=[];if(!window.EKTA_BILLING_STANDALONE){try{pendingHistory=(await ledgerReadAll(()=>S().from('transporter_historical_trips').select('id,party_id,source_key,entry_number,entry_date,loading_date,vehicle_number,from_location,to_location,freight_amount,reporting_date,unloading_date,transporter_working'))).map(t=>({...t,_historical:true}));const liveIds=new Set(trips.filter(t=>!t._market).map(t=>String(t.id)));if(pendingHistory.some(t=>liveIds.has(String(t.id))))throw Error('Historical trip ID conflict');pendingHistoryOK=true;}catch(e){console.warn('Pending history unavailable',e);}}
 try{const result=await rateRead;if(result.error)throw result.error;billingRateMaster=result.data;}catch(e){billingRateError=e.message||String(e);console.warn('[Billing rate master]',e);}
 try{const r=await S().rpc('ekta_get_detention_slabs');if(r.error)throw r.error;detentionSlabs=r.data||[];detentionReadOK=true;}catch(e){console.warn('Detention slab read failed',e);}
 // Read-only: derive billed trips from issued invoices and their saved trip lines.
 // Never mark a trip billed from a draft or a missing invoice linkage.
 invoiceTripIds=new Set();manualIssuedPods=new Map();issuedByTrip=new Map();issuedHaierLines=[];
 const inv=await ledgerReadAll(()=>S().from('ekta_freight_invoices').select('id,invoice_no,invoice_date,party_id,party_name').eq('status','ISSUED')).then(data=>({data}),error=>({error}));
 if(inv.error){console.warn('[EKTA LEDGER] Invoice status unavailable:',inv.error);$('ledgerMessage').textContent='Invoice status could not be verified: '+inv.error.message;}
 else {billingInvoiceCheckOK=true;}
 if(!inv.error&&inv.data?.length){
  const ids=inv.data.map(x=>x.id).filter(Boolean);const invoices=new Map(inv.data.map(x=>[String(x.id),x]));
  for(let i=0;i<ids.length;i+=100){
   const lines=await ledgerReadAll(()=>S().from('ekta_freight_invoice_lines').select('id,invoice_id,trip_id,market_trip_id,manual_pod_id,lr,truck,freight,detention,labour,ngt,other,incentive').in('invoice_id',ids.slice(i,i+100))).then(data=>({data}),error=>({error}));
   if(lines.error){billingInvoiceCheckOK=false;invoiceTripIds.clear();manualIssuedPods.clear();issuedByTrip.clear();console.warn('[EKTA LEDGER] Invoice lines unavailable:',lines.error);$('ledgerMessage').textContent='Invoice trip mapping could not be verified: '+lines.error.message;break;}
   for(const line of lines.data||[]){const invoice=invoices.get(String(line.invoice_id));if(invoice&&/\bHAIER\b/i.test(invoice.party_name||'')&&!line.trip_id&&!line.market_trip_id)issuedHaierLines.push({invoice,line});}
   for(const line of lines.data||[])if(line.trip_id||line.market_trip_id){const k=String(line.trip_id||line.market_trip_id);const key=(line.market_trip_id?'market:':'own:')+k;const invoice=invoices.get(String(line.invoice_id));if(invoice){if(!issuedByTrip.has(key))issuedByTrip.set(key,[]);issuedByTrip.get(key).push({invoice,line});}if(line.manual_pod_id)manualIssuedPods.set(k,(manualIssuedPods.get(k)||0)+1);else invoiceTripIds.add(k);}
  }
 }
 if(billingInvoiceCheckOK){for(const t of trips){const matches=historicalMatches(t,issuedHaierLines);if(!matches.length)continue;const key=(t._market?'market:':'own:')+t.id;issuedByTrip.set(key,[...(issuedByTrip.get(key)||[]),...matches]);invoiceTripIds.add(String(t.id));}}
 render();}catch(e){$('ledgerMessage').textContent='Unable to load: '+e.message;console.error('[EKTA LEDGER]',e);}finally{loading=false;}}
async function saveBillingAdjustments(t,changes,remark){
 if(!billingInvoiceCheckOK||invoiceTripIds.has(String(t.id))||!validTrip(t))throw Error('Trip locked or unavailable');
 if(await checkIssuedTripOnServer(t.id))throw Error('Issued invoice locked');
 if(remark.length>500||!remark)throw Error('Enter reason for charge changes');
 for(const [k,v] of Object.entries(changes)){if(!['detention','labour','ngt','other','incentive','detention_days'].includes(k)||!Number.isFinite(v)||v<0||v>1e9||Math.abs(v*100-Math.round(v*100))>0.00001||(k==='detention_days'&&!Number.isInteger(v)))throw Error('Invalid '+k);}
 const links=await S().from('ekta_freight_invoice_lines').select('invoice_id').eq('billing_lock',true).eq(t._market?'market_trip_id':'trip_id',t.id).limit(1);
 if(links.error)throw links.error;if(links.data?.length)throw Error('Existing invoice or draft found. Review that bill first.');
 const table=t._market?'market_trips':'trips';const fresh=await S().from(table).select('notes,party_id,trip_status').eq('id',t.id).single();if(fresh.error)throw fresh.error;
 if(String(fresh.data.party_id)!==String(t.party_id)||norm(fresh.data.trip_status)==='cancelled'||(fresh.data.notes||'')!==(t.notes||''))throw Error('Trip changed; refresh first');
 let notes=fresh.data.notes||'';for(const [key,value] of Object.entries({...Object.fromEntries(Object.entries(changes).map(([k,v])=>['BILLING_'+k.toUpperCase(),v])),BILLING_CHARGES_REMARK:encodeURIComponent(remark),...(Object.hasOwn(changes,'other')?{BILLING_OTHER_REMARK:encodeURIComponent(remark)}:{})})){notes=notes.replace(new RegExp('\\[TRACKING:'+key+'=[^\\]]*\\]','gi'),'').trim()+' [TRACKING:'+key+'='+value+']';}
 let q=S().from(table).update({notes}).eq('id',t.id).eq('party_id',t.party_id);q=fresh.data.notes==null?q.is('notes',null):q.eq('notes',fresh.data.notes);const result=await q.select('id,notes').single();if(result.error)throw result.error;if(result.data?.notes!==notes)throw Error('Save not confirmed');t.notes=notes;render();
}
async function saveOtherCharge(t,amount,remark){
 if(!billingInvoiceCheckOK||invoiceTripIds.has(String(t.id))||!validTrip(t))throw Error('Trip locked or unavailable');
 if(!Number.isFinite(amount)||amount<0||amount>1e9||Math.abs(amount*100-Math.round(amount*100))>0.00001||remark.length>500||(amount>0&&!remark))throw Error('Enter valid Other Charge and remark');
 const links=await S().from('ekta_freight_invoice_lines').select('invoice_id').eq('billing_lock',true).eq(t._market?'market_trip_id':'trip_id',t.id).limit(1);
 if(links.error)throw links.error;if(links.data?.length)throw Error('Existing invoice or draft found. Review that bill first.');
 const table=t._market?'market_trips':'trips';const fresh=await S().from(table).select('notes,party_id,trip_status').eq('id',t.id).single();if(fresh.error)throw fresh.error;
 if(String(fresh.data.party_id)!==String(t.party_id)||norm(fresh.data.trip_status)==='cancelled'||(fresh.data.notes||'')!==(t.notes||''))throw Error('Trip changed; refresh first');
 let notes=fresh.data.notes||'';for(const [key,value] of Object.entries({BILLING_OTHER:amount,BILLING_OTHER_REMARK:encodeURIComponent(remark)})){notes=notes.replace(new RegExp('\\[TRACKING:'+key+'=[^\\]]*\\]','gi'),'').trim()+' [TRACKING:'+key+'='+value+']';}
 let q=S().from(table).update({notes}).eq('id',t.id).eq('party_id',t.party_id);q=fresh.data.notes==null?q.is('notes',null):q.eq('notes',fresh.data.notes);const result=await q.select('id,notes').single();if(result.error)throw result.error;if(result.data?.notes!==notes)throw Error('Save not confirmed');t.notes=notes;render();
}
function otherRemark(t){try{return decodeURIComponent(note(t.notes,'BILLING_OTHER_REMARK'));}catch(e){return note(t.notes,'BILLING_OTHER_REMARK');}}
async function openBillingEntry(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 const party=parties.find(p=>String(p.id)===String(t.party_id));if(norm(party?.party_type)!=='billing client')return;
 const truck=trucks.find(x=>String(x.id)===String(t.truck_id));
 const manual=party.billing_mode==='MANUAL';if(t._market&&manual)return alert("Market manual POD billing is not enabled.");
 const special=displayPartyCode(party)==='339',locked=invoiceTripIds.has(String(t.id))||!billingInvoiceCheckOK;
 const docs=[],groups=new Map();
 for(let slot=1;slot<=100;slot++){
  const path=note(t.notes,slot===1?'POD_DOC_PATH':`POD_DOC_PATH_${slot}`);let r={};
  try{r=JSON.parse(decodeURIComponent(note(t.notes,`POD_OCR_${slot}`)||'%7B%7D'))||{};}catch(e){}
  for(const [label,key] of Object.entries({'LR Number':'LR_NUMBER','LR Date':'LR_DATE','Consignor / Address':'CONSIGNOR','Consignee / Address':'CONSIGNEE','Quantity':'QTY','Vehicle Size':'VEHICLE_TYPE','Invoice Number':'INVOICE_NO','Weight':'WEIGHT','Packing Damage Qty':'PACKING_DAMAGE_QTY','Short Qty':'SHORT_QTY','Vehicle Number':'VEHICLE','From':'FROM','To':'TO'})){const v=note(t.notes,`POD_${key}_DOC_${slot}`);if(v)r[label]=v;}
  if(!path&&!Object.values(r).some(Boolean))continue;
  const key=manual?(path||String(slot)):(String(r['LR Number']||'').trim().toUpperCase()||path||String(slot));
  if(!groups.has(key)){const item={r,paths:[],slots:[slot]};groups.set(key,item);docs.push(item);}else{groups.get(key).slots.push(slot);const old=groups.get(key).r;for(const [k,v] of Object.entries(r))if(!old[k]&&v)old[k]=v;}
  if(path&&!groups.get(key).paths.includes(path))groups.get(key).paths.push(path);
 }
 if(!docs.length)docs.push({r:{...(savedPODRows(t)[0]||{})},paths:[],slots:[1]});
 if(docs.length===1&&!docs[0].r['LR Number'])docs[0].r['LR Number']=t.lr_number||note(t.notes,'POD_LR_NUMBER')||'';
 if(docs.length===1)for(const [k,v] of Object.entries(savedPODRows(t)[0]||{}))if(!docs[0].r[k])docs[0].r[k]=v;
 for(const doc of docs){if(!String(doc.r['LR Date']||'').trim()){doc.suggestedLRDate=ledgerDate(t.lr_date)||ledgerDate(note(t.notes,'POD_LR_DATE'));}}
 const d=document.createElement('dialog');d.id='ektaCompactBilling';d.style.cssText='margin:auto;width:96vw;max-width:1500px;height:94vh;max-height:94vh;padding:0;border:0;border-radius:12px;background:#f1f5f9;color:#172b40;overflow:hidden';
 const editable={'LR Number':'LR_NUMBER','Quantity':'QTY','Vehicle Size':'VEHICLE_TYPE','LR Date':'LR_DATE','Consignor':'CONSIGNOR','Consignee':'CONSIGNEE','Invoice Number':'INVOICE_NO','From':'FROM','To':'TO','Weight (kg)':'WEIGHT','Packing Damage Qty':'PACKING_DAMAGE_QTY','Short Qty':'SHORT_QTY'};
 const tripDateField=(label,key,value,i)=>`<label class="eb-field"><span>${safe(label)}</span><input type="date" ${!locked&&!special&&i===0?`data-trip-date="${key}"`:'readonly'} value="${safe(value||'')}"></label>`;
 const field=(label,value,wide=false)=>`<label class="eb-field ${wide?'eb-wide':''}"><span>${safe(label)}</span><input ${!locked&&!special&&editable[label]?`data-pod-field="${editable[label]}"`:'readonly'} value="${safe(value??'')}" title="${safe(value??'')}"></label>`;
 const adjustValues={...tripCharges(t),detention_days:billingDetentionDays(t)};
 const adjustField=(label,k)=>`<label class="eb-field"><span>${label}</span><input data-adjust="${k}" type="number" min="0" step="${k==='detention_days'?1:0.01}" value="${safe(adjustValues[k]==='—'?'':adjustValues[k])}" ${locked||special?'readonly':''}></label>`;
 d.innerHTML=`<style>#ektaCompactBilling *{box-sizing:border-box}#ektaCompactBilling::backdrop{background:#0f172a99}#ektaCompactBilling .eb-shell{height:100%;display:flex;flex-direction:column;font:13px Arial,sans-serif}#ektaCompactBilling .eb-head,#ektaCompactBilling .eb-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px;flex-shrink:0}#ektaCompactBilling .eb-head{background:#16354d;color:white}#ektaCompactBilling .eb-body{flex:1;min-height:0;overflow:auto;padding:12px}#ektaCompactBilling .eb-grid{display:grid;grid-template-columns:repeat(${Math.min(docs.length,2)},minmax(0,1fr));gap:12px}#ektaCompactBilling .eb-card{min-width:0;background:white;border:1px solid #cbd5e1;border-radius:10px;overflow:hidden}#ektaCompactBilling .eb-title{padding:9px 12px;background:#e8eef5;font-weight:bold}#ektaCompactBilling .eb-preview{height:35vh;min-height:180px;background:#e2e8f0;display:flex;flex-direction:column}#ektaCompactBilling .eb-preview iframe,#ektaCompactBilling .eb-preview img{width:100%;flex:1;min-height:0;object-fit:contain;border:0}#ektaCompactBilling .eb-fields{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:7px;padding:12px}#ektaCompactBilling .eb-field{min-width:0;display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:bold;color:#475569}#ektaCompactBilling .eb-wide{grid-column:span 2}#ektaCompactBilling input,#ektaCompactBilling select{width:100%;min-width:0;border:1px solid #cbd5e1;border-radius:5px;padding:6px;font:13px Arial;background:white;color:#172b40}#ektaCompactBilling input[readonly]{background:#f8fafc}#ektaCompactBilling button{cursor:pointer;border-radius:6px;padding:7px 12px;font-weight:bold}#ektaCompactBilling button:disabled{opacity:.55;cursor:not-allowed}#ektaCompactBilling .eb-foot{background:white;border-top:1px solid #cbd5e1;flex-wrap:wrap}@media(max-width:760px){#ektaCompactBilling .eb-grid{grid-template-columns:1fr}#ektaCompactBilling .eb-fields{grid-template-columns:repeat(2,minmax(0,1fr))}}</style><div class="eb-shell"><header class="eb-head"><div><strong style="font-size:22px">${safe(truck?.truck_number||t.trip_number)}</strong><div>${safe(party.name)} · ${safe(t.loading_point||t.from_location||'')} → ${safe(t.destination||t.to_location||'')}</div></div><div>${docs.length} POD · 1 Trip <button data-close style="background:#ffffff22;color:white">✕ Close</button></div></header><main class="eb-body"><div class="eb-grid">${docs.map(({r,paths,suggestedLRDate},i)=>`<section class="eb-card"><div class="eb-title">POD ${i+1} · ${safe(r['LR Number']||'LR not verified')}</div><div class="eb-preview" data-preview="${i}">Loading original POD…</div><div class="eb-fields">${field('Billing Party',party.name,true)}${field('LR Number',r['LR Number'])}${field('LR Date',r['LR Date']||suggestedLRDate)}${field('From',r['From']||t.loading_point||t.from_location)}${field('To',r['To']||t.destination||t.to_location)}${field('Quantity',r['Quantity'])}${field('Vehicle Size',r['Vehicle Size']||t.vehicle_category)}${field('Consignee',r['Consignee / Address']||r['Consignee']||r['Consignee Name'],true)}${field('Invoice Number',r['Invoice Number']||r['Invoice No'],true)}${tripDateField('Reporting Date','reporting_date',reportingDate(t),i)}${tripDateField('Unloading Date','unloading_date',unloadingDate(t),i)}${field('Weight (kg)',r['Weight'])}${field('Packing Damage Qty',r['Packing Damage Qty'])}${field('Short Qty',r['Short Qty'])}${isHaierTrip(t)?(i===0?chargeKeys.map((k,j)=>`<label class="eb-field">${chargeLabels[j]}<input data-charge="${k}" type="number" min="0" step="0.01" value="${tripCharges(t)[k]}" ${locked||special?'readonly':''}></label>`).join(''):'<p>Trip charges are edited in the first POD card and billed once.</p>'):`${!manual&&i===0?`${field('Actual Unloading (Accounts)',podSummary(t).unloading)}${field('POD Freight',docs.length===1?rate(t):'Not allocated')}${adjustField('Detention Days','detention_days')}${adjustField('Detention ₹','detention')}${adjustField('Labour / Unloading ₹','labour')}${adjustField('NGT ₹','ngt')}${adjustField('Other ₹','other')}${adjustField('Incentive ₹','incentive')}`:manual?`${field('Unloading Charge',podSummary(t).unloading)}${field('POD Freight',docs.length===1?rate(t):'Not allocated')}${field('Detention',money(tripCharges(t).detention))}${field('Labour',money(tripCharges(t).labour))}${field('NGT',money(tripCharges(t).ngt))}${field('Other',manual?'Not set':money(tripCharges(t).other))}${field('Incentive',money(tripCharges(t).incentive))}`:'<p>Trip charges are edited in the first POD card and billed once.</p>'}`}</div></section>`).join('')}</div><p style="padding:8px;color:#64748b">LR Date filled from trip when POD date is missing: verify against each original LR before saving. Edit POD details and save separately. Charges and party allocation are unchanged. A combined PDF remains one original document.</p></main><footer class="eb-foot"><div style="flex:1;min-width:180px"><strong>Trip freight</strong><div>${special?'Code 339 allocation pending':locked?'Invoice locked / status unavailable':'Existing trip-level freight only'}</div></div><label class="eb-field">Freight ₹<input data-rate type="number" min="0.01" step="0.01" value="${rate(t)}" ${special||locked?'readonly':''}></label><label class="eb-field">Reason<input data-reason value="Rate confirmed by office" ${special||locked?'readonly':''}></label>${!manual&&!isHaierTrip(t)?`<label class="eb-field">Charge Remark<input data-adjust-remark maxlength="500" placeholder="Reason for charges" ${locked||special?'readonly':''}></label><button data-adjust-save style="background:#15803d;color:white" ${locked||special?'disabled':''}>✓ Save Charges</button>`:''}<button data-save-pod style="background:#245a91;color:white" ${special||locked?'disabled':''}>Save POD Details</button><button data-save style="background:#17674c;color:white" ${special||locked?'disabled':''}>${isHaierTrip(t)?'Save Charges':'Save trip freight'}</button></footer></div>`;
 document.body.append(d);d.onclose=()=>d.remove();d.querySelector('[data-close]').onclick=()=>d.close();d.showModal();
 if(!manual&&!isHaierTrip(t)){
 const values={...tripCharges(t),detention_days:billingDetentionDays(t)};
 const btn=d.querySelector('[data-adjust-save]');
 btn.onclick=async()=>{btn.disabled=true;try{const changes={};for(const e of d.querySelectorAll('[data-adjust]')){const k=e.dataset.adjust,initial=values[k]==='—'?'':String(values[k]);if(e.value===initial)continue;if(!e.value.trim()||!e.checkValidity())throw Error('Invalid '+k);changes[k]=Number(e.value);}if(!Object.keys(changes).length)throw Error('No changes');await saveBillingAdjustments(t,changes,d.querySelector('[data-adjust-remark]').value.trim());d.close();alert('Billing charges saved.');}catch(e){alert('Charges not saved: '+e.message);}finally{btn.disabled=false;}};
 }

 if(!manual&&isHaierTrip(t)){
 const panel=document.createElement('section');panel.style.cssText='margin:12px 0;padding:12px;border:1px solid #bbd8ca;border-radius:9px;background:#eef8f3;display:flex;gap:12px;align-items:end;flex-wrap:wrap';
 panel.innerHTML=`<label class="eb-field" style="flex:1;min-width:130px">Other Charge ₹<input data-other-amount type="number" min="0" step="0.01" value="${safe(tripCharges(t).other)}" ${locked||special?'readonly':''}></label><label class="eb-field" style="flex:3;min-width:220px">Other Charge Remark<input data-other-remark maxlength="500" value="${safe(otherRemark(t))}" placeholder="Reason for additional charge" ${locked||special?'readonly':''}></label><button data-other-save style="background:#15803d;color:white" ${locked||special?'disabled':''}>✓ Save Other Charge</button><small style="width:100%;color:#475569">Original freight remains unchanged. Other charge is included once when creating the bill.</small>`;
 d.querySelector('.eb-body').append(panel);const btn=panel.querySelector('[data-other-save]');btn.onclick=async()=>{btn.disabled=true;try{const input=panel.querySelector('[data-other-amount]');if(!input.value.trim())throw Error('Enter amount (0 to clear)');await saveOtherCharge(t,Number(input.value),panel.querySelector('[data-other-remark]').value.trim());d.close();alert('Other charge saved. Original freight unchanged.');}catch(e){alert('Other charge not saved: '+e.message);}finally{btn.disabled=false;}};
 }

 if(manual){
  d.querySelector('[data-save]').disabled=true;
  d.querySelector('[data-rate]').readOnly=true;
  d.querySelector('[data-reason]').readOnly=true;
  const cards=[...d.querySelectorAll('.eb-card')];
  const keys={'POD Freight':'freight','Detention':'detention','Labour':'labour','NGT':'ngt','Other':'other','Incentive':'incentive'};
  const status=document.createElement('p');status.textContent='Loading POD allocations…';d.querySelector('.eb-body').prepend(status);
  try{
   const result=await S().rpc('ekta_get_manual_pods',{p_trip_id:t.id});if(result.error)throw result.error;
   if(!d.isConnected)return;
   const rows=result.data||[];
   status.textContent='Manual billing · Trip freight '+money(t.freight_amount)+' · Allocated '+money(rows.reduce((a,r)=>a+Number(r.freight||0),0));
   cards.forEach((card,i)=>{
    const path=docs[i].paths[0],row=rows.find(r=>r.pod_doc_path===path);
    const editable=!!path&&!row?.invoice_id&&!special&&!locked;
    for(const label of card.querySelectorAll('.eb-field')){const key=keys[label.querySelector('span')?.textContent];if(!key)continue;const input=label.querySelector('input');input.type='number';input.min='0';input.step='0.01';input.value=row?.[key]??0;input.readOnly=!editable;input.dataset.manualCharge=key;}
    const bar=document.createElement('div');bar.style.cssText='padding:10px;display:flex;gap:10px;align-items:center';
    const text=document.createElement('span');text.textContent=row?.invoice_id?(row.invoice_status+' · '+(row.invoice_no||'Draft')):'Unbilled';bar.append(text);
    const btn=document.createElement('button');btn.textContent='Save POD Freight & Charges';btn.style.cssText='background:#17674c;color:white';btn.disabled=!editable;bar.append(btn);card.append(bar);
    const bill=document.createElement('button');bill.textContent=row?.invoice_id?'Open '+(row.invoice_no||'Draft'):'Create Manual Bill';bill.style.cssText='background:#175a99;color:white';bill.disabled=!row?.invoice_id&&(!editable||!ready(t)||!(Number(row?.freight)>0));bar.append(bill);
    bill.onclick=()=>{if(!window.EktaInvoice?.openManual)return alert('Manual invoice module unavailable');if(row.invoice_id){d.close();window.EktaInvoice.load(row.invoice_id);return;}for(const input of card.querySelectorAll('[data-manual-charge]'))if(Number(input.value)!==Number(row[input.dataset.manualCharge]||0))return alert('Save POD charges first');const r=docs[i].r;const line={trip_id:t.id,manual_pod_id:row.id,truck:r['Vehicle Number']||truck?.truck_number||'',lr:r['LR Number']||'',lr_date:ledgerDate(r['LR Date'])||docs[i].suggestedLRDate||'',qty:r['Quantity']||'',from:r['From']||'',to:r['To']||'',size:billingSize(r['Vehicle Size']),customer_invoice_no:r['Invoice Number']||'',reporting_date:reportingDate(t)||'',unloading_date:unloadingDate(t)||''};for(const k of Object.values(keys))line[k]=Number(row[k]||0);d.close();window.EktaInvoice.openManual({party,lines:[line]});};
    btn.onclick=async()=>{btn.disabled=true;try{const args={p_trip_id:t.id,p_doc_path:path};for(const input of card.querySelectorAll('[data-manual-charge]')){const v=Number(input.value);if(input.value===''||!Number.isFinite(v)||v<0)throw Error('Enter valid non-negative amounts');args['p_'+input.dataset.manualCharge]=v;}const r=await S().rpc('ekta_save_manual_pod',args);if(r.error)throw r.error;if(!r.data)throw Error('Save not confirmed');d.close();await openBillingEntry(t.id);}catch(e){alert('POD freight save failed: '+e.message);btn.disabled=false;}};
   });
  }catch(e){status.textContent='Manual POD allocation unavailable: '+e.message;}
 }
 const podSave=d.querySelector('[data-save-pod]');
 podSave.onclick=async()=>{if(locked||special)return;podSave.disabled=true;try{
 if(await checkIssuedTripOnServer(t.id))throw Error('Invoice issued; POD locked.');
 const fresh=await S().from(t._market?'market_trips':'trips').select('*').eq('id',t.id).single();if(fresh.error)throw fresh.error;
 if((fresh.data.notes||'')!==(t.notes||''))throw Error('Trip changed. Close and refresh before editing.');
 if(docs.some(doc=>doc.suggestedLRDate)&&!confirm('Confirm LR dates against each original POD before saving. Missing dates have been suggested from the trip. Continue?'))return;
 let notes=fresh.data.notes||'';let changed=false;const datePatch={};
 for(const el of d.querySelectorAll('[data-trip-date]')){if(el.value===el.defaultValue)continue;const key=el.dataset.tripDate;if(!Object.prototype.hasOwnProperty.call(fresh.data,key))throw Error('Date column unavailable: '+key);if(!el.value||!/^\d{4}-\d{2}-\d{2}$/.test(el.value))throw Error('Enter a valid date.');if(String(fresh.data[key]??'')!==String(t[key]??''))throw Error('Trip dates changed; refresh first.');datePatch[key]=el.value;}
 const rep=datePatch.reporting_date||reportingDate(t),unl=datePatch.unloading_date||unloadingDate(t);if(Object.keys(datePatch).length&&rep&&unl&&unl<rep)throw Error('Unloading date cannot precede reporting date.');
 const cards=[...d.querySelectorAll('.eb-card')];
 const lrValues=cards.map(c=>c.querySelector('[data-pod-field="LR_NUMBER"]')?.value.trim().toUpperCase()||'').filter(Boolean);
 if(new Set(lrValues).size!==lrValues.length)throw Error('Different PODs must not be merged by assigning the same LR number here.');
 for(let i=0;i<docs.length;i++){const doc=docs[i];for(const el of cards[i].querySelectorAll('[data-pod-field]')){const value=el.value.trim();if(value===el.defaultValue.trim()&&!(el.dataset.podField==='LR_DATE'&&doc.suggestedLRDate&&value))continue;if(!value||/[\]\r\n]/.test(value))throw Error('Enter a non-empty single-line value without closing brackets.');if(['QTY','PACKING_DAMAGE_QTY','SHORT_QTY'].includes(el.dataset.podField)&&!/^\d+$/.test(value))throw Error('Enter valid whole quantity.');if(el.dataset.podField==='WEIGHT'&&!/^\d+(?:\.\d+)?$/.test(value))throw Error('Enter valid weight.');if(el.dataset.podField==='LR_DATE'&&!/^\d{4}-\d{2}-\d{2}$/.test(value))throw Error('Use LR date YYYY-MM-DD.');if(doc.slots?.length!==1)throw Error('Grouped or legacy POD: edit in original POD module to preserve document identity.');const key='POD_'+el.dataset.podField+'_DOC_'+doc.slots[0];const re=new RegExp('\\[TRACKING:'+key+'=[^\\]]*\\]','gi');notes=notes.replace(re,'').trim()+' [TRACKING:'+key+'='+value+']';changed=true;}}
 if(!changed&&!Object.keys(datePatch).length)return;let query=S().from(t._market?'market_trips':'trips').update({notes,...datePatch}).eq('id',t.id);query=fresh.data.notes===null?query.is('notes',null):query.eq('notes',fresh.data.notes);for(const key of Object.keys(datePatch))query=fresh.data[key]==null?query.is(key,null):query.eq(key,fresh.data[key]);const result=await query.select(['id','notes',...Object.keys(datePatch)].join(',')).single();if(result.error)throw result.error;if(result.data?.notes!==notes)throw Error('Save not confirmed.');for(const key of Object.keys(datePatch)){if(ledgerDate(result.data[key])!==datePatch[key])throw Error('Date save not confirmed; refresh.');t[key]=result.data[key];}t.notes=notes;render();d.close();alert('POD details saved. Reopen invoice preview for updated values.');
 }catch(e){alert('POD save failed: '+e.message);}finally{podSave.disabled=false;}};
 const save=d.querySelector('[data-save]');if(isHaierTrip(t)){const f=d.querySelector('[data-charge=freight]'),r=d.querySelector('[data-rate]');if(f&&r){f.oninput=()=>r.value=f.value;r.oninput=()=>f.value=r.value;}if(!unloadingAvailable&&!note(t.notes,'POD_UNLOADING_CHARGE')&&t.unloading_charge==null&&!note(t.notes,'BILLING_LABOUR')){save.disabled=true;save.title='Accounts unloading unavailable; refresh first';}}save.onclick=async()=>{if(special||locked)return;if(isHaierTrip(t)){save.disabled=true;try{const values=Object.fromEntries([...d.querySelectorAll('[data-charge]')].map(e=>[e.dataset.charge,e.value.trim()===''?NaN:Number(e.value)]));await saveTripCharges(t,values);alert('Billing charges saved. Reopen invoice preview.');}catch(e){alert(e.message);}finally{save.disabled=false;}return;}const amount=Number(d.querySelector('[data-rate]').value),reason=d.querySelector('[data-reason]').value.trim();if(!Number.isFinite(amount)||amount<=0||amount>1e9||!reason){alert('Enter valid freight and reason.');return;}save.disabled=true;try{await saveRate(t,amount,reason);}finally{save.disabled=false;}};
 docs.forEach(({paths},i)=>{const box=d.querySelector(`[data-preview="${i}"]`);if(!paths.length){box.textContent='No original POD uploaded';return;}box.textContent='';const bar=document.createElement('div');bar.style.cssText='display:flex;gap:8px;padding:5px;background:white';const picker=document.createElement('select');paths.forEach((p,j)=>picker.add(new Option('Document '+(j+1),String(j))));const full=document.createElement('a');full.textContent='Full view ↗';full.target='_blank';full.rel='noopener noreferrer';bar.append(picker,full);box.append(bar);let seq=0;const show=async()=>{const n=++seq,path=paths[Number(picker.value)||0];box.querySelector('iframe,img,p')?.remove();full.removeAttribute('href');try{let url=path;if(!/^https?:\/\//i.test(path)){const result=await S().storage.from('pod-documents').createSignedUrl(path,3600);if(result.error)throw result.error;url=result.data.signedUrl;}if(!d.isConnected||n!==seq)return;full.href=url;const frame=document.createElement(/\.(jpg|jpeg|png|webp)(?:$|\?)/i.test(path)?'img':'iframe');frame.src=url;frame.title='Original POD '+(i+1);box.append(frame);}catch(e){if(n===seq){const msg=document.createElement('p');msg.textContent='Preview unavailable: '+e.message;box.append(msg);}}};picker.onchange=show;show();});
}
function editRate(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;if(isHaierTrip(t))return openBillingEntry(id);
 if(invoiceTripIds.has(String(id))){alert('Invoice ISSUED: Billing freight is locked. Use the statutory correction workflow.');return;}
 const entered=prompt(`Billing freight for ${t.trip_number}\nTracking freight: ${money(t.freight_amount??t.revenue)}\nEnter new billing freight (₹):`,String(rate(t)));
 if(entered===null)return;
 const amount=Number(entered.trim().replace(/,/g,''));
 if(!Number.isFinite(amount)||amount<=0||amount>1000000000){alert('Enter a valid positive freight amount.');return;}
 const reason=prompt('Reason for billing freight adjustment (required):','Rate confirmed by office');
 if(reason===null)return;
 if(!reason.trim()){alert('Reason is required.');return;}
 saveRate(t,amount,reason.trim());
}
async function checkIssuedTripOnServer(tripId){
 const inv=await ledgerReadAll(()=>S().from('ekta_freight_invoices').select('id,party_id,party_name').eq('status','ISSUED')).then(data=>({data}),error=>({error}));
 if(inv.error)throw Error('Cannot verify issued invoices: '+inv.error.message);
 const ids=(inv.data||[]).map(x=>x.id).filter(Boolean);
 for(let i=0;i<ids.length;i+=100){
  const lines=await S().from('ekta_freight_invoice_lines').select('trip_id,market_trip_id,manual_pod_id').in('invoice_id',ids.slice(i,i+100)).eq(trips.find(t=>String(t.id)===String(tripId))?._market?'market_trip_id':'trip_id',tripId).limit(1);
  if(lines.error)throw Error('Cannot verify invoice lines: '+lines.error.message);
  if(lines.data?.length)return true;
  const t=trips.find(x=>String(x.id)===String(tripId));
  if(t&&isHaierTrip(t)){
   const heads=new Map(inv.data.filter(x=>/\bHAIER\b/i.test(x.party_name||'')).map(x=>[String(x.id),x]));
   const batch=ids.slice(i,i+100).filter(id=>heads.has(String(id)));
   if(batch.length){const rows=await ledgerReadAll(()=>S().from('ekta_freight_invoice_lines').select('id,invoice_id,lr,truck').in('invoice_id',batch).is('trip_id',null).is('market_trip_id',null));if(historicalMatches(t,rows.map(line=>({line,invoice:heads.get(String(line.invoice_id))}))).length)return true;}
  }
 }
 return false;
}
async function saveRate(t,amount,reason){
 if(!rateTableReady){alert('Billing rate saving is unavailable.');return;}
 if(invoiceTripIds.has(String(t.id))){alert('Invoice ISSUED: Freight editing is locked.');return;}
 try{
  // Fail closed if Supabase cannot verify. This protects against stale browser state.
  if(await checkIssuedTripOnServer(String(t.id))){invoiceTripIds.add(String(t.id));render();alert('Invoice ISSUED: Freight editing is locked.');return;}
  if(t._market){const r=await S().from('market_trips').update({customer_freight:amount}).eq('id',t.id).eq('party_id',t.party_id).select('id,customer_freight').single();if(r.error)throw r.error;if(Number(r.data?.customer_freight)!==amount)throw Error('Market customer rate save not confirmed');t.freight_amount=amount;t.customer_freight=amount;render();alert('Market customer freight saved. Hire freight unchanged.');return;}
  const {error}=await S().from('party_trip_billing_rates').upsert({trip_id:t.id,party_id:t.party_id,freight_amount:amount,reason,updated_at:new Date().toISOString()},{onConflict:'trip_id'});
  if(error)throw error;
  overrides[t.id]={freight_amount:amount,reason};render();alert('Billing freight saved for '+t.trip_number+'. Tracking freight unchanged.');
 }catch(e){alert('Billing rate was NOT saved: '+e.message);console.error('[EKTA billing lock]',e);}
}
function toggle(id,on){
 if(on&&!billingInvoiceCheckOK)return alert("Refresh: invoice status unavailable.");
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 if(on){
  if(type!=='Billing Client'||direct(parties.find(p=>String(p.id)===String(t.party_id))))return;
  if(invoiceTripIds.has(String(id))||!ready(t)||rate(t)<=0){alert('Only unbilled Ready for Billing trips with positive freight can be selected.');render();return;}
  // In a company group, different GST billing units must never share an invoice.
  const firstSelected=trips.find(x=>selectedTrips.has(String(x.id)));
  const lockedParty=firstSelected?.party_id||selected;
  if(lockedParty&&billingPartyKey(lockedParty)!==billingPartyKey(t.party_id)){
   alert('This trip belongs to another billing unit. Deselect the current trips before choosing it.');
   render();return;
  }
  // Keep the company working sheet visible; selecting one row must not hide its siblings.
  if(!summarySelection)selected=billingPartyKey(t.party_id);
  selectedTrips.add(String(id));
 }else{
  selectedTrips.delete(String(id));
  if(!selectedTrips.size&&window.EKTA_BILLING_STANDALONE)selected=null;
 }
 render();
}
function chooseBillingUnit(id){
 selected=id||null;selectedTrips.clear();render();
}
async function saveInvoiceDamage(line,qty){
 if(!Number.isSafeInteger(qty)||qty<0)throw Error('Enter whole damage box quantity.');
 const t=trips.find(x=>String(x.id)===String(line.trip_id||line.market_trip_id));if(!t||!billingInvoiceCheckOK||invoiceTripIds.has(String(t.id)))throw Error('Trip locked or unavailable.');
 const fresh=await S().from(t._market?'market_trips':'trips').select('notes').eq('id',t.id).single();if(fresh.error)throw fresh.error;
 const old=fresh.data.notes;let notes=old||'';const slots=[];
 for(let i=1;i<=100;i++){let r={};try{r=JSON.parse(decodeURIComponent(note(notes,`POD_OCR_${i}`)||'%7B%7D'));}catch(e){}const lr=note(notes,`POD_LR_NUMBER_DOC_${i}`)||r['LR Number'];if(String(lr||'').trim()===String(line.lr||'').trim())slots.push(i);}
 if(slots.length!==1)throw Error('POD LR slot not unique. Edit using original POD module.');
 const key='POD_PACKING_DAMAGE_QTY_DOC_'+slots[0];notes=notes.replace(new RegExp('\\[TRACKING:'+key+'=[^\\]]*\\]','gi'),'').trim()+' [TRACKING:'+key+'='+qty+']';
 let q=S().from(t._market?'market_trips':'trips').update({notes}).eq('id',t.id);q=old===null?q.is('notes',null):q.eq('notes',old);const result=await q.select('id,notes').single();if(result.error)throw result.error;if(result.data.notes!==notes)throw Error('POD save not confirmed.');t.notes=notes;render();
}
function damageBoxes(v){const q=Number(v||0);if(!Number.isSafeInteger(q)||q<0)throw Error('Verify POD damage box quantity before billing.');return q;}
function buildDraftLines(p,chosen){const lines=chosen.map(t=>({trip_id:t._market?null:t.id,market_trip_id:t._market?t.id:null,truck:trucks.find(x=>String(x.id)===String(t.truck_id))?.truck_number||'',lr:podSummary(t).lrDisplay,lr_date:podSummary(t).dates.join(', ')||String(t.lr_date||'').slice(0,10),from:podSummary(t).from||t.loading_point||t.from_location||'',to:podSummary(t).to||t.destination||t.to_location||'',qty:podSummary(t).qty==='—'?'':podSummary(t).qty,size:billingSize(podSummary(t).sizes.join(' / ')||t.vehicle_category),reporting_date:reportingDate(t)||null,unloading_date:unloadingDate(t)||null,customer_invoice_no:podSummary(t).invoices||null,freight:rate(t),...Object.fromEntries(['detention','labour','ngt','other','incentive'].filter(k=>note(t.notes,'BILLING_'+k.toUpperCase())!==''||(k==='detention'&&slabAmount(t)!==null)).map(k=>[k,tripCharges(t)[k]]))}));
 if(/\bHAIER\b/i.test(String(p.name||'')) || /^315(?:_|$)/.test(String(p.party_code||''))){
  if(!billingInvoiceCheckOK){throw Error('Invoice status could not be verified. Refresh first.');}
  if(!unloadingAvailable&&chosen.some(t=>!note(t.notes,'BILLING_LABOUR')&&!note(t.notes,'POD_UNLOADING_CHARGE')&&t.unloading_charge==null))throw Error('Accounts unloading unavailable. Refresh before billing.');
  const split=[];
  for(let i=0;i<chosen.length;i++){
   const t=chosen[i],base={...lines[i],...tripCharges(chosen[i])},docs=savedPODRows(t),expected=podSummary(t).lrs;
   if(expected.length<=1){const q=podSummary(t).damage;split.push({...base,other:-150*damageBoxes(q==='—'?'':q),incentive:base.other+base.incentive,lr_date:ledgerDate(base.lr_date)});continue;}
   if(!docs.length||docs.length!==expected.length){throw Error('Verify separate POD entries for '+base.truck+' before billing.');}
   for(let j=0;j<docs.length;j++){
    const doc=docs[j],lr=String(doc['LR Number']||'').trim(),qty=String(doc['Quantity']??'').trim(),date=ledgerDate(doc['LR Date'])||ledgerDate(base.lr_date);
    if(!lr||/\s+-\s+|[,;]/.test(lr)||!expected.includes(lr)||!/^\d+(?:\.\d+)?$/.test(qty)||Number(qty)<=0||!date){throw Error('Verify individual LR number, quantity and YYYY-MM-DD LR date for '+base.truck+' / '+lr);}
    const damage=String(doc['Packing Damage Qty']??'').trim();
    split.push({...base,detention:j===0?base.detention:0,labour:j===0?base.labour:0,ngt:j===0?base.ngt:0,incentive:j===0?base.other+base.incentive:0,other:-150*damageBoxes(damage),lr,qty:Number(qty),lr_date:date,truck:t._market?base.truck:(doc['Vehicle Number']||base.truck),from:doc['From']||base.from,to:doc['To']||base.to,size:billingSize(doc['Vehicle Size']||base.size),customer_invoice_no:doc['Invoice Number']||doc['Invoice No']||null,freight:j===0?base.freight:0.01});
   }
  }
  return split;
 }
return lines;}
async function draftCandidates(bill){
 if(bill.status!=='DRAFT')throw Error('Draft only');
 if(loading)throw Error('Ledger is loading; retry shortly');
 await refresh();
 if(!billingInvoiceCheckOK||!detentionReadOK||!rateTableReady)throw Error('Billing data unavailable; refresh and retry');
 const p=parties.find(x=>String(x.id)===String(bill.party_id));
 if(!p||workingParty(p)||p.billing_mode==='MANUAL')throw Error('Automatic billing party required');
 const invoices=await ledgerReadAll(()=>S().from('ekta_freight_invoices').select('id').in('status',['DRAFT','ISSUED']));
 const blocked=new Set(bill.lines.map(x=>x.market_trip_id?'market:'+x.market_trip_id:'own:'+x.trip_id));
 for(let i=0;i<invoices.length;i+=100){const ids=invoices.slice(i,i+100).map(x=>x.id);const rows=await ledgerReadAll(()=>S().from('ekta_freight_invoice_lines').select('id,trip_id,market_trip_id').in('invoice_id',ids));for(const x of rows){if(x.market_trip_id||x.trip_id)blocked.add(x.market_trip_id?'market:'+x.market_trip_id:'own:'+x.trip_id);}}
 const result=[];for(const t of trips){if(billingPartyKey(t.party_id)!==billingPartyKey(p.id)||blocked.has((t._market?'market:':'own:')+t.id)||invoiceTripIds.has(String(t.id))||!validTrip(t)||!ready(t)||rate(t)<=0||(t._market?'EKTA':t.issuing_firm)!==bill.issuing_firm)continue;try{const lines=buildDraftLines(p,[t]);result.push({lines});}catch(e){console.warn('Draft candidate excluded',t.id,e.message);}}
 return result;
}
async function preview(){if(!detentionReadOK)return alert('Detention settings unavailable. Refresh before billing.');if(!billingInvoiceCheckOK)return alert("Refresh: invoice status unavailable.");const first=trips.find(t=>selectedTrips.has(String(t.id)));const billingPartyId=billingPartyKey(first?.party_id||selected);const p=parties.find(x=>String(x.id)===String(billingPartyId));if(!p||direct(p)||norm(p.party_type)!=='billing client'){alert('Select one billing party before creating an invoice.');return;}const chosen=trips.filter(t=>selectedTrips.has(String(t.id))&&billingPartyKey(t.party_id)===billingPartyId&&!invoiceTripIds.has(String(t.id))&&ready(t)&&rate(t)>0);if(p.billing_mode==='MANUAL'){if(!window.EktaInvoice?.openManual)return alert('Manual invoice module unavailable');if(!confirm('Create standalone manual invoice? For a trip-linked bill, cancel and open the vehicle POD popup.'))return;window.EktaInvoice.openManual({party:p,lines:[]});return;}if(chosen.length!==selectedTrips.size){alert('Some selected trips are no longer eligible. Refresh and select again.');return;}if(!chosen.length){alert('Select at least one Ready for Billing trip with positive freight.');return;}if(!window.EktaInvoice){alert('Invoice module is not loaded.');return;}let lines;try{lines=buildDraftLines(p,chosen);}catch(e){return alert(e.message);}let checkedSelection;try{checkedSelection=await window.EktaInvoice.checkDraftSelection({party:p,lines});}catch(e){return alert('Duplicate check failed: '+e.message);}if(!checkedSelection)return;if(checkedSelection.transfers.length||checkedSelection.lines.length!==lines.length){return window.EktaInvoice.openDraft({party:p,lines,checkedSelection});}if(/\bHAIER\b/i.test(String(p.name||''))||/^315(?:_|$)/.test(String(p.party_code||''))){window.EktaInvoice.openDraft({party:p,lines,checkedSelection});return;}
 const special=/LX\s*PANTOS/i.test(String(p.name||''));
 if(special||chosen.length===1){window.EktaInvoice.openDraft({party:p,lines,checkedSelection});return;}
 const previous=document.getElementById('ektaCommonBillingMode');if(previous)previous.remove();
 const overlay=document.createElement('div');overlay.id='ektaCommonBillingMode';overlay.style.cssText='position:fixed;inset:0;z-index:99999;background:#0f172a99;display:flex;align-items:center;justify-content:center;padding:16px';
 overlay.innerHTML=`<div role="dialog" aria-modal="true" aria-label="Invoice mode" style="width:min(490px,100%);background:white;border-radius:16px;padding:22px;box-shadow:0 20px 60px #0004;font:14px Arial,sans-serif"><h3 style="font-size:19px;font-weight:700;margin:0 0 8px">Create Invoices — ${safe(p.name)}</h3><p style="color:#475569;margin:0 0 16px">${chosen.length} selected trips · Same billing party / GSTIN</p><div style="display:grid;gap:10px"><button type="button" id="ektaCommonCombined" style="padding:13px;text-align:left;border:1px solid #cbd5e1;border-radius:10px;background:#eff6ff;font-weight:bold">Combined Invoice — ${chosen.length} trips in 1 draft</button><button type="button" id="ektaCommonSeparate" style="padding:13px;text-align:left;border:1px solid #cbd5e1;border-radius:10px;background:#ecfdf5;font-weight:bold">Separate Invoices — ${chosen.length} individual drafts</button></div><p style="font-size:12px;color:#64748b;margin:14px 0">Separate drafts are saved in Supabase only after your confirmation. No invoice will be issued automatically.</p><button type="button" id="ektaCommonCancel" style="padding:8px 14px;border:1px solid #cbd5e1;border-radius:8px">Cancel</button></div>`;
 document.body.appendChild(overlay);
 const close=()=>overlay.remove();overlay.querySelector('#ektaCommonCancel').onclick=close;overlay.onclick=e=>{if(e.target===overlay)close();};
 overlay.querySelector('#ektaCommonCombined').onclick=()=>{close();window.EktaInvoice.openDraft({party:p,lines});};
 overlay.querySelector('#ektaCommonSeparate').onclick=async()=>{if(!confirm('Save '+lines.length+' separate DRAFT invoices for '+p.name+'? No invoice numbers will be issued.'))return;const btn=overlay.querySelector('#ektaCommonSeparate');btn.disabled=true;btn.textContent='Saving drafts...';try{const result=await window.EktaInvoice.saveSeparateDrafts({party:p,lines});close();alert(result.saved+' separate draft invoice(s) saved. '+(result.error?'Stopped: '+result.error:'Open Invoice History to review each draft.'));}catch(e){btn.disabled=false;btn.textContent='Separate Invoices — retry';alert('Separate drafts were not completed: '+e.message);}};
}
function filter(s){statusFilter=s;summarySelection=null;selected=null;selectedTrips.clear();statementSearch='';if($('ledgerStatementSearch'))$('ledgerStatementSearch').value='';if($('ledgerSearch'))$('ledgerSearch').value='';dropdownOpen=false;render();}
 function setStatementSearch(value){statementSearch=String(value??'');render();}
 function searchInput(on){dropdownOpen=on;dropdownIndex=0;render();}
 function searchKey(e){const options=visible().filter(p=>matches($('ledgerSearch').value,[p.party_code,p.name,p.city,p.zone,p.mobile,p.gst_number]));if(e.key==='Escape'){dropdownOpen=false;render();}else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();dropdownOpen=true;dropdownIndex=Math.max(0,Math.min(options.length-1,dropdownIndex+(e.key==='ArrowDown'?1:-1)));render();}else if(e.key==='Enter'&&dropdownOpen&&options.length){e.preventDefault();select(options[dropdownIndex]?.id);}}
 function backToSummary(){if(window.EKTA_BILLING_STANDALONE){if(window.opener&&!window.opener.closed)window.opener.focus();return;}summarySelection=null;selected=null;selectedTrips.clear();statementSearch='';if($('ledgerStatementSearch'))$('ledgerStatementSearch').value='';if($('ledgerSearch'))$('ledgerSearch').value='';dropdownOpen=false;render();}
 function select(id){
 const p=parties.find(x=>String(x.id)===String(id));
 if(!p||norm(ledgerKind(p))!==norm(type))return;
 if(workingParty(p)){
  summarySelection=null;selected=null;selectedTrips.clear();dropdownOpen=false;
  $('ledgerSearch').value=partyLabel(p);render();
  selectSummary('TRANSPORTER:'+String(p.id),'all');
  return;
 }
 summarySelection=null;selected=id;selectedTrips.clear();dropdownOpen=false;
 $('ledgerSearch').value=partyLabel(p);render();
}
 let podPreviewToken=0, podPreviewKey=null, podPreviewBlob=null;
 function closePODOverlay(){podPreviewToken++;if(podPreviewKey)document.removeEventListener('keydown',podPreviewKey,true);podPreviewKey=null;if(podPreviewBlob)URL.revokeObjectURL(podPreviewBlob);podPreviewBlob=null;document.getElementById('ektaLedgerPODOverlay')?.remove();}
 async function podAction(id,action){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return;
 const paths=Array.from({length:100},(_,i)=>note(t.notes,i?'POD_DOC_PATH_'+(i+1):'POD_DOC_PATH')).filter(Boolean);
 if(!paths.length){alert('No POD document uploaded for this trip yet.');return;}
 closePODOverlay();let index=0,zoom=100;
 const overlay=document.createElement('div');overlay.id='ektaLedgerPODOverlay';overlay.style.cssText='position:fixed;inset:0;z-index:2147483000;background:#172b40;display:flex;flex-direction:column;padding:10px;gap:8px;color:white';
 const truck=trucks.find(x=>String(x.id)===String(t.truck_id));
 overlay.innerHTML=`<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;font:600 14px Arial"><span style="margin-right:auto">${safe(truck?.truck_number||t.trip_number||'POD')}</span><button data-p="prev">← Previous</button><span data-p="count"></span><button data-p="next">Next →</button><button data-p="minus">−</button><span data-p="zoom">100%</span><button data-p="plus">+</button><button data-p="download">Download</button><button data-p="close">✕ Close</button></div><div data-p="body" style="flex:1;min-height:0;overflow:auto;background:#eef2f6;color:#172b40;text-align:center;border-radius:6px"></div>`;
 document.body.appendChild(overlay);const q=k=>overlay.querySelector('[data-p="'+k+'"]');overlay.querySelectorAll('button').forEach(b=>b.style.cssText='background:white;color:#173653;border:0;border-radius:5px;padding:7px 12px;cursor:pointer');
 async function urlFor(path){if(/^https?:\/\//i.test(path))return path;const r=await S().storage.from('pod-documents').createSignedUrl(path,3600);if(r.error)throw r.error;return r.data.signedUrl;}
 function scale(){q('zoom').textContent=zoom+'%';const img=q('body').querySelector('img');if(img)img.style.width=zoom+'%';}
 async function show(){const token=++podPreviewToken;if(podPreviewBlob)URL.revokeObjectURL(podPreviewBlob);podPreviewBlob=null;zoom=100;scale();q('count').textContent=(index+1)+' / '+paths.length;q('prev').disabled=index===0;q('next').disabled=index===paths.length-1;q('body').textContent='Loading POD…';try{const url=await urlFor(paths[index]);const res=await fetch(url);if(!res.ok)throw Error('Document unavailable');const blob=await res.blob();if(token!==podPreviewToken)return;const pdf=blob.type.includes('pdf')||/\.pdf(?:$|\?)/i.test(paths[index]);const img=blob.type.startsWith('image/')||/\.(jpg|jpeg|png|webp|gif|bmp)(?:$|\?)/i.test(paths[index]);if(!pdf&&!img)throw Error('Unsupported preview format');podPreviewBlob=URL.createObjectURL(blob);const el=document.createElement(pdf?'iframe':'img');el.src=podPreviewBlob;el.title='POD preview';el.style.cssText=pdf?'width:100%;height:100%;border:0':'width:100%;max-width:none;height:auto;display:block;margin:auto';q('body').replaceChildren(el);q('minus').disabled=q('plus').disabled=pdf;}catch(e){if(token===podPreviewToken)q('body').textContent='Preview failed: '+e.message;}}
 async function download(){try{const res=await fetch(await urlFor(paths[index]));if(!res.ok)throw Error('Download failed');const u=URL.createObjectURL(await res.blob());const a=document.createElement('a');a.href=u;a.download=paths[index].split('/').pop().split('?')[0]||'POD';a.click();setTimeout(()=>URL.revokeObjectURL(u),30000);}catch(e){alert(e.message);}}
 q('prev').onclick=()=>{if(index>0){index--;show();}};q('next').onclick=()=>{if(index<paths.length-1){index++;show();}};q('minus').onclick=()=>{zoom=Math.max(25,zoom-25);scale();};q('plus').onclick=()=>{zoom=Math.min(300,zoom+25);scale();};q('close').onclick=closePODOverlay;q('download').onclick=download;
 podPreviewKey=e=>{if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();closePODOverlay();}};document.addEventListener('keydown',podPreviewKey,true);show();if(action==='download')download();
 }
 document.addEventListener('click',e=>{if(!e.target.closest('#ledgerSearchWrap')&&dropdownOpen){dropdownOpen=false;const d=$('ledgerDropdown');if(d)d.classList.add('hidden');}});
 function open(section){const page=$('ektaLedgerPage');if(!page)return;const scoped=['Billing Client','Transporter'].includes(section);for(const id of ['ledgerBillingTab','ledgerTransporterTab']){const el=$(id);if(el)el.style.display=scoped?'none':'';}page.classList.remove('hidden');if(scoped)setType(section);refresh();}
function close(){if(window.EKTA_BILLING_STANDALONE){window.close();return;}$('ektaLedgerPage')?.classList.add('hidden');}
function invoiceHistoryScope(){if(!window.EKTA_BILLING_STANDALONE||!summarySelection)return null;const ids=parties.filter(p=>!workingParty(p)&&summaryCompanyKey(p)===summarySelection.companyKey).map(p=>String(p.id));return {partyIds:ids,companyName:summaryCompanyName(parties.find(p=>!workingParty(p)&&summaryCompanyKey(p)===summarySelection.companyKey)||{})};}
 function openDailyEntry(){
  if(norm(type)==='transporter'){const url=new URL('transporter-working-sheet.html',location.href);url.searchParams.set('daily','1');if(!window.open(url.href,'_blank'))alert('Please allow pop-ups to open Daily Entry.');return;}
  if(norm(type)!=='billing client')return;
  if(loading)return alert('Please wait for ledger data to load.');
  const d=document.createElement('dialog');d.className='modern-dialog';d.style.cssText='width:96vw;max-width:96vw;max-height:90vh;overflow:auto;margin:auto;padding:16px;background:white';
  d.innerHTML=`<div class="modern-title"><b>Billing Parties · Daily Entry</b><button type="button" data-close>Close ×</button></div><div style="display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin:12px 0"><label>Loading From <input type="date" data-from></label><label>Loading To <input type="date" data-to></label><label>Search <input data-search placeholder="Party / Vehicle / Trip"></label></div><p data-summary></p><div class="modern-scroll"><table class="modern-table"><thead><tr>${['Loading Date','Party Code','Party Name','Vehicle','Trip','From','To','Freight'].map(h=>'<th>'+h+'</th>').join('')}</tr></thead><tbody data-rows></tbody></table></div><p class="modern-note">Read-only daily loading summary. Existing billing rates and trip records are unchanged.</p>`;
  const get=k=>d.querySelector('[data-'+k+']');const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());get('from').value=today;get('to').value=today;
  function draw(){const from=get('from').value,to=get('to').value||from,q=get('search').value;const ps=new Map(parties.filter(p=>norm(p.party_type)==='billing client').map(p=>[String(p.id),p]));const rows=[];let total=0;
   if(from&&to&&from<=to)for(const t of trips){const p=ps.get(String(t.party_id)),date=ledgerDate(t.loading_date);if(!p||!date||date<from||date>to||norm(t.trip_status)==='cancelled')continue;const vehicle=t.vehicle_number||trucks.find(x=>String(x.id)===String(t.truck_id))?.truck_number||'';if(!matches(q,[p.party_code,p.name,p.city,vehicle,t.trip_number,t.loading_point,t.destination]))continue;const f=rate(t);total+=f;rows.push({date,cells:[date,p.party_code,p.name,vehicle,t.trip_number,t.loading_point||t.from_location,t.destination||t.to_location,f?money(f):'Rate pending']});}
   rows.sort((a,b)=>a.date.localeCompare(b.date)||String(a.cells[2]).localeCompare(String(b.cells[2])));get('summary').textContent=!from||from>to?'Select a valid date range':rows.length+' trips · Freight '+money(total);get('rows').innerHTML=rows.map(r=>'<tr>'+r.cells.map(v=>'<td>'+safe(v??'—')+'</td>').join('')+'</tr>').join('')||'<tr><td colspan="8">No billing trips found.</td></tr>';
  }
  document.body.append(d);d.onclose=()=>d.remove();get('close').onclick=()=>d.close();['from','to','search'].forEach(k=>get(k).oninput=draw);draw();d.showModal();
 }
 window.EktaPartyLedger={clearColumnFilters,openBillingReport,draftCandidates,haierLRBuild:"HAIER-COMBINED-5",openDailyEntry,saveInvoiceDamage,invoiceHistoryScope,open,close,refresh,render,backToSummary,selectSummary,chooseBillingUnit,confirmHaierRoute,saveConsigneeInline,setType,select,searchInput,searchKey,filter,setStatementSearch,podAction,closePODOverlay,openBillingEntry,editRate,toggle,preview};
if(window.EKTA_BILLING_STANDALONE){
 document.addEventListener('DOMContentLoaded',async()=>{
  const params=new URLSearchParams(location.search);
  statusFilter=['all','ready','pending','billed'].includes(params.get('status'))?params.get('status'):'all';
  $('ektaLedgerPage')?.classList.remove('hidden');
  await refresh();
  const company=params.get('company'),route=params.get('route');
  if(company&&['haier','other','return','review','all'].includes(route))selectSummary(company,route);
 });
}
})();
