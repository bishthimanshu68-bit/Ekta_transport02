(function(){
"use strict";
const $=id=>document.getElementById(id);
let S=window.supabaseClient;
let ledgerEditId=null;
const state={reviewSelections:{},file:null,rows:[],trucks:[],marketVehicles:[],drivers:[],assignments:[],parties:[],vendors:[],trips:[],accountTransactions:[],accountLoadError:null,busy:false,tab:"dashboard"};
const clean=v=>String(v??"").trim();
const esc=v=>String(v??"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#039;"}[m]));
const num=v=>{const n=Number(String(v??"").replace(/[₹,\s]/g,""));return Number.isFinite(n)?n:0};
const money=v=>"₹"+num(v).toLocaleString("en-IN",{maximumFractionDigits:2});
const norm=v=>clean(v).toUpperCase().replace(/[^A-Z0-9]/g,"");
// Bank statements commonly use DD-MM-YYYY; Postgres DATE requires ISO YYYY-MM-DD.
function statementDateISO(value){
 const v=clean(value);
 let y,m,d;
 let a=v.match(/^(\d{2})[-/.](\d{2})[-/.](\d{4})$/);
 if(a){d=Number(a[1]);m=Number(a[2]);y=Number(a[3]);}
 else {a=v.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);if(!a)return null;y=Number(a[1]);m=Number(a[2]);d=Number(a[3]);}
 const check=new Date(Date.UTC(y,m-1,d));
 if(check.getUTCFullYear()!==y||check.getUTCMonth()!==m-1||check.getUTCDate()!==d)return null;
 return `${String(y).padStart(4,"0")}-${String(m).padStart(2,"0")}-${String(d).padStart(2,"0")}`;
}


async function loadAccountHistory(){
 const rows=[]; const size=500;
 for(let offset=0;;offset+=size){
  const {data,error}=await S.from("account_transactions").select("id,transaction_date,bank_narration,reference_number,debit,credit,closing_balance,user_remark,category,posting_status,party_id,party_group_code,truck_id,driver_id,trip_id,market_vehicle_id,market_trip_id,quantity_litres,vendor_id,bank_name,bank_account_name,confirmed_at,transfer_to_bank").order("transaction_date",{ascending:false}).order("id",{ascending:true}).range(offset,offset+size-1);
  if(error)return {error}; rows.push(...(data||[])); if((data||[]).length<size)break;
 } return {data:rows};
}
async function loadParties(){const rows=[];for(let i=0;;i+=500){const {data,error}=await S.from("parties").select("*").order("id").range(i,i+499);if(error)return {error};rows.push(...data);if(data.length<500)return {data:rows};}}
async function loadMarketVehicles(){const rows=[];for(let i=0;;i+=500){const {data,error}=await S.from('market_vehicles').select('id,truck_number').order('id').range(i,i+499);if(error)throw error;rows.push(...data);if(data.length<500)return rows;}}
const marketLabel=t=>t?clean(t.truck_number)+' (MKT)':'';
const marketById=id=>state.marketVehicles.find(t=>String(t.id)===String(id));
function vehicleChoices(c){return c==='UNLOADING'?[...state.trucks,...state.marketVehicles.map(t=>({...t,market:true,truck_number:marketLabel(t)}))]:state.trucks;}
async function loadMasters(){
 if(!S?.from){state.accountLoadError="Supabase client not available";renderDashboard();return;}
 const qs=await Promise.allSettled([
  S.from("trucks").select("id,truck_number,status"),
  S.from("drivers").select("*"),
  S.from("truck_driver_assignments").select("*"),
  loadParties(),
  S.from("maintenance_vendors").select("id,name,vendor_code"),
  S.from("trips").select("*").order("created_at",{ascending:false}),
  loadAccountHistory(),
  loadMarketVehicles()
 ]);
 state.marketVehicles=qs[7].status==="fulfilled"?qs[7].value:[];
 if(qs[7].status==="rejected")alert("Market vehicle load failed: "+qs[7].reason.message);
 state.trucks=qs[0].status==="fulfilled"?(qs[0].value.data||[]):[];
 state.drivers=qs[1].status==="fulfilled"?(qs[1].value.data||[]):[];
 state.assignments=qs[2].status==="fulfilled"?(qs[2].value.data||[]):[];
 state.parties=qs[3].status==="fulfilled"?(qs[3].value.data||[]):[];
 if(qs[3].status!=="fulfilled"||qs[3].value?.error)alert('Party Master load failed: '+(qs[3].value?.error?.message||qs[3].reason||'Unknown error'));
 state.vendors=qs[4].status==="fulfilled"&&!qs[4].value.error?(qs[4].value.data||[]):[];
 state.trips=qs[5].status==="fulfilled"?(qs[5].value.data||[]):[];
 const a=qs[6];state.accountLoadError=a.status==="rejected"?String(a.reason?.message||a.reason):a.value?.error?.message||null;
 state.accountTransactions=state.accountLoadError?[]:(a.value?.data||[]);
 await loadCustomLedgers();
 renderDashboard();
 if(state.tab!=="dashboard"&&state.tab!=="bank")renderGeneric();
}
const ledgerDefinitions=[
 ["damageExpense","Vehicle Damage Expense",["VEHICLE_DAMAGE_EXPENSE"]],
 ["damageRecovery","Driver Damage Recovery",["DRIVER_DAMAGE_RECOVERY"]],
 ["bankReversal","Bank Reversal",["BANK_REVERSAL"]],
 ["driver","Driver Advance / Hissab",["DRIVER_ADVANCE","DRIVER_ADVANCE_RETURN","DRIVER_SETTLEMENT","DRIVER_SETTLEMENT_UNALLOCATED"]],
 ["diesel","Diesel",["DIESEL"]],
 ["urea","Urea / DEF",["UREA_DEF"]],
 ["unloading","Unloading",["UNLOADING"]],
 ["work","Truck Work",["WORK"]],
 ["vehicleemi","Vehicle Loan EMI",["VEHICLE_LOAN_EMI"]],
 ["emibounce","EMI Bounce Charges",["EMI_BOUNCE_CHARGE"]],
 ["chassisloan","Chassis Loan EMI",["CHASSIS_LOAN_EMI"]],
 ["bodyloan","Body Loan EMI",["BODY_LOAN_EMI"]],
 ["personal","Personal Expenses",["PERSONAL_EXPENSE"]],
 ["homeemi","Home Loan EMI",["HOME_LOAN_EMI"]],
 ["emi","EMI / Loan (Old / Unclassified)",["EMI_LOAN"]],
 ["sale","Vehicle Sale",["VEHICLE_SALE"]],
 ["transfer","Bank Transfers",["BANK_TRANSFER"]],
 ["fastag","FASTag Recharge",["FASTAG_TOLL"]],
 ["repair","Repair & Maintenance",["REPAIR_MAINTENANCE","VENDOR_PAYMENT"]],
 ["vendor","Vendor Payments",["VENDOR_PAYMENT"]],
 ["office","Office Expense",["OFFICE_EXPENSE"]],
 ["party","Billing Party Receipts",["PARTY_BALANCE","PARTY_ADVANCE","PARTY_ADVANCE_RETURN"]],
 ["partyadvance","Transporter Advance Received",["PARTY_ADVANCE","PARTY_ADVANCE_RETURN"]],
 ["partybalance","Transporter Balance Received",["PARTY_BALANCE"]],
 ["suspense","Suspense",["SUSPENSE"]],
 ["bankhistory","All Bank Entries",[]],
 ["hpcl","HPCL Wallet Recharge",["HPCL_WALLET_RECHARGE"]],
 ["common","Common Receipts",["PARTY_RECEIPT_UNALLOCATED"]],
 ["salary","Staff Salary",["SALARY"]], ["bonus","Staff Bonus",["STAFF_BONUS"]],
 ["staffadvance","Staff Advance",["STAFF_ADVANCE"]], ["gst","GST Payment",["GST_PAYMENT"]],
 ["bankcharge","Bank Charges",["BANK_CHARGE"]], ["od","OD Interest",["OD_INTEREST"]],
 ["paper","Vehicle Paper",["VEHICLE_PAPER"]], ["other","Other Expense",["OTHER_EXPENSE"]],
 ["dasti", "Dasti / Udhar", ["DASTI", "DASTI_UDHAR"]],
 ["extraFreight","Extra Freight Return",["EXTRA_FREIGHT_RETURN"]],
 ["insurance", "Insurance", ["INSURANCE"]],
 ["greentax", "Green Tax", ["GREEN_TAX"]],
 ["challan", "Challan", ["CHALLAN"]],
 ["gps", "GPS Charges", ["GPS_CHARGE", "GPS_CHARGES"]],
 ["tyresale", "Old Tyre Sale", ["OLD_TYRE_SALE"]],
 ["fuelcard", "Fuel Card", ["FUEL_CARD"]],
 ["tds", "TDS / Government Tax", ["TDS_PAYMENT", "GOVERNMENT_TAX"]],
 ["mobile", "Mobile / Internet", ["MOBILE_INTERNET"]],
 ["parking", "Parking", ["PARKING"]],
 ["puc", "PUC", ["PUC"]],
 ["uncategorized","Other / Unclassified Records",[]]
];
function partyKind(p){
 const raw=clean(p?.party_type||p?.type||p?.category||p?.party_category||p?.customer_type).toLowerCase().replace(/[^a-z]/g,'');
 if(['transporter','transporters'].includes(raw))return 'TRANSPORTER';
 if(['billingparty','billing','billingparties','billingclient','billingclients'].includes(raw))return 'BILLING';
 return null;
}
function receiptTypeForRow(r){return partyKind(state.parties.find(p=>String(p.id)===String(r.party_id)));}
function ledgerRows(tab){
 const definition=ledgerDefinitions.find(x=>x[0]===tab);
 if(!definition)return [];
 return state.accountTransactions.filter(r=>{if(tab==="bankhistory")return true;if(tab==="suspense")return r.posting_status==="SUSPENSE"||r.category==="SUSPENSE";if(r.posting_status==="SUSPENSE"||r.category==="SUSPENSE"||(definition[2].length&&!definition[2].includes(r.category)))return false;if(tab==="uncategorized")return !ledgerDefinitions.some(d=>d[2].includes(r.category))||(["PARTY_ADVANCE","PARTY_BALANCE"].includes(r.category)&&!receiptTypeForRow(r));if(tab==="party")return receiptTypeForRow(r)==="BILLING";if(tab==="partyadvance"||tab==="partybalance")return receiptTypeForRow(r)==="TRANSPORTER";return true;});
}
const loanTabs=new Set(["vehicleemi","chassisloan","bodyloan","homeemi","emi"]);
function loanTotals(rows){const debit=rows.reduce((s,r)=>s+Math.round(num(r.debit)*100),0),credit=rows.reduce((s,r)=>s+Math.round(num(r.credit)*100),0);return {debit:debit/100,credit:credit/100,net:(debit-credit)/100};}
function emiFinance(r){const n=clean(r.bank_narration).toUpperCase(),c=n.replace(/[^A-Z0-9]/g,'');if(/^HDFC/i.test(r.bank_name||r.bank_account_name||'')&&/^EMI\s+\d+\b/.test(n))return 'HDFC';if(/VEHICLELOANXX\d+EMI/.test(c)&&/^ICICI/i.test(r.bank_account_name||r.bank_name||''))return 'ICICI';for(const [re,label] of [[/TATAMOTORSFINANCE/,'Tata Motors Finance'],[/TATACAPITALHOUSING/,'Tata Capital Housing'],[/ADITYABIR(?:LA|FIN)/,'Aditya Birla Finance'],[/SRCB50|^ACHSRC/,'SRC / SRCB50'],[/INDUSIND/,'IndusInd Bank'],[/CSBBANK/,'CSB Bank'],[/TATACAPITAL/,'Tata Capital'],[/HDBFIN/,'HDB Financial'],[/MAHINDRA(?:ANDMAHINDRAF|FINANCE)/,'Mahindra Finance'],[/ADMAHI/,'ADMAHI'],[/BAJAJFIN/,'Bajaj Finance'],[/SUNDARAMFINANCE/,'Sundaram Finance'],[/YESBANK/,'YES Bank'],[/AXISBANK/,'Axis Bank'],[/FEDERALBANK/,'Federal Bank']])if(re.test(c))return label;return 'Finance company pending';}
function emiLoanRef(r){const n=clean(r.bank_narration);return n.match(/^EMI\s+(\d+)\b/i)?.[1]||n.match(/VEHICLE\s*LOAN\s*(XX\d+)\s*EMI/i)?.[1]||'';}
function emiTruck(r){return state.trucks.find(t=>String(t.id)===String(r.truck_id))?.truck_number||'';}
const setupPending=new Set(["insurance", "greentax", "challan", "gps", "tyresale", "fuelcard", "tds", "mobile", "parking", "puc"]);
const directoryGroups=[
 ['Bank & Cash','bank',['bankhistory','bankReversal','transfer','cash','bankcharge','od']],
 ['Party Accounts','party',['party','common','partyadvance','partybalance','vendor','dasti','extraFreight']],
 ['Fleet & Driver','fleet',['driver','damageExpense','damageRecovery','diesel','hpcl','fastag','urea','unloading','work','repair','paper','insurance','greentax','challan','gps','fuelcard','parking','puc']],
 ['Loans & Finance','loan',['vehicleemi','chassisloan','bodyloan','homeemi','emibounce','emi']],
 ['Office & Staff','office',['salary','bonus','staffadvance','office','gst','tds','mobile','other']],
 ['Other & Review','review',['personal','sale','tyresale','vicky','suspense','uncategorized']]
];
let customLedgers=[],customLedgerError='';
async function loadCustomLedgers(){
 const {data,error}=await S.from('account_ledger_master').select('code,name,group_key,direction,vehicle_required').order('name');
 customLedgerError=error?.message||'';if(error)return;
 for(const x of customLedgers){truckCats.delete(x.code);const i=categories.findIndex(c=>c[0]===x.code);if(i>=0)categories.splice(i,1);const j=ledgerDefinitions.findIndex(c=>c[0]===x.code);if(j>=0)ledgerDefinitions.splice(j,1);for(const g of directoryGroups){const k=g[2].indexOf(x.code);if(k>=0)g[2].splice(k,1);}}
 customLedgers=data||[];for(const x of customLedgers){if(x.vehicle_required)truckCats.add(x.code);categories.push([x.code,x.name]);ledgerDefinitions.push([x.code,x.name,[x.code]]);directoryGroups.find(g=>g[1]===x.group_key)?.[2].push(x.code);}
}
function allowedCustom(code,r){if(["BILLING_RETURN_UI","TRANSPORTER_RETURN_UI"].includes(code))return num(r?.debit)>0&&!num(r?.credit);if(["DRIVER_ADVANCE_RETURN","DRIVER_DAMAGE_RECOVERY","DRIVER_ADVANCE_REVERSAL"].includes(code))return num(r.credit)>0&&!num(r.debit);if(code==="VEHICLE_DAMAGE_EXPENSE")return num(r.debit)>0&&!num(r.credit);const x=customLedgers.find(x=>x.code===code);return !x||x.direction==='BOTH'||(x.direction==='DEBIT'&&num(r.debit)>0&&!num(r.credit))||(x.direction==='CREDIT'&&num(r.credit)>0&&!num(r.debit));}
function addLedger(group){
 if(customLedgerError)return alert('Ledger master unavailable: '+customLedgerError);
 if(document.getElementById('ektaCreateLedgerDialog'))return;
 const d=document.createElement('dialog');d.id='ektaCreateLedgerDialog';d.setAttribute('aria-labelledby','ektaCreateLedgerTitle');
 d.style.cssText='margin:auto;padding:0;width:min(480px,94vw);max-height:90vh;overflow:auto;border:1px solid #cbd5e1;border-radius:16px;background:#fff;color:#172033;box-shadow:0 24px 80px #0f172a44';
 const field='display:block;width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #cbd5e1;border-radius:8px;background:white;color:#172033;font:inherit;margin-top:6px';
 d.innerHTML=`<form style="padding:24px;display:grid;gap:18px;font:14px system-ui,sans-serif"><div style="display:flex;justify-content:space-between;align-items:center"><div><h2 id="ektaCreateLedgerTitle" style="margin:0;font-size:21px">Create New Ledger</h2><div style="color:#64748b;margin-top:5px">Configure your accounts ledger</div></div><button type="button" data-close aria-label="Close" style="border:0;background:transparent;font-size:24px;cursor:pointer">×</button></div><label>Ledger Name<input name="ledgerName" required maxlength="80" autocomplete="off" placeholder="Enter ledger name" style="${field}"></label><label>Ledger Group<select name="group" required style="${field}">${directoryGroups.map(([label,key])=>`<option value="${esc(key)}" ${key===group?'selected':''}>${esc(label)}</option>`).join('')}</select></label><fieldset style="border:1px solid #e2e8f0;border-radius:9px;padding:12px;margin:0"><legend>Transaction Type</legend><div style="display:flex;gap:20px;flex-wrap:wrap"><label><input type="radio" name="direction" value="DEBIT" checked> Debit</label><label><input type="radio" name="direction" value="CREDIT"> Credit</label><label><input type="radio" name="direction" value="BOTH"> Both</label></div></fieldset><fieldset style="border:1px solid #e2e8f0;border-radius:9px;padding:12px;margin:0"><legend>Vehicle Number Required?</legend><div style="display:flex;gap:24px"><label><input type="radio" name="vehicle" value="yes" required> Yes</label><label><input type="radio" name="vehicle" value="no" required> No</label></div><small style="display:block;color:#64748b;margin-top:8px">Choose whether a truck number is mandatory for this ledger.</small></fieldset><div data-error role="alert" style="color:#b91c1c" hidden></div><div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid #e2e8f0;padding-top:16px"><button type="button" data-cancel class="btn">Cancel</button><button type="submit" class="btn primary" style="background:#166534;color:white;border:0;border-radius:8px;padding:10px 18px">Save Ledger</button></div></form>`;
 const form=d.querySelector('form'),err=d.querySelector('[data-error]');let saving=false;
 const close=()=>{if(!saving)d.close();};d.querySelector('[data-close]').onclick=close;d.querySelector('[data-cancel]').onclick=close;d.oncancel=e=>{if(saving)e.preventDefault();};d.onclose=()=>d.remove();
 const fail=message=>{err.textContent=message;err.hidden=false;};
 form.onsubmit=async e=>{e.preventDefault();if(saving)return;err.hidden=true;const f=new FormData(form),name=clean(f.get('ledgerName')),group=String(f.get('group')),direction=String(f.get('direction')),vehicle=String(f.get('vehicle'));
 if(!name||name.length>80||categories.some(x=>x[1].toLowerCase()===name.toLowerCase())||ledgerDefinitions.some(x=>x[1].toLowerCase()===name.toLowerCase()))return fail('Duplicate or invalid ledger name.');
 if(!directoryGroups.some(g=>g[1]===group)||!['DEBIT','CREDIT','BOTH'].includes(direction)||!['yes','no'].includes(vehicle))return fail('Please select all required settings.');
 saving=true;const controls=[...form.querySelectorAll('input,select,button')];controls.forEach(el=>el.disabled=true);let saved=false;
 try{const code='CUSTOM_'+crypto.randomUUID().replace(/-/g,'').toUpperCase();const {error}=await S.from('account_ledger_master').insert({code,name,group_key:group,direction,vehicle_required:vehicle==='yes'});if(error)throw error;saved=true;await loadCustomLedgers();if(customLedgerError)throw Error(customLedgerError);renderDashboard();renderRows();d.close();}
 catch(error){if(saved){d.close();alert('Ledger saved, but refresh failed. Please reload: '+(error.message||error));}else fail('Ledger not saved: '+(error.message||error));}
 finally{saving=false;controls.forEach(el=>el.disabled=false);}
 };
 document.body.appendChild(d);d.showModal();form.elements.ledgerName.focus();
}
function editLedgerVehicleRequirement(){
 const x=customLedgers.find(x=>x.code===state.tab);if(!x||customLedgerError)return;
 if(document.getElementById('ektaEditLedgerDialog'))return;
 const d=document.createElement('dialog');d.id='ektaEditLedgerDialog';d.setAttribute('aria-labelledby','ektaEditLedgerTitle');
 d.style.cssText='margin:auto;padding:0;width:min(480px,94vw);max-height:90vh;overflow:auto;border:1px solid #cbd5e1;border-radius:16px;background:#fff;color:#172033;box-shadow:0 24px 80px #0f172a44';
 d.innerHTML=`<form style="padding:24px;display:grid;gap:18px;font:14px system-ui,sans-serif"><div style="display:flex;justify-content:space-between;align-items:center"><h2 id="ektaEditLedgerTitle" style="margin:0;font-size:21px">Edit Ledger Settings</h2><button type="button" data-close aria-label="Close" style="border:0;background:transparent;font-size:24px;cursor:pointer">×</button></div><div><span style="color:#64748b">Ledger Name</span><div style="margin-top:6px;padding:12px;background:#f1f5f9;border-radius:8px;font-weight:600">${esc(x.name)}</div></div><fieldset style="border:1px solid #e2e8f0;border-radius:9px;padding:14px;margin:0"><legend>Vehicle Number Required?</legend><div style="display:grid;gap:12px"><label><input type="radio" name="vehicle" value="yes" ${x.vehicle_required?'checked':''}> Yes — Required</label><label><input type="radio" name="vehicle" value="no" ${!x.vehicle_required?'checked':''}> No — Optional</label></div></fieldset><small style="color:#64748b">Existing transactions will not be changed.</small><div data-error role="alert" style="color:#b91c1c" hidden></div><div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid #e2e8f0;padding-top:16px"><button type="button" data-cancel class="btn">Cancel</button><button type="submit" class="btn primary" style="background:#145d83;color:white;border:0;border-radius:8px;padding:10px 18px">Save Changes</button></div></form>`;
 const form=d.querySelector('form'),err=d.querySelector('[data-error]');let saving=false;
 const close=()=>{if(!saving)d.close();};d.querySelector('[data-close]').onclick=close;d.querySelector('[data-cancel]').onclick=close;d.oncancel=e=>{if(saving)e.preventDefault();};d.onclose=()=>d.remove();
 form.onsubmit=async e=>{e.preventDefault();if(saving)return;err.hidden=true;const required=new FormData(form).get('vehicle')==='yes';if(required===!!x.vehicle_required){d.close();return;}
 saving=true;const controls=[...form.querySelectorAll('input,button')];controls.forEach(el=>el.disabled=true);let saved=false;
 try{const {data,error}=await S.rpc('ekta_set_ledger_vehicle_required',{p_code:x.code,p_required:required});if(error||data!==required)throw Error(error?.message||'Update not verified');saved=true;await loadCustomLedgers();if(customLedgerError)throw Error(customLedgerError);const updated=customLedgers.find(y=>y.code===x.code);if(!updated||updated.vehicle_required!==required)throw Error('Refresh could not verify setting');renderDashboard();renderGeneric();renderRows();d.close();}
 catch(error){err.textContent=(saved?'Setting saved, but refresh failed. Close and reload: ':'Setting not saved: ')+(error.message||error);err.hidden=false;}
 finally{saving=false;controls.forEach(el=>el.disabled=false);if(saved)form.querySelector('button[type=submit]').disabled=true;}
 };
 document.body.appendChild(d);d.showModal();
}
let directoryQuery='', directoryActiveOnly=false;
function directoryFilter(){
 const q=$('acDirectorySearch'), a=$('acDirectoryActive');
 directoryQuery=q?.value||'';directoryActiveOnly=!!a?.checked;
 const host=$('acLedgerCards');if(!host)return;
 let count=0;host.querySelectorAll('.ac-dir-section').forEach(section=>{let visible=0;section.querySelectorAll('.ac-dir-tile').forEach(tile=>{const match=(!directoryActiveOnly||tile.dataset.empty!=='1')&&tile.textContent.toLowerCase().includes(directoryQuery.trim().toLowerCase());tile.hidden=!match;if(match)visible++;});section.hidden=!visible;count+=visible;});
 const n=$('acDirectoryCount');if(n)n.textContent=count+' ledgers shown';
}
function renderLedgerCards(){
 const host=$("acLedgerCards");if(!host)return;
 const totals=loanTotals(state.accountTransactions),pending=ledgerRows('suspense');
 const val=v=>state.accountLoadError?'Unavailable':v;
 const metrics=[['Bank credits',money(totals.credit),'All loaded bank entries'],['Bank debits',money(totals.debit),'All loaded bank entries'],['Net bank flow',money(-totals.net),'Credit minus debit'],['Pending review',String(pending.length),'Suspense transactions']];
 const card=tab=>{if(tab==='cash'||tab==='vicky')return `<button class="ac-dir-tile" onclick="${tab==='cash'?'EktaCash.open()':'EktaVickyPaper.open()'}"><span>${tab==='cash'?'Cash Book':'Vicky Paper'}</span><strong>Open ledger</strong><small>Standalone workspace</small></button>`;
 const label=ledgerDefinitions.find(d=>d[0]===tab)[1],rows=ledgerRows(tab),t=loanTotals(rows),gross=tab==='bankhistory'||tab==='transfer'||tab==='suspense',receipt=customLedgers.some(x=>x.code===tab&&x.direction==='CREDIT')||['party','common','partyadvance','partybalance','sale','tyresale'].includes(tab),amount=gross?t.debit+t.credit:receipt?-t.net:t.net;
 return `<button type="button" data-empty="${rows.length===0&&!state.accountLoadError?1:0}" class="ac-dir-tile" onclick="EktaAccounts.showTab('${tab}')"><span>${esc(label)}</span><strong>${esc(val(setupPending.has(tab)&&!rows.length?"Setup pending":money(amount)))}</strong><small>${state.accountLoadError?'Data unavailable':`${rows.length} entries · ${setupPending.has(tab)?'Setup pending':gross?'Total movement':receipt?'Net received':'Net paid'}`}</small></button>`;};
 host.innerHTML=`<div class="ac-dir-summary">${metrics.map(([l,v,n])=>`<div><span>${l}</span><strong>${esc(val(v))}</strong><small>${n}</small></div>`).join('')}</div><div class="ac-dir-note">Bank movements only · Not bank balance or profit/loss · Ledger cards may overlap (vendor and repair).</div><div class="ac-directory-toolbar"><label class="ac-directory-search"><span aria-hidden="true">⌕</span><input id="acDirectorySearch" type="search" aria-label="Search ledgers" placeholder="Find a ledger…" oninput="EktaAccounts.directoryFilter()"></label><label class="ac-directory-toggle"><input id="acDirectoryActive" type="checkbox" onchange="EktaAccounts.directoryFilter()"> Hide empty ledgers</label><span id="acDirectoryCount" aria-live="polite"></span></div>${directoryGroups.map(([label,key,tabs])=>`<section class="ac-dir-section ${key}"><h3>${label}<small>${tabs.length} ledgers</small><button class="btn ac-add-ledger" title="Add Ledger" aria-label="Add Ledger" onclick="EktaAccounts.addLedger('${key}')">+</button></h3><div class="ac-dir-grid">${tabs.map(card).join('')}</div></section>`).join('')}`;
 const q=$('acDirectorySearch'),a=$('acDirectoryActive');if(q)q.value=directoryQuery;if(a)a.checked=directoryActiveOnly;directoryFilter();
 const status=$("acDataStatus");if(status)status.textContent=state.accountLoadError?"Accounts load failed: "+state.accountLoadError:`${state.accountTransactions.length} saved transactions loaded`;
}
function activeDriver(truckId){
 const a=state.assignments.filter(x=>String(x.truck_id)===String(truckId)&&clean(x.status||"Active").toLowerCase()==="active")
 .sort((a,b)=>new Date(b.assigned_from||b.created_at||0)-new Date(a.assigned_from||a.created_at||0))[0];
 return a?state.drivers.find(d=>String(d.id)===String(a.driver_id))||null:null;
}
function matchTruck(raw,narr){
 const c=norm(raw); if(c){const t=state.trucks.find(x=>norm(x.truck_number)===c);if(t)return t}
 return null; // Never match truck by substring of bank narration.
}
function matchParty(name,narr){
 const h=(clean(name)+" "+clean(narr)).toLowerCase();
 return state.parties.find(p=>[p.name,p.party_name,p.party_code,p.code].filter(Boolean).some(v=>h.includes(String(v).toLowerCase())))||null;
}

function candidateCodes(v){
 const s=clean(v).toUpperCase();
 const out=[];
 // Ekta shorthand is commonly embedded immediately before a known business keyword.
 const rx=/(\d{3,4})\s*(?=ADV(?:ANCE)?|WORK|DIESEL|FUEL|UNLOAD(?:ING)?|UREA|URIYA|DEF|BAL(?:ANCE)?|FASTAG|TOLL|REPAIR|MAINT)/g;
 let m; while((m=rx.exec(s)))out.push(m[1]);
 // Also accept a standalone 3/4 digit code written by the user in Remark.
 const standalone=s.match(/(?:^|\s)(\d{3,4})(?=\s|$)/g)||[];
 standalone.forEach(x=>out.push(x.trim()));
 return [...new Set(out)];
}
function truckByShort(code){
 code=clean(code).replace(/^0+/,"");
 if(!code)return null;
 const matches=state.trucks.filter(t=>{const ds=clean(t.truck_number).replace(/\D/g,"").replace(/^0+/,"");return ds && ds.endsWith(code);});
 return matches.length===1?matches[0]:null;
}
function partyMatchesByCode(code){
 code=clean(code).replace(/^0+/,"");
 return state.parties.filter(p=>partyCodeMatches(p,code));
}
function partyByCode(code){
 code=clean(code).replace(/^0+/,"");
 if(!code)return null;
 return state.parties.find(p=>clean(p.party_code||p.code).replace(/^0+/,"")===code)||null;
}
function currentDriverForTruck(truckId){
 const a=state.assignments.filter(x=>String(x.truck_id)===String(truckId)&&clean(x.status).toLowerCase()==="active")
  .sort((a,b)=>new Date(b.assigned_from||b.created_at||0)-new Date(a.assigned_from||a.created_at||0))[0];
 return a?state.drivers.find(d=>String(d.id)===String(a.driver_id))||null:null;
}
async function unloadingTrip(truckId,date){
 if(!truckId||!date)return null;
 const {data,error}=await S.from('trips').select('id,party_id,trip_status,reporting_date,unloading_date').eq('truck_id',truckId).lte('reporting_date',date).or('unloading_date.is.null,unloading_date.gte.'+date).limit(1000);
 if(error)throw error;
 const matches=(data||[]).filter(t=>t.party_id&&!/cancel|reject/i.test(t.trip_status||''));
 return matches.length===1?matches[0]:null;
}
function tripForTruck(truckId,date){
 const target=date?new Date(date):null;
 const candidates=state.trips.filter(t=>String(t.truck_id)===String(truckId));
 if(!candidates.length)return null;
 return candidates.sort((a,b)=>{
   const da=Math.abs(new Date(a.loading_date||a.program_date||a.created_at||0)-(target||new Date()));
   const db=Math.abs(new Date(b.loading_date||b.program_date||b.created_at||0)-(target||new Date()));
   return da-db;
 })[0]||null;
}
function verifiedPartyFromText(text){
 const codes=candidateCodes(text);
 for(const c of codes){const p=partyByCode(c);if(p)return {party:p,code:c}}
 return null;
}
function verifiedTruckFromText(text){
 const codes=candidateCodes(text);
 for(const c of codes){const t=truckByShort(c);if(t)return {truck:t,code:c}}
 return null;
}
function decodeRemark(remark,row){
 const raw=clean(remark), narration=clean(row?.narration);
 const combined=raw; // Only manually entered remark can drive ledger mapping.
 const u=combined.toUpperCase();
 if(!raw && !narration)return {category:"SUSPENSE",label:"Needs Remark",link:"—",confidence:0,verified:false};
 const isCredit=num(row?.credit)>0, isDebit=num(row?.debit)>0;

 if(isDebit&&!isCredit&&/\b(?:EMI|LOAN)\s+BOUNCE\s+CHARGES?\b/i.test(narration))return {category:"EMI_BOUNCE_CHARGE",label:"EMI Bounce Charges — confirm",link:"Loan charge",confidence:60,verified:false};
 if(isDebit&&!isCredit&&/Vehicle\s+Loan\s*XX\d+\s*EMI/i.test(narration))return {category:"VEHICLE_LOAN_EMI",label:"Vehicle Loan EMI — truck optional",link:"Loan reference in narration",confidence:60,verified:false};
 // CREDIT party rules: only after exact Party Master code verification.
 const pm=null; // Party codes may overlap truck codes: require separate verified selection.
 if(isCredit && pm){
   const party=pm.party, name=party.name||party.party_name||"Party";
   if(/\b(BAL|BALANCE)\b/.test(u))
     return {category:"PARTY_BALANCE",label:"Party Balance Receipt",party_id:party.id,link:`${party.party_code||pm.code} • ${name}`,confidence:60,verified:false};
   if(/\bADV(?:ANCE)?\b/.test(u))
     return {category:"PARTY_ADVANCE",label:"Party Advance Received",party_id:party.id,link:`${party.party_code||pm.code} • ${name}`,confidence:60,verified:false};
 }

 // DEBIT truck rules: only after real Truck Master match.
 const tm=verifiedTruckFromText(combined);
 if(tm){
   const truck=tm.truck, dr=null, trip=null; // No guessed nearest trip or current driver.
   const base={truck_id:truck.id,driver_id:null,trip_id:null,verified:false};
   const linked=`${truck.truck_number}${dr?` • ${dr.driver_name||dr.name||"Driver"}`:""}`;
   if(isDebit && /\bADV(?:ANCE)?\b/.test(u)){
     if(!dr)return {...base,driver_id:null,category:"SUSPENSE",label:"Truck Found • Driver Missing",link:truck.truck_number,confidence:55,verified:false};
     return {...base,category:"DRIVER_ADVANCE",label:"Driver Advance",link:linked,confidence:60,verified:false};
   }
   if(isDebit && /DIESEL|FUEL/.test(u)){
     const lm=u.match(/(\d+(?:\.\d+)?)\s*(?:LTR|LITRE|LITER|L)\b/);
     return {...base,category:"DIESEL",label:"Diesel / Fuel",quantity_litres:lm?num(lm[1]):null,link:linked,confidence:60,verified:false};
   }
   if(isDebit && /URIYA|UREA|DEF|ADBLUE/.test(u))
     return {...base,category:"UREA_DEF",label:"Urea / DEF",link:linked,confidence:60,verified:false};
   if(isDebit && /UNLOAD/.test(u))
     return {...base,category:"UNLOADING",label:"Unloading Charge",link:trip?`${linked} • Trip linked`:linked,confidence:55,verified:false};
   if(isDebit && /REPAIR|MAINT|TYRE|PUNCTURE|SERVICE/.test(u))
     return {...base,category:"REPAIR_MAINTENANCE",label:"Repair & Maintenance",link:linked,confidence:60,verified:false};
   if(isDebit && /\bWORK\b/.test(u))
     return {...base,category:"WORK",label:"Truck Work",link:linked,confidence:60,verified:false};
 }

 // Global categories do not require truck/party mapping, but still require explicit keyword.
 if(isDebit && /OFFICE\s*EXP|OFFICE\s*EXPENSE/.test(u))
   return {category:"OFFICE_EXPENSE",label:"Office Expense",link:"Ekta Transport",confidence:60,verified:false};
 if(isDebit && /(?:HOME|HOUSING|HOUSE)\s*(?:LOAN|EMI)|(?:LOAN|EMI)\s*(?:HOME|HOUSING|HOUSE)/.test(u))
   return {category:"HOME_LOAN_EMI",label:"Home Loan EMI",link:"Home Loan",confidence:60,verified:false};
 if(isDebit && /(?:VEHICLE|TRUCK|CAR)\s*(?:LOAN|EMI)|(?:LOAN|EMI)\s*(?:VEHICLE|TRUCK|CAR)/.test(u))
   return {category:"VEHICLE_LOAN_EMI",label:"Vehicle Loan EMI — verify truck",link:"Vehicle Loan",confidence:55,verified:false};
 if(isDebit && /\bEMI\b|LOAN/.test(u))
   return {category:"EMI_LOAN",label:"EMI Type Not Confirmed — choose Vehicle or Home",link:"Unclassified EMI",confidence:30,verified:false};
 if(isDebit && /FAST\s*TAG|FASTAG|TOLL/.test(u))
   return {category:"FASTAG_TOLL",label:"FASTag Recharge",link:tm?.truck?.truck_number||"FASTag",confidence:60,verified:false};
 if(isDebit && /BANK\s*CHARGE|CHARGES|SMS\s*CHG|IMPS\s*CHG/.test(u))
   return {category:"BANK_CHARGE",label:"Bank Charge",link:"Bank",confidence:60,verified:false};

 // AI text alone is NEVER enough for Party/Driver/Truck posting.
 const looksMapped=/ADV(?:ANCE)?|BAL(?:ANCE)?|DIESEL|FUEL|UNLOAD|UREA|URIYA|DEF|WORK|REPAIR|MAINT/.test(u);
 return {
   category:"SUSPENSE",
   label:looksMapped?"Needs Master Match":"Needs Review",
   link:"—",
   confidence:20,
   verified:false
 };
}

function normalizeRow(r){
 const narration=clean(r.narration||r.remarks||r.description||r.particulars);
 const truck=null, driver=null; // Never infer historical driver from current assignment or narration.
 const party=null; // No substring party mapping for imported statements.
 let suggestion=clean(r.suggestion||r.ai_suggestion||r.ai_type||r.type||"");
 if(!suggestion&&party)suggestion=party.name||party.party_name||"PARTY";
 if(!suggestion&&truck&&/\badv(?:ance)?\b/i.test(narration))suggestion="DRIVER ADVANCE";
 if(!suggestion)suggestion="SUSPENSE";
 const confidence=Math.max(0,Math.min(100,Math.round(num(r.confidence)||20)));
 return {date:clean(r.date),narration,debit:num(r.debit),credit:num(r.credit),reference:clean(r.reference||r.utr||r.ref),
 suggestion:"",ai_remark:clean(r.ai_remark||r.aiRemark||""),truck:"",driver:"",
 confidence,status:"PENDING",party:party?.name||party?.party_name||"",party_id:party?.id||null,truck_id:truck?.id||null,driver_id:driver?.id||null,trip_id:null,quantity_litres:null,db_id:null};
}
function parseAI(text){
 let s=clean(text).replace(/^```(?:json)?/i,"").replace(/```$/i,"").trim(),a=s.indexOf("{"),b=s.lastIndexOf("}");
 if(a>=0&&b>a)s=s.slice(a,b+1); const o=JSON.parse(s), rows=Array.isArray(o)?o:(o.transactions||o.rows||[]);
 return rows.map(normalizeRow);
}
const fileData=file=>new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result);r.onerror=rej;r.readAsDataURL(file)});
const fileText=file=>new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(String(r.result||""));r.onerror=rej;r.readAsText(file)});
function csv(text){
 const lines=text.split(/\r?\n/).filter(x=>x.trim());if(lines.length<2)return[];
 const split=l=>{let a=[],c="",q=false;for(let i=0;i<l.length;i++){let x=l[i];if(x==='"'){if(q&&l[i+1]==='"'){c+='"';i++}else q=!q}else if(x===','&&!q){a.push(c);c=""}else c+=x}a.push(c);return a.map(x=>x.trim())};
 const h=split(lines[0]).map(x=>x.toLowerCase()), idx=(...n)=>h.findIndex(x=>n.some(y=>x.includes(y)));
 let di=idx("date"),ni=idx("narration","remarks","particular","description"),dei=idx("debit","withdraw"),ci=idx("credit","deposit"),ri=idx("utr","reference","ref");
 return lines.slice(1).map(l=>{let c=split(l);return normalizeRow({date:c[di],narration:c[ni],debit:c[dei],credit:c[ci],reference:c[ri]})});
}
async function excel(file){
 if(!window.XLSX)await new Promise((ok,no)=>{let s=document.createElement("script");s.src="xlsx.full.min.js";s.onload=ok;s.onerror=no;document.head.appendChild(s)});
 let wb=XLSX.read(await file.arrayBuffer(),{type:"array"}),data=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{defval:""});
 return data.map(o=>{let get=(...k)=>{let x=Object.keys(o).find(a=>k.some(b=>a.toLowerCase().includes(b)));return x?o[x]:""};return normalizeRow({date:get("date"),narration:get("narration","remarks","particular"),debit:get("debit","withdraw"),credit:get("credit","deposit"),reference:get("utr","reference","ref")})});
}
async function ai(file){
 if(!S?.functions?.invoke)throw new Error("Supabase AI connection is not available.");
 if(!(file.type?.startsWith("image/")||file.type==="application/pdf"))
   throw new Error("AI statement reading supports image or PDF. CSV/Excel are read locally.");

 const dataUrl=await fileData(file);
 const fileBase64=String(dataUrl||"").split(",").pop()||"";
 if(!fileBase64)throw new Error("Could not read the selected statement file.");

 const knownParties=state.parties.slice(0,250).map(p=>({
   code:clean(p.party_code||p.code),
   name:clean(p.name||p.party_name)
 })).filter(p=>p.code||p.name);

 const knownTrucks=state.trucks.slice(0,500).map(t=>clean(t.truck_number)).filter(Boolean);

 const {data,error}=await S.functions.invoke("gemini-chat",{
   body:{
     mode:"bank_statement",
     fileBase64,
     mimeType:file.type||"image/jpeg",
     knownParties,
     knownTrucks
   }
 });

 if(error){
   console.error("[ACCOUNTS BANK AI invoke]",error);
   throw new Error(error.message||"Bank statement AI request failed.");
 }
 if(!data?.success)throw new Error(data?.error||"AI could not read this bank statement.");

 const rows=Array.isArray(data.transactions)?data.transactions:[];
 return rows.map(r=>{
   const aiText=clean(r.aiRemark||r.ai_remark||r.suggestion||"");
   const truckText=clean(r.detectedTruck||r.detected_truck||"");
   const partyText=clean(r.detectedParty||r.detected_party||"");
   const suggestion=(truckText||partyText) && aiText && !/\d{3,4}/.test(aiText)
     ? `${truckText||partyText} ${aiText}`.trim()
     : aiText;
   return normalizeRow({
   ...r,
   suggestion,
   ai_remark:r.aiRemark||r.ai_remark||"",
   detected_party:r.detectedParty||r.detected_party||"",
   detected_truck:r.detectedTruck||r.detected_truck||"",
   detected_driver:r.detectedDriver||r.detected_driver||"",
   confidence:r.confidence??(r.needsReview?35:85)
   });
 });
}

function driverForTransaction(truckId,date){
 if(!truckId)return {driver:null,certainty:'NO TRUCK'};
 const iso=statementDateISO(date);if(!iso)return {driver:null,certainty:'INVALID DATE'};
 const candidates=state.assignments.filter(a=>String(a.truck_id)===String(truckId));
 const dateField=a=>a.assigned_from||a.start_date||a.assignment_date||null;
 const endField=a=>a.unassigned_at||a.assigned_to||a.end_date||null;
 const dated=candidates.filter(a=>{const start=dateField(a),end=endField(a);return start&&String(start).slice(0,10)<=iso&&(!end||String(end).slice(0,10)>=iso)});
 const unique=[...new Set(dated.map(a=>String(a.driver_id)))];
 if(unique.length===1){const driver=state.drivers.find(d=>String(d.id)===unique[0]);if(driver)return {driver,certainty:'DATE ASSIGNMENT — CHECK'};}
 const current=activeDriver(truckId);
 return {driver:current,certainty:current?'CURRENT DRIVER — VERIFY FOR DATE':'DRIVER NOT FOUND'};
}
function partyInstruction(r){
 // Only explicit employee remarks; never infer a party from bank narration digits.
 const remark=clean(r.user_remark).toUpperCase();
 const m=remark.match(/(?:^|\s)(\d{2,6})\s*(ADV(?:ANCE)?|BAL(?:ANCE)?)(?=\s|$)/);
 if(!m)return null;
 return {code:m[1],category:m[2].startsWith('ADV')?'PARTY_ADVANCE':'PARTY_BALANCE',matches:partyMatchesByCode(m[1])};
}
function reversalMatch(r,bank){
 const m=clean(r.narration||r.bank_narration).match(/UPI\/RVSL(\d+)\//i);if(!m||!num(r.credit)||num(r.debit)||state.accountLoadError)return null;
 const hits=state.accountTransactions.filter(x=>x.bank_account_name===bank&&x.category==='DRIVER_ADVANCE'&&x.posting_status==='CONFIRMED'&&num(x.debit)>0&&!num(x.credit)&&x.driver_id&&x.truck_id&&x.transaction_date<=statementDateISO(r.date||r.transaction_date)&&clean(x.bank_narration).match(/UPI\/(\d+)\//i)?.[1]===m[1]);return hits.length===1?hits[0]:null;
}
function searchOriginalPayment(r,bank){
 const q=prompt('Search original advance: truck / driver / amount / reference / date (YYYY-MM-DD). Blank shows recent entries.');if(q===null)return '';
 const hits=state.accountTransactions.filter(x=>x.bank_account_name===bank&&x.category==='DRIVER_ADVANCE'&&x.posting_status==='CONFIRMED'&&num(x.debit)>=num(r.credit)&&x.driver_id&&x.truck_id&&x.transaction_date<=statementDateISO(r.date||r.transaction_date)).map(x=>({x,label:[x.transaction_date,x.reference_number,state.trucks.find(t=>t.id===x.truck_id)?.truck_number,state.drivers.find(d=>d.id===x.driver_id)?.name||state.drivers.find(d=>d.id===x.driver_id)?.driver_name,x.debit].join(' | ')})).filter(y=>y.label.toLowerCase().includes(q.toLowerCase())).sort((a,b)=>b.x.transaction_date.localeCompare(a.x.transaction_date)).slice(0,25);
 if(!hits.length){alert('No matching original advances.');return '';}const n=Number(prompt(hits.map((y,i)=>(i+1)+'. '+y.label).join('\n')+'\nSelect entry number:'));return Number.isInteger(n)&&n>0&&n<=hits.length?clean(hits[n-1].x.reference_number).toUpperCase():'';
}
async function verifyReversal(r,bank,ref){
 if(!ref||!num(r.credit)||num(r.debit))throw Error('Select original advance for bank credit.');
 const h=await loadAccountHistory();if(h.error)throw h.error;
 const hits=h.data.filter(x=>x.bank_account_name===bank&&clean(x.reference_number).toUpperCase()===ref&&x.category==='DRIVER_ADVANCE'&&x.posting_status==='CONFIRMED'&&num(x.debit)>0&&!num(x.credit)&&x.driver_id&&x.truck_id&&x.transaction_date<=statementDateISO(r.date||r.transaction_date));
 if(hits.length!==1)throw Error('Original advance missing or ambiguous.');const o=hits[0];
 const used=h.data.filter(x=>x.bank_account_name===bank&&['DRIVER_ADVANCE','BANK_REVERSAL'].includes(x.category)&&x.posting_status==='CONFIRMED'&&clean(x.user_remark).startsWith('ADVANCE_REVERSAL_OF:'+ref+';')).reduce((s,x)=>s+Math.round(num(x.credit)*100),0);
 if(used+Math.round(num(r.credit)*100)>Math.round(num(o.debit)*100))throw Error('Refund exceeds remaining original advance.');return o;
}
function getSuggestion(i){
 const r=state.rows[i],d=window.EktaSmartMapping.suggest(r,state.trucks);
 const selection=state.reviewSelections[i]||{};
 let truck=selection.truck_id?state.trucks.find(t=>String(t.id)===String(selection.truck_id)):state.trucks.find(t=>String(t.id)===String(d.truck_id));
 const assignment=driverForTransaction(truck?.id,r.date);
 const driver=selection.driverText!==undefined?(selection.driver_id?state.drivers.find(x=>String(x.id)===String(selection.driver_id)):null):(selection.driver_id?state.drivers.find(x=>String(x.id)===String(selection.driver_id)):assignment.driver);
 const instruction=partyInstruction(r);
 let category=selection.category||instruction?.category||d.category;
 if(category==='BILLING_RECEIPT_UI')category='PARTY_BALANCE';
 if(!selection.category&&category==='REVERSAL_REVIEW'&&reversalMatch(r,state.selectedBank))category='DRIVER_ADVANCE_REVERSAL';
 const selectedParty=selection.party_id?state.parties.find(p=>String(p.id)===String(selection.party_id)):instruction?.matches.length===1?instruction.matches[0]:null;
 if(selectedParty&&partyKind(selectedParty)==='BILLING'&&['PARTY_ADVANCE','PARTY_BALANCE'].includes(category))category='PARTY_BALANCE';
 const party=selection.party_id?state.parties.find(p=>String(p.id)===String(selection.party_id)):instruction?.matches.length===1?instruction.matches[0]:null;
 if(category==='UNLOADING'&&Object.prototype.hasOwnProperty.call(selection,'truck_id'))truck=vehicleChoices(category).find(t=>String(t.id)===String(selection.truck_id))||null;
 if(customLedgers.some(x=>x.code===category&&x.vehicle_required))truck=state.trucks.find(t=>String(t.id)===String(selection.truck_id||""))||null;
 if(["FASTAG_TOLL","BANK_TRANSFER","HPCL_WALLET_RECHARGE"].includes(category))truck=null;return {r,d,truck,driver,assignment,category,party,instruction};
}
const driverCats=new Set(['DIESEL','DRIVER_ADVANCE','DRIVER_SETTLEMENT','DRIVER_ADVANCE_RETURN','VEHICLE_DAMAGE_EXPENSE','DRIVER_DAMAGE_RECOVERY']);
const truckCats=new Set(['DRIVER_ADVANCE_RETURN','VEHICLE_DAMAGE_EXPENSE','DRIVER_DAMAGE_RECOVERY','DRIVER_ADVANCE','DRIVER_SETTLEMENT','DIESEL','UREA_DEF','REPAIR_MAINTENANCE','UNLOADING','EMI_LOAN','VEHICLE_LOAN_EMI','CHASSIS_LOAN_EMI','BODY_LOAN_EMI','VEHICLE_SALE','GREEN_TAX','WORK']);
const categories=[['BILLING_RETURN_UI','Billing Party Advance Return'],['TRANSPORTER_RETURN_UI','Transporter Advance Return'],['DRIVER_ADVANCE_RETURN','Driver Advance Return'],['VEHICLE_DAMAGE_EXPENSE','Vehicle Damage Expense'],['DRIVER_DAMAGE_RECOVERY','Driver Damage Recovery'],['SUSPENSE','Needs Review / Suspense'],['DRIVER_ADVANCE','Driver Advance'],['DRIVER_SETTLEMENT','Driver Hissab / Settlement'],['DIESEL','Diesel'],['UREA_DEF','Urea / DEF'],['REPAIR_MAINTENANCE','Truck Work / Repair'],['UNLOADING','Unloading'],['VEHICLE_LOAN_EMI','Vehicle Loan EMI'],['EMI_BOUNCE_CHARGE','EMI Bounce Charges'],['CHASSIS_LOAN_EMI','Chassis Loan EMI'],['BODY_LOAN_EMI','Body Loan EMI'],['PERSONAL_EXPENSE','Personal Expense'],['HOME_LOAN_EMI','Home Loan EMI'],['EMI_LOAN','EMI / Loan (Old / Unclassified)'],['FASTAG_TOLL','FASTag Recharge'],['VEHICLE_SALE','Vehicle Sale'],['BANK_TRANSFER','Internal Bank Transfer'],['REVERSAL_REVIEW','Reversal — Review'],['DRIVER_ADVANCE_REVERSAL','Bank Reversal (Driver Advance)'],['OFFICE_EXPENSE','Office Expense'],['BILLING_RECEIPT_UI','Billing Party Payment Received'],['PARTY_BALANCE','Transporter Balance Received'],['PARTY_ADVANCE','Transporter Advance Received'],['SALARY','Staff Salary'],['STAFF_ADVANCE','Staff Advance'],['VEHICLE_PAPER','Vehicle Paper'],['SALES','Sales Ledger'],['OTHER_EXPENSE','Other Expense'],['VENDOR_PAYMENT','Vendor Payment / Repair']];
// Include every postable dashboard ledger code, not aggregate or standalone cards.
for(const [,label,codes] of ledgerDefinitions)for(const code of codes){
 if(!categories.some(c=>c[0]===code)&&!['DRIVER_SETTLEMENT_UNALLOCATED','PARTY_ADVANCE_RETURN'].includes(code))categories.push([code,codes.length===1?label:code.replace(/_/g,' ')]);
}
function partyTypeForSelection(i){const c=state.reviewSelections[i]?.category;return ['BILLING_RECEIPT_UI','BILLING_RETURN_UI'].includes(c)?'BILLING':['PARTY_ADVANCE','PARTY_BALANCE','TRANSPORTER_RETURN_UI'].includes(c)?'TRANSPORTER':null;}
function partyCodeMatches(p,code){const c=clean(code).toUpperCase().replace(/^0+/,''),v=clean(p.party_code||p.code).toUpperCase().replace(/^0+/,'');return !c||v===c||v.split(/__UNIT__|_UNIT_/)[0]===c;}
function partySearchMatches(p,q){return partyCodeMatches(p,q)||norm(editPartyLabel(p)).includes(norm(q));}
function renderRows(){
 const b=$('acRows');updateStatementExportButton();if(!b)return;
 if(!state.rows.length){b.innerHTML='<tr><td colspan="7">No statement read yet.</td></tr>';return;}
 b.innerHTML=state.rows.map((r,i)=>{
  const {d,category}=getSuggestion(i),saved=r.status==='CONFIRMED'||r.status==='SUSPENSE';
  const displayCategory=saved?(r.savedPayload?.category||category):category;const title=displayCategory==='PARTY_ADVANCE_RETURN'?'Party Advance Return':categories.find(x=>x[0]===displayCategory)?.[1]||displayCategory;
  const summary=`${esc(title)}${r.savedPayload?.category==='BANK_TRANSFER'?`<div>${r.credit?'From':'To'}: ${esc(transferLabel(r.savedPayload))}</div>`:''}<div style="font-size:10px;color:#64748b">${esc(d.label)}</div>`;
  const action=saved?'<b>Saved</b>':`<button class="btn primary" style="white-space:nowrap;padding:9px 11px" onclick="EktaAccounts.confirmRow(${i})">Confirm & Save</button>`;
  return `<tr class="ekta-compact-row"><td>${esc(r.date||'—')}</td><td class="ekta-narration" title="${esc(r.narration||'')}">${esc(r.narration||'—')}</td><td class="money">${r.debit?money(r.debit):'—'}</td><td class="money">${r.credit?money(r.credit):'—'}</td><td>${esc(r.reference||'—')}</td><td class="ekta-mapping-cell">${saved?summary:renderInlineForm(i)}</td><td class="ekta-save-cell">${action}</td></tr>`;
 }).join('');
}
function renderInlineForm(i){
 const {r,d,category,truck,driver,party,instruction,assignment}=getSuggestion(i),sel=state.reviewSelections[i]||{};
 const inputStyle='box-sizing:border-box;padding:7px 8px;border:1px solid #cbd5e1;border-radius:7px;min-width:0;width:100%;background:white;font-size:12px;font-weight:400;color:#334155';
 const disabled=r.status!=='PENDING'?'disabled':'';
 const options=categories.filter(([v])=>allowedCustom(v,r)).filter(([v])=>r.credit?(!['DRIVER_ADVANCE','DRIVER_SETTLEMENT','DIESEL','UREA_DEF','REPAIR_MAINTENANCE','UNLOADING','VEHICLE_LOAN_EMI','CHASSIS_LOAN_EMI','BODY_LOAN_EMI','EMI_BOUNCE_CHARGE','HOME_LOAN_EMI','VENDOR_PAYMENT'].includes(v)):true).map(([v,n])=>`<option value="${v}" ${category===v?'selected':''}>${esc(n)}</option>`).join('');
 const field=(label,html)=>`<label class="ekta-inline-field"><span>${label}</span>${html}</label>`;
 const chooseTruck=()=>field('Truck number (type to filter)',`<input ${disabled} data-ekta-suggest="truck" data-ekta-row="${i}" value="${esc(sel.truckText??truck?.truck_number??'')}" placeholder="e.g. 4567" style="${inputStyle}" onchange="EktaAccounts.setTruckText(${i},this.value)">`);
 const chooseDriver=()=>field('Assigned driver (type / select)',`<input ${disabled} data-ekta-suggest="driver" data-ekta-row="${i}" style="${inputStyle};font-weight:400;font-size:13px" placeholder="Type driver name" value="${esc(sel.driverText??(driver?(driver.driver_name||driver.name||driver.full_name||''):''))}" onchange="EktaAccounts.setDriverText(${i},this.value)">`);
 const vendor=state.vendors.find(v=>String(v.id)===String(sel.vendor_id));
 const vendorField=()=>field('Vendor code / name',`<input ${disabled} data-ekta-suggest="vendor" data-ekta-row="${i}" value="${esc(sel.vendorText??vendor?.vendor_code??'')}" placeholder="Code or vendor name" style="${inputStyle}" onchange="EktaAccounts.setVendorCode(${i},this.value)"><small>${esc(vendor?.name||'Choose Vendor Code from list')}</small>`);
 const partyField=()=>field('Party code / name (type to search)',`<input ${disabled} value="${esc(sel.partyCode??instruction?.code??'')}" placeholder="e.g. 420" style="${inputStyle}" oninput="EktaAccounts.setPartyCode(${i},this.value)" onchange="EktaAccounts.refreshReview()">`)+field('Party / branch',`<select ${disabled} style="${inputStyle}" onchange="EktaAccounts.setChoice(${i},'party_id',this.value)"><option value="">Choose exact party / branch</option>${state.parties.filter(p=>partySearchMatches(p,sel.partyCode??instruction?.code)&&(!partyTypeForSelection(i)||partyKind(p)===partyTypeForSelection(i))).map(p=>`<option value="${esc(p.id)}" ${String(party?.id)===String(p.id)?'selected':''}>${esc((p.party_code||p.code||'')+' '+(p.name||p.party_name||'')+' '+(p.location||p.city||''))}</option>`).join('')}</select>`);
 let extra='';
 if(category==='BANK_TRANSFER')extra=field(r.credit?'Transfer From Bank':'Transfer To Bank',`<select ${disabled} style="${inputStyle}" onchange="EktaAccounts.setChoice(${i},'transfer_to_bank',this.value)">${transferOptions(state.selectedBank,sel.transfer_to_bank)}</select>`);
 if(category==='DRIVER_ADVANCE_REVERSAL')extra=field('Original Advance Reference',`<input ${disabled} style="${inputStyle}" value="${esc(sel.originalRef||reversalMatch(r,state.selectedBank)?.reference_number||'')}" placeholder="e.g. S2663163" onchange="EktaAccounts.setOriginalRef(${i},this.value)"><small>Leave blank and Confirm to search saved original advances</small>`);
 else if(personCategory(category))extra=field('Person / transporter name',`<input data-ekta-suggest="person" data-ekta-row="${i}" style="${inputStyle}" value="${esc(sel.person||'')}" oninput="EktaAccounts.setPerson(${i},this.value)" onchange="EktaAccounts.setPerson(${i},this.value)" placeholder="Select or enter name">`);
 else if(category==='VENDOR_PAYMENT')extra=vendorField()+chooseTruck();
 else if(['PARTY_ADVANCE','PARTY_BALANCE','BILLING_RETURN_UI','TRANSPORTER_RETURN_UI'].includes(category))extra=partyField();
 else if(driverCats.has(category))extra=chooseTruck()+chooseDriver();
 else if(truckCats.has(category))extra=chooseTruck();
 if(category==='DIESEL')extra+=field('Diesel Litres (L)',`<input ${disabled} type="number" min="0.01" step="0.01" value="${esc(sel.litres??d.quantity_litres??'')}" placeholder="e.g. 42" style="${inputStyle}" onchange="EktaAccounts.setLitres(${i},this.value)">`);
 const remarks=field('Remark (optional)',`<input ${disabled} style="${inputStyle}" value="${esc(r.user_remark||'')}" placeholder="Notes / reference" onchange="EktaAccounts.setRemark(${i},this.value)">`);
 return `<div class="ekta-inline-fields">${field('Category (type / select)',`<input ${disabled} data-ekta-suggest="category" data-ekta-row="${i}" value="${esc(categories.find(([v])=>v===(sel.category==='BILLING_RECEIPT_UI'||(!sel.category&&partyKind(party)==='BILLING'&&category==='PARTY_BALANCE')?'BILLING_RECEIPT_UI':category))?.[1]||'')}" placeholder="Urea, EMI, ADV..." style="${inputStyle};font-weight:400;font-size:13px;color:#334155" onfocus="this.select()" onchange="EktaAccounts.searchCategory(${i},this.value)">`)}${extra}${remarks}</div>`;
}
function toggleReview(i){state.expandedReview=state.expandedReview===i?null:i;renderRows()}
function refreshReview(){renderRows()}
function searchCategory(i,text){
 const q=clean(text).toLowerCase();if(!q)return;
 const aliases={urea:'UREA_DEF',def:'UREA_DEF',diesel:'DIESEL',emi:'VEHICLE_LOAN_EMI',home:'HOME_LOAN_EMI',adv:'DRIVER_ADVANCE',hissab:'DRIVER_SETTLEMENT',vendor:'VENDOR_PAYMENT',repair:'REPAIR_MAINTENANCE',toll:'FASTAG_TOLL',paper:'VEHICLE_PAPER',salary:'SALARY',bank:'BANK_TRANSFER'};
 let match=categories.find(([v,n])=>n.toLowerCase()===q||v.toLowerCase()===q);
 if(!match&&aliases[q])match=categories.find(([v])=>v===aliases[q]);
 if(!match){const matches=categories.filter(([v,n])=>n.toLowerCase().includes(q)||v.toLowerCase().includes(q));if(matches.length===1)match=matches[0];}
 if(!match){alert('Select an exact category from suggestions or dropdown.');return;}
 if(state.rows[i]?.credit&&['DRIVER_ADVANCE','DRIVER_SETTLEMENT','DIESEL','UREA_DEF','REPAIR_MAINTENANCE','UNLOADING','VEHICLE_LOAN_EMI','CHASSIS_LOAN_EMI','BODY_LOAN_EMI','EMI_BOUNCE_CHARGE','HOME_LOAN_EMI','VENDOR_PAYMENT'].includes(match[0])){alert('This category is for bank DEBIT. Please review the CREDIT entry.');return;}
 if(!allowedCustom(match[0],state.rows[i]))return alert('Ledger transaction type mismatch.');
 setChoice(i,'category',match[0]);
}
function filterTruck(i,input){ /* Custom suggestions filter locally while typing. */ }
// Lightweight anchored suggestions: no native datalist popup and no change to save/mapping logic.
let suggestMenu=null,suggestInput=null,suggestIndex=0,suggestValues=[];
function closeSuggest(){if(suggestMenu)suggestMenu.remove();suggestMenu=null;suggestInput=null;suggestValues=[];suggestIndex=0;}
function suggestionValues(input){
 const kind=input.dataset.ektaSuggest,row=Number(input.dataset.ektaRow),r=state.rows[row];
 if(kind==='editCategory'){const entry=state.accountTransactions.find(x=>String(x.id)===ledgerEditId);return [...new Set([...categories.filter(([v])=>!['REVERSAL_REVIEW','PARTY_ADVANCE_RETURN','BILLING_RETURN_UI','TRANSPORTER_RETURN_UI'].includes(v)).map(x=>x[1]),...(entry?.category==='SUSPENSE'&&entry?.posting_status==='SUSPENSE'&&num(entry.debit)>0&&!num(entry.credit)?['Billing Party Advance Return','Transporter Advance Return']:[])])];}
 if(kind==='returnCode')return [...new Set(editPartyList(editCategoryCode()).map(p=>clean(p.party_code||p.code)).filter(Boolean))];
 if(kind==='editParty')return editPartyList(editCategoryCode()).map(editPartyLabel);
 if(kind==='editPerson')return [...new Set(ledgerRows(editCategoryCode()==='EXTRA_FREIGHT_RETURN'?'extraFreight':'dasti').map(personName).filter(Boolean))];
 if(kind==='person')return [...new Set(ledgerRows(getSuggestion(row).category==='EXTRA_FREIGHT_RETURN'?'extraFreight':'dasti').map(personName).filter(Boolean))];
 if(kind==='editUnloadingTruck')return [...new Set(vehicleChoices('UNLOADING').map(t=>clean(t.truck_number)).filter(Boolean))];
 if(kind==='truck')return [...new Set(vehicleChoices(input.id==='ledgerEdittruck_id'?editCategoryCode():getSuggestion(row).category).map(t=>clean(t.truck_number)).filter(Boolean))];
 if(kind==='driver')return [...new Set(state.drivers.map(d=>clean(d.driver_name||d.name||d.full_name)).filter(Boolean))];
 if(kind==='vendor')return [...new Set(state.vendors.map(vendorLabel).filter(Boolean))];
 if(kind==='category')return categories.filter(([v])=>allowedCustom(v,r)&&!(r?.credit&&['DRIVER_ADVANCE','DRIVER_SETTLEMENT','DIESEL','UREA_DEF','REPAIR_MAINTENANCE','UNLOADING','VEHICLE_LOAN_EMI','CHASSIS_LOAN_EMI','BODY_LOAN_EMI','EMI_BOUNCE_CHARGE','HOME_LOAN_EMI','VENDOR_PAYMENT'].includes(v))).map(([,n])=>n);
 return [];
}
function drawSuggest(input,all=false){
 if(!input?.isConnected)return closeSuggest();
 const q=all?'':norm(input.value),values=suggestionValues(input).filter(v=>!q||norm(v).includes(q)).slice(0,60);
 if(!values.length)return closeSuggest();
 if(!suggestMenu){suggestMenu=document.createElement('div');suggestMenu.className='ekta-suggestion-list';document.body.appendChild(suggestMenu);}
 suggestInput=input;suggestValues=values;suggestIndex=0;
 // Use the larger visible side when the list cannot fit below.
 const rect=input.getBoundingClientRect();
 const viewport=window.visualViewport;
 const top=viewport?.offsetTop||0,left=viewport?.offsetLeft||0;
 const bottom=top+(viewport?.height||window.innerHeight),right=left+(viewport?.width||window.innerWidth);
 const below=Math.max(0,bottom-rect.bottom-11),above=Math.max(0,rect.top-top-11);
 suggestMenu.style.position='fixed';
 suggestMenu.style.boxSizing='border-box';
 const width=Math.min(Math.max(175,rect.width),Math.max(0,right-left-8));
 suggestMenu.style.width=width+'px';
 suggestMenu.style.left=Math.max(left+4,Math.min(rect.left,right-width-4))+'px';
 suggestMenu.style.top='0px';
 suggestMenu.style.bottom='auto';
 suggestMenu.style.maxHeight='190px';
 suggestMenu.innerHTML=values.map((v,j)=>`<div class="ekta-suggestion-item${j===0?' is-active':''}" data-suggest-index="${j}">${esc(v)}</div>`).join('');
 const desired=Math.min(190,suggestMenu.scrollHeight+2);
 const up=below<desired&&above>below;
 const height=Math.min(desired,up?above:below);
 if(height<24)return closeSuggest();
 suggestMenu.style.maxHeight=height+'px';
 suggestMenu.style.top=(up?rect.top-3-suggestMenu.getBoundingClientRect().height:rect.bottom+3)+'px';
}
function selectSuggest(index){
 const input=suggestInput,value=suggestValues[index];if(!input||value===undefined)return;
 input.value=value;closeSuggest();input.dispatchEvent(new Event('change',{bubbles:true}));
}
function initSuggestions(){
 document.addEventListener('focusin',e=>{const input=e.target.closest?.('input[data-ekta-suggest]');if(input)drawSuggest(input,true);else if(!e.target.closest?.('.ekta-suggestion-list'))closeSuggest();});
 document.addEventListener('input',e=>{const input=e.target.closest?.('input[data-ekta-suggest]');if(input)drawSuggest(input);});
 document.addEventListener('click',e=>{const input=e.target.closest?.('input[data-ekta-suggest]');if(input&&(!suggestMenu||suggestInput!==input))drawSuggest(input,true);});
 document.addEventListener('keydown',e=>{
  if(e.target!==suggestInput||!suggestMenu)return;
  if(e.key==='Escape'){closeSuggest();return;}
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();suggestIndex=(suggestIndex+(e.key==='ArrowDown'?1:-1)+suggestValues.length)%suggestValues.length;suggestMenu.querySelectorAll('.ekta-suggestion-item').forEach((el,j)=>el.classList.toggle('is-active',j===suggestIndex));suggestMenu.children[suggestIndex]?.scrollIntoView({block:'nearest'});}
  if(e.key==='Enter'){e.preventDefault();selectSuggest(suggestIndex);}
 });
 document.addEventListener('pointerdown',e=>{const item=e.target.closest?.('.ekta-suggestion-item');if(item){e.preventDefault();selectSuggest(Number(item.dataset.suggestIndex));return;}if(!e.target.closest?.('input[data-ekta-suggest]'))closeSuggest();});
 document.addEventListener('scroll',e=>{if(suggestMenu&&!suggestMenu.contains(e.target))closeSuggest();},true);
 window.addEventListener('resize',closeSuggest);
 window.visualViewport?.addEventListener('resize',closeSuggest);
 window.visualViewport?.addEventListener('scroll',closeSuggest);
}
function setPartyCode(i,value){state.reviewSelections[i]??={};state.reviewSelections[i].partyCode=value;delete state.reviewSelections[i].party_id;const r=state.rows[i];if(!r)return;const cat=getSuggestion(i).category;if(['BILLING_RETURN_UI','TRANSPORTER_RETURN_UI'].includes(cat))return;const suffix=cat==='PARTY_ADVANCE'?'ADV':'BAL';r.user_remark=clean(value)?clean(value)+' '+(partyTypeForSelection(i)==='BILLING'?'BILLING PAYMENT':suffix):'';}
function setTruckText(i,value){const matches=vehicleChoices(getSuggestion(i).category).filter(t=>norm(t.truck_number)===norm(value));if(matches.length!==1){state.reviewSelections[i]??={};state.reviewSelections[i].truck_id=null;state.reviewSelections[i].truckText=value;alert('Select exact truck number from the list.');return;}state.reviewSelections[i]??={};state.reviewSelections[i].truckText=value;setChoice(i,'truck_id',matches[0].id)}
function setLitres(i,v){if(state.rows[i]?.status!=='PENDING')return;state.reviewSelections[i]??={};state.reviewSelections[i].litres=clean(v);}
function setOriginalRef(i,v){if(state.rows[i]?.status!=='PENDING')return;state.reviewSelections[i]??={};state.reviewSelections[i].originalRef=clean(v).toUpperCase();}
function setRemark(i,v){if(!state.rows[i]||state.rows[i].status!=='PENDING')return;state.rows[i].user_remark=v;renderRows()}
function vendorLabel(v){return [clean(v.vendor_code),clean(v.name)].filter(Boolean).join(' | ');}
function resolveVendor(value){const q=clean(value).toUpperCase();if(!q)return null;const hits=state.vendors.filter(v=>[v.vendor_code,v.name,vendorLabel(v)].some(x=>clean(x).toUpperCase()===q));return hits.length===1?hits[0]:null;}
function setVendorCode(i,value){
 if(state.rows[i]?.status!=='PENDING')return;
 const v=resolveVendor(value);state.reviewSelections[i]??={};state.reviewSelections[i].vendorText=v?clean(v.vendor_code):clean(value);setChoice(i,'vendor_id',v?.id||null);
 if(!v&&clean(value))alert('Select an exact Vendor Code or Name from Vendor Master.');
}
function refreshEditVendor(){const v=resolveVendor($('ledgerEditVendorCode')?.value);if($('ledgerEditVendorName'))$('ledgerEditVendorName').value=v?.name||'';if(v)$('ledgerEditVendorCode').value=v.vendor_code;}
for(const event of ['input','change'])document.addEventListener(event,e=>{if(e.target.id==='ledgerEditVendorCode'){if(event==='change')refreshEditVendor();else if($('ledgerEditVendorName'))$('ledgerEditVendorName').value=resolveVendor(e.target.value)?.name||'';}});
function setDriverText(i,text){
 if(!state.rows[i]||state.rows[i].status!=='PENDING')return;
 const value=clean(text), matches=state.drivers.filter(d=>norm(d.driver_name||d.name||d.full_name)===norm(value));
 state.reviewSelections[i]??={};
 state.reviewSelections[i].driverText=value;
 state.reviewSelections[i].driver_id=matches.length===1?String(matches[0].id):null;
 if(matches.length!==1&&value)alert(matches.length?'Multiple drivers have this name. Verify the correct driver before saving.':'Driver not found in Driver Master. Choose a name from suggestions.');
 renderRows();
}
function setChoice(i,k,v){if(!state.rows[i]||state.rows[i].status!=='PENDING')return;state.reviewSelections[i]??={};state.reviewSelections[i][k]=v;if(k==='truck_id')delete state.reviewSelections[i].driver_id;if(k==='category'){delete state.reviewSelections[i].truckText;delete state.reviewSelections[i].truck_id;delete state.reviewSelections[i].party_id;delete state.reviewSelections[i].vendor_id;delete state.reviewSelections[i].vendorText;delete state.reviewSelections[i].transfer_to_bank;}renderRows()}
function renderDashboard(){
 renderLedgerCards();
 renderMonthlyFlow();
 const set=(id,v)=>{if($(id))$(id).textContent=money(v)};
 set("kBank",0);set("kCash",0);set("kRecv",0);set("kPay",0);
 set("kDriver",ledgerRows("driver").reduce((v,r)=>v+num(r.debit)-num(r.credit),0));
 set("kFastag",0);set("kRepair",ledgerRows("repair").reduce((v,r)=>v+num(r.debit),0));
 set("kSuspense",ledgerRows("suspense").reduce((v,r)=>v+num(r.debit)+num(r.credit),0));
 for(const id of ["kBank","kCash","kRecv","kPay","kFastag"]){if($(id))$(id).textContent="—";}
 for(const [id,tab] of [["sumFastag","fastag"],["sumDiesel","diesel"],["sumRepair","repair"],["sumOffice","office"],["miniFastag","fastag"],["miniDiesel","diesel"],["miniRepair","repair"],["miniOffice","office"]])set(id,ledgerRows(tab).reduce((v,r)=>v+num(r.debit),0));
 if($("dashParties"))$("dashParties").innerHTML=state.parties.filter(p=>String(p.type||p.party_type||"").toLowerCase().includes("billing")).slice(0,5).map(p=>`<tr><td>${esc(p.name||p.party_name||"—")}</td><td class="money">—</td><td><span class="pill review">Not calculated</span></td></tr>`).join("")||`<tr><td colspan="3" class="text-center text-slate-400">No debtor balances posted yet.</td></tr>`;
 if($("dashTransporters"))$("dashTransporters").innerHTML=`<tr><td colspan="3" class="text-center text-slate-400">No transporter ledger entries posted yet.</td></tr>`;
 if($("dashDrivers")){
 const truckMap=new Map(state.trucks.map(t=>[String(t.id),t.truck_number]));
 const activeByDriver=new Map();
 state.assignments.filter(a=>clean(a.status||"").toLowerCase()==="active")
  .sort((a,b)=>new Date(b.assigned_from||b.created_at||0)-new Date(a.assigned_from||a.created_at||0))
  .forEach(a=>{if(!activeByDriver.has(String(a.driver_id)))activeByDriver.set(String(a.driver_id),a)});
 $("dashDrivers").innerHTML=state.drivers.slice(0,5).map(d=>{
   const a=activeByDriver.get(String(d.id));
   const truckNo=a?truckMap.get(String(a.truck_id)):"";
   const driverName=d.driver_name||d.name||d.full_name||"—";
   return `<tr><td>${esc(driverName)}</td><td><b>${esc(truckNo||"—")}</b></td><td class="money">—</td></tr>`;
 }).join("")||`<tr><td colspan="3" class="text-center text-slate-400">No driver advance balances posted yet.</td></tr>`;
}
}
function renderMonthlyFlow(){
 const host=$("acMonthlyGraph"),note=$("acMonthlyNote");if(!host)return;
 const today=new Date(),months=[];
 for(let i=5;i>=0;i--){const d=new Date(today.getFullYear(),today.getMonth()-i,1);months.push({key:`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`,label:d.toLocaleDateString("en-IN",{month:"short",year:"2-digit"}),income:0,out:0});}
 const byMonth=new Map(months.map(m=>[m.key,m]));
 for(const r of state.accountTransactions){
  if(r.posting_status==="SUSPENSE"||["BANK_TRANSFER","REVERSAL","BANK_REVERSAL","INTERNAL_TRANSFER"].includes(String(r.category||"").toUpperCase()))continue;
  const key=String(r.transaction_date||"").slice(0,7),m=byMonth.get(key);if(!m)continue;
  m.income+=num(r.credit);m.out+=num(r.debit);
 }
 const peak=Math.max(1,...months.flatMap(m=>[m.income,m.out]));
 const power=10**Math.floor(Math.log10(peak/4));
 const step=Math.ceil(peak/4/power)*power, max=step*4;
 const totalIn=months.reduce((v,m)=>v+m.income,0),totalOut=months.reduce((v,m)=>v+m.out,0);
 const signed=v=>(v<0?"−":"+")+money(Math.abs(v));
 const axis=v=>v>=10000000?`₹${+(v/10000000).toFixed(2)} Cr`:v>=100000?`₹${+(v/100000).toFixed(2)} L`:v>=1000?`₹${+(v/1000).toFixed(1)} K`:money(v);
 host.innerHTML=`<div class="flow-summary">${[["Money In",money(totalIn),"in"],["Money Out",money(totalOut),"out"],["Net Cash Flow",signed(totalIn-totalOut),totalIn>=totalOut?"in":"out"]].map(([label,value,cls])=>`<div class="flow-metric ${cls}"><span>${label}</span><strong>${value}</strong></div>`).join("")}</div><div class="flow-scroll"><div class="flow-chart"><div class="flow-axis">${[4,3,2,1,0].map(i=>`<span>${axis(i*step)}</span>`).join("")}</div><div class="flow-months">${months.map(m=>`<div class="flow-month"><div class="flow-plot">${[0,25,50,75,100].map(v=>`<i style="bottom:${v}%"></i>`).join("")}<div class="flow-bars"><div class="flow-bar in" tabindex="0" aria-label="${m.label} money in ${money(m.income)}" title="Money In: ${money(m.income)}" style="height:${Math.max(0,m.income/max*100)}%"></div><div class="flow-bar out" tabindex="0" aria-label="${m.label} money out ${money(m.out)}" title="Money Out: ${money(m.out)}" style="height:${Math.max(0,m.out/max*100)}%"></div></div></div><strong class="flow-label">${m.label}</strong><div class="flow-values"><span class="in">${money(m.income)}</span><span class="out">${money(m.out)}</span><span class="flow-net">Net ${signed(m.income-m.out)}</span></div></div>`).join("")}</div></div></div>`;
 if(note)note.textContent=state.accountLoadError?`Bank data unavailable: ${state.accountLoadError}`:"Last 6 months · Loaded bank records excluding transfers, reversals and suspense · Cash Book excluded · Not profit/loss.";
}
function showTab(tab){
 if(state.tab!==tab){personFilter='';generalFilters={from:"",to:"",bank:""};ledgerEditId=null;Object.assign(emiFilters,{bank:"",finance:"",from:"",to:"",mapping:""});}
 state.tab=tab;if($("acBackRow"))$("acBackRow").classList.toggle("hidden",tab==="dashboard");document.querySelectorAll("#accountsFinance .tab").forEach(x=>x.classList.toggle("active",x.dataset.tab===tab));
 document.querySelectorAll("#accountsFinance .ac-view").forEach(x=>x.classList.add("hidden"));
 if(tab==="dashboard")$("acDashboard").classList.remove("hidden");
 else if(tab==="bank")$("acBank").classList.remove("hidden");
 else{$("acGeneric").classList.remove("hidden");renderGeneric()}
}
const meta={
 party:["Party Ledger","Billing parties / debtors — receivable and receipt history"],
 transporter:["Transporter Ledger","Single ledger supports both receivable and payable"],
 driver:["Driver Advance","Driver / truck wise advance and settlement"],
 fastag:["FASTag / Toll Expenses","Wallet recharge and truck-wise toll tracking"],
 diesel:["Diesel Expenses","Truck-wise diesel expense ledger"],
 repair:["Repair & Maintenance","Vehicle-wise repair, tyre, service and maintenance"],
 office:["Office Expenses","Salary, stationery, utilities and administration expenses"],
 suspense:["Suspense Account","Unmatched / unconfirmed transactions waiting for ledger assignment"]
};

function tripLabel(id){const t=state.trips.find(x=>String(x.id)===String(id));return t?clean(t.trip_number||t.trip_id||t.id):"";}
function tripEditor(r){
 const label=tripLabel(r.trip_id),current=label||"";
 return `<div style="min-width:142px;display:flex;align-items:center;gap:4px"><input aria-label="Trip ID" value="${esc(current)}" placeholder="Search Trip ID" autocomplete="off" style="width:115px;padding:5px;border:1px solid #cbd5e1;border-radius:5px;font-size:11px" data-party-id="${esc(r.party_id||'')}" oninput="EktaAccounts.tripSuggest(this)" onfocus="EktaAccounts.tripSuggest(this)" onkeydown="if(event.key==='Enter'){event.preventDefault();EktaAccounts.linkTrip('${esc(r.id)}',this)}"><button type="button" class="btn" style="padding:5px 7px;font-size:10px" onclick="EktaAccounts.linkTrip('${esc(r.id)}',this.previousElementSibling)">Save</button></div>`;
}
function tripSuggest(input){
 let list=input.nextElementSibling;
 if(!list||list.dataset.tripList!=="1"){
  list=document.createElement('div');list.dataset.tripList='1';list.style.cssText='position:absolute;z-index:100;background:white;border:1px solid #cbd5e1;box-shadow:0 3px 8px #0002;max-height:180px;overflow:auto;min-width:130px';
  input.parentElement.style.position='relative';input.after(list);
 }
 const q=clean(input.value).toLowerCase();
 const seen=new Set();const matches=state.trips.filter(t=>{if(!input.dataset.partyId||String(t.party_id)!==String(input.dataset.partyId))return false;const label=clean(t.trip_number||t.trip_id||t.id);if(!label||seen.has(label)||!label.toLowerCase().includes(q))return false;seen.add(label);return true}).slice(0,20);
 list.replaceChildren();
 for(const t of matches){const b=document.createElement('button');b.type='button';b.textContent=clean(t.trip_number||t.trip_id||t.id);b.style.cssText='display:block;width:100%;text-align:left;padding:6px 9px;font-size:11px;background:white;border:0;cursor:pointer';b.onmousedown=e=>e.preventDefault();b.onclick=()=>{input.value=b.textContent;list.remove();input.focus()};list.appendChild(b)}
 if(!matches.length)list.remove();
 input.onblur=()=>setTimeout(()=>list.remove(),150);
}
async function linkTrip(rowId,input){
 if(state.busy)return;
 const row=state.accountTransactions.find(r=>String(r.id)===String(rowId));if(!row)return alert('Payment entry not found. Refresh and retry.');
 if(!['PARTY_ADVANCE','PARTY_BALANCE'].includes(row.category)||row.posting_status!=='CONFIRMED')return alert('Only confirmed Party receipts can be linked.');
 const typed=clean(input.value),matches=state.trips.filter(t=>clean(t.trip_number||t.trip_id||t.id).toLowerCase()===typed.toLowerCase());
 if(!typed)return alert('Enter a valid Trip ID.');
 if(matches.length!==1)return alert('Trip ID not found or not unique. Choose the exact Trip ID from the list.');
 const t=matches[0];
 // A payment may only link to a trip belonging to its own master party.
 if(!row.party_id||!t.party_id||String(row.party_id)!==String(t.party_id))return alert('Trip belongs to another Party, or Party matching is missing. No changes saved.');
 if(String(row.trip_id||'')===String(t.id))return;
 if(row.trip_id&&!confirm('This receipt is already linked to '+tripLabel(row.trip_id)+'. Change its Trip ID?'))return;
 state.busy=true;input.disabled=true;
 try{const {data,error}=await S.from('account_transactions').update({trip_id:t.id}).eq('id',row.id).eq('party_id',row.party_id).select('id,trip_id').single();if(error)throw error;if(!data||String(data.trip_id)!==String(t.id))throw Error('Trip link was not confirmed by Supabase');row.trip_id=t.id;renderGeneric();alert('Payment linked to Trip ID '+typed+'.');}
 catch(e){alert('Trip ID save failed: '+(e.message||e));input.disabled=false;}
 finally{state.busy=false}
}

 function editLedgerRow(id){
 ledgerEditId=String(id);renderGeneric();
 const el=document.getElementById('ledgerEditCategory');if(el)el.focus();
}
function cancelLedgerEdit(){ledgerEditId=null;renderGeneric()}
function editPartyLabel(p){return [p.party_code||p.code,p.name||p.party_name,p.city||p.location].filter(Boolean).join(' | ')+' ['+p.id+']';}
function editCategoryCode(){const el=$('ledgerEditCategory');if(el?.tagName==='SELECT')return el.value;const q=clean(el?.value).toLowerCase();return q==='billing party advance return'?'BILLING_RETURN_UI':q==='transporter advance return'?'TRANSPORTER_RETURN_UI':categories.find(([v,n])=>v.toLowerCase()===q||n.toLowerCase()===q)?.[0]||'';}
function editPartyList(c){return state.parties.filter(p=>partyKind(p)===(['BILLING_RECEIPT_UI','BILLING_RETURN_UI'].includes(c)?'BILLING':'TRANSPORTER'));}
function editFields(c,r){
 const field=(label,id,value,kind)=>`<label style="display:flex;flex-direction:column;gap:3px;font-size:10px">${label}<input id="ledgerEdit${id}" data-ekta-suggest="${kind}" autocomplete="off" class="border rounded p-2 text-xs" value="${esc(value||'')}"></label>`;
 let out='';
 if(c==='VENDOR_PAYMENT'){const v=state.vendors.find(x=>String(x.id)===String(r.vendor_id));return field('Vendor Code / Search','VendorCode',v?.vendor_code,'vendor')+`<label style="display:flex;flex-direction:column;gap:3px;font-size:10px">Vendor Name<input id="ledgerEditVendorName" readonly class="border rounded p-2 text-xs" style="min-width:200px;background:#f1f5f9" value="${esc(v?.name||'')}"></label>`+field('Truck (optional)','truck_id',state.trucks.find(t=>String(t.id)===String(r.truck_id))?.truck_number,'truck');}
 if(['BILLING_RETURN_UI','TRANSPORTER_RETURN_UI'].includes(c))return `<label style="display:flex;flex-direction:column;gap:3px;font-size:10px">Party Code<input id="ledgerEditReturnCode" data-ekta-suggest="returnCode" autocomplete="off" class="border rounded p-2 text-xs" style="width:125px"></label><label style="display:flex;flex-direction:column;gap:3px;font-size:10px">Party Name / Branch<select id="ledgerEditReturnParty" class="border rounded p-2 text-xs" style="max-width:340px;min-width:220px"><option value="">Enter party code first</option></select></label>`;
 if(c==='BANK_TRANSFER')return `<label>${num(r.credit)?'Transfer From Bank':'Transfer To Bank'}<select id="ledgerEditTransferBank" class="border rounded p-2 block">${transferOptions(bankKey(r),r.transfer_to_bank)}</select></label>`;
 if(personCategory(c))return field('Person name','Person',personName(r),'editPerson');
 if(['BILLING_RECEIPT_UI','PARTY_ADVANCE','PARTY_BALANCE'].includes(c))return field(c==='BILLING_RECEIPT_UI'?'Billing party / branch':'Transporter / branch','party_id',editPartyList(c).filter(p=>String(p.id)===String(r.party_id)).map(editPartyLabel)[0],'editParty');
 if(truckCats.has(c))out+=field('Truck','truck_id',(c==='UNLOADING'&&r.market_vehicle_id?marketLabel(marketById(r.market_vehicle_id)):state.trucks.find(t=>String(t.id)===String(r.truck_id))?.truck_number),c==='UNLOADING'?'editUnloadingTruck':'truck');
 if(driverCats.has(c))out+=field('Driver','driver_id',state.drivers.filter(d=>String(d.id)===String(r.driver_id)).map(d=>d.driver_name||d.name||d.full_name)[0],'driver');
 return out;
}
function changeEditCategory(){const r=state.accountTransactions.find(x=>String(x.id)===ledgerEditId);if(r&&$('ledgerEditFields'))$('ledgerEditFields').innerHTML=editFields(editCategoryCode(),r);}
function ledgerEditCategoryOptions(r,c){
 const returnAllowed=r.category==='SUSPENSE'&&r.posting_status==='SUSPENSE'&&num(r.debit)>0&&!num(r.credit);
 const options=categories.filter(([code])=>!['REVERSAL_REVIEW','PARTY_ADVANCE_RETURN'].includes(code)&&(!['BILLING_RETURN_UI','TRANSPORTER_RETURN_UI'].includes(code)||returnAllowed)&&allowedCustom(code,r));
 if(!options.some(([code])=>code===c))options.unshift([c,c+' (existing category)']);
 return options.map(([code,label])=>`<option value="${esc(code)}" ${code===c?'selected':''}>${esc(label)}</option>`).join('');
}
function ledgerEditForm(r){
 const c=r.category==='PARTY_BALANCE'&&receiptTypeForRow(r)==='BILLING'?'BILLING_RECEIPT_UI':r.category;
 return `<tr><td colspan="${state.tab==='driver'?8:loanTabs.has(state.tab)||state.tab==='transfer'?9:10}" style="background:#f8fafc;white-space:normal"><div style="display:flex;gap:9px;flex-wrap:wrap;align-items:end;padding:8px"><label style="font-size:10px">Ledger Category<select id="ledgerEditCategory" class="border rounded p-2 text-xs" style="display:block;min-width:220px;max-width:340px;background:white;color:#334155;cursor:pointer" onchange="EktaAccounts.changeEditCategory()">${ledgerEditCategoryOptions(r,c)}</select></label><div id="ledgerEditFields" style="display:flex;gap:9px;flex-wrap:wrap">${editFields(c,r)}</div><label style="font-size:10px">Remark<input id="ledgerEditRemark" class="border rounded p-2 text-xs" style="display:block;min-width:200px" value="${esc(clean(r.user_remark).replace(/^PERSON: [^;]+;\s*/i,''))}"></label><button type="button" class="btn primary" onclick="EktaAccounts.saveLedgerEdit('${esc(r.id)}')">Save Correction</button><button type="button" class="btn" onclick="EktaAccounts.cancelLedgerEdit()">Cancel</button></div><div style="font-size:10px;padding:8px">Bank amount, date and reference are locked. Select exact master record. Person payments must retain actual accounting details.</div></td></tr>`;
}
function refreshReturnParty(){
 const code=clean($('ledgerEditReturnCode')?.value), select=$('ledgerEditReturnParty');if(!select)return;
 const hits=code?editPartyList(editCategoryCode()).filter(p=>{const pc=clean(p.party_code||p.code);return pc.toLowerCase()===code.toLowerCase()||pc.toLowerCase().startsWith(code.toLowerCase()+'__unit__');}):[];
 select.innerHTML='<option value="">'+(hits.length?'Select party / branch':'No matching party')+'</option>'+hits.map(p=>`<option value="${esc(p.id)}">${esc([p.name||p.party_name,p.city||p.location,p.party_code||p.code].filter(Boolean).join(' | '))}</option>`).join('');if(hits.length===1)select.value=String(hits[0].id);
}
for(const event of ['input','change'])document.addEventListener(event,e=>{if(e.target.id==='ledgerEditReturnCode')refreshReturnParty();});
async function openPartyReturn(r,remark,type,partyId,onConfirmed){
 if(!['BILLING','TRANSPORTER'].includes(type))return;
 if(r.category!=='SUSPENSE'||r.posting_status!=='SUSPENSE'||num(r.debit)<=0||num(r.credit))return alert('Select a saved suspense bank debit.');
 const party=state.parties.find(p=>String(p.id)===String(partyId)&&partyKind(p)===type);if(!party)return alert('Select exact party / branch first.');
 const d=document.createElement('dialog');d.style.cssText='margin:auto;padding:20px;width:min(950px,95vw);max-height:85vh;overflow:auto;background:white;border:1px solid #aaa;border-radius:12px';
 d.innerHTML=`<h2>${type==='BILLING'?'Billing Party':'Transporter'} Advance Return · ${money(r.debit)}</h2> <p><b>${esc([party.party_code,party.name||party.party_name,party.city||party.location].filter(Boolean).join(' | '))}</b></p><input type="hidden" data-party value="${esc(party.id)}"><div data-list></div><p data-status></p><button class="btn primary" data-save disabled>Confirm Return</button> <button class="btn" data-close>Close</button>`;
 document.body.append(d);const el=k=>d.querySelector('[data-'+k+']');let rows=[],version=0,saving=false;
 const update=()=>{const total=[...d.querySelectorAll('[data-amount]')].reduce((a,x)=>a+Math.round(Number(x.value||0)*100),0);const valid=[...d.querySelectorAll('[data-amount]')].every(x=>x.checkValidity());el('status').textContent='Selected: '+money(total/100)+' / '+money(r.debit);el('save').disabled=saving||!valid||total!==Math.round(num(r.debit)*100);};
 async function load(){const v=++version;rows=[];el('save').disabled=true;el('list').textContent='Loading receipts…';if(!el('party').value){el('list').textContent='Select party';return;}const {data,error}=await S.rpc('ekta_party_return_receipts',{p_party_id:el('party').value,p_through:r.transaction_date});if(v!==version)return;if(error){el('list').textContent=error.message;return;}rows=data||[];el('list').innerHTML='<table style="width:100%"><thead><tr><th>Date</th><th>Bank / Ref</th><th>Received</th><th>Allocated</th><th>Returned</th><th>Available</th><th>Return amount</th></tr></thead><tbody>'+rows.map((x,i)=>`<tr><td>${esc(x.transaction_date)}</td><td>${esc(x.bank_label)} / ${esc(x.reference_number||'')}</td><td>${money(x.credit)}</td><td>${money(x.allocated)}</td><td>${money(x.returned)}</td><td>${money(x.available)}${Number(x.available)<=0?' · Review':''}</td><td><input data-amount="${i}" type="number" min="0" step="0.01" max="${Math.max(0,Number(x.available))}" style="width:100px" ${Number(x.available)<=0?'disabled':''}></td></tr>`).join('')+'</tbody></table>';update();}
 el('list').oninput=update;el('close').onclick=()=>{if(!saving)d.close();};d.oncancel=e=>{if(saving)e.preventDefault();};d.onclose=()=>d.remove();el('save').onclick=async()=>{if(saving||el('save').disabled)return;saving=true;state.busy=true;update();el('party').disabled=true;try{const links=[...d.querySelectorAll('[data-amount]')].filter(x=>Number(x.value)>0).map(x=>({receipt_id:rows[Number(x.dataset.amount)].receipt_id,amount:Number(x.value)}));const {error}=await S.rpc('ekta_confirm_party_return',{p_return_id:r.id,p_party_id:el('party').value,p_links:links,p_remark:remark});if(error)throw error;ledgerEditId=null;d.close();if(onConfirmed)onConfirmed();await loadMasters();renderGeneric();alert('Return confirmed.');}catch(e){alert(e.message||String(e));}finally{saving=false;state.busy=false;el('party').disabled=false;update();}};d.showModal();load();
}
async function saveLedgerEdit(id){
 if(state.busy||!S?.from)return;
 const r=state.accountTransactions.find(x=>String(x.id)===String(id));if(!r)return alert('Entry not found. Refresh.');
 const val=k=>clean(document.getElementById('ledgerEdit'+k)?.value);
 const chosenCategory=editCategoryCode(),category=chosenCategory==='BILLING_RECEIPT_UI'?'PARTY_BALANCE':chosenCategory;
 let remark=val('Remark');
 if(['BILLING_RETURN_UI','TRANSPORTER_RETURN_UI'].includes(category))return openPartyReturn(r,remark,category==='BILLING_RETURN_UI'?'BILLING':'TRANSPORTER',val('ReturnParty'));
 const transferBank=category==='BANK_TRANSFER'?val('TransferBank'):null;
 if(category==='BANK_TRANSFER'&&!transferValid(bankKey(r),transferBank))return alert('Select the other bank account.');
 const resolve=(arr,fn,v)=>{const hits=arr.filter(x=>fn(x)===v);return hits.length===1?String(hits[0].id):null;};
 const marketId=category==='UNLOADING'?resolve(state.marketVehicles,marketLabel,val('truck_id')):null;
 const truck_id=resolve(state.trucks,t=>clean(t.truck_number),val('truck_id')),driver_id=resolve(state.drivers,d=>clean(d.driver_name||d.name||d.full_name),val('driver_id')),party_id=resolve(editPartyList(chosenCategory),editPartyLabel,val('party_id'));
 if(personCategory(category)){const n=val('Person');if(!validPerson(n))return alert('Enter person name.');if(category==='EXTRA_FREIGHT_RETURN'&&!remark)return alert('Enter actual payment details for accounting.');remark=personRemark(n,remark);}
 if(!allowedCustom(category,r))return alert('Ledger transaction type mismatch.');
 if(category==='DRIVER_ADVANCE_REVERSAL'){
  if(r.posting_status!=='SUSPENSE'||r.category!=='SUSPENSE')return alert('Only saved suspense credits can be linked here.');
  const ref=searchOriginalPayment(r,r.bank_account_name);if(!ref)return;
  state.busy=true;try{const o=await verifyReversal(r,r.bank_account_name,ref);if(!confirm('Link '+money(r.credit)+' to '+ref+' / '+(state.drivers.find(d=>d.id===o.driver_id)?.name||o.driver_id)+'?'))return;
  const {data,error}=await S.from('account_transactions').update({category:'BANK_REVERSAL',posting_status:'CONFIRMED',truck_id:o.truck_id,driver_id:o.driver_id,party_id:null,trip_id:o.trip_id||null,user_remark:'ADVANCE_REVERSAL_OF:'+ref+'; '+remark,confirmed_at:new Date().toISOString()}).eq('id',r.id).eq('category','SUSPENSE').eq('posting_status','SUSPENSE').select('id').single();if(error||!data)throw error||Error('Update not verified');ledgerEditId=null;await loadMasters();renderGeneric();alert('Reversal saved.');}catch(e){alert('Reversal not saved: '+(e.message||e));}finally{state.busy=false;}return;
 }
 if(!categories.some(x=>x[0]===category)||['REVERSAL_REVIEW','DRIVER_ADVANCE_REVERSAL'].includes(category))return alert('Choose a valid ledger.');
 if(personCategory(category)&&!personName({user_remark:remark}))return alert('Use PERSON: NAME; followed by actual payment details in Remark.');
 if(category==='EXTRA_FREIGHT_RETURN'&&(!r.debit||r.credit))return alert('Extra Freight Return requires debit.');
 if(category==='EMI_LOAN')return alert('Choose a specific loan category, not unclassified EMI.');
 if(driverCats.has(category)&&category!=='DIESEL'&&(!truck_id||!driver_id))return alert('Select both truck and driver.');
 if(category==='UNLOADING'&&(!num(r.debit)||num(r.credit)))return alert('Unloading requires a bank debit.');
 if(truckCats.has(category)&&category!=="VEHICLE_LOAN_EMI"&&!truck_id&&!marketId)return alert('Select truck for this category.');
 if(['PARTY_BALANCE','PARTY_ADVANCE'].includes(category)){
  if(!party_id||!num(r.credit)||num(r.debit))return alert('Party receipts require a selected Party and a bank credit.');
  const party=state.parties.find(x=>String(x.id)===party_id);if(!partyKind(party))return alert('Party Master type missing.');if(chosenCategory==='BILLING_RECEIPT_UI'&&partyKind(party)!=='BILLING')return alert('Select a Billing Party.');if(['PARTY_ADVANCE','PARTY_BALANCE'].includes(chosenCategory)&&partyKind(party)!=='TRANSPORTER')return alert('Select a Transporter.');
 }
 if(['VEHICLE_LOAN_EMI','CHASSIS_LOAN_EMI','BODY_LOAN_EMI','EMI_BOUNCE_CHARGE','HOME_LOAN_EMI'].includes(category)&&(!num(r.debit)||num(r.credit))&&!(category===r.category&&category!=='EMI_BOUNCE_CHARGE'&&num(r.credit)>0&&!num(r.debit)))return alert('New EMI must be a debit; existing loan credits may be corrected.');
 if(category==='DIESEL'&&(!truck_id||!num(r.quantity_litres)))return alert('Diesel entry needs a truck and saved litres.');
 const vendor=category==='VENDOR_PAYMENT'?resolveVendor(val('VendorCode')):null;
 if(category==='VENDOR_PAYMENT'&&(!vendor||num(r.debit)<=0||num(r.credit)))return alert('Vendor payment requires a bank debit and an exact Vendor Code / Name.');
 if(category==='VENDOR_PAYMENT'&&val('truck_id')&&!truck_id)return alert('Select an exact truck number or leave it blank.');
 if(clean(r.user_remark).startsWith('ADVANCE_REVERSAL_OF:')||category==='DRIVER_ADVANCE'&&num(r.credit))return alert('Advance reversal entries need a separate verified correction; not changed.');
 const changed=(vendor?.id||null)!==(r.vendor_id||null)||marketId!==(r.market_vehicle_id||null)||transferBank!==(r.transfer_to_bank||null)||category!==r.category||remark!==clean(r.user_remark)||truck_id!== (r.truck_id||null)||driver_id!==(r.driver_id||null)||party_id!==(r.party_id||null);
 if(!changed&&r.posting_status!=='SUSPENSE')return cancelLedgerEdit();
 if(!confirm('Correct this saved ledger entry? The original bank amount/date/reference will remain unchanged.'))return;
 state.busy=true;
 try{
  const payload={category,vendor_id:vendor?.id||null,transfer_to_bank:transferBank,posting_status:category==='SUSPENSE'?'SUSPENSE':'CONFIRMED',user_remark:remark||null,truck_id:(truckCats.has(category)||category==='VENDOR_PAYMENT')?truck_id:(category===r.category&&customLedgers.some(x=>x.code===category)?r.truck_id:null),driver_id:driverCats.has(category)?driver_id:null,party_id:['PARTY_BALANCE','PARTY_ADVANCE'].includes(category)?party_id:null,trip_id:['PARTY_BALANCE','PARTY_ADVANCE'].includes(category)&&r.party_id===party_id?r.trip_id:null};
  if(['PARTY_BALANCE','PARTY_ADVANCE'].includes(category)){const p=state.parties.find(x=>String(x.id)===party_id);payload.party_group_code=clean(p?.party_code||p?.code).split(/__UNIT__|_UNIT_/)[0]||null;}else if(r.party_group_code)payload.party_group_code=null;
  if(category==='VENDOR_PAYMENT')payload.confirmed_at=new Date().toISOString();
  payload.market_vehicle_id=marketId;payload.market_trip_id=marketId&&marketId===r.market_vehicle_id?r.market_trip_id:null;
  if(category==='UNLOADING'&&!marketId){const t=r.category==='UNLOADING'&&r.truck_id===truck_id&&r.trip_id?{id:r.trip_id,party_id:r.party_id}:await unloadingTrip(truck_id,r.transaction_date);payload.trip_id=t?.id||null;payload.party_id=t?.party_id||null;}
  const {data,error}=await S.from('account_transactions').update(payload).eq('id',r.id).eq('category',r.category).eq('posting_status',r.posting_status).select('id,category,posting_status,vendor_id,market_vehicle_id,market_trip_id').single();
  if(error)throw error;if(!data)throw Error('Update not verified');
  if(vendor&&(String(data.vendor_id)!==String(vendor.id)||data.category!=='VENDOR_PAYMENT'||data.posting_status!=='CONFIRMED'))throw Error('Vendor correction not verified; refresh before retrying.');
  if(marketId&&(String(data.market_vehicle_id)!==marketId||data.category!=='UNLOADING'||data.posting_status!=='CONFIRMED'))throw Error('Market unloading correction not verified; refresh before retrying.');
  ledgerEditId=null;await loadMasters();renderGeneric();alert(vendor?'Vendor payment confirmed. Removed from Suspense.':marketId&&!data.market_trip_id?'Market unloading saved. No unique reporting trip linked; verify trip before POD billing.':'Ledger correction saved.');
 }catch(e){alert('Correction not saved: '+(e.message||e))}finally{state.busy=false}
}
const bankHistory={bank:"",mode:"transaction",from:"",to:"",group:"",page:0};
function savedDay(r){if(!r.confirmed_at)return "";const d=new Date(r.confirmed_at);if(Number.isNaN(+d))return "";const p=Object.fromEntries(new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(d).map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`;}
function transferBanks(){return Array.from($('acBankAccount')?.options||[]).filter(o=>o.value).map(o=>[o.value,o.textContent]);}
function transferOptions(current,value){return '<option value="">Select bank</option>'+transferBanks().filter(([k])=>k!==current).map(([k,l])=>`<option value="${esc(k)}" ${k===value?'selected':''}>${esc(l)}</option>`).join('');}
function transferValid(current,value){return !!value&&value!==current&&transferBanks().some(([k])=>k===value);}
function transferLabel(r){return r.category==='BANK_TRANSFER'?(r.transfer_to_bank||'Not mapped'):'';}
function bankKey(r){return r.bank_account_name||r.bank_name||"Unknown bank";}
function historyDay(r){return bankHistory.mode==="saved"?savedDay(r):r.transaction_date||"";}
function historyRows(){const q=clean($("genericSearch")?.value).toLowerCase();return state.accountTransactions.filter(r=>{const d=historyDay(r);return (!bankHistory.bank||bankKey(r)===bankHistory.bank)&&(!bankHistory.from||(d&&d>=bankHistory.from))&&(!bankHistory.to||(d&&d<=bankHistory.to))&&(!q||[r.bank_narration,displayRemark(r),r.reference_number,r.category,bankKey(r)].some(v=>clean(v).toLowerCase().includes(q)));});}
function historyChange(k,v){bankHistory[k]=v;bankHistory.group="";bankHistory.page=0;renderGeneric();}
function historyPreset(n){const d=new Date(Date.now()-n*86400000);const day=savedDay({confirmed_at:d.toISOString()});bankHistory.from=bankHistory.to=day;bankHistory.group="";bankHistory.page=0;renderGeneric();}
function historyGroup(i){bankHistory.group=String(i);bankHistory.page=0;renderGeneric();}
function historyPage(n){bankHistory.page=Math.max(0,bankHistory.page+n);renderGeneric();}
function hasBalance(r){return r.closing_balance!==null&&r.closing_balance!==undefined&&r.closing_balance!==''&&Number.isFinite(Number(r.closing_balance));}
function balanceRange(rows){
 if(!rows.length||rows.some(r=>!hasBalance(r)||!r.transaction_date))return null;
 const cents=v=>Math.round(Number(v)*100), days=new Map();
 for(const r of rows){const d=r.transaction_date;if(!days.has(d))days.set(d,[]);days.get(d).push(r);}
 let opening=null,closing=null;
 for(const d of [...days.keys()].sort()){
  const edges=days.get(d).map(r=>{const end=cents(r.closing_balance);return [end+cents(r.debit)-cents(r.credit),end];});
  const degree=new Map(),adj=new Map();for(const [a,b] of edges){degree.set(a,(degree.get(a)||0)+1);degree.set(b,(degree.get(b)||0)-1);if(!adj.has(a))adj.set(a,[]);adj.get(a).push(b);}
  const starts=[...degree].filter(x=>x[1]===1),ends=[...degree].filter(x=>x[1]===-1);
  if(starts.length!==1||ends.length!==1||[...degree.values()].some(v=>Math.abs(v)>1))return null;
  const a=starts[0][0],b=ends[0][0];if(closing!==null&&closing!==a)return null;
  const stack=[a],path=[];while(stack.length){const v=stack[stack.length-1],next=adj.get(v);if(next?.length)stack.push(next.pop());else path.push(stack.pop());}
  if(path.length!==edges.length+1||path[0]!==b)return null;
  if(opening===null)opening=a;closing=b;
 }
 return {opening:opening/100,closing:closing/100};
}
function historyBalances(rows){if(bankHistory.mode!=='transaction'||clean($("genericSearch")?.value)||!rows.length)return null;const groups=new Map();for(const r of rows){const k=bankKey(r);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}let opening=0,closing=0;for(const rs of groups.values()){const b=balanceRange(rs);if(!b)return null;opening+=b.opening;closing+=b.closing;}return {opening,closing};}
const balanceText=v=>v==null?'Pending / unverified':money(v);
function renderBankHistory(){
 const h=bankHistory, host=$("bankHistoryControls"), rows=historyRows(), banks=[...new Set(state.accountTransactions.map(bankKey))].sort();
 $("genericTitle").textContent="All Bank Entries — History";$("genericSub").textContent="Saved transactions grouped by bank and date (IST).";
 host.innerHTML=`<div class="flex flex-wrap items-end gap-3"><label>Bank Account<select class="border rounded p-2 block" onchange="EktaAccounts.historyChange('bank',this.value)"><option value="">All Banks</option>${banks.map(b=>`<option ${b===h.bank?'selected':''} value="${esc(b)}">${esc(b)}</option>`).join('')}</select></label><label>Date Type<select class="border rounded p-2 block" onchange="EktaAccounts.historyChange('mode',this.value)"><option value="saved" ${h.mode==='saved'?'selected':''}>Entry Save Date</option><option value="transaction" ${h.mode==='transaction'?'selected':''}>Transaction Date</option></select></label>${['from','to'].map(k=>`<label>${k==='from'?'From Date':'To Date'}<input class="border rounded p-2 block" type="date" value="${esc(h[k])}" onchange="EktaAccounts.historyChange('${k}',this.value)"></label>`).join('')}<button class="btn" onclick="EktaAccounts.historyPreset(0)">Today</button><button class="btn" onclick="EktaAccounts.historyPreset(1)">Yesterday</button><button class="btn" onclick="EktaAccounts.historyClear()">All History</button><button class="btn green" onclick="EktaAccounts.exportHistory()">Export Excel (CSV)</button></div>`;
 const debit=rows.reduce((s,r)=>s+Math.round(num(r.debit)*100),0)/100,credit=rows.reduce((s,r)=>s+Math.round(num(r.credit)*100),0)/100,net=Math.round((credit-debit)*100)/100;
 const balances=historyBalances(rows);
 const cards=[['Opening Balance',balanceText(balances?.opening),'#334155'],['Closing Balance',balanceText(balances?.closing),'#334155'],['Total Credit',money(credit),'#15803d'],['Total Debit',money(debit),'#b91c1c'],['Net Cash Flow',money(net),net<0?'#b91c1c':'#15803d'],['Total Entries',rows.length.toLocaleString('en-IN'),'#1e3a5f']];
 host.insertAdjacentHTML('afterbegin',`<div style="margin-bottom:12px"><div style="font-weight:700;color:#334155;margin-bottom:6px">${state.accountLoadError?'Bank history unavailable':h.from||h.to||h.bank||clean($("genericSearch")?.value)?'Filtered bank transaction summary':'All saved bank transactions — since first entry'}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:10px">${cards.map(([label,value,color])=>`<div style="border:1px solid #e2e8f0;border-radius:10px;padding:10px 14px;background:#fff;min-width:0"><div style="color:#64748b;font-size:11px;font-weight:600">${label}</div><div style="font-size:clamp(15px,1.4vw,21px);font-weight:800;color:${color};font-variant-numeric:tabular-nums;overflow-wrap:anywhere;margin-top:4px">${state.accountLoadError?'Unavailable':esc(value)}</div></div>`).join('')}</div><div style="color:#64748b;margin-top:6px;font-size:11px">Bank movements include internal transfers. Net cash flow is not bank closing balance or profit. Balances require complete reconciled transaction-date rows; combined balances cover included accounts only.</div></div>`);
 const groups=new Map();for(const r of rows){const k=JSON.stringify([historyDay(r),bankKey(r)]);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
 const list=[...groups.entries()].sort((a,b)=>b[0].localeCompare(a[0]));
 const selected=h.group!==""?list[Number(h.group)]:null;const visible=selected?selected[1]:rows;
 $("acLedgerSummary").textContent=state.accountLoadError?state.accountLoadError:`${visible.length} entries • Debit ${money(visible.reduce((s,r)=>s+num(r.debit),0))} • Credit ${money(visible.reduce((s,r)=>s+num(r.credit),0))}`;
 if(!selected){$("genericHead").innerHTML='<tr><th>Date</th><th>Bank Account</th><th>Entries</th><th>Opening</th><th>Debit</th><th>Credit</th><th>Closing</th><th>Action</th></tr>';$("genericBody").innerHTML=list.map(([k,rs],i)=>{const [d,b]=JSON.parse(k);const bal=historyBalances(rs);return `<tr><td>${esc(d||'Unknown date')}</td><td>${esc(b)}</td><td>${rs.length}</td><td>${balanceText(bal?.opening)}</td><td>${money(rs.reduce((s,r)=>s+num(r.debit),0))}</td><td>${money(rs.reduce((s,r)=>s+num(r.credit),0))}</td><td>${balanceText(bal?.closing)}</td><td><button class="btn primary" onclick="EktaAccounts.historyGroup(${i})">View Entries</button></td></tr>`}).join('')||'<tr><td colspan="8">No matching saved entries.</td></tr>';return;}
 host.insertAdjacentHTML('beforeend',`<div class="mt-3 flex gap-2 items-center"><button class="btn" onclick="EktaAccounts.historyGroup('')">← History</button><button class="btn" onclick="EktaAccounts.historyPage(-1)" ${h.page===0?'disabled':''}>Previous</button><span>Page ${h.page+1}</span><button class="btn" onclick="EktaAccounts.historyPage(1)" ${(h.page+1)*100>=visible.length?'disabled':''}>Next</button></div>`);
 $("genericHead").innerHTML='<tr><th>Transaction Date</th><th>Saved Date</th><th>Bank</th><th>Narration / Remark</th><th>Reference</th><th>Debit</th><th>Credit</th><th>Running Balance</th><th>Category</th><th>Status</th></tr>';
 $("genericBody").innerHTML=visible.slice(h.page*100,(h.page+1)*100).map(r=>`<tr><td>${esc(r.transaction_date)}</td><td>${esc(savedDay(r)||'Unknown')}</td><td>${esc(bankKey(r))}</td><td style="white-space:normal">${esc(r.bank_narration)}<div>${esc(displayRemark(r))}</div></td><td>${esc(r.reference_number)}</td><td>${money(r.debit)}</td><td>${money(r.credit)}</td><td>${balanceText(hasBalance(r)?Number(r.closing_balance):null)}</td><td>${esc(r.category)}${r.category==='BANK_TRANSFER'?`<div>${num(r.credit)?'From':'To'}: ${esc(transferLabel(r))}</div>`:''}</td><td>${esc(r.posting_status)}</td></tr>`).join('');
}
function historyClear(){Object.assign(bankHistory,{from:"",to:"",group:"",page:0});renderGeneric();}
function exportHistory(){const rows=historyRows();if(!rows.length)return alert('No matching entries');const cell=v=>'"'+String(v??'').replace(/^[\s]*[=+@-]/,"'$&").replace(/"/g,'""')+'"';const records=[['Transaction Date','Saved Date','Bank Account','Narration','Remark','Reference','Debit','Credit','Running Balance','Category','Status'],...rows.map(r=>[r.transaction_date,savedDay(r),bankKey(r),r.bank_narration,displayRemark(r),r.reference_number,num(r.debit),num(r.credit),r.closing_balance??'',r.category,r.posting_status])];const url=URL.createObjectURL(new Blob(['\uFEFF'+records.map(r=>r.map(cell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='Bank_History.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
const emiFilters={bank:"",finance:"",from:"",to:"",mapping:""};
function emiFilter(k,v){if(k==='all'){if($('genericSearch'))$('genericSearch').value='';Object.assign(emiFilters,{bank:'',finance:'',from:'',to:'',mapping:''});}else if(k==='bank'||k==='finance'||k==='mapping'){emiFilters[k]=v;}ledgerEditId=null;renderGeneric();}
function emiGroups(rows,key){const groups=new Map();for(const r of rows){const k=key(r);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}return [...groups].sort((a,b)=>a[0].localeCompare(b[0]));}
function emiGroupTable(label,k,groups){
 const all=groups.flatMap(x=>x[1]);
 const options=[['',all],...groups];
 return `<section class="emi-section"><div class="emi-label">${label}</div><div class="${k==='bank'?'emi-banks':'emi-companies'}">${options.map(([name,rs])=>{const t=loanTotals(rs),active=emiFilters[k]===name;return `<button type="button" class="emi-choice ${active?'selected':''}" aria-pressed="${active}" data-filter="${esc(name)}" onclick="EktaAccounts.emiFilter('${k}',this.dataset.filter)"><span>${esc(name|| (k==='bank'?'All banks':'All finance'))}</span>${k==='bank'?`<strong>${money(t.net)}</strong><small>${rs.length} entries · Credit ${money(t.credit)}</small>`:`<small>${rs.length} · ${money(t.net)}</small>`}</button>`}).join('')}</div></section>`;
}
function emiDate(k,v){if(k==='from'||k==='to'){emiFilters[k]=v;ledgerEditId=null;renderGeneric();}}
let emiExportRows=[];
function emiRecords(){return [['Date','Bank','Finance company','Loan reference','Vehicle','Mapping','Narration','Bank reference','Debit','Credit','Net','Status'],...emiExportRows.map(r=>[r.transaction_date,bankKey(r),emiFinance(r),emiLoanRef(r),emiTruck(r),r.truck_id?'Mapped':'Pending',r.bank_narration,r.reference_number,num(r.debit),num(r.credit),loanTotals([r]).net,r.posting_status])];}
function exportEmi(){if(!emiExportRows.length)return alert('No matching entries');const cell=v=>'"'+String(v??'').replace(/^[\s]*[=+@-]/,"'$&").replace(/"/g,'""')+'"';const url=URL.createObjectURL(new Blob(['\uFEFF'+emiRecords().map(r=>r.map(cell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='EMI.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
async function exportEmiExcel(){if(!emiExportRows.length)return alert('No matching entries');const records=emiRecords();try{if(!window.XLSX)await new Promise((ok,no)=>{const s=document.createElement('script');s.src='xlsx.full.min.js';s.onload=ok;s.onerror=no;document.head.appendChild(s)});const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(records),'EMI');XLSX.writeFile(wb,'EMI.xlsx');}catch(e){alert('Excel library unavailable. Use Export CSV.');}}
let driverView='hissab', driverFrom='', driverTo='', driverExportRows=[];
function driverVehicle(r){return emiTruck(r)||clean(r.user_remark).match(/(?:^|\s)HISS?AAB?\s*VEHICLE\s*[:=]\s*(\d{4})(?!\d)/i)?.[1]||clean(r.user_remark).match(/(?:^|\D)(\d{4})\s*H[IS]+A+B/i)?.[1]||'Vehicle pending';}
function driverFilter(k,v){if(k==='tab')driverView=v;else if(k==='from')driverFrom=v;else if(k==='to')driverTo=v;renderGeneric();}
async function exportDriverExcel(){if(!driverExportRows.length)return alert('No matching entries');try{if(!window.XLSX)await new Promise((ok,no)=>{const s=document.createElement('script');s.src='xlsx.full.min.js';s.onload=ok;s.onerror=no;document.head.appendChild(s)});const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Date','Vehicle','Debit','Credit','Bank','Reference','Status'],...driverExportRows.map(r=>[r.transaction_date,driverVehicle(r),num(r.debit),num(r.credit),bankKey(r),r.reference_number,r.category==='DRIVER_SETTLEMENT_UNALLOCATED'?'Unallocated':r.posting_status])]),'Driver Payments');XLSX.writeFile(wb,'Driver_'+driverView+'.xlsx');}catch(e){alert('Excel library unavailable');}}
function renderDriverLedger(){
 const host=$('bankHistoryControls');host.classList.remove('hidden');
 const all=ledgerRows('driver'),q=clean($('genericSearch')?.value).toLowerCase();
 const rows=all.filter(r=>(driverView==='advance'?['DRIVER_ADVANCE','DRIVER_ADVANCE_RETURN'].includes(r.category):!['DRIVER_ADVANCE','DRIVER_ADVANCE_RETURN'].includes(r.category))&&(!driverFrom||r.transaction_date>=driverFrom)&&(!driverTo||r.transaction_date<=driverTo)&&(!q||[driverVehicle(r),r.user_remark,r.bank_narration,r.reference_number].some(v=>clean(v).toLowerCase().includes(q))));
 driverExportRows=rows;const totals=loanTotals(rows);
 $('genericTitle').textContent='Driver Advance / Hissab';$('genericSub').textContent='Accounts payment records · Unallocated Hissab is not posted to Driver Khata';
 host.innerHTML=`<div class="flex flex-wrap gap-2 items-end mb-3">${[['advance','Driver Advance'],['hissab','Driver Hissab']].map(([v,l])=>`<button class="btn ${driverView===v?'primary':''}" onclick="EktaAccounts.driverFilter('tab','${v}')">${l}</button>`).join('')}<label>From <input type="date" value="${esc(driverFrom)}" onchange="EktaAccounts.driverFilter('from',this.value)"></label><label>To <input type="date" value="${esc(driverTo)}" onchange="EktaAccounts.driverFilter('to',this.value)"></label><button class="btn" onclick="EktaAccounts.exportDriverExcel()">Excel</button></div><div class="ac-workspace-metrics">${[['Entries',rows.length],['Paid',money(totals.debit)],['Received',money(totals.credit)],['Net',money(totals.net)]].map(([k,v])=>`<div class="ac-workspace-metric"><span>${k}</span><strong>${v}</strong></div>`).join('')}</div>`;
 $('acLedgerSummary').textContent=state.accountLoadError?'Ledger unavailable':`${rows.length} entries · ${rows.filter(r=>r.category==='DRIVER_SETTLEMENT_UNALLOCATED').length} unallocated`;
 $('genericHead').innerHTML='<tr><th>Date</th><th>Vehicle No.</th><th>Bank / Reference</th><th>Remark</th><th class="money">Debit</th><th class="money">Credit</th><th>Status</th><th>Action</th></tr>';
 $('genericBody').innerHTML=rows.map(r=>`<tr><td>${esc(r.transaction_date)}</td><td><b>${esc(driverVehicle(r))}</b></td><td>${esc(bankKey(r))}<div>${esc(r.reference_number)}</div></td><td>${esc(r.user_remark)}</td><td class="money">${money(r.debit)}</td><td class="money">${money(r.credit)}</td><td>${r.category==='DRIVER_SETTLEMENT_UNALLOCATED'?'Unallocated':esc(r.posting_status)}</td><td>${r.category==='DRIVER_SETTLEMENT_UNALLOCATED'?'—':`<button class="btn" onclick="EktaAccounts.editLedgerRow('${esc(r.id)}')">Edit</button>`}</td></tr>${r.category!=='DRIVER_SETTLEMENT_UNALLOCATED'&&ledgerEditId===String(r.id)?ledgerEditForm(r):''}`).join('')||'<tr><td colspan="8">No matching entries</td></tr>';
}
let generalFilters={from:'',to:'',bank:''},generalExportRows=[];
function generalFilter(k,v){if(k==='reset')generalFilters={from:'',to:'',bank:''};else generalFilters[k]=v;renderGeneric();}
async function exportGeneral(){if(!generalExportRows.length)return alert('No matching entries');try{if(!window.XLSX)await new Promise((ok,no)=>{const s=document.createElement('script');s.src='xlsx.full.min.js';s.onload=ok;s.onerror=no;document.head.appendChild(s)});const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Date','Bank',...(state.tab==='transfer'?['Transfer To / From Bank']:[]),'Narration','Remark','Reference','Company code','Debit','Credit','Status'],...generalExportRows.map(r=>[r.transaction_date,bankKey(r),...(state.tab==='transfer'?[ (num(r.credit)?'From: ':'To: ')+transferLabel(r)]:[]),r.bank_narration,displayRemark(r),r.reference_number,r.party_group_code||'',num(r.debit),num(r.credit),r.posting_status])]),'Ledger');XLSX.writeFile(wb,state.tab+'.xlsx');}catch(e){alert('Excel library unavailable');}}
function renderGeneric(){
 if(state.tab==='driver')return renderDriverLedger();
  $("bankHistoryControls")?.classList.toggle("hidden",state.tab!=="bankhistory"&&!loanTabs.has(state.tab));
  if(state.tab==="bankhistory")return renderBankHistory();
  let [title,sub]=meta[state.tab]||[ledgerDefinitions.find(x=>x[0]===state.tab)?.[1]||"Accounts","Saved accounting transactions"];
  $("genericTitle").textContent=title;if(customLedgers.some(x=>x.code===state.tab)){const b=document.createElement("button");b.type="button";b.className="btn";b.style.marginLeft="12px";b.textContent="Vehicle Setting: "+(truckCats.has(state.tab)?"Required":"Not required");b.onclick=editLedgerVehicleRequirement;$("genericTitle").appendChild(b);}$("genericSub").textContent=setupPending.has(state.tab)?"Setup pending · Existing classified records only; no new posting or balance calculation enabled.":sub;
  $("genericHead").innerHTML="<tr><th>Date</th><th>Particulars / Remark</th><th>Bank</th><th>Reference</th><th>Trip ID</th><th>Truck / Driver / Party</th><th class='money'>Debit</th><th class='money'>Credit</th><th>Status</th><th>Action</th></tr>";
  const q=clean($("genericSearch")?.value).toLowerCase();
  const trucks=new Map(state.trucks.map(x=>[String(x.id),x.truck_number]));
  const drivers=new Map(state.drivers.map(x=>[String(x.id),x.driver_name||x.name||x.full_name]));
  const parties=new Map(state.parties.map(x=>[String(x.id),x.name||x.party_name]));
  const all=ledgerRows(state.tab);
  let searched=all.filter(r=>(!personFilter||personName(r)===personFilter)).filter(r=>!q||[r.transaction_date,r.bank_narration,displayRemark(r),r.reference_number,r.party_group_code,emiFinance(r),emiLoanRef(r),bankKey(r),(marketLabel(marketById(r.market_vehicle_id))||trucks.get(String(r.truck_id))),drivers.get(String(r.driver_id)),parties.get(String(r.party_id)),tripLabel(r.trip_id)].some(v=>clean(v).toLowerCase().includes(q)));
  const isLoan=loanTabs.has(state.tab);
  if(!isLoan){searched=searched.filter(r=>(state.tab!=='transfer'||!generalFilters.transferBank||transferLabel(r)===generalFilters.transferBank)&&(!generalFilters.from||r.transaction_date>=generalFilters.from)&&(!generalFilters.to||r.transaction_date<=generalFilters.to)&&(!generalFilters.bank||bankKey(r)===generalFilters.bank));generalExportRows=searched;const host=$("bankHistoryControls");host.classList.remove('hidden');const t=loanTotals(searched);host.innerHTML=`<div class="ac-dir-summary">${[['Debit',money(t.debit)],['Credit',money(t.credit)],['Net debit − credit',money(t.net)],['Entries',searched.length]].map(([k,v])=>`<div><span>${k}</span><strong>${state.accountLoadError?'Unavailable':v}</strong></div>`).join('')}</div><div class="ac-dir-filters">${['from','to'].map(k=>`<label>${k==='from'?'From date':'To date'}<input type="date" value="${esc(generalFilters[k])}" onchange="EktaAccounts.generalFilter('${k}',this.value)"></label>`).join('')}<label>Bank<select onchange="EktaAccounts.generalFilter('bank',this.value)"><option value="">All banks</option>${[...new Set(all.map(bankKey))].map(k=>`<option value="${esc(k)}" ${k===generalFilters.bank?'selected':''}>${esc(k)}</option>`).join('')}</select></label>${state.tab==='transfer'?`<label>Other Bank (To / From)<select onchange="EktaAccounts.generalFilter('transferBank',this.value)"><option value="">All banks</option>${[...transferBanks().map(x=>x[0]),'Not mapped'].map(k=>`<option value="${esc(k)}" ${k===generalFilters.transferBank?'selected':''}>${esc(k)}</option>`).join('')}</select></label>`:''}<button class="btn" onclick="EktaAccounts.generalFilter('reset','')">Reset</button><button class="btn primary" onclick="EktaAccounts.exportGeneral()">Excel</button><button class="btn" onclick="EktaAccounts.printGeneral()">Print</button><button class="btn" onclick="EktaAccounts.printGeneral()">PDF (Save as PDF)</button></div>`;}

  if(['dasti','extraFreight'].includes(state.tab)){const host=$('bankHistoryControls');const groups=new Map();for(const r of all){const name=personName(r)||'Unassigned — review';if(!groups.has(name))groups.set(name,[]);groups.get(name).push(r);}const names=[...groups.keys()].sort();host.insertAdjacentHTML('afterbegin',`<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px"><button class="btn" onclick="EktaAccounts.selectPerson(-1)">All people</button>${names.map((n,i)=>{const t=loanTotals(groups.get(n));return `<button class="btn" style="text-align:left;min-width:145px;${personFilter===n?'border:2px solid #1769aa':''}" onclick="EktaAccounts.selectPerson(${i})"><b>${esc(n)}</b><br>Paid ${money(t.debit)} · Return ${money(t.credit)}<br>${state.tab==='dasti'?'Outstanding':'Net paid'} ${money(t.net)}</button>`}).join('')}</div>`);personNames=names;}
  if(isLoan)searched=searched.filter(r=>(!emiFilters.mapping||(emiFilters.mapping==='pending'?!r.truck_id:!!r.truck_id))&&(!emiFilters.from||r.transaction_date>=emiFilters.from)&&(!emiFilters.to||r.transaction_date<=emiFilters.to));
  const rows=isLoan?searched.filter(r=>(!emiFilters.bank||bankKey(r)===emiFilters.bank)&&(!emiFilters.finance||emiFinance(r)===emiFilters.finance)):searched;
  const {debit:deb,credit:cred,net}=loanTotals(rows);
  if(loanTabs.has(state.tab)){
    const host=$("bankHistoryControls");
    $("genericHead").innerHTML="<tr><th>Date</th><th>Finance company / Bank</th><th>Loan / Bank reference</th><th>Vehicle</th><th>Narration / Remark</th><th class='money'>Debit</th><th class='money'>Credit</th><th class='money'>Net</th><th>Action</th></tr>";
    const metrics=[["EMI Debit",money(deb)],["Reversal / Credit",money(cred)],["Net EMI Paid",money(net)],["Transactions",rows.length]];
    const banks=emiGroups(searched.filter(r=>!emiFilters.finance||emiFinance(r)===emiFilters.finance),bankKey);
    const companies=emiGroups(searched.filter(r=>!emiFilters.bank||bankKey(r)===emiFilters.bank),emiFinance);
    emiExportRows=rows;
    host.innerHTML=state.accountLoadError?'Ledger unavailable':`<style>
    #bankHistoryControls .emi-panel{font-family:Inter,Segoe UI,Arial,sans-serif;color:#24364b;font-size:12px}
    .emi-metrics,.emi-banks{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:8px}
    .emi-metric,.emi-choice{background:#fff;border:1px solid #dce4ed;border-radius:8px;padding:9px 12px;text-align:left;min-width:0}
    .emi-metric span,.emi-label{font-size:10px;font-weight:700;color:#64748b;letter-spacing:.04em;text-transform:uppercase}
    .emi-metric strong{display:block;font-size:19px;margin-top:4px;font-variant-numeric:tabular-nums;color:#203d5d}
    .emi-section{margin-top:10px}.emi-label{margin-bottom:5px}
    .emi-choice{cursor:pointer;color:#334155;font:inherit}.emi-choice span{display:block;font-weight:600}.emi-choice strong{display:block;font-size:15px;margin-top:3px}.emi-choice small{display:block;color:#64748b;font-size:10px;margin-top:3px}
    .emi-choice.selected{background:#edf4fc;border-color:#4877a6;box-shadow:inset 0 0 0 1px #4877a6}.emi-choice:hover{border-color:#4877a6}
    .emi-companies{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:6px}.emi-companies .emi-choice{padding:5px 9px}.emi-companies .emi-choice small{margin-top:1px}
    .emi-toolbar{display:flex;align-items:end;gap:8px;flex-wrap:wrap;margin-top:10px;padding-top:8px;border-top:1px solid #e2e8f0}.emi-toolbar label{font-size:10px;color:#64748b}.emi-toolbar input{display:block;border:1px solid #dce4ed;border-radius:6px;padding:5px 8px;color:#24364b;background:#fff;font-size:12px}
    </style><div class="emi-panel"><div class="emi-metrics">${metrics.map(([k,v],i)=>`<div class="emi-metric"><span>${esc(k)}</span><strong style="${i===2?'color:#17684e':''}">${esc(v)}</strong></div>`).join('')}</div>${emiGroupTable('Bank account','bank',banks)}${emiGroupTable('Finance company','finance',companies)}<div class="emi-toolbar">${['from','to'].map(k=>`<label>${k==='from'?'From date':'To date'}<input type="date" value="${esc(emiFilters[k])}" onchange="EktaAccounts.emiDate('${k}',this.value)"></label>`).join('')}<button class="btn" onclick="EktaAccounts.emiFilter('all','')">Reset filters</button><button class="btn primary" onclick="EktaAccounts.exportEmi()">Export CSV</button><button class="btn primary" onclick="EktaAccounts.exportEmiExcel()">Excel</button><label>Vehicle mapping<select style="display:block;border:1px solid #dce4ed;padding:5px;border-radius:6px" onchange="EktaAccounts.emiFilter('mapping',this.value)">${[['','All vehicles'],['pending','Pending mapping'],['mapped','Mapped']].map(([v,l])=>`<option value="${v}" ${emiFilters.mapping===v?'selected':''}>${l}</option>`).join('')}</select></label><span style="margin-left:auto;color:#64748b;font-size:10px">Net = debit − credit · Credits not independently reconciled</span></div></div>`;

  }
  if($("acLedgerSummary"))$("acLedgerSummary").textContent=state.accountLoadError?`Unable to load saved ledger: ${state.accountLoadError}`:`${rows.length} saved entries • Debit ${money(deb)} • Credit ${money(cred)}${loanTabs.has(state.tab)?` • Net paid ${money(net)}`:' • Transaction totals, not ledger closing balance'}`;
  if(isLoan){$("genericBody").innerHTML=rows.length?rows.map(r=>`<tr><td>${esc(r.transaction_date)}</td><td><b>${esc(emiFinance(r))}</b><div class="text-slate-500">${esc(bankKey(r))}</div></td><td>${esc(emiLoanRef(r)||'Loan ref pending')}<div class="text-slate-500">${esc(r.reference_number||'—')}</div></td><td>${esc(emiTruck(r)||(r.truck_id?'Master unavailable':'Pending mapping'))}</td><td style="white-space:normal;max-width:300px;overflow-wrap:anywhere">${esc(r.bank_narration)}<div class="text-slate-500">${esc(r.user_remark)}</div></td><td class="money">${money(r.debit)}</td><td class="money">${money(r.credit)}</td><td class="money">${money(loanTotals([r]).net)}</td><td><button class="btn" onclick="EktaAccounts.editLedgerRow('${esc(r.id)}')">Edit</button></td></tr>${ledgerEditId===String(r.id)?ledgerEditForm(r):''}`).join(''):'<tr><td colspan="9">No matching EMI entries</td></tr>';return;}
  if(state.tab==='transfer'){$("genericHead").innerHTML='<tr><th>Date</th><th>Statement Bank</th><th>Transfer To / From Bank</th><th>Narration / Remark</th><th>Reference</th><th>Debit</th><th>Credit</th><th>Status</th><th>Action</th></tr>';$("genericBody").innerHTML=rows.map(r=>`<tr><td>${esc(r.transaction_date)}</td><td>${esc(bankKey(r))}</td><td>${num(r.credit)?'From: ':'To: '}${esc(transferLabel(r))}</td><td>${esc(r.bank_narration)}<div>${esc(r.user_remark)}</div></td><td>${esc(r.reference_number)}</td><td>${money(r.debit)}</td><td>${money(r.credit)}</td><td>${esc(r.posting_status)}</td><td><button class="btn" onclick="EktaAccounts.editLedgerRow('${esc(r.id)}')">Edit</button></td></tr>${ledgerEditId===String(r.id)?ledgerEditForm(r):''}`).join('')||'<tr><td colspan="9">No matching transfers</td></tr>';return;}
  $("genericBody").innerHTML=rows.length?rows.map(r=>`<tr><td>${esc(r.transaction_date||"—")}</td><td style="white-space:normal;min-width:240px">${esc(r.bank_narration||"—")}${displayRemark(r)?`<div class="text-slate-500">${esc(displayRemark(r))}</div>`:""}</td><td style="white-space:nowrap;font-size:12px">${esc(bankKey(r))}</td><td>${esc(r.reference_number||"—")}</td><td>${["party","partyadvance","partybalance"].includes(state.tab)?tripEditor(r):esc(tripLabel(r.trip_id)||r.market_trip_id||"—")}</td><td>${esc([(marketLabel(marketById(r.market_vehicle_id))||trucks.get(String(r.truck_id))),drivers.get(String(r.driver_id)),parties.get(String(r.party_id)),r.party_group_code?`Company code ${r.party_group_code}`:null].filter(Boolean).join(" • ")||"—")}</td><td class="money">${r.debit?money(r.debit):"—"}</td><td class="money">${r.credit?money(r.credit):"—"}</td><td>${esc(r.posting_status||"—")}</td><td><button type="button" class="btn" onclick="EktaAccounts.editLedgerRow('${esc(r.id)}')">Edit</button></td></tr>${ledgerEditId===String(r.id)?ledgerEditForm(r):""}` ).join(""):`<tr><td colspan="10" class="text-center text-slate-400 py-10">${state.accountLoadError?"Ledger data unavailable.":"No saved entries for this ledger."}</td></tr>`;
 }
function setBusy(v){state.busy=v;$("acBusy")?.classList.toggle("hidden",!v);if($("acAnalyzeBtn"))$("acAnalyzeBtn").disabled=v||!state.file}
async function saveImportHistory(file,bank,result){
 const dates=result.rows.map(r=>statementDateISO(r.date));
 if(!dates.length||dates.some(d=>!d))throw Error('Invalid statement dates');
 const first=result.audit.direction==='newest-first'?result.rows.at(-1):result.rows[0];
 const last=result.audit.direction==='newest-first'?result.rows[0]:result.rows.at(-1);
 const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('');
 const {data,error}=await S.rpc('ekta_save_statement_import',{p_bank:bank.split('-')[0],p_account:bank,p_file_name:file.name,p_file_hash:hash,p_from:dates.slice().sort()[0],p_to:dates.slice().sort().at(-1),p_opening:Number(first.closing_balance)+num(first.debit)-num(first.credit),p_closing:Number(last.closing_balance),p_credit:result.audit.totalCredit,p_debit:result.audit.totalDebit,p_entries:dates.length});
 if(error||!data)throw Error(error?.message||'Import ID missing');return data;
}
async function analyze(){
 if(!state.file||state.busy)return;
 const bank=$('acBankAccount')?.value||'';
 if(!bank)return alert('Select the correct bank account before reading.');
 const ext=state.file.name.split('.').pop().toLowerCase();
 if(ext==='pdf'&&!bank.startsWith('ICICI'))return alert('Only ICICI PDF has been validated as a supported layout. Use a matching HDFC Excel statement.');
 if(['xls','xlsx'].includes(ext)&&!bank.startsWith('HDFC'))return alert('This Excel reader is configured for HDFC statements.');
 setBusy(true);
 const file=state.file;state.importId=null;
 try{
  let result;
  if(ext==='pdf')result=await window.EktaBankParser.pdf(state.file);
  else if(['xls','xlsx'].includes(ext))result=await window.EktaBankParser.excel(state.file);
  else if(ext==='csv')result={rows:csv(await fileText(state.file)),account:'',format:'CSV'};
  else throw new Error('Local reading supports ICICI PDF, HDFC Excel and CSV. Gemini is a separate manual fallback.');
  if(!result.account)throw new Error('Account number not detected inside the statement. Import blocked; do not guess from dropdown or filename.');
  const suffix=bank.split('-').pop();
  if(bank==='HDFC-RUDRA'){
    const actualLast4=result.account.slice(-4);
    if(['2332','1672'].includes(actualLast4))throw new Error('ACCOUNT MISMATCH: this statement belongs to an existing HDFC account ending '+actualLast4+', not Rudra.');
    const entered=window.prompt('HDFC Rudra account verification: enter the LAST 4 digits from your bank records (not from this screen). Statement detected ending '+actualLast4+'.');
    if(entered===null)throw new Error('Rudra account verification cancelled. No rows imported.');
    if(!/^\d{4}$/.test(entered.trim())||entered.trim()!==actualLast4)throw new Error('Rudra account verification failed. No rows imported.');
  }else if(!/^\d{4}$/.test(suffix)||!result.account.endsWith(suffix))throw new Error('ACCOUNT MISMATCH: selected '+bank+' but statement account ends in '+result.account.slice(-4)+'. Select the correct account and read again.');
  if(['xls','xlsx'].includes(ext)){const filenameSuffix=(state.file.name.match(/(?:^|[_-])(\d{4})(?:[_-]|\.)/)||[])[1];if(filenameSuffix&&filenameSuffix!==result.account.slice(-4))throw new Error('Filename/account mismatch: Excel metadata ends in '+result.account.slice(-4)+' but filename indicates '+filenameSuffix+'.');}
  if(result.rows.some(r=>!hasBalance(r)) || !result.audit || !result.audit.valid || result.audit.checkedBalancePairs!==result.rows.length-1){
    const issues=result.audit?.errors?.slice(0,5).join(' | ')||'Incomplete balance reconciliation';
    throw new Error('Reading validation failed. No rows imported: '+issues);
  }
  // HDFC XLS metadata may omit account number; manual selection is required and is not independent verification.
  state.selectedBank=bank;
  state.reviewSelections={};state.rows=result.rows.map(r=>{const out=normalizeRow(r);out.bank_transaction_id=r.bank_transaction_id||'';out.closing_balance=r.closing_balance;out.bank_account=bank;return out;});
  if(!state.rows.length)throw new Error('No transactions found.');
  const history=await loadAccountHistory();if(history.error)throw history.error;
  const used=new Set();for(const r of state.rows){const matches=history.data.filter(x=>x.bank_account_name===bank&&x.transaction_date===statementDateISO(r.date)&&clean(x.reference_number)===clean(r.bank_transaction_id||r.reference)&&num(x.debit)===num(r.debit)&&num(x.credit)===num(r.credit)&&clean(x.bank_narration)===clean(r.narration));if(matches.length===1&&!used.has(matches[0].id)&&['CONFIRMED','SUSPENSE'].includes(matches[0].posting_status)){const x=matches[0];used.add(x.id);r.db_id=x.id;r.status=x.posting_status;r.savedPayload=x;r.user_remark=x.user_remark;}}
  if(state.file!==file||$('acBankAccount')?.value!==bank)throw Error('Statement selection changed; read again.');
  state.importId=await saveImportHistory(file,bank,result);
  if(state.file!==file||$('acBankAccount')?.value!==bank)throw Error('Statement selection changed; read again.');
  renderRows();
  const summary=$('acSummary');if(summary)summary.textContent=state.rows.length+' extracted rows • '+bank+' (verified: ••••'+result.account.slice(-4)+') • BALANCE PASS ('+result.audit.checkedBalancePairs+' pairs) • Debit '+money(result.audit.totalDebit)+' • Credit '+money(result.audit.totalCredit)+' • Opening '+money(Number((result.audit.direction==='newest-first'?result.rows.at(-1):result.rows[0]).closing_balance)+Number((result.audit.direction==='newest-first'?result.rows.at(-1):result.rows[0]).debit)-Number((result.audit.direction==='newest-first'?result.rows.at(-1):result.rows[0]).credit))+' • Closing '+money((result.audit.direction==='newest-first'?result.rows[0]:result.rows.at(-1)).closing_balance)+' • Import ID: '+state.importId+' • EMPLOYEE CONFIRM REQUIRED.';
 }catch(e){state.importId=null;state.rows=[];state.selectedBank='';renderRows();console.error('[BANK LOCAL IMPORT]',e);alert('Statement reading failed: '+e.message)}finally{setBusy(false)}
}
async function analyzeAI(){
 alert('Gemini is preserved in the source but disabled during read-only testing. Use your previous working module for Gemini.');return;
 if(!state.file||state.busy)return;
 if(!confirm('Use paid Gemini only for this selected file?'))return;
 const bank=$('acBankAccount')?.value||'';if(!bank)return alert('Select bank account first.');
 setBusy(true);try{state.rows=await ai(state.file);state.selectedBank=bank;renderRows()}catch(e){alert('Gemini reading failed: '+e.message)}finally{setBusy(false)}
}
function chooseFile(file){if(!file||state.busy||state.postingRows?.size)return;state.importId=null;state.file=file;state.rows=[];state.reviewSelections={};state.selectedBank="";renderRows();$("acFileStatus").textContent=file.name;$("acFileMeta").classList.remove("hidden");$("acFileMeta").innerHTML=`<b>${esc(file.name)}</b> • ${(file.size/1024/1024).toFixed(2)} MB`;$("acAnalyzeBtn").disabled=false}
// Export only the current locally extracted statement; no database writes.
let personFilter='',personNames=[];
const personCategory=c=>['DASTI','DASTI_UDHAR','EXTRA_FREIGHT_RETURN'].includes(c);
const validPerson=n=>!!clean(n)&&clean(n).length<=100&&!/[;\r\n]/.test(n);
function personName(r){return clean(r.user_remark).match(/^PERSON: ([^;]+);/i)?.[1]?.trim().toUpperCase()||'';}
function personRemark(n,remark){return 'PERSON: '+clean(n).replace(/\s+/g,' ').toUpperCase()+'; '+clean(remark);}
function setPerson(i,v){state.reviewSelections[i]??={};state.reviewSelections[i].person=v;}
function selectPerson(i){personFilter=personNames[i]||'';renderGeneric();}
// Display-only receipt labels: use the exact linked master, never guess from narration.
function receiptRemark(r){
 if(!['PARTY_ADVANCE','PARTY_BALANCE'].includes(r.category))return null;
 const p=state.parties.find(x=>r.party_id!=null&&String(x.id)===String(r.party_id));
 if(!p||partyKind(p)!=='TRANSPORTER')return null;
 const code=clean(p.party_code||p.code).split(/__UNIT__|_UNIT_/)[0],name=clean(p.name||p.party_name);
 if(!name)return null;
 const label=r.category==='PARTY_ADVANCE'?'Advance':'Balance';
 const original=clean(r.user_remark);
 const shorthand=original.toUpperCase().replace(/\s+/g,' ').trim();
 const generic=[label,'Transporter '+label,'Transporter '+label+' Received',code+' '+label,code+' '+(label==='Advance'?'ADV':'BAL'),code+' Transporter '+label,code+' Transporter '+label+' Received',code+' '+name+' '+label].map(x=>x.toUpperCase());
 return [code,name,label,original&&!generic.includes(shorthand)?original:''].filter(Boolean).join(' ');
}
function displayRemark(r){return receiptRemark(r)??r.user_remark;}
function reportRemark(r){if(r.category==='BANK_TRANSFER')return ['INTERNAL BANK TRANSFER',num(r.credit)?'FROM':'TO',transferLabel(r),r.user_remark].filter(Boolean).join(' ');const receipt=receiptRemark(r);if(receipt!==null)return receipt.toUpperCase();const c=r.category||'SUSPENSE',t=state.trucks.find(x=>x.id===r.truck_id),p=state.parties.find(x=>x.id===r.party_id);let label=categories.find(x=>x[0]===c)?.[1]||c;if(c==='PARTY_BALANCE'&&partyKind(p)==='BILLING')label='BILLING PAYMENT';if(c==='FASTAG_TOLL')label='FASTAG RECHARGE';if(c==='DRIVER_ADVANCE'&&num(r.credit))label='DRIVER ADVANCE REVERSAL';if(personCategory(c)&&num(r.credit)&&c!=='EXTRA_FREIGHT_RETURN')label='DASTI RETURN';return [personName(r),p?clean(p.party_code||p.code).split(/__UNIT__|_UNIT_/)[0]:null,marketLabel(marketById(r.market_vehicle_id))||t?.truck_number,label,clean(r.user_remark).replace(/^PERSON: [^;]+;\s*/i,'')].filter(Boolean).join(' ').toUpperCase();}
function statementReport(){return state.rows.map((r,i)=>{const x=r.savedPayload||{},g=getSuggestion(i),saved=!!r.db_id;const mapped=saved?x:{transfer_to_bank:g.category==='BANK_TRANSFER'?state.reviewSelections[i]?.transfer_to_bank:null,category:g.category,market_vehicle_id:g.truck?.market?g.truck.id:null,truck_id:truckCats.has(g.category)&&!g.truck?.market?g.truck?.id:null,party_id:g.party?.id,user_remark:personCategory(g.category)&&validPerson(state.reviewSelections[i]?.person)?personRemark(state.reviewSelections[i].person,r.user_remark):r.user_remark};return {...mapped,transaction_date:r.date,bank_narration:r.narration,reference_number:r.reference,debit:r.debit,credit:r.credit,closing_balance:r.closing_balance,posting_status:saved?r.status:'PENDING — NOT SAVED'};});}
function compactRecords(rows,bank=false){if(bank)return [['Date','Narration','Remark','Debit','Credit','Bank Balance','Status'],...rows.map(r=>[r.transaction_date,r.bank_narration??'',reportRemark(r),num(r.debit),num(r.credit),r.closing_balance??'',r.posting_status]),['TOTAL','','',loanTotals(rows).debit,loanTotals(rows).credit,'','']];return [['Date','Debit','Credit',bank?'Bank balance':'Net debit - credit','Remark','Status'],...rows.map(r=>[r.transaction_date,num(r.debit),num(r.credit),bank?r.closing_balance??'':num(r.debit)-num(r.credit),reportRemark(r),r.posting_status]),['TOTAL',loanTotals(rows).debit,loanTotals(rows).credit,'','','']];}
function printReport(rows,title,bank=false){if(!rows.length)return alert('No entries');const w=window.open('','_blank');if(!w)return alert('Allow popups to print');const records=compactRecords(rows,bank);let balance='';if(bank){const a=window.EktaBankParser.validate(state.rows),first=a.direction==='newest-first'?rows.at(-1):rows[0],last=a.direction==='newest-first'?rows[0]:rows.at(-1);balance='Opening '+money(num(first.closing_balance)+num(first.debit)-num(first.credit))+' | Closing '+money(last.closing_balance);}w.document.write(`<!doctype html><html><head><title>${esc(title)}</title><style>@page{size:A4 portrait;margin:8mm}body{font:10px Arial;color:#172033}h1,h2,p{text-align:center;margin:4px}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{border:1px solid #bbb;padding:3px;overflow-wrap:anywhere}th{background:#eee}${bank?'th:nth-child(1){width:9%}th:nth-child(2){width:30%}th:nth-child(3){width:25%}th:nth-child(4),th:nth-child(5),th:nth-child(6){width:9%}th:nth-child(7){width:9%}td:nth-child(4),td:nth-child(5),td:nth-child(6){text-align:right}':'th:nth-child(5){width:40%}td:nth-child(2),td:nth-child(3),td:nth-child(4){text-align:right}'}thead{display:table-header-group}tr{break-inside:avoid}</style></head><body><h1>EKTA TRANSPORT</h1><h2>${esc(title)}</h2><p>${esc(balance)} · ${rows.length} entries</p><table><thead><tr>${records[0].map(v=>'<th>'+esc(v)+'</th>').join('')}</tr></thead><tbody>${records.slice(1).map(r=>'<tr>'+r.map(v=>'<td>'+esc(v)+'</td>').join('')+'</tr>').join('')}</tbody></table></body></html>`);w.document.close();w.focus();w.print();}
function statementExportRows(){
 const from=$('acExportFrom')?.value||'',to=$('acExportTo')?.value||'';
 if(from&&to&&from>to){alert('From Date must be before or equal to To Date');return null;}
 const rows=statementReport().filter(r=>{if(!from&&!to)return true;const d=statementDateISO(r.transaction_date);return d&&(!from||d>=from)&&(!to||d<=to);});
 if(!rows.length){alert('No statement entries in selected date range');return null;}return rows;
}
function printStatement(){const rows=statementExportRows();if(rows)printReport(rows,'Bank Statement — '+state.selectedBank,true);}
function printGeneral(){printReport(generalExportRows,(ledgerDefinitions.find(x=>x[0]===state.tab)?.[1]||'Ledger')+(personFilter?' — '+personFilter:''));}
async function exportStatementExcel(){if(!state.rows.length)return alert('Read statement first');const rows=statementExportRows();if(!rows)return;try{if(!window.XLSX)await new Promise((ok,no)=>{const s=document.createElement('script');s.src='https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';s.onload=ok;s.onerror=no;document.head.appendChild(s)});const wb=XLSX.utils.book_new();const add=(name,records,widths)=>{const ws=XLSX.utils.aoa_to_sheet(records);ws['!cols']=widths.map(wch=>({wch}));XLSX.utils.book_append_sheet(wb,ws,name);};add('Bank Statement',compactRecords(rows,true),[13,65,55,15,15,17,24]);add('Detailed Statement',[['Date','Narration','Original Remark','Debit','Credit','Balance','Category','Status'],...rows.map(r=>[r.transaction_date,r.bank_narration,r.user_remark,r.debit,r.credit,r.closing_balance,r.category,r.posting_status])],[13,55,45,15,15,17,25,24]);add('Pending Review',compactRecords(rows.filter(r=>r.posting_status!=='CONFIRMED'),true),[13,65,55,15,15,17,24]);XLSX.writeFile(wb,'Ekta_Statement_'+state.selectedBank+'.xlsx');}catch(e){alert('Export failed: '+e.message);}}
function updateStatementExportButton(){const b=$('acExportExcelBtn');if(b){b.disabled=!state.rows.length;b.textContent='Export Excel';}}
function bankSelectionChanged(){if(state.postingRows?.size){$('acBankAccount').value=state.selectedBank;return;}state.importId=null;for(const id of ['acExportFrom','acExportTo']){const el=$(id);if(el)el.value='';}state.rows=[];state.reviewSelections={};state.selectedBank="";renderRows();if($("acSummary"))$("acSummary").textContent="Bank selection changed. Read & Validate again; previous review cleared. No saving enabled."}
function resetStatement(){if(state.busy||state.postingRows?.size)return;state.importId=null;for(const id of ['acExportFrom','acExportTo']){const el=$(id);if(el)el.value='';}state.file=null;state.rows=[];state.reviewSelections={};if($("acFile"))$("acFile").value="";$("acFileStatus").textContent="No file selected";$("acFileMeta").classList.add("hidden");renderRows();setBusy(false)}
async function persistMaster(i,forceSuspense=false){
 const r=state.rows[i];if(!r||r.status!=='PENDING'||state.postingRows?.has(i))return;
 if(!S?.from)return alert('Supabase is unavailable. Nothing saved.');
 if(!state.selectedBank)return alert('Choose a bank account.');
 const {d,truck,driver,category,party,instruction}=getSuggestion(i);
 const selectedVendor=state.vendors.find(v=>String(v.id)===String(state.reviewSelections[i]?.vendor_id));
 if(!forceSuspense){
  if(category==='BANK_TRANSFER'&&!transferValid(state.selectedBank,state.reviewSelections[i]?.transfer_to_bank))return alert('Select the other bank account.');
  if(!allowedCustom(category,r))return alert('Ledger transaction type mismatch.');
  if(personCategory(category)&&!validPerson(state.reviewSelections[i]?.person))return alert('Enter person name.');
  if(category==='EXTRA_FREIGHT_RETURN'&&(!r.debit||r.credit))return alert('Extra Freight Return requires debit.');
  if(category==='SUSPENSE'||category==='POSSIBLE_EMI'||category==='REVERSAL_REVIEW')return alert('Select a verified ledger category or use Suspense.');
  if((category==='PARTY_ADVANCE'||category==='PARTY_BALANCE')){
   if(!r.credit||r.debit)return alert('Party advance/balance received must be a bank CREDIT. Review this entry.');
   const enteredCode=clean(state.reviewSelections[i]?.partyCode||instruction?.code);
   if(!enteredCode)return alert('Enter a valid Party Code.');
   if(!party||!partySearchMatches(party,enteredCode))return alert('Select a matching Party Master record for this code. Check branch if necessary.');
   if(!partyKind(party))return alert('Party Master type missing. Set Billing Party or Transporter before saving.');
   if(partyTypeForSelection(i)&&partyKind(party)!==partyTypeForSelection(i))return alert('Select a party of the chosen ledger type.');
   if(partyKind(party)==='BILLING'&&category==='PARTY_ADVANCE')return alert('Billing Party receipt must be saved as Party Balance Received.');
  }
  if((['HOME_LOAN_EMI','VEHICLE_LOAN_EMI','CHASSIS_LOAN_EMI','BODY_LOAN_EMI','EMI_BOUNCE_CHARGE'].includes(category))&&(!r.debit||r.credit))return alert('EMI payment must be a bank DEBIT. Review the transaction.');
  if(category==='VENDOR_PAYMENT'&&(!r.debit||r.credit||!selectedVendor))return alert('Vendor payment requires a bank DEBIT and verified Vendor Code.');
  if(category==='DIESEL'){
   const litres=Number(state.reviewSelections[i]?.litres??window.EktaSmartMapping.suggest(r,state.trucks).quantity_litres);
   if(!Number.isFinite(litres)||litres<=0)return alert('Enter valid Diesel Litres before confirming.');
  }
  if(category==='DRIVER_ADVANCE'&&num(r.credit))return alert('Use Driver Advance Return for driver refunds, or Bank Reversal for failed bank payments.');
  if(category==='DRIVER_ADVANCE_REVERSAL'&&(!r.credit||r.debit))return alert('Advance reversal must be a bank CREDIT.');
  if(category==='EMI_LOAN')return alert('Please choose Vehicle Loan EMI or Home Loan EMI before confirming this EMI.');
  if(truckCats.has(category)&&category!=="VEHICLE_LOAN_EMI"&&!truck)return alert('Select the correct truck before confirming.');
  if(driverCats.has(category)&&category!=='DIESEL'&&!driver)return alert('Select the driver before confirming.');
  if(category==='DRIVER_SETTLEMENT'&&!confirm('This is a DRIVER SETTLEMENT PAYMENT, not a new advance. Confirm the driver and amount. This does not automatically zero an outstanding khata. Continue?'))return;
  if(!confirm('Confirm bank '+state.selectedBank+' • '+r.date+' • '+money(r.debit||r.credit)+' • '+category+' • '+(party?(party.party_code||party.code||'')+' '+(party.name||party.party_name||''):'')+' • '+(truck?.truck_number||'No truck')+' • '+(driver?.driver_name||driver?.name||'No driver')+' • '+(selectedVendor?.name||'')+'?'))return;
 }
 const date=statementDateISO(r.date);if(!date)return alert('Invalid transaction date.');
 let reversalOriginal=null;
 if(!forceSuspense&&category==='DRIVER_ADVANCE_REVERSAL'){
  const originalRef=clean(state.reviewSelections[i]?.originalRef||reversalMatch(r,state.selectedBank)?.reference_number||searchOriginalPayment(r,state.selectedBank)).toUpperCase();
  state.reviewSelections[i]??={};state.reviewSelections[i].originalRef=originalRef;
  if(!originalRef)return alert('Enter Original Advance Reference before reversal.');
  if(originalRef===clean(r.reference).toUpperCase())return alert('Reversal reference and original reference cannot be the same.');
  try{reversalOriginal=await verifyReversal(r,state.selectedBank,originalRef);}catch(e){return alert(e.message||e);}
  if(!confirm('Adjust '+money(r.credit)+' against ORIGINAL ADVANCE '+originalRef+'? Driver and truck will be copied from the confirmed original.'))return;
 }

 if(!state.importId)return alert('Read & Validate again: Import ID missing.');
 const ref=clean(r.bank_transaction_id||r.reference);
 if(!ref)return alert('Bank reference missing: manual review required to prevent duplicate posting.');
 state.postingRows??=new Set();state.postingRows.add(i);
 try{
  // Fail closed on missing read permissions or ambiguous reference. Never overwrite a previous row.
  const {data:existing,error:checkError}=await S.from('account_transactions').select('id,transaction_date,debit,credit,bank_account_name,reference_number,bank_narration').eq('reference_number',ref).limit(1000);
  if(checkError)throw checkError;
  if((existing||[]).some(x=>x.bank_account_name===state.selectedBank&&x.transaction_date===date&&num(x.debit)===num(r.debit)&&num(x.credit)===num(r.credit)&&clean(x.bank_narration)===clean(r.narration)))return alert('This exact bank entry already exists. Duplicate save blocked.');
  const payload={import_id:state.importId,transfer_to_bank:!forceSuspense&&category==='BANK_TRANSFER'?state.reviewSelections[i].transfer_to_bank:null,transaction_date:date,bank_narration:r.narration||null,reference_number:ref,debit:num(r.debit),credit:num(r.credit),closing_balance:hasBalance(r)?Number(r.closing_balance):null,user_remark:reversalOriginal?'ADVANCE_REVERSAL_OF:'+clean(state.reviewSelections[i].originalRef).toUpperCase()+'; '+clean(r.user_remark):clean(r.user_remark)||null,ai_remark:r.ai_remark||null,category:forceSuspense?'SUSPENSE':reversalOriginal?'BANK_REVERSAL':category,posting_status:forceSuspense?'SUSPENSE':'CONFIRMED',party_id:forceSuspense||category==='BANK_TRANSFER'?null:party?.id||null,vendor_id:forceSuspense?null:category==='VENDOR_PAYMENT'?selectedVendor?.id||null:null,truck_id:forceSuspense||category==='BANK_TRANSFER'?null:reversalOriginal?.truck_id||truck?.id||null,driver_id:forceSuspense?null:reversalOriginal?.driver_id||(driverCats.has(category)?driver?.id||null:null),trip_id:null,bank_name:state.selectedBank.split('-')[0],bank_account_name:state.selectedBank,quantity_litres:forceSuspense?null:category==='DIESEL'?Number(state.reviewSelections[i]?.litres??window.EktaSmartMapping.suggest(r,state.trucks).quantity_litres):null,confirmed_at:new Date().toISOString()};
  if(!forceSuspense&&!truckCats.has(category)&&!reversalOriginal&&category!=='VENDOR_PAYMENT')payload.truck_id=null;
  if(!forceSuspense&&personCategory(category)){payload.user_remark=personRemark(state.reviewSelections[i].person,r.user_remark);payload.truck_id=null;payload.party_id=null;}
  if(payload.category==='UNLOADING'&&truck?.market){payload.market_vehicle_id=truck.id;payload.truck_id=null;payload.party_id=null;}
  if(payload.category==='UNLOADING'&&!truck?.market){const t=await unloadingTrip(payload.truck_id,date);payload.trip_id=t?.id||null;payload.party_id=t?.party_id||null;}
  const {data,error}=await S.from('account_transactions').insert(payload).select('id').single();
  if(error)throw error;
  r.savedPayload={...payload,id:data.id};r.db_id=data.id;r.status=forceSuspense?'SUSPENSE':'CONFIRMED';renderRows();await loadMasters();
 }catch(e){console.error('[EKTA BANK SAVE]',e);alert('Save failed; no successful posting confirmed: '+(e.message||e))}finally{state.postingRows.delete(i)}
}
async function backfillBalances(){
 if(state.busy||state.postingRows?.size||!state.selectedBank||!state.rows.length)return alert('Read & Validate the original statement first.');
 const bank=state.selectedBank,rows=state.rows.slice();if(rows.some(r=>!hasBalance(r)||!statementDateISO(r.date)||!clean(r.bank_transaction_id||r.reference)))return alert('Incomplete statement balances or references.');
 setBusy(true);let done=0;try{const pending=[],used=new Set();let skipped=0;
 for(const r of rows){const ref=clean(r.bank_transaction_id||r.reference),date=statementDateISO(r.date);const {data,error}=await S.from('account_transactions').select('id,bank_narration,debit,credit,closing_balance').eq('bank_account_name',bank).eq('transaction_date',date).eq('reference_number',ref).eq('debit',num(r.debit)).eq('credit',num(r.credit)).limit(1000);if(error)throw error;const matches=(data||[]).filter(x=>clean(x.bank_narration)===clean(r.narration));if(matches.length!==1){skipped++;continue;}const x=matches[0];if(used.has(x.id))throw Error('Repeated matching transaction; no balance updates started.');used.add(x.id);if(hasBalance(x)){if(Math.round(Number(x.closing_balance)*100)!==Math.round(Number(r.closing_balance)*100))throw Error('Existing balance conflict; no balance updates started.');continue;}pending.push({x,r,ref,date});}
 if(!pending.length)return alert('No uniquely matched missing balances. Unmatched / ambiguous: '+skipped);
 if(!confirm('Update ONLY '+pending.length+' missing balances for '+bank+'? Unmatched / ambiguous: '+skipped+'. No new payments will be created.'))return;
 for(const {x,r,ref,date} of pending){const {data,error}=await S.from('account_transactions').update({closing_balance:Number(r.closing_balance)}).eq('id',x.id).eq('bank_account_name',bank).eq('transaction_date',date).eq('reference_number',ref).eq('debit',num(r.debit)).eq('credit',num(r.credit)).eq('bank_narration',x.bank_narration).is('closing_balance',null).select('id,closing_balance').single();if(error)throw error;if(!data||!hasBalance(data)||Number(data.closing_balance)!==Number(r.closing_balance))throw Error('Balance update not verified');done++;}
 alert('Verified balance updates: '+done+'. Unmatched / ambiguous: '+skipped+'. No new transactions created.');
 }catch(e){alert('Balance recovery stopped. Verified updates: '+done+'. '+(e.message||e));}finally{setBusy(false);await loadMasters();renderRows();}
}
async function confirmRow(i){const g=getSuggestion(i),r=state.rows[i];if(['BILLING_RETURN_UI','TRANSPORTER_RETURN_UI'].includes(g.category)){
 if(!r||r.status!=='PENDING'||state.postingRows?.has(i)||state.busy)return;
 const sel=state.reviewSelections[i]||{},type=partyTypeForSelection(i),party=state.parties.find(p=>String(p.id)===String(sel.party_id)&&partyKind(p)===type);
 if(!allowedCustom(g.category,r)||!clean(sel.partyCode)||!party||!partySearchMatches(party,sel.partyCode))return alert('Select matching party code and exact branch for this debit.');
 const remark=clean(r.user_remark);if(!confirm('Open return receipt selection? Bank debit will be saved once as pending Suspense until Return is confirmed.'))return;
 await persistMaster(i,true);
 if(r.status!=='SUSPENSE'||!r.db_id)return;
 return openPartyReturn(r.savedPayload,remark,type,party.id,()=>{r.status='CONFIRMED';r.savedPayload.category='PARTY_ADVANCE_RETURN';r.savedPayload.posting_status='CONFIRMED';r.savedPayload.party_id=party.id;renderRows();});
 }if(getSuggestion(i).category==='SUSPENSE'){if(!confirm('Save this transaction to Suspense for later review?'))return;await persistMaster(i,true);return;}await persistMaster(i,false)}
async function suspenseRow(i){if(confirm('Save this unidentified bank transaction to Suspense for later review?'))await persistMaster(i,true)}
function bind(){let f=$("acFile"),d=$("acDrop");if(!f||!d)return;f.addEventListener("change",()=>chooseFile(f.files?.[0]));["dragenter","dragover"].forEach(x=>d.addEventListener(x,e=>{e.preventDefault();d.classList.add("drag")}));["dragleave","drop"].forEach(x=>d.addEventListener(x,e=>{e.preventDefault();d.classList.remove("drag")}));d.addEventListener("drop",e=>chooseFile(e.dataTransfer?.files?.[0]))}
async function refresh(){await loadMasters();renderRows()}
function scrollWorking(dir){const e=$("workingScroll");if(e)e.scrollBy({left:dir*430,behavior:"smooth"})}
function scrollBottom(dir){const e=$("bottomScroll");if(e)e.scrollBy({left:dir*430,behavior:"smooth"})}
window.EktaAccounts={changeEditCategory,setPerson,selectPerson,printStatement,printGeneral,addLedger,directoryFilter,generalFilter,exportGeneral,driverFilter,exportDriverExcel,exportEmiExcel,emiFilter,emiDate,exportEmi,backfillBalances,historyChange,historyPreset,historyGroup,historyPage,historyClear,exportHistory,getVickyTrucks:()=>state.trucks.map(t=>t.truck_number).filter(Boolean),exportStatementExcel,getReviewSnapshot:()=>({bank:state.selectedBank,rows:state.rows.map(r=>({date:r.date,narration:r.narration,reference:r.reference,debit:r.debit,credit:r.credit,bank_transaction_id:r.bank_transaction_id}))}),showTab,analyze,analyzeAI,resetStatement,bankSelectionChanged,confirmRow,suspenseRow,setRemark,setLitres,setOriginalRef,setChoice,setDriverText,setVendorCode,toggleReview,refreshReview,setPartyCode,setTruckText,searchCategory,filterTruck,renderGeneric,editLedgerRow,cancelLedgerEdit,saveLedgerEdit,tripSuggest,linkTrip,refresh,scrollWorking,scrollBottom};
initSuggestions();bind();loadMasters();renderRows();renderDashboard();
})();