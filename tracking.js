/* =============================================================
 EKTA TRANSPORT — LIVE TRACKING JS
 LOCKED STARTING BASELINE

 LOCKED DATABASE RULE
 --------------------
 Supabase schema verified against the live project on 11-Sep-2026.
 Dedicated lifecycle columns now exist in public.trips:
 - program_date
 - loading_date
 - lr_date
 - reporting_date
 - unloading_date

 Core source-of-truth mapping:
 - Truck master: trucks
 - Active driver: truck_driver_assignments -> drivers
 - Party/Party Zone: parties
 - Trip lifecycle: trips
 - Live/current location: truck_locations
 - E-Way validity: eway_bills.valid_until

 PROGRAM remains trip_status='Planned' with loading_date NULL.
 LOADING = Planned + loading_date present.
 RUNNING = In Transit. REPORTING = Delivered. EMPTY = Completed.
============================================================== */
(function(){
"use strict";

const S=window.supabaseClient;
const T={trips:"trips",trucks:"trucks",drivers:"drivers",assignments:"truck_driver_assignments",parties:"parties",locations:"truck_locations",gps:"gps_locations",eway:"eway_bills",driverRequests:"driver_status_requests",programRequests:"driver_program_requests"};
const $=id=>document.getElementById(id);
const ZONES=["NORTH","SOUTH","EAST","WEST"];
let trucks=[],drivers=[],assignments=[],parties=[],trips=[],locations=[],gpsLocations=[],ewayBills=[],driverRequests=[],programRequests=[];
let filterStatus="",trackingInitialized=false,selectedTruck=null,selectedParty=null,selectedTrip=null,selectedMap=null;
// Preserve the operator-selected card even if the host reloads this script.
// Session-scoped: no Supabase writes and no changes to trip statuses.
const ET_CARD_SESSION_KEY="ekta_tracking_selected_card_v1";
const ET_CARD_FILTERS=new Set(["","PROGRAM","RUNNING","REPORTING","EMPTY","NO_DRIVER","DELAY","ALERT"]);
function restoreTrackingCard(){
 try{const v=clean(sessionStorage.getItem(ET_CARD_SESSION_KEY)).toUpperCase();return ET_CARD_FILTERS.has(v)?v:""}catch(e){return ""}
}
function rememberTrackingCard(value){
 const v=clean(value).toUpperCase();
 filterStatus=ET_CARD_FILTERS.has(v)?v:"";
 try{sessionStorage.setItem(ET_CARD_SESSION_KEY,filterStatus)}catch(e){}
}

let currentProgramRequestId=null;
const gpsPlaceCache=new Map();
// Stable ALL worksheet order across stage transitions and location refreshes.
const etAllRowOrder=new Map();
let etLoadSequence=0;


/* ========================= 1. HELPERS ====================== */
function today(){const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`}
function clean(v){return String(v??"").trim()}
function esc(v){return String(v??"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#039;"}[m]))}
function dateOnly(v){return v?String(v).slice(0,10):""}
function fmt(v){if(!v)return "—";const d=new Date(dateOnly(v)+"T00:00:00");return isNaN(d)?"—":d.toLocaleDateString("en-IN",{day:"2-digit",month:"short",year:"numeric"})}
function fmtDT(v){if(!v)return "—";const d=new Date(v);return isNaN(d)?"—":d.toLocaleString("en-IN",{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"})}
function num(v){const n=Number(v);return Number.isFinite(n)?n:0}
function dbOK(){return S&&typeof S.from==="function"}
function alertUser(m){window.alert(m)}
// Keep forms launched from a map inside that same map page, without altering their save logic.
const etMapModalHomes=new Map();
function etActiveMapPage(){return ["etFastagMapPage","etFleetMapPage"].map(id=>$(id)).find(p=>p?.classList.contains("show"))||null}
function etAttachMapModal(id){
 const modal=$(id),page=etActiveMapPage();if(!modal||!page)return;
 if(!etMapModalHomes.has(id))etMapModalHomes.set(id,{parent:modal.parentNode,next:modal.nextSibling});
 page.appendChild(modal);
}
function etRestoreMapModal(id){
 const home=etMapModalHomes.get(id),modal=$(id);if(!home||!modal)return;
 if(home.next?.parentNode===home.parent)home.parent.insertBefore(modal,home.next);
 else home.parent.appendChild(modal);
 etMapModalHomes.delete(id);
  ["etFastagMapPage","etFleetMapPage"].forEach(pageId=>$(pageId)?.querySelector(".et-fleet-side")?.classList.remove("et-fastag-driver-modal-open"));
}
function closeModal(id){$(id)?.classList.remove("show");if(id==="etProgramModal")setProgramRequestContext(null);etRestoreMapModal(id)}
function closeAllModals(){document.querySelectorAll("#trackingModule .modal").forEach(x=>{x.classList.remove("show");etRestoreMapModal(x.id)})}
function daysBetween(a,b){if(!a||!b)return 0;const x=new Date(dateOnly(a)+"T00:00:00"),y=new Date(dateOnly(b)+"T00:00:00");return Math.max(0,Math.floor((y-x)/86400000))}
function parseAmount(v){const s=clean(v).toUpperCase();if(!s||s==="NA")return 0;const n=Number(s.replace(/[₹,\s]/g,""));return Number.isFinite(n)?n:0}

function putNote(notes,key,value){
 const re=new RegExp(`\\[TRACKING:${key}=[^\\]]*\\]`,`i`);
 const marker=`[TRACKING:${key}=${value}]`;
 return re.test(clean(notes))?clean(notes).replace(re,marker):(clean(notes)?clean(notes)+" ":"")+marker;
}
function getNote(notes,key){
 const m=clean(notes).match(new RegExp(`\\[TRACKING:${key}=([^\\]]+)\\]`,`i`));
 return m?m[1]:"";
}
function selectedTrackingDate(){return $("etDate")?.value||today()}
function cancelledDate(t){return getNote(t?.notes,"CANCELLED_DATE")||dateOnly(t?.updated_at)||dateOnly(t?.created_at)}
function cancellationReason(t){return getNote(t?.notes,"CANCEL_REASON")||""}
function loadingDetentionDays(t){
 const program=t?.program_date;
 const loaded=t?.loading_date||getNote(t?.notes,"LOADING_DATE");
 return program&&loaded?Math.max(0,daysBetween(program,loaded)-1):0;
}
function unloadingDetentionDays(t){return unloadingGraceDays(t?.reporting_date,t?.unloading_date||t?.end_date)}
// One free calendar day after reporting; detention begins on day two.
function unloadingGraceDays(reporting,unloading){return Math.max(0,daysBetween(reporting,unloading)-1)}
function loadingDetentionCharge(t){
 const days=loadingDetentionDays(t);
 const stored=num(t?.detention_charge||getNote(t?.notes,"LOADING_DETENTION_CHARGE"));
 return stored>0?stored:(days>0?1000:0);
}
function unloadingDetentionCharge(t){
 const days=unloadingDetentionDays(t);
 const stored=num(getNote(t?.notes,"UNLOADING_DETENTION_CHARGE"));
 return stored>0?stored:(days>0?1000:0);
}
function historyCounts(){
 const d=selectedTrackingDate();
 return {
  completed:trips.filter(t=>clean(t.trip_status).toLowerCase()==="completed"&&dateOnly(t.unloading_date||t.end_date)===d).length,
  cancelled:trips.filter(t=>clean(t.trip_status).toLowerCase()==="cancelled"&&cancelledDate(t)===d).length
 };
}
function ewayForTrip(tripId){
 return ewayBills.filter(x=>String(x.trip_id)===String(tripId))
  .sort((a,b)=>new Date(b.updated_at||b.created_at||0)-new Date(a.updated_at||a.created_at||0))[0]||null;
}

const INDIA_LOCATION_SUGGESTIONS=[
 "Agra","Ahmedabad","Ahmednagar","Ajmer","Akola","Aligarh","Alwar","Ambala","Amravati","Amritsar","Anand","Anantapur","Asansol","Aurangabad","Ayodhya","Bareilly","Bathinda","Belgaum","Bengaluru","Bangalore","Bharatpur","Bharuch","Bhilai","Bhiwadi","Bhiwani","Bhopal","Bhubaneswar","Bikaner","Bilaspur","Bokaro","Bulandshahr","Chandigarh","Chennai","Coimbatore","Cuttack","Dadri","Daman","Darbhanga","Dehradun","Delhi","Dhanbad","Dharuhera","Durgapur","Erode","Faridabad","Firozabad","Gandhinagar","Ghaziabad","Goa","Gorakhpur","Greater Noida","Guntur","Gurgaon","Gurugram","Guwahati","Gwalior","Haridwar","Hisar","Hosur","Hubballi","Hubli","Hyderabad","Indore","Jabalpur","Jaipur","Jalandhar","Jalgaon","Jammu","Jamnagar","Jamshedpur","Jhansi","Jodhpur","Kanpur","Karnal","Kolhapur","Kochi","Kolkata","Kota","Kurukshetra","Lucknow","Ludhiana","Madurai","Manesar","Mangalore","Mathura","Meerut","Mohali","Moradabad","Mumbai","Muzaffarnagar","Mysuru","Mysore","Nagpur","Nashik","Navi Mumbai","Neemrana","New Delhi","Noida","Panipat","Patiala","Patna","Pimpri Chinchwad","Pondicherry","Puducherry","Pune","Puri","Raipur","Rajkot","Ranchi","Rewari","Rohtak","Roorkee","Rudrapur","Saharanpur","Salem","Satara","Shimla","Siliguri","Sonipat","Surat","Thane","Tiruchirappalli","Trichy","Udaipur","Ujjain","Vadodara","Varanasi","Vapi","Vijayawada","Visakhapatnam","Yamunanagar"
];

function locationSuggestions(q){
 const s=clean(q).toLowerCase();
 if(!s)return INDIA_LOCATION_SUGGESTIONS.slice(0,10);
 return INDIA_LOCATION_SUGGESTIONS
  .filter(x=>x.toLowerCase().includes(s))
  .sort((a,b)=>{
    const al=a.toLowerCase(),bl=b.toLowerCase();
    const ap=al.startsWith(s)?0:1,bp=bl.startsWith(s)?0:1;
    return ap-bp||a.localeCompare(b);
  })
  .slice(0,10);
}

function showLocationSuggestions(q){
 const box=$("etLocSuggestions");if(!box)return;
 const list=ektaOfflinePlaceMatches(q);
 box.innerHTML=list.map(x=>`<button type="button" onclick="window.EktaTracking.chooseLocationSuggestion('${esc(x)}')">${esc(x)}</button>`).join("");
 box.classList.toggle("show",list.length>0);
}

function chooseLocationSuggestion(v){
 $("etLocInput").value=v;
 $("etLocSuggestions")?.classList.remove("show");
}

function openManualLocation(truckId){
 const tr=truck(truckId);
 const t=activeTrip(truckId);
 if(!tr)return alertUser("Truck not found.");
 if(!t)return alertUser("No active trip found for this truck.");
 $("etLocTripId").value=t.id;
 $("etLocTruckId").value=tr.id;
 $("etLocInput").value=t.current_location||latestLocation(tr.id)?.location||"";
 $("etLocSuggestions").classList.remove("show");
 $("etLocationModal").classList.add("show");
 setTimeout(()=>$("etLocInput")?.focus(),50);
}

async function saveManualLocation(e){
 e.preventDefault();
 const tripId=clean($("etLocTripId").value),truckId=clean($("etLocTruckId").value);
 const value=clean($("etLocInput").value);
 if(!tripId||!truckId)return false;
 if(!value)return alertUser("Enter current location.");

 const t=trips.find(x=>String(x.id)===String(tripId));
 if(!t)return alertUser("Active trip not found.");

 let notes=clean(t.notes)||"";
 notes=putNote(notes,"LOCATION_SOURCE","MANUAL");
 notes=putNote(notes,"MANUAL_LOCATION_UPDATED_AT",new Date().toISOString());

 try{
  const r=await S.from(T.trips).update({current_location:value,notes}).eq("id",tripId);
  if(r.error)throw r.error;

  // Best-effort write to location history table if available.
  try{
   const lr=await S.from(T.locations).insert({
    truck_id:truckId,
    trip_id:tripId,
    latitude:0,
    longitude:0,
    location:value,
    source:"MANUAL",
    remark:"Manual location update from Tracking",
    recorded_at:new Date().toISOString(),
    timestamp:new Date().toISOString()
   });
   if(lr.error)console.warn("[EKTA TRACKING] Manual location history skipped:",lr.error.message);
  }catch(le){
   console.warn("[EKTA TRACKING] Manual location history unavailable:",le.message);
  }

  closeModal("etLocationModal");
  await loadAll();
  alertUser(`Current location updated to ${value}.`);
 }catch(err){
  console.error("[EKTA TRACKING] Manual location update failed:",err);
  alertUser("Location update failed: "+(err.message||"Database error"));
 }
 return false;
}




/* ========================= 2. MASTER LOOKUPS ============== */
function truck(id){return trucks.find(x=>String(x.id)===String(id))||null}
function driver(id){return drivers.find(x=>String(x.id)===String(id))||null}
function party(id){return parties.find(x=>String(x.id)===String(id))||null}
function activeAssignment(truckId){return assignments.filter(a=>String(a.truck_id)===String(truckId)).filter(a=>clean(a.status).toLowerCase()==="active"&&!a.unassigned_at).filter(a=>{const d=driver(a.driver_id);return d&&clean(d.status||"Active").toLowerCase()!=="inactive"}).sort((a,b)=>new Date(b.created_at||0)-new Date(a.created_at||0))[0]||null}
function activeDriver(truckId){const a=activeAssignment(truckId);return a?driver(a.driver_id):null}
function activeTrip(truckId){return trips.filter(t=>String(t.truck_id)===String(truckId)).filter(t=>!['completed','cancelled'].includes(clean(t.trip_status).toLowerCase())).sort((a,b)=>new Date(b.created_at||0)-new Date(a.created_at||0))[0]||null}
// Last completed unloading destination per truck; read-only from loaded trip history.
function lastUnloadingPoint(truckId){
 const completed=trips.filter(t=>String(t.truck_id)===String(truckId)&&clean(t.trip_status).toLowerCase()==="completed"&&clean(t.unloading_date||t.end_date));
 completed.sort((a,b)=>String(dateOnly(b.unloading_date||b.end_date)).localeCompare(String(dateOnly(a.unloading_date||a.end_date)))||new Date(b.updated_at||b.created_at||0)-new Date(a.updated_at||a.created_at||0));
 const last=completed[0];
 return last?clean(last.destination||last.to_location)||"—":"—";
}
// EMPTY-only available-from entry: saved per truck in Supabase, never in historical trips.
function emptyFromValue(id){
 const saved=clean(truck(id)?.empty_from_location);
 if(saved)return saved;
 const point=lastUnloadingPoint(id);return point==="—"?"":point;
}
async function saveEmptyFrom(id,value){
 const tr=truck(id),v=clean(value);
 if(!tr)return alertUser("Truck not found. Location was not saved.");
 if(activeTrip(id))return alertUser("Only EMPTY vehicles can change Available From.");
 const previous=emptyFromValue(id);
 const input=Array.from(document.querySelectorAll(".et-empty-from-input")).find(el=>el.getAttribute("data-truck-id")===String(id));
 if(input){input.disabled=true;input.title="Saving to Supabase...";}
 try{
  const result=await S.from(T.trucks).update({empty_from_location:v||null}).eq("id",id).select("id,empty_from_location").single();
  if(result.error)throw result.error;
  if(!result.data||String(result.data.id)!==String(id))throw new Error("Truck update not confirmed");
  tr.empty_from_location=result.data.empty_from_location;
  if(input){input.value=emptyFromValue(id);input.title="Saved in Supabase";}
 }catch(e){
  console.error("[EKTA TRACKING] EMPTY From Supabase save failed:",e);
  if(input){input.value=previous;input.title="Save failed";}
  alertUser("EMPTY From was NOT saved in Supabase: "+(e.message||"Database error"));
 }finally{if(input)input.disabled=false;}
}
// Live GPS must belong to the currently assigned driver and assignment period.
function liveGpsPhone(v){return clean(v).replace(/\D/g,"").slice(-10)}
function liveGpsAssignment(id){
 const a=activeAssignment(id),d=a&&driver(a.driver_id),phone=liveGpsPhone(d?.phone);
 if(!a||a.unassigned_at||phone.length!==10)return null;
 const start=Date.parse(a.assigned_at||(a.assigned_from?a.assigned_from+"T00:00:00+05:30":a.created_at));
 return {phone,start:Number.isFinite(start)?start:null};
}
function validLiveGps(id,x){
 const a=liveGpsAssignment(id),time=Date.parse(x.recorded_at||x.created_at||"");
 return !!a&&a.start!==null&&liveGpsPhone(x.driver_mobile)===a.phone&&Number.isFinite(time)&&time>=a.start;
}
function latestLocation(truckId){
 const tr=truck(truckId),vehicle=clean(tr?.truck_number).toUpperCase();
 const gps=(gpsLocations||[]).filter(x=>clean(x.vehicle_number).toUpperCase()===vehicle&&validLiveGps(truckId,x))
  .sort((a,b)=>new Date(b.recorded_at||b.created_at||0)-new Date(a.recorded_at||a.created_at||0))[0]||null;
 if(gps)return {...gps,truck_id:truckId,location:clean(gps.location)||clean(gps.address)||"",timestamp:gps.recorded_at||gps.created_at,source:"GPS"};
 return locations.filter(x=>String(x.truck_id)===String(truckId)&&(!/gps/i.test(clean(x.source))||validLiveGps(truckId,x)))
  .sort((a,b)=>new Date(b.timestamp||b.recorded_at||0)-new Date(a.timestamp||a.recorded_at||0))[0]||null;
}
// Zone reflects the last known physical location, never the trip destination.
// Explicit state names take priority over district/city keywords.
const etGpsZoneCache=new Map();
function zoneText(v){
 const s=clean(v).toLowerCase();if(!s)return "";
 const stateZones=[
  ["NORTH",/\b(uttar pradesh|delhi|haryana|punjab|himachal pradesh|uttarakhand|jammu(?: and | & )kashmir|ladakh|chandigarh|rajasthan)\b/],
  ["SOUTH",/\b(karnataka|telangana|andhra pradesh|tamil nadu|kerala|puducherry)\b/],
  ["EAST",/\b(west bengal|bihar|jharkhand|odisha|orissa|sikkim|assam|meghalaya|tripura|manipur|mizoram|nagaland|arunachal pradesh)\b/],
  ["WEST",/\b(maharashtra|goa|gujarat|madhya pradesh|chhattisgarh|dadra and nagar haveli|daman and diu)\b/]
 ];
 for(const [zone,re] of stateZones)if(re.test(s))return zone;
 // Fallback for old records containing only a known city or district.
 if(/\b(noida|greater noida|ghaziabad|meerut|agra|kanpur|lucknow|varanasi|bagpat|bghpat|gurugram|gurgaon|faridabad|panipat|ambala|dehradun|jaipur|udaipur|jodhpur|ajmer|alwar|bikaner|jaisalmer|kota|bharatpur|bhiwadi|neemrana|sikar|churu|barmer|pali|nagaur|tonk|bundi|dholpur|karauli|dausa|rajsamand|banswara|dungarpur|chittorgarh|pratapgarh|jhalawar|baran|sawai madhopur|hanumangarh|sri ganganagar|ganganagar|jhunjhunu|jalore|sirohi|beawar|merta city)\b/.test(s))return "NORTH";
 if(/\b(bengaluru|bangalore|hyderabad|chennai|kochi|vijayawada)\b/.test(s))return "SOUTH";
 if(/\b(kolkata|patna|ranchi|bhubaneswar|jamshedpur|dhanbad)\b/.test(s))return "EAST";
 if(/\b(pune|mumbai|nagpur|nashik|aurangabad|panaji|ahmedabad|surat|rajkot|indore|bhopal|vadodara)\b/.test(s))return "WEST";
 return "";
}
// EMPTY worksheet zone is the last unloading region, not a live GPS claim.
function emptyUnloadingZone(point){
 const key=clean(point).toLowerCase().replace(/[^a-z0-9]/g,"");
 if(!key)return "";
 const masterZones=new Set(ektaMasterPlaces.filter(x=>clean(x.location_name).toLowerCase().replace(/[^a-z0-9]/g,"")===key).map(x=>zoneText(x.state)).filter(Boolean));
 if(masterZones.size===1)return [...masterZones][0];
 if(masterZones.size>1)return "";
 if(key==="hajipur")return "EAST";
 if(key==="palwal")return "NORTH";
 const anchor=ET_ZONE_ANCHORS.find(p=>p.name.toLowerCase().replace(/[^a-z0-9]/g,"")===key);
 return zoneText(point)||anchor?.zone||clean(quickPartyDetectZone(point)).toUpperCase();
}
// Local reference cities: approximate region, NOT administrative boundary data.
const ET_ZONE_ANCHORS = 'Delhi,28.61,77.21,NORTH;Meerut,28.98,77.71,NORTH;Bareilly,28.37,79.43,NORTH;Kanpur,26.45,80.33,NORTH;Lucknow,26.85,80.95,NORTH;Varanasi,25.32,82.97,NORTH;Prayagraj,25.44,81.85,NORTH;Gorakhpur,26.76,83.37,NORTH;Agra,27.18,78.01,NORTH;Palwal,28.15,77.33,NORTH;Chandigarh,30.73,76.78,NORTH;Amritsar,31.63,74.87,NORTH;Bathinda,30.21,74.95,NORTH;Hisar,29.15,75.72,NORTH;Dehradun,30.32,78.03,NORTH;Shimla,31.1,77.17,NORTH;Jammu,32.73,74.86,NORTH;Srinagar,34.08,74.8,NORTH;Leh,34.15,77.58,NORTH;Pithoragarh,29.58,80.22,NORTH;Indore,22.72,75.86,WEST;Bhopal,23.26,77.41,WEST;Gwalior,26.22,78.18,WEST;Jabalpur,23.18,79.95,WEST;Sagar,23.84,78.74,WEST;Rewa,24.54,81.3,WEST;Jaipur,26.91,75.79,NORTH;Jodhpur,26.24,73.02,NORTH;Bikaner,28.02,73.31,NORTH;Jaisalmer,26.91,70.91,NORTH;Kota,25.18,75.83,NORTH;Udaipur,24.58,73.68,NORTH;Ahmedabad,23.03,72.58,WEST;Rajkot,22.3,70.8,WEST;Bhuj,23.25,69.67,WEST;Surat,21.17,72.83,WEST;Mumbai,19.08,72.88,WEST;Pune,18.52,73.86,WEST;Nashik,20,73.78,WEST;Nagpur,21.15,79.09,WEST;Aurangabad,19.88,75.34,WEST;Solapur,17.67,75.91,WEST;Kolhapur,16.7,74.24,WEST;Goa,15.49,73.83,WEST;Raipur,21.25,81.63,WEST;Bilaspur,22.08,82.15,WEST;Jagdalpur,19.08,82.02,WEST;Patna,25.61,85.14,EAST;Hajipur,25.69,85.21,EAST;Buxar,25.56,83.98,EAST;Gaya,24.79,85,EAST;Muzaffarpur,26.12,85.39,EAST;Purnea,25.78,87.48,EAST;Bhagalpur,25.24,86.98,EAST;Ranchi,23.34,85.31,EAST;Dhanbad,23.8,86.43,EAST;Jamshedpur,22.8,86.2,EAST;Kolkata,22.57,88.36,EAST;Siliguri,26.73,88.4,EAST;Malda,25.01,88.14,EAST;Bhubaneswar,20.3,85.82,EAST;Sambalpur,21.47,83.97,EAST;Balasore,21.49,86.93,EAST;Berhampur,19.31,84.79,EAST;Guwahati,26.14,91.74,EAST;Dibrugarh,27.47,94.91,EAST;Shillong,25.57,91.88,EAST;Imphal,24.82,93.95,EAST;Agartala,23.83,91.28,EAST;Aizawl,23.73,92.72,EAST;Kohima,25.67,94.11,EAST;Itanagar,27.08,93.61,EAST;Gangtok,27.33,88.61,EAST;Hyderabad,17.39,78.49,SOUTH;Adilabad,19.66,78.53,SOUTH;Nizamabad,18.67,78.1,SOUTH;Warangal,17.97,79.59,SOUTH;Vijayawada,16.51,80.65,SOUTH;Visakhapatnam,17.69,83.22,SOUTH;Kurnool,15.83,78.04,SOUTH;Nellore,14.44,79.99,SOUTH;Tirupati,13.63,79.42,SOUTH;Bengaluru,12.97,77.59,SOUTH;Belagavi,15.85,74.5,SOUTH;Hubballi,15.36,75.12,SOUTH;Vijayapura,16.83,75.71,SOUTH;Kalaburagi,17.33,76.83,SOUTH;Mangaluru,12.91,74.86,SOUTH;Mysuru,12.3,76.64,SOUTH;Chennai,13.08,80.27,SOUTH;Salem,11.66,78.15,SOUTH;Coimbatore,11.02,76.96,SOUTH;Madurai,9.93,78.12,SOUTH;Tirunelveli,8.73,77.7,SOUTH;Kochi,9.93,76.27,SOUTH;Kozhikode,11.26,75.78,SOUTH;Thiruvananthapuram,8.52,76.94,SOUTH'.split(';').map(s=>{const [name,lat,lng,zone]=s.split(',');return {name,lat:+lat,lng:+lng,zone}});
function offlinePoint(lat,lng){
 if(lat==null||lng==null||lat===''||lng==='')return null;
 lat=Number(lat);lng=Number(lng);if(!validIndiaFastagPoint(lat,lng))return null;
 let best=null,dist=Infinity;for(const p of ET_ZONE_ANCHORS){const d=(p.lat-lat)**2+((p.lng-lng)*Math.cos(lat*Math.PI/180))**2;if(d<dist){best=p;dist=d;}}
 return best&&dist<16?best:null;
}
function truckZone(trip,loc,truckRecord){
 const tr=truckRecord||truck(trip?.truck_id||loc?.truck_id);
 const f=(etFastagRows||[]).find(x=>String(x.t?.id)===String(tr?.id)&&x.hasLocation);
 const gps=emptyUnloadingZone(loc?.state)||emptyUnloadingZone(loc?.location)||emptyUnloadingZone(loc?.address)||offlinePoint(loc?.latitude,loc?.longitude)?.zone;
 const fast=emptyUnloadingZone(f?.geo?.state)||offlinePoint(f?.lat,f?.lng)?.zone;
 const ft=Date.parse(f?.time),gt=Date.parse(loc?.timestamp||loc?.recorded_at||loc?.created_at);
 const live=Number.isFinite(ft)&&(!Number.isFinite(gt)||ft>gt)?fast||gps:gps||fast;
 if(statusOf(trip)==='EMPTY')return emptyUnloadingZone(lastUnloadingPoint(tr?.id))||live||emptyUnloadingZone(emptyFromValue(tr?.id))||'UNKNOWN';
 return live||emptyUnloadingZone(trip?.current_location)||emptyUnloadingZone(trip?.origin||trip?.from_location||trip?.loading_point)||emptyUnloadingZone(lastUnloadingPoint(tr?.id))||'UNKNOWN';
}

function coordKey(lat,lon){return `${Number(lat).toFixed(3)},${Number(lon).toFixed(3)}`}

function preferMainPlace(a,displayName){
 const d=clean(displayName);
 const candidates=[
  a?.city,a?.town,a?.municipality,a?.city_district,a?.suburb,
  a?.state_district,a?.county
 ].map(clean).filter(Boolean);

 // Strong NCR names first when present anywhere in the response.
 const ncr=[
  ["greater noida","Greater Noida"],
  ["noida","Noida"],
  ["ghaziabad","Ghaziabad"],
  ["faridabad","Faridabad"],
  ["gurugram","Gurugram"],
  ["gurgaon","Gurugram"],
  ["new delhi","New Delhi"],
  ["delhi","Delhi"]
 ];
 const hay=(candidates.join(" ")+" "+d).toLowerCase();
 for(const [k,v] of ncr)if(hay.includes(k))return v;

 return candidates[0]||"";
}

function googleAddressParts(results){
 const comps=(results||[]).flatMap(x=>x.address_components||[]);
 const pick=(types)=>{
  for(const type of types){
   const c=comps.find(a=>(a.types||[]).includes(type));
   if(c?.long_name)return c.long_name;
  }
  return "";
 };
 return {
  place:pick(["point_of_interest","establishment","locality","postal_town","sublocality_level_1","sublocality","administrative_area_level_3"]) || "",
  district:pick(["administrative_area_level_2"]) || "",
  state:pick(["administrative_area_level_1"]) || "",
  formatted:clean(results?.[0]?.formatted_address||"")
 };
}
async function reverseGeocodeGPS(lat,lon){const p=offlinePoint(lat,lon);return p?'Near '+p.name+' (approx.)':'';}
async function hydrateGPSPlaces(){
 for(const x of gpsLocations||[]){if(!clean(x.location)){const p=offlinePoint(x.latitude,x.longitude);if(p)x.location='Near '+p.name+' (approx.)';}}
 render();
}

/* ========================= 3. STATUS ENGINE ================ */
function statusOf(trip){
 if(!trip)return "EMPTY";
 const ts=clean(trip.tracking_status).toUpperCase();
 const rel=clean(trip.trip_status).toLowerCase();
 const noteStage=clean(getNote(trip.notes,"STAGE")).toUpperCase();
 if(rel==="cancelled"||ts==="CANCELLED")return "CANCELLED";
 // Completed/Delivered lifecycle must not be overridden by stale RUNNING flags.
 if(rel==="completed")return "EMPTY";
 if(rel==="delivered")return "REPORTING";
 if(ts==="EMPTY")return "EMPTY";
 if(ts==="REPORTING")return "REPORTING";
 if(ts==="RUNNING"||rel==="in transit")return "RUNNING";
 if(rel==="planned"){
   const loadingDate=trip.loading_date||getNote(trip.notes,"LOADING_DATE");
   if(noteStage==="LOADING"||loadingDate)return "LOADING";
   return "PROGRAM";
 }
 if(ts==="PROGRAM")return "PROGRAM";
 if(ts==="LOADING")return noteStage==="PROGRAM"?"PROGRAM":"LOADING";
 return ts||"PROGRAM";
}
/* EKTA STATUS TIMERS — stage timestamps stored in existing trip notes; no schema change. */
const ET_TIMER_STAGES=new Set(["PROGRAM","RUNNING","REPORTING","EMPTY"]);
function etStageStamp(notes,stage){return getNote(notes,"TIMER_"+stage+"_AT")}
function etStampStage(notes,stage){return putNote(notes,"TIMER_"+stage+"_AT",new Date().toISOString())}
function etTimerStart(r){
 const stage=r.actualStage;
 if(!ET_TIMER_STAGES.has(stage))return null;
 let trip=r.trip;
 if(stage==="EMPTY"&&!trip){
  trip=trips.filter(t=>String(t.truck_id)===String(r.t.id)&&clean(t.trip_status).toLowerCase()==="completed")
   .sort((a,b)=>new Date(b.unloading_date||b.end_date||b.created_at||0)-new Date(a.unloading_date||a.end_date||a.created_at||0))[0];
 }
 if(!trip)return null;
 const exact=etStageStamp(trip.notes,stage);
 if(exact&&Number.isFinite(Date.parse(exact)))return {time:exact,approx:false};
 // Older records have dates, not clock times. Mark their elapsed times as estimates.
 const legacy=stage==="PROGRAM"?(trip.program_date||trip.created_at):stage==="RUNNING"?(trip.lr_date||trip.loading_date||trip.start_date):stage==="REPORTING"?trip.reporting_date:(trip.unloading_date||trip.end_date);
 if(!legacy)return null;
 const time=/^\d{4}-\d{2}-\d{2}$/.test(String(legacy))?String(legacy)+"T00:00:00":String(legacy);
 return Number.isFinite(Date.parse(time))?{time,approx:true}:null;
}
function etTimerText(start){
 const ms=Date.now()-new Date(start).getTime();
 if(!Number.isFinite(ms))return "—";
 const minutes=Math.max(0,Math.floor(ms/60000));
 const days=Math.floor(minutes/1440);
 const hours=Math.floor((minutes%1440)/60);
 const mins=String(minutes%60).padStart(2,"0");
 return days>0?`${days} ${days===1?"Day":"Days"} ${hours}h ${mins}m`:`${hours}h ${mins}m`;
}
function etStatusTimer(r){
 if(selectedTrackingDate()!==today())return "";
 const stage=r.actualStage;
 if(!ET_TIMER_STAGES.has(stage))return "";
 const start=etTimerStart(r);
 if(!start)return `<div class="et-status-timer et-timer-${r.status==="NO_DRIVER"?"no_driver":stage.toLowerCase()}" title="No reliable stage start date available">◷ —</div>`;
 // DELAY card only: use the same route allowance as delayed().
 if(filterStatus==="DELAY"&&stage==="RUNNING"&&r.delay){
  const deadline=etDelayDeadline(r.trip);
  if(Number.isFinite(deadline)){
   const stamp=new Date(deadline).toISOString();
   return `<div class="et-status-timer et-timer-delayed" data-et-timer-start="${esc(stamp)}" data-et-delay-timer="1" title="Actual delay beyond fixed route time">◷ <span>DELAY: ${etTimerText(stamp)}</span></div>`;
  }
 }
 const timerColor=stage==="RUNNING"&&r.delay?"delayed":r.status==="NO_DRIVER"?"no_driver":stage.toLowerCase();
 return `<div class="et-status-timer et-timer-${timerColor}" data-et-timer-start="${esc(start.time)}" title="${start.approx?"Estimated from existing date (exact start time not stored)":"Exact stage entry time"}">◷ <span>${start.approx?"~":""}${etTimerText(start.time)}</span></div>`;
}
let etLastDelaySignature="";
function updateStatusTimers(){
 if($("etRows")&&$("trackingModule")?.style.display!=="none"&&selectedTrackingDate()===today()){const signature=trips.filter(delayed).map(t=>String(t.id)).sort().join("|");if(signature!==etLastDelaySignature){etLastDelaySignature=signature;render();}}
 document.querySelectorAll("[data-et-timer-start]").forEach(el=>{
  const stamp=el.getAttribute("data-et-timer-start");
  const text=el.querySelector("span");if(text)text.textContent=(el.hasAttribute("data-et-delay-timer")?"DELAY: ":el.title.startsWith("Estimated")?"~":"")+etTimerText(stamp);
  el.classList.remove("et-timer-over");
 });
}
if(typeof window!=="undefined")window.setInterval(updateStatusTimers,30000);

let etFixedDays=new Map();
const etRouteNorm=v=>clean(v).toUpperCase().replace(/[^A-Z0-9]/g,"");
function etRouteKey(a,b){a=etRouteNorm(a);b=etRouteNorm(b);return a&&b?[a,b].sort().join("|"):""}
function etBuildFixedDays(rows){
 const groups=new Map();
 for(const r of rows){const k=etRouteKey(r.from_location,r.to_location);if(!k)continue;const values=groups.get(k)||new Set();values.add(r.fixed_days==null?null:Number(r.fixed_days));groups.set(k,values);}
 return new Map([...groups].filter(([,v])=>v.size===1&&Number.isFinite([...v][0])&&[...v][0]>0).map(([k,v])=>[k,[...v][0]]));
}
async function etReadFixedDays(){
 try{const rows=[];for(let offset=0;offset<100000;offset+=500){const r=await S.from("fixed_kharcha_rates").select("id,from_location,to_location,fixed_days").order("id").range(offset,offset+499);if(r.error)throw r.error;rows.push(...(r.data||[]));if((r.data||[]).length<500)return etBuildFixedDays(rows);}throw Error("Route master pagination limit");}
 catch(e){console.warn("[EKTA TRACKING] Fixed Days unavailable:",e);return new Map();}
}
function etDelayDeadline(trip){
 if(!trip||statusOf(trip)!=="RUNNING")return NaN;
 const from=trip.from_location||trip.from_city||trip.from||trip.origin||trip.source||trip.loading_point||trip.from_place;
 const to=trip.to_location||trip.to_city||trip.to||trip.destination||trip.dest||trip.unloading_point||trip.to_place;
 const days=etFixedDays.get(etRouteKey(from,to));
 const start=etStageStamp(trip.notes,"RUNNING"),ms=Date.parse(start);
 return Number.isFinite(days)&&Number.isFinite(ms)?ms+days*86400000:NaN;
}
function delayed(trip){
 const deadline=etDelayDeadline(trip);
 return Number.isFinite(deadline)&&Date.now()>deadline;
}
function hasAlert(trip){const notes=clean(trip?.notes).replace(/\[TRACKING:BREAKDOWN_EVENTS=[^\]]*\]/gi,"");const s=[notes,trip?.remark,trip?.current_location].join(" ").toLowerCase();return !!activeBreakdown(trip)||/breakdown|accident|emergency/.test(s)}

/* Breakdown is an independent trip alert, not a tracking stage. Stored in existing trips.notes. */
function breakdownEvents(t){
 try{const raw=getNote(t?.notes,"BREAKDOWN_EVENTS");return raw?JSON.parse(decodeURIComponent(raw)):[]}catch(e){return []}
}
// For EMPTY trucks, use the latest completed trip's notes as the existing
// persistent maintenance log. No trip lifecycle fields are modified.
function breakdownRecordForTruck(truckId){
 const current=activeTrip(truckId);
 if(current)return current;
 return trips.filter(t=>String(t.truck_id)===String(truckId)&&clean(t.trip_status).toLowerCase()==="completed")
  .sort((a,b)=>new Date(b.updated_at||b.created_at||0)-new Date(a.updated_at||a.created_at||0))[0]||null;
}
function truckBreakdown(truckId){return activeBreakdown(breakdownRecordForTruck(truckId))}
function activeBreakdown(t){return breakdownEvents(t).findLast?.(x=>!x.ended_at)||breakdownEvents(t).slice().reverse().find(x=>!x.ended_at)||null}
function breakdownDuration(start){const ms=Math.max(0,Date.now()-new Date(start).getTime());if(!Number.isFinite(ms))return "—";const m=Math.floor(ms/60000);return `${Math.floor(m/1440)}d ${Math.floor(m%1440/60)}h ${m%60}m`}
function startTruckBreakdown(truckId){
 const record=breakdownRecordForTruck(truckId);
 if(!record)return alertUser("This EMPTY vehicle has no completed trip to store its repair history. No changes were saved. A truck-level maintenance record is needed for this vehicle.");
 if(truckBreakdown(truckId))return alertUser("Breakdown is already active for this vehicle. Use Mark Repaired in alerts.");
 return startBreakdown(record.id);
}
async function startBreakdown(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return alertUser("Trip not found");
  if(!["PROGRAM","LOADING","RUNNING","REPORTING","EMPTY"].includes(statusOf(t)))return alertUser("Breakdown is unavailable for this trip status.");
 if(activeBreakdown(t))return alertUser("Breakdown is already active for this trip.");
 if(!window.confirm("Mark this vehicle as broken down? Its trip and status will remain unchanged."))return;
 const reason=(window.prompt("Breakdown reason (optional):","")||"").trim().slice(0,250);
 const events=breakdownEvents(t);events.push({started_at:new Date().toISOString(),reason});
 const notes=putNote(t.notes,"BREAKDOWN_EVENTS",encodeURIComponent(JSON.stringify(events)));
 try{const r=await S.from(T.trips).update({notes}).eq("id",id);if(r.error)throw r.error;await loadAll();alertUser("Breakdown alert started.")}
 catch(e){console.error(e);alertUser("Could not save breakdown: "+e.message)}
}
async function resolveBreakdown(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return alertUser("Trip not found");
 const events=breakdownEvents(t);const event=events.slice().reverse().find(x=>!x.ended_at);if(!event)return alertUser("No active breakdown.");
 if(!window.confirm("Confirm vehicle repaired and stop the breakdown timer?"))return;
 event.ended_at=new Date().toISOString();
 const notes=putNote(t.notes,"BREAKDOWN_EVENTS",encodeURIComponent(JSON.stringify(events)));
 try{const r=await S.from(T.trips).update({notes}).eq("id",id);if(r.error)throw r.error;await loadAll();alertUser("Breakdown resolved. Duration saved in trip notes.")}
 catch(e){console.error(e);alertUser("Could not resolve breakdown: "+e.message)}
}
function updateBreakdownTimers(){document.querySelectorAll("[data-breakdown-start]").forEach(el=>{el.textContent=breakdownDuration(el.getAttribute("data-breakdown-start"))})}
if(typeof window!=="undefined")window.setInterval(updateBreakdownTimers,60000);

/* ========================= 4. DATA LOAD ===================== */
// Read all trip pages: never silently treat a truncated trip list as EMPTY.
async function loadAllTripPages(){
 const pageSize=500,all=[];
 for(let offset=0;offset<100000;offset+=pageSize){
  const r=await S.from(T.trips).select("*").order("created_at",{ascending:false}).order("id",{ascending:false}).range(offset,offset+pageSize-1);
  if(r.error)throw r.error;
  const page=r.data||[];all.push(...page);
  if(page.length<pageSize)return all;
 }
 throw new Error("Trip pagination safety limit reached; tracking data was not replaced.");
}

/* ========================= 4. DATA LOAD ===================== */

// Market worksheet projection only: never add hired vehicles to own-fleet arrays.
let etMainMarketRows=[],etMarketLoadToken=0;
async function refreshMainMarket(){
 const token=++etMarketLoadToken;
 try{
  const [ts,vs,os]=await Promise.all([etEwayFetchAll("market_trips","*"),etEwayFetchAll("market_vehicles","id,truck_number,transporter_id"),etEwayFetchAll("market_transporters","id,transporter_name")]);
  if(token!==etMarketLoadToken)return;
  const vm=new Map(vs.map(v=>[String(v.id),v])),om=new Map(os.map(o=>[String(o.id),o]));
  etMainMarketRows=ts.filter(t=>["PROGRAM","LOADING","RUNNING","REPORTING"].includes(clean(t.trip_status).toUpperCase())).map(t=>{
   const v=vm.get(String(t.vehicle_id)),o=om.get(String(v?.transporter_id||t.transporter_id));
   const p=party(marketLinkedPartyId(t.notes));
   return {t:{id:"market:"+t.id,truck_number:v?.truck_number||"—"},trip:t,p:{name:t.party_name||p?.name||"",party_code:p?.party_code||"",party_type:p?.party_type||""},owner:o?.transporter_name||"",status:clean(t.trip_status).toUpperCase()==="LOADING"?"PROGRAM":clean(t.trip_status).toUpperCase(),actualStage:clean(t.trip_status).toUpperCase(),truckZone:emptyUnloadingZone(t.current_location||t.from_location)||"UNKNOWN",market:true};
  });
 }catch(e){if(token===etMarketLoadToken)console.warn("Market Tracking refresh failed; previous snapshot retained",e);}
}
function mainMarketRows(){return selectedTrackingDate()===today()?etMainMarketRows:[];}

async function marketTripCorrection(client,id,mode,refresh){
 if(mode==='edit'){const url=new URL('market-vehicles.html',location.href);url.searchParams.set('editTrip',id);const win=window.open(url.href,'_blank');if(!win)throw Error('Allow popups to open Market Edit.');return;}
 const q=await client.from('market_trips').select('*').eq('id',id).single();if(q.error)throw q.error;const t=q.data;
 const stage=String(t.trip_status).toUpperCase();if(!['PROGRAM','LOADING','RUNNING','REPORTING'].includes(stage))throw Error('Only active market trips can be corrected.');
 let payload={};
 if(mode==='back'){
  const prev={REPORTING:'RUNNING',RUNNING:'PROGRAM',LOADING:'PROGRAM'}[stage];if(!prev)throw Error('Already at PROGRAM.');
  if(prev==='PROGRAM'&&(t.lr_number||t.lr_date))throw Error('LR / loading record exists. Returning to PROGRAM requires LR and accounting reconciliation; no changes saved.');
  if(!window.confirm('Move '+stage+' back to '+prev+'?'))return;
  payload={trip_status:prev};if(stage==='REPORTING')payload.reporting_date=null;else payload.loading_date=null;
 }else{const url=new URL('market-vehicles.html',location.href);url.searchParams.set('editTrip',id);const win=window.open(url.href,'_blank');if(!win)throw Error('Allow popups to open Market Edit.');return;}

 let update=client.from('market_trips').update(payload).eq('id',id).eq('trip_status',t.trip_status);if(t.updated_at)update=update.eq('updated_at',t.updated_at);const result=await update.select('id');if(result.error)throw result.error;if(result.data?.length!==1)throw Error('Trip changed elsewhere or save not confirmed. Refresh and retry.');await refresh();
}

function mainMarketRow(r){
 const t=r.trip,id=esc(t.id),next={PROGRAM:"RUNNING",RUNNING:"REPORTING",REPORTING:"COMPLETED"}[r.status];
 const kind=clean(r.p.party_type),billing=isBillingClient(r.p);
 return `<tr data-market-trip="${id}"><td><span class="zone et-zone-${esc(r.truckZone.toLowerCase())}">${esc(r.truckZone)}</span></td><td class="et-truck-avatar-cell"><div class="et-truck-driver-stack"><div class="et-truck-driver-avatar assigned" style="cursor:default" title="Market / Hired Vehicle"><span class="et-truck-avatar-fallback">MKT</span></div><span class="et-truck et-truck-under-avatar" style="cursor:default">${esc(r.t.truck_number)}</span><small>${esc(r.owner)}</small></div></td><td class="et-trip-internal">${esc(t.trip_number||"—")}</td><td class="et-party-cell">${esc(r.p.name||"—")}<div class="et-party-pending"><button type="button" class="et-billing-edit" data-market-edit="${id}">✎ Edit Pending</button></div></td><td><span class="et-party-kind ${kind?(billing?"billing":"transporter"):""}">${kind?(billing?"BILLING":"TRANSPORTER"):"—"}</span></td><td class="et-route-cell">${esc(t.from_location||"—")}<span class="et-route-arrow">→</span></td><td class="et-route-cell">${esc(t.to_location||"—")}</td><td><div class="et-stage-actions"><span class="et-status-stack">${badge(r.status)}${etStatusTimer({...r,actualStage:r.status})}</span><button type="button" class="et-stage-next et-stage-${r.status.toLowerCase()}" title="Move to ${next}" data-market-next="${id}">➜</button></div></td><td><div class="et-location-wrap"><span class="et-location-text">${esc(t.current_location||t.from_location||"—")}</span><button type="button" class="et-location-edit" data-market-location="${id}">✏ Edit</button></div></td><td>—</td><td>${esc(fmtDT(t.updated_at||t.created_at))}<div style="margin-top:5px">${next==="REPORTING"?"Mark Reporting":next==="COMPLETED"?"Complete":"Mark Running"}</div><div class="et-last-update-back">${r.actualStage!=="PROGRAM"?`<button type="button" class="et-stage-back" data-market-back="${id}" title="Undo last stage">↶ BACK</button>`:""}</div></td></tr>`;
}
async function editMainMarketLocation(id){
 if(etMarketBusy.has(id))return;
 const r=etMainMarketRows.find(x=>String(x.trip.id)===id);if(!r)return;
 const value=window.prompt("Current location — "+r.t.truck_number,r.trip.current_location||r.trip.from_location||"");if(value===null||!clean(value))return;
 etMarketBusy.add(id);try{const result=await S.from("market_trips").update({current_location:clean(value)}).eq("id",id).eq("trip_status",r.trip.trip_status).select("id");if(result.error)throw result.error;if(result.data?.length!==1)throw new Error("Update not confirmed; refresh Tracking.");await refreshMainMarket();render();notifyMarketChange();}catch(e){alertUser("Market location update failed: "+e.message);}finally{etMarketBusy.delete(id);}
}
const marketSyncChannel=typeof BroadcastChannel!=="undefined"?new BroadcastChannel("ekta-market-trips-v1"):null;
function notifyMarketChange(){marketSyncChannel?.postMessage("changed");}
if(marketSyncChannel)marketSyncChannel.onmessage=()=>{if($("trackingModule")?.style.display!=="none"&&dbOK())refreshMainMarket().then(render);};
const etMarketBusy=new Set();
async function advanceMainMarket(id){
 if(etMarketBusy.has(id))return;etMarketBusy.add(id);
 try{
  const r=etMainMarketRows.find(x=>String(x.trip.id)===id);if(!r)return;
  const t=r.trip,next={PROGRAM:"RUNNING",RUNNING:"REPORTING",REPORTING:"COMPLETED"}[r.status];
  const label={RUNNING:"LR / Loading Date",REPORTING:"Reporting Date",COMPLETED:"Unloading Date"}[next];
  const date=await quickDateForTrip(t,label);if(!date)return;
  const min=next==="RUNNING"?t.program_date:next==="REPORTING"?(t.lr_date||t.loading_date):t.reporting_date;
  if(min&&date<dateOnly(min))return alertUser(label+" cannot be before previous stage date.");
  if(!window.confirm(r.t.truck_number+" — "+label+": "+date+". Confirm?"))return;
  const payload={trip_status:next};if(next==="RUNNING")Object.assign(payload,{lr_date:date,loading_date:date,current_location:t.from_location||null});if(next==="REPORTING")payload.reporting_date=date;if(next==="COMPLETED")payload.unloading_date=date;
  const result=await S.from("market_trips").update(payload).eq("id",id).eq("trip_status",t.trip_status).select("id,trip_status");
  if(result.error)throw result.error;if(result.data?.length!==1)throw new Error("Market trip changed elsewhere or update not confirmed. Refresh Tracking.");
  if(next==="COMPLETED")etMainMarketRows=etMainMarketRows.filter(x=>String(x.trip.id)!==id);else{Object.assign(t,payload);r.status=next;r.actualStage=next;}
  render();await refreshMainMarket();render();notifyMarketChange();
 }catch(e){alertUser("Market update failed: "+e.message);}finally{etMarketBusy.delete(id);}
}
document.addEventListener("click",async e=>{const c=e.target.closest?.("[data-market-back],[data-market-edit]");if(c&&$("etRows")?.contains(c)){const id=c.dataset.marketBack||c.dataset.marketEdit;if(etMarketBusy.has(id))return;etMarketBusy.add(id);try{await marketTripCorrection(S,id,c.dataset.marketBack?"back":"edit",async()=>{await refreshMainMarket();render();notifyMarketChange()})}catch(err){alertUser(err.message)}finally{etMarketBusy.delete(id)}return;}const b=e.target.closest?.("[data-market-next]");if(b&&$("etRows")?.contains(b))advanceMainMarket(b.dataset.marketNext);const l=e.target.closest?.("[data-market-location]");if(l&&$("etRows")?.contains(l))editMainMarketLocation(l.dataset.marketLocation);});
window.addEventListener("focus",()=>{const root=$("trackingModule");if(root&&root.style.display!=="none"&&dbOK())refreshMainMarket().then(render);});

async function loadAll(){
 const root=$("trackingModule");
 if(!root||root.style.display==="none")return;
 const isCurrent=()=>$("trackingModule")===root&&root.isConnected&&root.style.display!=="none";
 const loadSequence=++etLoadSequence;
 if(!dbOK()){renderError("Supabase client not available. Make sure db.js loads before Tracking.");return}
 try{
  const [core,allTrips]=await Promise.all([
   Promise.all([
    S.from(T.trucks).select("id,truck_number,vehicle_type,capacity_ton,owner_name,status,empty_from_location"),
    S.from(T.drivers).select("*"),
    S.from(T.assignments).select("id,truck_id,driver_id,assigned_from,assigned_until,assigned_at,unassigned_at,status,notes,created_at"),
    S.from(T.parties).select("id,party_code,name,party_type,city,zone,status")
   ]),loadAllTripPages()
  ]);
  if(loadSequence!==etLoadSequence||!isCurrent())return;
  for(const r of core)if(r.error)throw r.error;
  const [emptyFromRead,opt,fixedDays]=await Promise.all([
   S.from(T.trucks).select("id,empty_from_location"),
   Promise.all([optionalTable(T.locations),Promise.resolve([]),optionalTable(T.eway),loadPendingDriverRequests(),loadActiveProgramRequests()]),etReadFixedDays()
  ]);
  if(loadSequence!==etLoadSequence||!isCurrent())return;
  const nextTrucks=core[0].data||[];
  if(emptyFromRead.error)console.warn("[EKTA TRACKING] EMPTY From recheck failed:",emptyFromRead.error.message);
  else{
   const saved=new Map((emptyFromRead.data||[]).map(x=>[String(x.id),x.empty_from_location]));
   nextTrucks.forEach(t=>{if(saved.has(String(t.id)))t.empty_from_location=saved.get(String(t.id));});
  }
  // Commit a consistent snapshot only after all required reads have succeeded.
  trucks=nextTrucks;drivers=core[1].data||[];assignments=core[2].data||[];
  parties=core[3].data||[];trips=allTrips;etFixedDays=fixedDays;
  etFleetReminder.refreshStatus();
  locations=opt[0];gpsLocations=opt[1];ewayBills=opt[2];driverRequests=opt[3];programRequests=opt[4];
  await mergeTrueLatestGpsRows(loadSequence);
  if(loadSequence!==etLoadSequence||!isCurrent())return;
  await refreshMainMarket();
  if(loadSequence!==etLoadSequence||!isCurrent())return;
  populateDrivers();
  try{await loadLatestFastagLocations(loadSequence)}catch(e){console.warn("[EKTA] FASTag table locations unavailable",e)}
  if(loadSequence!==etLoadSequence||!isCurrent())return;
  render();
  if($("etFastagMapPage")?.classList.contains("show"))await renderFastagMap();
  loadTrackingDriverPhotos();
  hydrateGPSPlaces();
 }catch(e){
  if(loadSequence!==etLoadSequence||!isCurrent())return;
  console.error("[EKTA TRACKING] Load error:",e);
  // Do not replace the worksheet with misleading EMPTY statuses on a failed read.
  alertUser("Tracking refresh failed; previous data retained where available: "+(e.message||"Database error"));
 }
}

async function mergeTrueLatestGpsRows(loadSequence=etLoadSequence){
 const queue=(trucks||[]).slice();
 const latest=[];
 const jobs=Array.from({length:6},async()=>{
 while(queue.length && loadSequence===etLoadSequence){
 const tr=queue.shift();
  const vehicle=clean(tr?.truck_number).toUpperCase();
  const a=liveGpsAssignment(tr.id);
  if(!vehicle||!a||a.start===null)continue;
  try{
   const r=await S.from(T.gps)
    .select("vehicle_number,driver_mobile,latitude,longitude,recorded_at")
    .eq("vehicle_number",vehicle)
    .in("driver_mobile",[a.phone,"+91"+a.phone,"91"+a.phone])
    .gte("recorded_at",new Date(a.start).toISOString())
    .order("recorded_at",{ascending:false})
    .limit(3);
   if(r.error)throw r.error;
   latest.push(...(r.data||[]));
  }catch(e){
   console.warn("[EKTA TRACKING] Latest GPS row fetch failed for",vehicle,e.message);
  }
 }
 });
 await Promise.all(jobs);
 if(loadSequence!==etLoadSequence)return;
 for(const x of latest){
  const v=clean(x.vehicle_number).toUpperCase();
  gpsLocations=(gpsLocations||[]).filter(g=>!(clean(g.vehicle_number).toUpperCase()===v && String(g.recorded_at||g.created_at||"")===String(x.recorded_at||"")));
  gpsLocations.push(x);
 }
}

async function optionalTable(table){try{const r=await S.from(table).select("*");if(r.error)throw r.error;return r.data||[]}catch(e){console.warn("[EKTA TRACKING] Optional table unavailable:",table,e.message);return []}}

async function loadPendingDriverRequests(){
 try{
  const r=await S.from(T.driverRequests)
   .select("*")
   .eq("request_status","PENDING")
   .order("requested_at",{ascending:false});
  if(r.error)throw r.error;
  return r.data||[];
 }catch(e){
  console.warn("[EKTA TRACKING] Driver requests unavailable:",e.message);
  return [];
 }
}


async function loadActiveProgramRequests(){
 try{
  const r=await S.from(T.programRequests)
   .select("*")
   .in("request_status",["PENDING","OPENED"])
   .order("requested_at",{ascending:false});
  if(r.error)throw r.error;
  return r.data||[];
 }catch(e){
  console.warn("[EKTA TRACKING] Program requests unavailable:",e.message);
  return [];
 }
}

function programRequestDriver(req){return driver(req?.driver_id)}
function programRequestTruck(req){return truck(req?.truck_id)}

function programRequestCard(req){
 const tr=programRequestTruck(req),d=programRequestDriver(req);
 const state=clean(req?.request_status).toUpperCase()||"PENDING";
 const when=fmtDT(req?.requested_at||req?.created_at);
 return `<div class="et-alert et-program-request-alert">
  <div class="et-program-request-top">
   <div style="min-width:0">
    <div class="et-program-request-title">🆕 PROGRAM REQUEST <span>${esc(state)}</span></div>
    <div class="et-program-request-main"><b>${esc(tr?.truck_number||"Truck")}</b> • ${esc(d?.name||d?.driver_code||"Driver")}</div>
    <div class="et-program-request-meta">${esc(when)}</div>
   </div>
   <div class="et-program-request-actions">
    <button type="button" class="et-program-open-btn" onclick="window.EktaTracking.openDriverProgramRequest('${esc(req.id)}',this)">OPEN PROGRAM</button>
    <button type="button" class="et-program-reject-btn" onclick="window.EktaTracking.rejectDriverProgramRequest('${esc(req.id)}',this)">REJECT</button>
   </div>
  </div>
 </div>`;
}

function setProgramRequestContext(req){
 currentProgramRequestId=req?.id||null;
 const box=$("etProgramRequestContext");
 if(!box)return;
 if(!req){box.style.display="none";box.innerHTML="";return}
 const tr=programRequestTruck(req),d=programRequestDriver(req);
 box.innerHTML=`Driver Program Request • <b>${esc(d?.name||d?.driver_code||"Driver")}</b> • <b>${esc(tr?.truck_number||"Truck")}</b>`;
 box.style.display="block";
}

async function openDriverProgramRequest(requestId,btn){
 const req=programRequests.find(x=>String(x.id)===String(requestId));
 if(!req)return alertUser("Program Request not found. Refresh Tracking and try again.");
 const tr=programRequestTruck(req);
 if(!tr)return alertUser("Truck not found for this Program Request.");
 if(activeTrip(tr.id))return alertUser("This truck already has an active trip. Program Request cannot be opened.");
 if(!activeDriver(tr.id))return alertUser("NO DRIVER: assign an active driver first.");
 const oldText=btn?.textContent||"OPEN PROGRAM";
 try{
  if(btn){btn.disabled=true;btn.textContent="Opening..."}
  if(clean(req.request_status).toUpperCase()==="PENDING"){
   const r=await S.rpc("open_driver_program_request",{p_request_id:req.id});
   if(r.error)throw r.error;
   if(r.data?.success===false)throw new Error(r.data?.message||"Program Request could not be opened.");
   req.request_status="OPENED";
  }
  openProgramForTruck(tr.id);
  setProgramRequestContext(req);
 }catch(e){
  console.error("[EKTA TRACKING] Program Request open failed:",e);
  alertUser("Program Request open failed: "+(e.message||"Database error"));
 }finally{
  if(btn){btn.disabled=false;btn.textContent=oldText}
 }
}

async function rejectDriverProgramRequest(requestId,btn){
 const req=programRequests.find(x=>String(x.id)===String(requestId));
 if(!req)return alertUser("Program Request not found.");
 const tr=programRequestTruck(req),d=programRequestDriver(req);
 if(!window.confirm(`Reject Program Request?\n${tr?.truck_number||"Truck"} • ${d?.name||"Driver"}`))return;
 const oldText=btn?.textContent||"REJECT";
 try{
  if(btn){btn.disabled=true;btn.textContent="Rejecting..."}
  const r=await S.rpc("reject_driver_program_request",{p_request_id:req.id});
  if(r.error)throw r.error;
  if(r.data?.success===false)throw new Error(r.data?.message||"Program Request could not be rejected.");
  if(String(currentProgramRequestId)===String(req.id))setProgramRequestContext(null);
  await loadAll();
 }catch(e){
  console.error("[EKTA TRACKING] Program Request reject failed:",e);
  if(btn){btn.disabled=false;btn.textContent=oldText}
  alertUser("Program Request reject failed: "+(e.message||"Database error"));
 }
}

async function completeDriverProgramRequest(requestId){
 if(!requestId)return true;
 const r=await S.rpc("complete_driver_program_request",{p_request_id:requestId});
 if(r.error)throw r.error;
 if(r.data?.success===false)throw new Error(r.data?.message||"Program Request could not be completed.");
 return true;
}

function driverRequestTruckNumber(req){
 const tr=trucks.find(x=>String(x.id)===String(req?.truck_id));
 return tr?.truck_number||"Truck";
}
function driverRequestTripNumber(req){
 const t=trips.find(x=>String(x.id)===String(req?.trip_id));
 return t?.trip_number||"";
}
function driverRequestCard(req){
 const truckNo=driverRequestTruckNumber(req);
 const tripNo=driverRequestTripNumber(req);
 const status=clean(req?.requested_status).toUpperCase()||"STATUS";
 const msg=clean(req?.driver_message)||`Driver App requested ${status}`;
 const when=fmtDT(req?.requested_at||req?.created_at);
 return `<div class="et-alert" style="border-color:#ffd2d7;background:#fff6f7">
   <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
    <div style="min-width:0">
     <div style="font-weight:900;color:#173653">🚚 ${esc(truckNo)} <span style="color:#c52132">→ ${esc(status)}</span></div>
     <div style="margin-top:3px;color:#596b82;font-size:11px;line-height:1.35">${esc(msg)}${tripNo?` • ${esc(tripNo)}`:""} • ${esc(when)}</div>
    </div>
    <button type="button"
      style="border:0;border-radius:8px;background:#09995f;color:#fff;padding:8px 10px;font-weight:900;cursor:pointer;white-space:nowrap"
      onclick="window.EktaTracking.approveDriverRequest('${esc(req.id)}',this)">${req.odometer_reading_id?"📷 REVIEW":"✓ APPROVE"}</button>
    <button type="button" class="et-driver-reject-btn" onclick="window.EktaTracking.rejectDriverRequest('${esc(req.id)}',this)">REJECT</button>
   </div>
  </div>`;
}
// Targeted refresh after a confirmed status decision. No fleet GPS/FASTag reload.
const etStatusReviewBusy=new Set();
async function etReviewStatusRequest(requestId,btn,approve,verifiedKm=null){
 const req=driverRequests.find(x=>String(x.id)===String(requestId));
 if(!req)return alertUser("Pending request not found. Refresh Tracking.");
 const key=String(req.trip_id);
 if(etStatusReviewBusy.has(key))return;
 if(!approve&&!window.confirm(`Reject ${clean(req.requested_status).toUpperCase()} request for ${driverRequestTruckNumber(req)}? This will not change the trip status.`))return;
 etStatusReviewBusy.add(key);
 const oldText=btn?.textContent;
 if(btn){btn.disabled=true;btn.textContent=approve?"Approving...":"Rejecting...";}
 let confirmed=false;
 try{
  const started=performance.now();
  const linked=!!req.odometer_reading_id;
  const r=await S.rpc(linked?"ekta_review_odometer_status":(approve?"approve_driver_status_request":"reject_driver_status_request"),linked?{p_request_id:requestId,p_approve:approve,p_km:verifiedKm}:{p_request_id:requestId});
  console.info("[EKTA] Status review RPC ms",Math.round(performance.now()-started));
  if(r.error)throw r.error;
  if(r.data?.success!==true)throw new Error(r.data?.message||"Request decision not confirmed.");
  confirmed=true;
  ++etLoadSequence; // prevent older full snapshots from overwriting the decision
  driverRequests=driverRequests.filter(x=>String(x.id)!==String(requestId));
  const refreshStarted=performance.now();
  if(approve){
   const [tripResult,truckResult]=await Promise.all([
    S.from(T.trips).select("*").eq("id",req.trip_id).single(),
    S.from(T.trucks).select("id,truck_number,vehicle_type,capacity_ton,owner_name,status,empty_from_location").eq("id",req.truck_id).single()
   ]);
   if(tripResult.error||truckResult.error)throw tripResult.error||truckResult.error;
   trips=trips.map(t=>String(t.id)===String(req.trip_id)?tripResult.data:t);
   trucks=trucks.map(t=>String(t.id)===String(req.truck_id)?truckResult.data:t);
  }
  console.info("[EKTA] Targeted status refresh ms",Math.round(performance.now()-refreshStarted));
 }catch(e){
  console.error("[EKTA TRACKING] Status review:",e);
  alertUser(confirmed?"Decision saved. Tracking refresh failed; use Refresh to see the latest status.":"Decision not confirmed: "+(e.message||"Database error"));
 }finally{
  etStatusReviewBusy.delete(key);
  if(btn){btn.disabled=false;btn.textContent=oldText;}
  if(confirmed){render();if($("etDriverActionModal")?.classList.contains("show"))renderDriverRequestsInModal(clean($("etDriverActionTruckId")?.value));}
 }
}
async function approveDriverRequest(requestId,btn){
 const req=driverRequests.find(x=>String(x.id)===String(requestId));
 if(!req?.odometer_reading_id)return etReviewStatusRequest(requestId,btn,true);
 if(document.getElementById("etOdometerReview"))return;
 const dialog=document.createElement("dialog");dialog.id="etOdometerReview";
 dialog.style.cssText="width:min(560px,94vw);max-height:90vh;overflow:auto;border:1px solid #ccd5df;border-radius:12px;padding:18px;color:#173653;background:white;z-index:99999";
 dialog.innerHTML=`<div style="display:flex;justify-content:space-between;align-items:center"><strong>${esc(driverRequestTruckNumber(req))} • ${esc(req.requested_status)} KM</strong><button type="button" data-close>✕</button></div><p data-info>Loading meter photo...</p><div style="overflow:auto;max-height:50vh"><img data-photo alt="Odometer photo" style="display:none;width:100%;cursor:zoom-in"></div><label style="display:block;margin-top:12px">Verified KM</label><input data-km type="number" min="0" step="any" placeholder="Enter KM from photo" style="width:100%;padding:10px;box-sizing:border-box"><p style="font-size:12px">Verify the photo and correct the driver reading if needed.</p><button data-approve disabled type="button" style="background:#09995f;color:white;padding:10px;border:0;border-radius:6px">✓ APPROVE</button> <button data-reject type="button">REJECT</button>`;
 document.body.appendChild(dialog);dialog.addEventListener("close",()=>dialog.remove());dialog.querySelector("[data-close]").onclick=()=>dialog.close();dialog.showModal();
 const info=dialog.querySelector("[data-info]"),img=dialog.querySelector("[data-photo]"),km=dialog.querySelector("[data-km]"),ok=dialog.querySelector("[data-approve]");
 dialog.querySelector("[data-reject]").onclick=()=>{dialog.close();etReviewStatusRequest(requestId,btn,false);};
 try{
  const r=await S.from("trip_odometer_readings").select("id,trip_id,truck_id,driver_id,odometer_km,photo_url,status").eq("id",req.odometer_reading_id).single();
  if(r.error)throw r.error;const d=r.data;
  if(d.trip_id!==req.trip_id||d.truck_id!==req.truck_id||d.driver_id!==req.driver_id||d.status!=="PENDING")throw new Error("Reading does not match pending request");
  let photoPath=String(d.photo_url||"");
  if(/^https:\/\//i.test(photoPath)){const old=new URL(photoPath);const match=old.pathname.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/trips\/(.+)$/);if(!match)throw new Error("Invalid meter storage path");photoPath=decodeURIComponent(match[1]);}
  if(!photoPath.startsWith("odometer/"+req.trip_id+"/"))throw new Error("Invalid meter storage path");
  const signed=await S.storage.from("trips").createSignedUrl(photoPath,3600);if(signed.error||!signed.data?.signedUrl)throw signed.error||new Error("Photo URL unavailable");const url=new URL(signed.data.signedUrl);
  km.value=d.odometer_km==null?"":String(d.odometer_km);
  img.onload=()=>{info.textContent="Click photo to zoom";ok.disabled=false;};img.onerror=()=>{info.textContent="Photo could not load. Close and retry.";ok.disabled=true;};
  img.onclick=()=>{const zoom=img.style.width==="200%";img.style.width=zoom?"100%":"200%";img.style.maxWidth="none";img.style.cursor=zoom?"zoom-in":"zoom-out";};img.style.display="block";img.src=url.href;
  ok.onclick=()=>{const value=km.value.trim();if(!value||!km.checkValidity()||!Number.isFinite(Number(value))||Number(value)<0){info.textContent="Enter verified KM first.";return;}dialog.close();etReviewStatusRequest(requestId,btn,true,value);};
 }catch(e){info.textContent="Unable to load reading: "+(e.message||"Database error");}
}

function renderError(m){if($("etRows"))$("etRows").innerHTML=`<tr><td colspan="14" style="padding:25px;color:#c52b3d">⚠ ${esc(m)}</td></tr>`;if($("etCountText"))$("etCountText").textContent="Database / schema issue"}


// Driver Master photo source: driver_documents / private driver-documents bucket.
const etDriverPhotoCache=new Map();
let etDriverPhotoLoading=false;
async function loadTrackingDriverPhotos(){
 if(etDriverPhotoLoading||!dbOK())return;
 etDriverPhotoLoading=true;
 try{
  const ids=new Set(assignments.filter(a=>clean(a.status).toLowerCase()==="active").map(a=>String(a.driver_id)));
  if(!ids.size)return;
  const result=await S.from("driver_documents")
   .select("driver_id,storage_path,created_at")
   .eq("document_type","photo")
   .in("driver_id",Array.from(ids))
   .order("created_at",{ascending:false});
  if(result.error)throw result.error;
  const latest=new Map();
  for(const doc of result.data||[]){
   const id=String(doc.driver_id);
   if(!latest.has(id)&&doc.storage_path)latest.set(id,doc.storage_path);
  }
  const now=Date.now();
  await Promise.all(Array.from(latest,async([id,path])=>{
   const cached=etDriverPhotoCache.get(id);
   if(cached&&cached.path===path&&cached.expires>now)return;
   const signed=await S.storage.from("driver-documents").createSignedUrl(path,3600);
   if(signed.error){console.warn("[EKTA TRACKING] Driver photo URL:",signed.error.message);return;}
   if(signed.data?.signedUrl)etDriverPhotoCache.set(id,{path,url:signed.data.signedUrl,expires:now+50*60*1000});
  }));
  render();
 }catch(e){console.warn("[EKTA TRACKING] Driver photos unavailable:",e.message)}
 finally{etDriverPhotoLoading=false}
}
function driverPhotoUrl(d){
 return clean((d&&etDriverPhotoCache.get(String(d.id))?.url)||d?.photo_url||d?.profile_photo_url||d?.photo||d?.image_url||"");
}
// Pending Driver App requests are linked by truck_id; no lifecycle writes here.
function pendingRequestsForTruck(truckId){
 return driverRequests.filter(req=>String(req.truck_id)===String(truckId));
}
function driverBellMarkup(truckId){
 const pending=pendingRequestsForTruck(truckId);
 if(!pending.length)return "";
 return `<button type="button" class="et-driver-pending-bell" title="${pending.length} pending driver request(s)" aria-label="Open ${pending.length} pending driver requests" onclick="event.stopPropagation();window.EktaTracking.openDriverRequestsForTruck('${esc(truckId)}')">🔔${pending.length>1?`<span class="et-driver-bell-count">${pending.length}</span>`:""}</button>`;
}
function renderDriverRequestsInModal(truckId){
 const host=$("etDriverActionRequests");if(!host)return;
 const pending=pendingRequestsForTruck(truckId);
 host.style.display=pending.length?"block":"none";
 host.innerHTML=pending.length?`<div class="et-driver-request-modal-title">🔔 Pending Driver Requests (${pending.length})</div>`+pending.map(req=>driverRequestCard(req)).join(""):"";
}
function openDriverRequestsForTruck(truckId){
 const t=truck(truckId);if(!t)return;
 if(activeDriver(truckId)){
  openDriverAction(truckId,"requests");
  $("etDriverActionRequests")?.scrollIntoView({block:"nearest",behavior:"smooth"});
 }else{
  // Trucks without assigned drivers still have actionable requests in the existing notification strip.
  const strip=$("etDriverRequestNotifications");
  if(strip){strip.scrollIntoView({block:"center",behavior:"smooth"});}
  else alertUser("Open Driver Requests in the Tracking notifications panel.");
 }
}
async function rejectDriverRequest(requestId,btn){return etReviewStatusRequest(requestId,btn,false);}

function trackingTruckDriverAvatar(r){
 const d=r.d,tid=esc(r.t.id),name=d?clean(d.name):"No Driver";
 const photo=d?driverPhotoUrl(d):"";
 const safePhoto=/^https:\/\//i.test(photo)?photo:"";
 const visual=safePhoto?`<img src="${esc(safePhoto)}" alt="${esc(name)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"/><span class="et-truck-avatar-fallback" style="display:none">${esc(driverInitials(d))}</span>`:`<span class="et-truck-avatar-fallback">${d?esc(driverInitials(d)):"👤"}</span>`;
 const target=d?"openDriverAction":"openAssignDriver";
 const pending=pendingRequestsForTruck(r.t.id).length;
 return `<div class="et-truck-driver-stack"><div class="et-driver-avatar-wrap"><button type="button" class="et-truck-driver-avatar ${d?'assigned':'unassigned'} ${pending?'et-driver-has-request':''}" title="${esc(name)} — ${d?'Change / Remove Driver':'Assign Driver'}" aria-label="${esc(name)} — Driver actions" onclick="event.stopPropagation();window.EktaTracking.${target}('${tid}')">${visual}</button>${driverBellMarkup(r.t.id)}</div><span class="et-truck et-truck-under-avatar" onclick="event.stopPropagation();window.EktaTracking.openTruck('${tid}')">${esc(r.t.truck_number||'—')}</span></div>`;
}

function driverInitials(d){
 const s=clean(d?.name||"Driver").split(/\s+/).filter(Boolean);
 return ((s[0]?.[0]||"D")+(s[1]?.[0]||"")).toUpperCase();
}


const QUICK_PARTY_CITY_ZONE_MAP={
 delhi:"North",newdelhi:"North",noida:"North",greaternoida:"North",ghaziabad:"North",gurgaon:"North",
 gurugram:"North",faridabad:"North",sonipat:"North",panipat:"North",rohtak:"North",chandigarh:"North",
 amritsar:"North",ludhiana:"North",jaipur:"North",ajmer:"North",udaipur:"North",kota:"North",
 lucknow:"North",kanpur:"North",agra:"North",varanasi:"North",prayagraj:"North",dehradun:"North",
 haridwar:"North",shimla:"North",jammu:"North",
 bengaluru:"South",bangalore:"South",chennai:"South",hyderabad:"South",secunderabad:"South",kochi:"South",
 cochin:"South",thiruvananthapuram:"South",trivandrum:"South",coimbatore:"South",madurai:"South",
 mysuru:"South",mysore:"South",vijayawada:"South",visakhapatnam:"South",vizag:"South",mangalore:"South",mangaluru:"South",
 kolkata:"East",calcutta:"East",patna:"East",ranchi:"East",jamshedpur:"East",bhubaneswar:"East",
 cuttack:"East",guwahati:"East",siliguri:"East",durgapur:"East",bokaro:"East",
 mumbai:"West",pune:"West",nashik:"West",nagpur:"West",surat:"West",vadodara:"West",baroda:"West",
 ahmedabad:"West",rajkot:"West",indore:"West",bhopal:"West",aurangabad:"West",goa:"West",panaji:"West"
};
function quickPartyDetectZone(city){
 const key=clean(city).toLowerCase().replace(/[\s,.-]+/g,"");
 return QUICK_PARTY_CITY_ZONE_MAP[key]||"";
}
function quickPartyAutoZone(){
 const z=quickPartyDetectZone($("etQPCity")?.value||"");
 if(z){
  $("etQPZone").value=z;
  if($("etQPZoneHint"))$("etQPZoneHint").textContent=`Auto-detected from city: ${z}. You can change it manually.`;
 }else if($("etQPZoneHint")){
  $("etQPZoneHint").textContent="City not in auto-map. Please select the zone manually.";
 }
}

// Suggest the next unused numeric Party Code from the complete Party Master.
// Existing company/branch codes remain untouched.
async function nextQuickPartyCode(){
 const codes=new Set();
 for(let offset=0;offset<100000;offset+=1000){
  const r=await S.from(T.parties).select("party_code").order("party_code",{ascending:true}).range(offset,offset+999);
  if(r.error)throw r.error;
  const rows=r.data||[];
  rows.forEach(p=>{const v=clean(p.party_code).toUpperCase();if(v)codes.add(v)});
  if(rows.length<1000)break;
 }
 let highest=0;
 for(const code of codes)if(/^\d+$/.test(code))highest=Math.max(highest,Number(code));
 let next=highest+1;
 while(codes.has(String(next)))next++;
 return String(next);
}
async function fillQuickPartyCode(){
 const field=$("etQPCode");if(!field)return;
 field.value="";field.placeholder="Generating next Party Code…";
 try{field.value=await nextQuickPartyCode();field.placeholder="Auto-generated Party Code"}
 catch(err){console.warn("[EKTA] Party code generation failed",err);field.placeholder="Enter Party Code";alertUser("Could not load Party Codes. Please retry or enter a verified unused code.")}
}
function openQuickParty(){
 $("etQPCode").value="";
 fillQuickPartyCode();
 $("etQPName").value="";
 $("etQPType").value="Billing Client";
 $("etQPContactPerson").value="";
 $("etQPMobile").value="";
 $("etQPEmail").value="";
 $("etQPGst").value="";
 $("etQPPan").value="";
 $("etQPCity").value="";
 $("etQPZone").value="North";
 $("etQPState").value="";
 $("etQPCreditDays").value="0";
 $("etQPCreditLimit").value="0";
 $("etQPPaymentTerms").value="";
 $("etQPStatus").value="Active";
 $("etQPAddress").value="";
 $("etQPNotes").value="";
 if($("etQPZoneHint"))$("etQPZoneHint").textContent="Zone can be auto-detected from city.";
 $("etQuickPartyModal").classList.add("show");
 setTimeout(()=>$("etQPName")?.focus(),50);
}

async function saveQuickParty(e){
 e.preventDefault();

 const partyCode=clean($("etQPCode").value).toUpperCase();
 const name=clean($("etQPName").value);
 const city=clean($("etQPCity").value);
 const zone=clean($("etQPZone").value);
 const partyType=clean($("etQPType").value)||"Billing Client";

 if(!partyCode)return alertUser("Party Code is required.");
 // Recheck the live database, not just the cached list, before inserting.
 try{
  const r=await S.from(T.parties).select("id").eq("party_code",partyCode).limit(1);
  if(r.error)throw r.error;
  if((r.data||[]).length){await fillQuickPartyCode();return alertUser(`Party Code ${partyCode} already exists. A new code has been generated; please review and save again.`)}
 }catch(err){return alertUser("Could not verify Party Code: "+(err.message||err))}
 if(!name)return alertUser("Party Name is required.");
 if(!city)return alertUser("City is required.");
 if(!zone)return alertUser("Zone is required.");
 if(!["Billing Client","Transporter"].includes(partyType))return alertUser("Please select a valid Party Type.");

 const payload={
  party_code:partyCode,
  name,
  party_type:partyType,
  gst_number:clean($("etQPGst").value).toUpperCase()||null,
  mobile:clean($("etQPMobile").value)||null,
  address:clean($("etQPAddress").value)||null,
  city,
  state:clean($("etQPState").value)||null,
  credit_days:Number($("etQPCreditDays").value||0),
  credit_limit:Number($("etQPCreditLimit").value||0),
  status:clean($("etQPStatus").value)||"Active",
  contact_person:clean($("etQPContactPerson").value)||null,
  email:clean($("etQPEmail").value)||null,
  pan_number:clean($("etQPPan").value).toUpperCase()||null,
  zone,
  payment_terms:clean($("etQPPaymentTerms").value)||null,
  notes:clean($("etQPNotes").value)||null,
  updated_at:new Date().toISOString()
 };

 try{
  const r=await S.from(T.parties).insert(payload).select().single();
  if(r.error)throw r.error;

  closeModal("etQuickPartyModal");
  await loadAll();

  const fresh=parties.find(x=>String(x.id)===String(r.data?.id))
      ||parties.find(x=>clean(x.party_code).toUpperCase()===partyCode);

  if(fresh){
   selectedParty=fresh;
   $("etPParty").value=`${fresh.party_code||""}${fresh.party_code?" — ":""}${fresh.name||""}`;
   $("etPPartyType").value=fresh.party_type||"";
   $("etPartySuggestions")?.classList.remove("show");
  }

  alertUser(`Party ${name} saved in Parties Master and selected in New Program.`);
 }catch(err){
  console.error("[EKTA TRACKING] Quick Party save failed:",err);
  alertUser("Party save failed: "+(err.message||"Database error"));
 }
 return false;
}

function scrollActivePage(direction){
 const step=Math.max(320,Math.round(window.innerHeight*0.72))*Number(direction||1);
 const fullpages=[...document.querySelectorAll(".fullpage.show")];
 const activeFull=fullpages[fullpages.length-1];
 if(activeFull){
  activeFull.scrollBy({top:step,behavior:"smooth"});
  return;
 }
 const modals=[...document.querySelectorAll(".modal.show .box")];
 const activeModal=modals[modals.length-1];
 if(activeModal && activeModal.scrollHeight>activeModal.clientHeight+5){
  activeModal.scrollBy({top:step,behavior:"smooth"});
  return;
 }
 const worksheet=$("etRows")?.closest(".tablewrap");
 if(worksheet){worksheet.scrollBy({top:step,behavior:"smooth"});return;}
 window.scrollBy({top:step,behavior:"smooth"});
}


/* ========================= 5. ROW MODEL ===================== */
function rowsModel(){return trucks.map(t=>{const trip=activeTrip(t.id),d=activeDriver(t.id),loc=latestLocation(t.id),p=trip?party(trip.party_id):null,actualStage=statusOf(trip),displayStatus=!d&&actualStage==="EMPTY"?"NO_DRIVER":actualStage;return{t,trip,d,loc,p,actualStage,status:displayStatus,truckZone:truckZone(trip,loc,t),partyZone:p?.zone||"",delay:delayed(trip),alert:hasAlert(trip)}})}

function stageAtDate(t,date){
 const p=dateOnly(t.program_date||t.created_at),ld=dateOnly(t.loading_date||getNote(t.notes,'LOADING_DATE'));
 const lr=dateOnly(t.lr_date||t.start_date),rp=dateOnly(t.reporting_date),un=dateOnly(t.unloading_date||t.end_date);
 if(!p||p>date)return null;
 if(clean(t.trip_status).toLowerCase()==='cancelled'&&cancelledDate(t)<=date)return null;
 if(un&&un<=date)return 'EMPTY';
 if(rp&&rp<=date)return 'REPORTING';
 if(lr&&lr<=date)return 'RUNNING';
 if(ld&&ld<=date)return 'LOADING';
 return 'PROGRAM';
}
function historicalRowsModel(date){
 return trucks.map(t=>{
  const candidate=trips.filter(x=>String(x.truck_id)===String(t.id)).filter(x=>stageAtDate(x,date))
   .sort((a,b)=>String(b.program_date||b.created_at||'').localeCompare(String(a.program_date||a.created_at||'')))[0]||null;
  const d=activeDriver(t.id),loc=latestLocation(t.id),p=candidate?party(candidate.party_id):null;
  const actualStage=candidate?stageAtDate(candidate,date):'EMPTY';
  return {t,trip:candidate,d,loc,p,actualStage,status:actualStage,truckZone:truckZone(candidate,loc,t),partyZone:p?.zone||'',delay:false,alert:false};
 });
}
function displayedRowsModel(){const d=selectedTrackingDate();return d===today()?rowsModel():historicalRowsModel(d)}
// Allow correction only for the most recently completed trip on a currently EMPTY truck.
// Never reopen an older trip while a newer program exists.
function lastCompletedTripForUndo(truckId){
 if(activeTrip(truckId))return null;
 const all=trips.filter(t=>String(t.truck_id)===String(truckId)&&clean(t.trip_status).toLowerCase()!=="cancelled")
  .sort((a,b)=>new Date(b.created_at||0)-new Date(a.created_at||0));
 const latest=all[0];
 return latest&&clean(latest.trip_status).toLowerCase()==="completed"&&statusOf(latest)==="EMPTY"?latest:null;
}


function matchesFilter(r){
 const q=clean($("etSearch")?.value).toLowerCase(),pq=clean($("etPartySearch")?.value).toLowerCase();
 const fq=clean($("etFromSearch")?.value).toLowerCase(),tq=clean($("etToSearch")?.value).toLowerCase();
 const z=$("etZoneFilter")?.value||"",di=$("etDriverFilter")?.value||"",date=$("etDate")?.value||"";
 if(q&&!clean(r.t.truck_number).toLowerCase().includes(q))return false;
 if(pq&&!([r.p?.name,r.p?.party_code].join(" ").toLowerCase().includes(pq)))return false;
 // EMPTY has no active trip: use its existing editable available-from value.
 // For historical rows, keep the selected date's trip origin instead.
 const emptyNow=r.actualStage==="EMPTY"&&date===today();
 const from=emptyNow?emptyFromValue(r.t.id):clean(r.trip?.from_location||r.trip?.loading_point);
 const to=emptyNow?"":clean(r.trip?.to_location||r.trip?.destination);
 if(fq&&!from.toLowerCase().includes(fq))return false;
 if(tq&&!to.toLowerCase().includes(tq))return false;
 if(z&&r.truckZone!==z)return false;
 if(di&&String(r.d?.id)!==String(di))return false;
 /* Preserve the original date logic for active and historical trips. */
 if(date&&r.trip){const isToday=date===today();const isActiveOperational=["PROGRAM","LOADING","RUNNING","REPORTING"].includes(r.actualStage);const matchesSelectedDate=dateOnly(r.trip.program_date)===date||dateOnly(r.trip.start_date)===date||dateOnly(r.trip.end_date)===date||dateOnly(r.trip.loading_date)===date||dateOnly(r.trip.reporting_date)===date;if(!(isToday&&isActiveOperational)&&date===today()&&!matchesSelectedDate)return false}
 if(!filterStatus)return true;
 if(filterStatus==="NO_DRIVER")return !r.d;
 if(filterStatus==="DELAY")return r.delay;
 if(filterStatus==="ALERT")return !!truckBreakdown(r.t.id);
 return r.status===filterStatus;
}

/* Trip billing confirmation is stored in existing trips.notes TRACKING markers.
   No schema change and no changes to the Program/Loading/Map flows. */
let billingTripId=null;
function isHaierBillingParty(p){return !!p && /\bhaier\b/i.test(clean(p.name))}
function isBillingClient(p){return clean(p?.party_type).toLowerCase()==="billing client"}
function billingTypeOptions(p){return isHaierBillingParty(p)?'<option value="">Pending — Select later</option><option value="HAIER_TO_HAIER">Haier to Haier</option><option value="HAIER_TO_OTHER">Haier to Other / Billing</option>':isBillingClient(p)?'<option value="DIRECT_BILLING">Direct Billing — Program Party</option><option value="OTHER_BILLING">Billing to Other Party</option>':'<option value="">Not applicable — Transporter</option>'}
function billingTypeLabel(v){return ({HAIER_TO_HAIER:"Haier to Haier",HAIER_TO_OTHER:"Haier to Other / Billing",DIRECT_BILLING:"Direct Billing",OTHER_BILLING:"Billing to Other Party"})[v]||"Pending"}
// Rate List belongs to Billing Clients. Transporter freight is manually entered.
function rateLocation(v){return clean(v).toUpperCase().replace(/[^A-Z0-9]/g,"").replace(/^(?:NEW)/,"")}
function rateVehicle(v){
 // Rate masters use 34', 34 MXL, 34' HQ, 34FTSXL-N, 32HQ etc.
 // Match a leading 32/34 only, never 30HQ, 36FT or 8.5 TON HQ.
 const s=clean(v).toUpperCase();
 const m=s.match(/^\s*(32|34)(?=$|[^0-9])/);
 return m?m[1]:"";
}
let programRates=[],programRatePartyId="",programRateRequest=0,programEditTripId=null;
const normalizeRateLocation=v=>rateLocation(v).replace(/^VIJAYWADA$/,"VIJAYAWADA").replace(/^BENGALURU$/,"BANGALORE");
async function loadProgramPartyRates(){
 const p=selectedParty,req=++programRateRequest;programRates=[];programRatePartyId="";
 if(!p||!isBillingClient(p)){updateProgramPartyFields();return}
 // Load every page: Supabase defaults to 1,000 rows per request.
 let all=[];
 for(let offset=0;offset<10000;offset+=1000){
  const {data,error}=await S.from("party_rate_list").select("*").eq("party_id",p.id).range(offset,offset+999);
  if(req!==programRateRequest)return;
  if(error){console.warn("[EKTA] Party rate list unavailable",error);break}
  all.push(...(data||[]));if(!data||data.length<1000)break;
 }
 if(req!==programRateRequest)return;
 programRates=all.filter(r=>!r.status||clean(r.status).toLowerCase()==="active");programRatePartyId=String(p.id);
 updateProgramPartyFields();suggestProgramFreight();
}
function programCategories(){return [...new Set(programRates.map(r=>clean(r.vehicle_category)).filter(Boolean))].sort()}
function fleetProgramCategory(){
 const v=clean(selectedTruck?.vehicle_type);
 const m=v.toUpperCase().match(/(?:^|[^0-9])(32|34)\s*(?:FT|FEET|FOOT)?(?:[^0-9]|$)/);
 return m?m[1]:"";
}
function syncFleetProgramCategory(){
 const cs=$("etProgramCategory"),hint=$("etProgramVehicleHint");
 if(!cs)return;
 const feet=fleetProgramCategory(),cats=programCategories();
 const matching=feet?cats.filter(c=>rateVehicle(c)===feet):cats;
 // Preserve an explicitly selected category only while it belongs to the truck's size.
 const old=cs.value;
 cs.innerHTML='<option value="">Select later / Auto match</option>'+matching.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join("");
 cs.value=matching.includes(old)?old:(feet&&matching.length===1?matching[0]:"");
 if(hint)hint.textContent=!selectedTruck?"Select a truck to auto-detect 32FT / 34FT.":!feet?"Vehicle size unavailable — select category manually.":`Fleet Master: ${feet}FT${matching.length>1?" • Choose one of the matching rate categories":matching.length===0?" • Rate category not listed yet":" • Category auto-selected"}`;
}
const etChargeKeys=['overloading','two_point','other'];
function etIsTransporter(p){return ['transporter','transporters'].includes(clean(p?.party_type).toLowerCase().replace(/[^a-z]/g,''));}
function etChargeTotal(){const total=etChargeKeys.reduce((sum,k)=>{const n=Number($('etTC_'+k)?.value||0);return sum+(Number.isFinite(n)&&n>=0?Math.round(n*100):0)},0)/100;const label=$('etTCTotal');if(label)label.textContent=total.toLocaleString('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2});}
function etChargeFill(w={}){for(const k of etChargeKeys){const el=$('etTC_'+k);el.value=w['charge_'+k]??'';el.oninput=etChargeTotal;$('etTC_'+k+'_remark').value=w['charge_'+k+'_remark']??'';}const d=$('etTCDetails');if(d)d.open=false;etChargeTotal();}
function etChargeRead(){const v={};for(const k of etChargeKeys){const el=$('etTC_'+k),n=Number(el.value||0);if(!el.checkValidity()||!Number.isFinite(n)||n<0){const d=$('etTCDetails');if(d)d.open=true;throw Error('Invalid additional charge');}v['charge_'+k]=Math.round(n*100)/100;v['charge_'+k+'_remark']=clean($('etTC_'+k+'_remark').value);}return v;}
function updateProgramPartyFields(){
 const extra=$("etTransportCharges");if(extra){extra.style.display=etIsTransporter(selectedParty)?"":"none";extra.querySelectorAll("input").forEach(e=>e.disabled=!etIsTransporter(selectedParty));}
 const p=selectedParty,isTransport=p&&!isBillingClient(p),isHaier=isHaierBillingParty(p),cats=programCategories();
 const cw=$("etProgramCategoryWrap"),hw=$("etProgramHaierWrap"),ww=$("etProgramWeightWrap"),cs=$("etProgramCategory");
 if(cw)cw.style.display=!isTransport?"":"none";
 if(hw)hw.style.display=isHaier?"":"none";
 if(ww)ww.style.display=isTransport?"":"none";
 if(cs){const old=cs.value;cs.innerHTML='<option value="">Select later / Auto match</option>'+cats.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join("");cs.value=cats.includes(old)?old:"";syncFleetProgramCategory()}
}
function rateCandidates(p,tr,from,to,date){
 if(!p||!isBillingClient(p)||String(p.id)!==programRatePartyId||!from||!to)return [];
 const cat=clean($("etProgramCategory")?.value),truckCat=rateVehicle(tr?.vehicle_type)||fleetProgramCategory();
 return programRates.filter(r=>normalizeRateLocation(r.from_location)===normalizeRateLocation(from)&&normalizeRateLocation(r.destination)===normalizeRateLocation(to)&&Number(r.rate)>0&&(!r.effective_from||dateOnly(r.effective_from)<=today())&&(!r.effective_to||dateOnly(r.effective_to)>=today())&&(!cat||clean(r.vehicle_category)===cat)&&(!truckCat||rateVehicle(r.vehicle_category)===truckCat)&&(!cat&&truckCat?(!rateVehicle(r.vehicle_category)||rateVehicle(r.vehicle_category)===truckCat):true));
}
async function findProgramRate(p,tr,from,to,date){
 if(String(p?.id)!==programRatePartyId)await loadProgramPartyRates();
 const matches=rateCandidates(p,tr,from,to,date);
 if(!matches.length)return null;
 matches.sort((a,b)=>dateOnly(b.effective_from).localeCompare(dateOnly(a.effective_from)));
 const latest=matches.filter(x=>dateOnly(x.effective_from)===dateOnly(matches[0].effective_from));
 // Never guess among different prices or different rate types.
 return new Set(latest.map(x=>Number(x.rate))).size===1?latest[0]:null;
}
let rateSuggestionRequest=0;
async function suggestProgramFreight(){
 const input=$("etPRevenue"),info=$("etProgramRateHint");if(!input||!info)return;
 const req=++rateSuggestionRequest,p=selectedParty,tr=selectedTruck;
 const from=clean($("etPLoad")?.value),to=clean($("etPTo")?.value),date=$("etPDate")?.value||today();
 if(!p){info.textContent="Select Party for Rate List lookup.";return}
 if(!isBillingClient(p)){info.textContent="Transporter: enter Weight (Ton) and Total Freight manually.";return}
 if(!from||!to){info.textContent="Select From and Destination from the Party Rate List.";return}
 const rate=await findProgramRate(p,tr,from,to,date);if(req!==rateSuggestionRequest)return;
 if(rate){if(!input.value||input.dataset.autoRate==="yes"){input.value=rate.rate;input.dataset.autoRate="yes"}
  info.textContent=`✓ Rate List matched: ${rate.vehicle_category||"Standard"} • ₹${Number(rate.rate).toLocaleString("en-IN")} (provisional)`;
 }else{if(input.dataset.autoRate==="yes"){input.value="";input.dataset.autoRate="no"}info.textContent="Rate pending — enter freight manually if known."}
}
const EKTA_OFFLINE_PLACES = [
"Meerut","Mehsana","Medinipur","Merta City","Meeranpur","Delhi","New Delhi","Noida","Greater Noida","Ghaziabad","Dadri","Hapur","Modinagar","Muzaffarnagar","Saharanpur","Bulandshahr","Aligarh","Agra","Mathura","Faridabad","Gurugram","Manesar","Bhiwadi","Dharuhera","Rewari","Sonipat","Panipat","Karnal","Ambala","Chandigarh","Ludhiana","Jalandhar","Amritsar","Patiala","Bathinda","Jaipur","Ajmer","Alwar","Neemrana","Bharatpur","Kota","Udaipur","Jodhpur","Bikaner","Sikar","Pilani","Ahmedabad","Gandhinagar","Surat","Vadodara","Bharuch","Ankleshwar","Rajkot","Jamnagar","Vapi","Valsad","Mehsana","Palanpur","Mumbai","Navi Mumbai","Thane","Bhiwandi","Pune","Chakan","Talegaon","Nashik","Nagpur","Aurangabad","Kolhapur","Satara","Solapur","Indore","Bhopal","Gwalior","Ujjain","Jabalpur","Raipur","Bilaspur","Lucknow","Kanpur","Varanasi","Prayagraj","Gorakhpur","Bareilly","Moradabad","Rudrapur","Haridwar","Dehradun","Roorkee","Patna","Gaya","Muzaffarpur","Ranchi","Jamshedpur","Dhanbad","Bokaro","Kolkata","Howrah","Durgapur","Siliguri","Asansol","Bhubaneswar","Cuttack","Rourkela","Hyderabad","Secunderabad","Warangal","Vijayawada","Guntur","Visakhapatnam","Tirupati","Bengaluru","Mysuru","Hubballi","Belagavi","Mangaluru","Chennai","Coimbatore","Salem","Madurai","Hosur","Tiruppur","Kochi","Thrissur","Kozhikode","Thiruvananthapuram","Goa","Panaji","Guwahati","Shillong","Imphal","Agartala","Jammu","Srinagar","Shimla"
];
function ektaOfflinePlaceMatches(query,extra=[]){
 const q=clean(query).toLocaleLowerCase("en-IN");
 if(!q)return [];
 const stored=(trips||[]).flatMap(t=>[t.from_location,t.to_location,t.loading_point,t.destination,t.current_location]);
 const ratePlaces=(typeof programRates!=="undefined"&&Array.isArray(programRates))?programRates.flatMap(r=>[r.from_location,r.destination]):[];
 const all=[...ektaMasterPlaces.map(r=>r.location_name),...ratePlaces,...stored,...extra,...EKTA_OFFLINE_PLACES,...INDIA_LOCATION_SUGGESTIONS];
 const seen=new Set();
 return all.map(clean).filter(v=>{const key=v.toLocaleLowerCase("en-IN");if(!key||seen.has(key))return false;seen.add(key);return true;})
  .filter(v=>v.toLocaleLowerCase("en-IN").startsWith(q))
  .sort((a,b)=>a.length-b.length||a.localeCompare(b)).slice(0,10);
}
/* Shared location autocomplete: fixed overlay prevents modal clipping.
   Only editable location inputs; original save/change handlers are preserved. */
function setupProgramLocationAutocomplete(){ ektaSetupUnifiedLocationAutocomplete(); }
function setupOtherOfflinePlaceInputs(){ ektaSetupUnifiedLocationAutocomplete(); }
function ektaSetupEmptyAutocomplete(){ ektaSetupUnifiedLocationAutocomplete(); }
let ektaUnifiedLocationReady=false;
function ektaSetupUnifiedLocationAutocomplete(){
 if(ektaUnifiedLocationReady)return;
 ektaUnifiedLocationReady=true;
 const explicitIds=new Set(['etPLoad','etPTo','etPSecond','etLPoint','etRDestination','etLocInput']);
 const isPlace=input=>{
  if(!input||input.tagName!=='INPUT'||input.disabled||input.readOnly)return false;
  if(input.type&& !['text','search'].includes(input.type))return false;
  if(explicitIds.has(input.id)||input.matches('.et-empty-from-input'))return true;
  if(!input.closest('#trackingModule'))return false;
  const hint=[input.id,input.name,input.getAttribute('placeholder'),input.getAttribute('aria-label')].filter(Boolean).join(' ').toLowerCase();
  return /(?:location|destination|loading.point|unloading.point|\bfrom.place\b|\bto.place\b)/.test(hint) && !/(search|filter|date|gps|latitude|longitude)/.test(hint);
 };
 const menu=document.createElement('div');menu.className='ekta-unified-location-menu';
 menu.style.cssText='position:fixed;z-index:2147483000;background:#fff;color:#173653;border:1px solid #a8c4e3;border-radius:9px;box-shadow:0 12px 32px #142b4960;max-height:235px;overflow:auto;display:none;font:13px Arial,sans-serif';
 document.body.appendChild(menu);
 let active=null,items=[],selected=0,serial=0,timer=null;
 const close=()=>{menu.style.display='none';items=[];};
 const position=()=>{if(!active)return;const r=active.getBoundingClientRect();const below=window.innerHeight-r.bottom;const h=Math.min(235,Math.max(90,window.innerHeight-20));menu.style.width=Math.max(220,Math.min(r.width,window.innerWidth-12))+'px';menu.style.left=Math.max(4,Math.min(r.left,window.innerWidth-menu.offsetWidth-8))+'px';menu.style.maxHeight=Math.min(h,below>=135?below-8:Math.max(110,r.top-12))+'px';menu.style.top=(below>=135?r.bottom+3:Math.max(4,r.top-Math.min(235,Math.max(110,r.top-12))-3))+'px';};
 const render=()=>{
  if(!active||!items.length){close();return;}
  menu.innerHTML=items.map((r,i)=>`<div data-ekta-i="${i}" style="padding:9px 11px;cursor:pointer;border-bottom:1px solid #eef2f7;${i===selected?'background:#e7f1ff;':''}"><b>${esc(r.location_name)}</b>${r.district||r.state?`<span style="font-size:11px;color:#66758c;margin-left:8px">${esc([r.district,r.state].filter(x=>x&&x!=='District Pending').join(', '))}</span>`:''}</div>`).join('');
  menu.style.display='block';position();
 };
 const choose=()=>{
  if(!active||!items.length)return;
  const el=active,r=items[selected];el.value=r.location_name.toUpperCase();
  el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));clearTimeout(timer);++serial;
  // Suppress the input event's own autocomplete refresh.
  close();active=el;
 };
 const search=async()=>{
  const el=active;if(!el)return;
  const q=clean(el.value);const ticket=++serial;
  if(!q){close();return;}
  const local=ektaOfflinePlaceMatches(q).map(location_name=>({location_name}));
  items=local;selected=0;render();
  if(!dbOK())return;
  try{
   const {data,error}=await S.from('ekta_location_master').select('location_name,district,state').ilike('location_name',q.replace(/[%_]/g,'')+'%').order('location_name',{ascending:true}).limit(35);
   if(error)throw error;
   if(ticket!==serial||active!==el||clean(el.value)!==q)return;
   const seen=new Set();items=[...(data||[]),...local].filter(r=>{const key=clean(r.location_name).toLowerCase();if(!key||seen.has(key))return false;seen.add(key);return true}).slice(0,25);
   selected=0;render();
  }catch(err){console.warn('[EKTA] Location suggestions:',err.message);}
 };
 document.addEventListener('focusin',e=>{if(isPlace(e.target)){active=e.target;clearTimeout(timer);search();}else if(active&&e.target!==active){active=null;close();}},true);
 document.addEventListener('input',e=>{if(e.target!==active)return;clearTimeout(timer);timer=setTimeout(search,140);},true);
 document.addEventListener('keydown',e=>{
  if(e.target!==active||!items.length||menu.style.display==='none')return;
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();e.stopImmediatePropagation();selected=(selected+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;render();}
  else if(e.key==='Enter'||e.key==='Tab'){e.preventDefault();e.stopImmediatePropagation();const el=active;choose();if(e.key==='Tab'){const focusable=Array.from(el.closest('form, [role="dialog"], .et-modal, .modal')?.querySelectorAll('input:not([disabled]),select:not([disabled]),textarea:not([disabled]),button:not([disabled])')||[]);const next=focusable[focusable.indexOf(el)+1];if(next)next.focus();else el.blur();}}
  else if(e.key==='Escape'){e.stopImmediatePropagation();close();}
 },true);
 menu.addEventListener('pointerdown',e=>{const item=e.target.closest('[data-ekta-i]');if(!item)return;e.preventDefault();selected=Number(item.dataset.ektaI);choose();});
 document.addEventListener('focusout',e=>{if(e.target===active)setTimeout(()=>{if(document.activeElement!==active){active=null;close();}},170);},true);
 window.addEventListener('scroll',()=>{if(menu.style.display!=='none')position();},true);
 window.addEventListener('resize',()=>{if(menu.style.display!=='none')position();});
}
ektaSetupUnifiedLocationAutocomplete();

function billingStatusCell(t){
 if(!t)return "—";
 const p=party(t.party_id),amount=num(t.freight_amount??t.revenue);
 const entered=getNote(t.notes,"FREIGHT_ENTERED_AT_PROGRAM");
 const hasFreight=getNote(t.notes,"FREIGHT_FINAL_ENTERED")==="YES"||entered==="YES"||(entered===""&&amount>0);
 const confirmed=getNote(t.notes,"BILLING_CONFIRMATION")==="CONFIRMED";
 const hasLR=!!(t.lr_date||getNote(t.notes,"LR_DATE")||t.start_date);
 const arrangement=getNote(t.notes,"HAIER_BILLING_ARRANGEMENT");
 const haierMissing=isHaierBillingParty(p)&&(!arrangement||arrangement==="PENDING");
 const billingPending=isBillingClient(p)&&(haierMissing||!hasFreight||(isHaierBillingParty(p)&&!confirmed));
 const freightText=hasFreight?`₹${amount.toLocaleString("en-IN")}${confirmed?"":" • Provisional"}`:"Freight Pending";
 const billingText=billingPending?"Billing Pending":(isBillingClient(p)?(confirmed?"✓ Billing Confirmed":"Direct Billing • Provisional"):"Transporter");
 const missing=[!hasLR?"LR Pending":"",billingPending?billingText:"",!hasFreight?"Freight Pending":""].filter(Boolean);
 return `<div class="et-billing-cell"><div>${esc(freightText)}</div><div class="${billingPending?'et-soft-pending':'et-billing-done'}">${esc(billingText)}</div>${!hasLR?'<div class="et-billing-wait">LR Pending</div>':''}<button type="button" class="et-billing-edit" onclick="event.stopPropagation();window.EktaTracking.openPendingProgram('${esc(t.id)}')">${missing.length?'✎ Edit Pending':'✎ Edit Program'}</button></div>`;
}

function openTripBilling(tripId){return openPendingProgram(tripId);}
function openLegacyTripBilling(tripId){
 const t=trips.find(x=>String(x.id)===String(tripId));
 if(!t||["completed","cancelled"].includes(clean(t.trip_status).toLowerCase()))return alertUser("Active trip not found.");
 billingTripId=t.id;
 const tr=truck(t.truck_id),p=party(t.party_id);
 $("etBillingContext").textContent=`${tr?.truck_number||"Truck"} • ${t.trip_number||""} • Program Party: ${p?.name||"—"} • From: ${t.from_location||t.loading_point||"—"}`;
 const typeSelect=$("etBillingType");typeSelect.innerHTML=billingTypeOptions(p);
 const storedType=getNote(t.notes,"BILLING_TYPE")||"";
 typeSelect.value=Array.from(typeSelect.options).some(o=>o.value===storedType)?storedType:(isBillingClient(p)&&!isHaierBillingParty(p)?"DIRECT_BILLING":"");
 const sel=$("etBillingParty");
 sel.innerHTML='<option value="">Pending / Not selected</option>'+parties.filter(isBillingClient).map(p=>`<option value="${esc(p.id)}">${esc(p.party_code||"")} ${esc(p.name||"")} ${esc(p.city||"")}</option>`).join("");
 sel.value=getNote(t.notes,"BILLING_PARTY_ID")||"";
 if(!sel.value&&(typeSelect.value==="DIRECT_BILLING"||typeSelect.value==="HAIER_TO_HAIER")&&isBillingClient(p))sel.value=p.id;
 const entered=getNote(t.notes,"FREIGHT_FINAL_ENTERED")==="YES"||getNote(t.notes,"FREIGHT_ENTERED_AT_PROGRAM")==="YES"||(num(t.freight_amount??t.revenue)>0&&getNote(t.notes,"FREIGHT_ENTERED_AT_PROGRAM")!=="NO");
 $("etBillingFreight").value=entered?String(t.freight_amount??t.revenue??""):"";
 $("etBillingConfirm").value=getNote(t.notes,"BILLING_CONFIRMATION")==="CONFIRMED"?"CONFIRMED":"PENDING";
 $("etBillingModal").classList.add("show");
 const hint=$("etBillingRateHint");if(hint)hint.textContent="";
 if(isBillingClient(p)&&!isHaierBillingParty(p)&&!entered){
  findProgramRate(p,tr,t.from_location||t.loading_point,t.to_location||t.destination,dateOnly(t.program_date)||today()).then(rate=>{
   if(String(billingTripId)!==String(t.id))return;
   if(rate){if(!$("etBillingFreight").value)$("etBillingFreight").value=rate.rate;
    if(hint)hint.textContent=`✓ Rate List: ₹${Number(rate.rate).toLocaleString("en-IN")} (${rate.vehicle_category}) • Provisional until LR`;
   }else if(hint)hint.textContent="No exact rate found in Party Rate List; manually enter the agreed amount.";
  });
 }
}
function suggestBillingParty(){
 const t=trips.find(x=>String(x.id)===String(billingTripId));if(!t)return;
 const typ=$("etBillingType").value,p=party(t.party_id),sel=$("etBillingParty");
 if(typ==="DIRECT_BILLING"){sel.value=isBillingClient(p)?String(p.id):"";return}
 if(typ!=="HAIER_TO_HAIER")return;
 const from=clean(t.loading_point||t.from_location).toLowerCase();
 const candidates=parties.filter(x=>isBillingClient(x)&&isHaierBillingParty(x));
 const match=candidates.filter(x=>clean(x.city).toLowerCase()===from);
 if(match.length===1)sel.value=String(match[0].id);
 else if(isHaierBillingParty(p)&&isBillingClient(p))sel.value=String(p.id);
}
async function saveTripBilling(e){
 e.preventDefault();
 const t=trips.find(x=>String(x.id)===String(billingTripId));if(!t)return false;
 const type=$("etBillingType").value,partyId=$("etBillingParty").value;
 const raw=clean($("etBillingFreight").value),confirm=$("etBillingConfirm").value==="CONFIRMED";
 const hasLR=!!(t.lr_date||getNote(t.notes,"LR_DATE")||t.start_date);
 const programParty=party(t.party_id);
 if(type&&!Array.from($("etBillingType").options).some(o=>o.value===type))return alertUser("Invalid Billing Type for this Program Party.");
 if((type==="HAIER_TO_HAIER"||type==="HAIER_TO_OTHER")&&!isHaierBillingParty(programParty))return alertUser("Haier Billing Type is only for Haier Programs.");
 if(partyId&&!isBillingClient(party(partyId)))return alertUser("Choose a Billing Client, not a Transporter.");
 if(raw!==""&&(!Number.isFinite(Number(raw))||Number(raw)<0))return alertUser("Enter a valid freight amount.");
 if(confirm&&isBillingClient(programParty)&&(!hasLR||!type||!partyId||raw===""))return alertUser("Final confirmation requires LR, Billing Type, Billing Party and Freight. Save as Pending for now.");
 let notes=clean(t.notes);
 notes=putNote(notes,"BILLING_TYPE",isBillingClient(programParty)?(type||"PENDING"):"NOT_APPLICABLE");
 notes=putNote(notes,"BILLING_PARTY_ID",isBillingClient(programParty)?(partyId||"PENDING"):"NOT_APPLICABLE");
 notes=putNote(notes,"BILLING_CONFIRMATION",confirm?"CONFIRMED":"PENDING");
 notes=putNote(notes,"FREIGHT_FINAL_ENTERED",raw===""?"NO":"YES");
 const payload={notes};
 if(raw!==""){payload.freight_amount=Number(raw);payload.revenue=Number(raw)}
 try{
  const r=await S.from(T.trips).update(payload).eq("id",t.id);if(r.error)throw r.error;
  closeModal("etBillingModal");await loadAll();
 }catch(err){console.error(err);alertUser("Billing save failed: "+(err.message||"Database error"))}
 return false;
}

/* ================= STATUS NOTIFICATIONS ================= */
const ET_STATUS_QUESTIONS=Object.freeze({
 EMPTY:"क्या आपकी गाड़ी को कोई नया प्रोग्राम दिया गया है?",
 PROGRAM:"क्या आपकी गाड़ी लोडिंग पॉइंट से निकल चुकी है?",
 RUNNING:"क्या आपकी गाड़ी रिपोर्टिंग पॉइंट पहुँच चुकी है?",
 REPORTING:"क्या आपकी गाड़ी खाली हो चुकी है?"
});
let etNotifySending=false;
function refreshStatusNotifyButton(){
 const b=$("etStatusNotifyBtn");if(!b)return;
 const enabled=Object.prototype.hasOwnProperty.call(ET_STATUS_QUESTIONS,filterStatus);
 b.style.display=enabled?"inline-flex":"none";
 b.disabled=etNotifySending;
 b.textContent=etNotifySending?"Sending…":"🔔 Send Notification";
 b.title=enabled?ET_STATUS_QUESTIONS[filterStatus]:"";
}
async function sendStatusNotification(){
 const status=filterStatus,question=ET_STATUS_QUESTIONS[status];
 if(!question)return alertUser("Please select EMPTY, PROGRAM, RUNNING or REPORTING first.");
 if(etNotifySending)return;
 // Use the actual operational status, not just text/search matches or historical display.
 if(selectedTrackingDate()!==today())return alertUser("Notifications can only be sent for today's live status.");
 const eligible=rowsModel().filter(r=>r.status===status && r.d?.id && r.t?.id);
 const unique=new Map();
 for(const r of eligible)unique.set(String(r.d.id),r);
 const recipients=[...unique.values()];
 if(!recipients.length)return alertUser("No active assigned drivers found for "+status+" trucks.");
 const missing=rowsModel().filter(r=>r.status===status&&!r.d?.id).length;
 if(!window.confirm(`${status}: ${recipients.length} driver(s) को यह सवाल भेजें?\n\n${question}${missing?`\n\n${missing} truck(s) without assigned driver will be skipped.`:""}`))return;
 etNotifySending=true;refreshStatusNotifyButton();
 try{
  const sentAt=new Date().toISOString();
  const n=await S.from("notifications").insert({notification_type:"TRIP_STATUS_CHECK",status_context:status,title:"Ekta Transport — Status Confirmation",message:question,created_at:sentAt}).select("id").single();
  if(n.error)throw n.error;
  const payload=recipients.map(r=>({notification_id:n.data.id,driver_id:r.d.id,truck_id:r.t.id,trip_id:r.trip?.id||null,delivery_status:"PENDING",created_at:sentAt}));
  const ins=await S.from("notification_recipients").insert(payload);
  if(ins.error)throw new Error("Notification created but recipients could not be saved: "+ins.error.message+". Notification ID: "+n.data.id);
  alertUser(`${recipients.length} driver(s) के लिए Notification Supabase में Save हो गया। Driver App में बाद में दिखाई देगा।`);
 }catch(e){console.error("[EKTA TRACKING] Notification save failed",e);alertUser("Notification save failed: "+(e.message||"Database error")+". Please verify before retrying.");}
 finally{etNotifySending=false;refreshStatusNotifyButton();}
}

/* ========================= 6. MAIN TABLE ==================== */
function render(){
 if(!$("trackingModule")||$("trackingModule").style.display==="none"||!$("etRows"))return;
 const etScrollWrap=$("etRows")?.closest(".tablewrap");
 const etSavedTop=etScrollWrap?.scrollTop||0,etSavedLeft=etScrollWrap?.scrollLeft||0;
 requestAnimationFrame(resizeTrackingWorksheet);
 const alertView=filterStatus==="ALERT";
 const emptyView=filterStatus==="EMPTY";
 $("etTrackingHead")?.closest("table")?.classList.toggle("et-empty-view",emptyView);
 const head=$("etTrackingHead");
 if(head){
  const standard=`<tr><th>Zone</th><th>Truck</th><th>Trip</th><th>Party</th><th>Party Status</th><th>From</th><th>To</th><th>Status</th><th>Current Location</th><th>GPS</th><th>Last Update</th></tr>`;
  const emptyHeader=standard.replace("<th>Zone</th>","<th>Zone</th><th>Last Unloading Point</th>");
  const breakdown=`<tr><th>Zone</th><th>Truck Number</th><th>Trip</th><th>Party</th><th>Route</th><th>Status</th><th>Breakdown Started</th><th>Live Duration</th><th>Reason</th><th>Action</th></tr>`;
  const wanted=alertView?breakdown:(emptyView?emptyHeader:standard);
  if(head.innerHTML!==wanted)head.innerHTML=wanted;
 }
 const data=[...displayedRowsModel(),...mainMarketRows()].filter(r=>r.market&&["NO_DRIVER","DELAY","ALERT","EMPTY"].includes(filterStatus)?false:matchesFilter(r)).sort((a,b)=>{
  // Keep hired vehicles after own fleet; in All Tracking keep NO DRIVER at the end.
  if(!filterStatus || ["PROGRAM","RUNNING","REPORTING"].includes(filterStatus)){
   const group=r=>r.market?1:(!filterStatus&&r.status==="NO_DRIVER"?2:0);
   const groupOrder=group(a)-group(b);
   if(groupOrder)return groupOrder;
  }
  const defaultOrder=(ZONES.indexOf(a.truckZone)<0?99:ZONES.indexOf(a.truckZone))-(ZONES.indexOf(b.truckZone)<0?99:ZONES.indexOf(b.truckZone))||String(a.t.truck_number||"").localeCompare(String(b.t.truck_number||""));
  if(filterStatus || selectedTrackingDate()!==today())return defaultOrder;
  const ai=etAllRowOrder.get(String(a.t.id)),bi=etAllRowOrder.get(String(b.t.id));
  return ai!=null&&bi!=null?ai-bi:ai!=null?-1:bi!=null?1:defaultOrder;
 });
 if(!filterStatus&&selectedTrackingDate()===today())data.forEach((r,i)=>{if(!etAllRowOrder.has(String(r.t.id)))etAllRowOrder.set(String(r.t.id),etAllRowOrder.size)});
 if($("etListTitle"))$("etListTitle").textContent=filterStatus?`Tracking — ${filterStatus}`:"Tracking — All Trucks";
 refreshStatusNotifyButton();
 if($("etCountText"))$("etCountText").textContent=`${data.length} truck(s) shown`;
 if($("etStatusFilter"))$("etStatusFilter").value=filterStatus;
 const body=$("etRows");if(!body)return;
 if(alertView){
  body.innerHTML=data.length?data.map(r=>{
   const record=breakdownRecordForTruck(r.t.id),event=activeBreakdown(record);
   return `<tr><td><span title="Zone from stored place or approximate offline coordinates; origin/history fallback" class="zone et-zone-${esc(clean(r.truckZone).toLowerCase())}">${esc(r.truckZone||"—")}</span></td><td><span class="et-truck">${esc(r.t.truck_number||"—")}</span></td><td>${esc(r.trip?.trip_number||"—")}</td><td>${esc(r.p?.name||"—")}</td><td>${esc(r.trip?.from_location||"—")} → ${esc(r.trip?.to_location||r.trip?.destination||"—")}</td><td>${badge(r.status,false,true)}</td><td>${esc(fmtDT(event.started_at))}</td><td><strong data-breakdown-start="${esc(event.started_at)}">${esc(breakdownDuration(event.started_at))}</strong></td><td>${esc(event.reason||"—")}</td><td><button type="button" class="et-billing-edit" onclick="event.stopPropagation();window.EktaTracking.resolveBreakdown('${esc(record.id)}')">✓ Mark Repaired</button></td></tr>`;
  }).join(""):'<tr><td colspan="10" class="empty">No active vehicle breakdowns.</td></tr>';
  if(etScrollWrap){etScrollWrap.scrollTop=etSavedTop;etScrollWrap.scrollLeft=etSavedLeft;}
  cards();alerts();updateBreakdownTimers();return;
 }
 body.innerHTML=data.length?data.map((r,i)=>{
   if(r.market)return mainMarketRow(r);
   const fastag=(etFastagRows||[]).find(x=>String(x.t?.id)===String(r.t.id));
  const gpsTime=r.loc?.timestamp||r.loc?.recorded_at||r.loc?.created_at||"";
  const gpsHasCoords=r.loc?.latitude!=null&&r.loc?.longitude!=null&&Number(r.loc.latitude)!==0;
  // Prefer the newest real observation; FASTag represents a toll crossing, not continuous GPS.
  const useFastag=!!fastag?.time&&(!gpsHasCoords||new Date(fastag.time).getTime()>new Date(gpsTime||0).getTime());
  const fastagPlace=clean(fastag?.geo?.label)&&fastag.geo.label!=="Location unavailable"?fastag.geo.label:"";
  const current=useFastag?(fastagPlace||`${fastag.lat.toFixed(5)}, ${fastag.lng.toFixed(5)}`)
    : (gpsHasCoords?(clean(r.loc?.location)||`${Number(r.loc.latitude).toFixed(5)}, ${Number(r.loc.longitude).toFixed(5)}`)
      :(r.loc?.location||r.trip?.current_location||"—"));
  const eta=r.trip?.expected_arrival_date?`${fmt(r.trip.expected_arrival_date)}${r.trip.expected_arrival_time?" "+clean(r.trip.expected_arrival_time).slice(0,5):""}`:"—";
  const gps=useFastag?"FASTag":(gpsHasCoords?"GPS":(current!=="—"?"MANUAL":"—"));
  const last=useFastag?fmtDT(fastag.time):(gpsTime?fmtDT(gpsTime):"—");
   return `<tr tabindex="0" data-id="${esc(r.t.id)}" onclick="window.EktaTracking.selectTruck('${esc(r.t.id)}')" ondblclick="window.EktaTracking.openTruck('${esc(r.t.id)}')" onkeydown="window.EktaTracking.rowKey(event,'${esc(r.t.id)}')">
   <td><span title="Zone from stored place or approximate offline coordinates; origin/history fallback" class="zone et-zone-${esc(clean(r.truckZone).toLowerCase())}">${esc(r.truckZone||"—")}</span></td>
   ${emptyView?`<td class="et-last-unload" title="${esc(lastUnloadingPoint(r.t.id))}"><span>${esc(lastUnloadingPoint(r.t.id))}</span></td>`:""}
   <td class="et-truck-avatar-cell">${trackingTruckDriverAvatar(r)}</td>
   <td class="et-trip-internal">${esc(r.trip?.trip_number||"—")}</td>
   <td class="et-party-cell">${esc(r.p?.name||"—")}${r.trip?`<div class="et-party-pending"><button type="button" class="et-billing-edit" onclick="event.stopPropagation();window.EktaTracking.openPendingProgram('${esc(r.trip.id)}')">✎ Edit Pending</button></div>`:""}</td>
   <td><span class="et-party-kind ${r.p?(isBillingClient(r.p)?"billing":"transporter"):""}">${r.p?(isBillingClient(r.p)?"BILLING":"TRANSPORTER"):"—"}</span></td>
   <td class="et-route-cell">${r.status==="EMPTY"?`<input class="et-empty-from-input" data-truck-id="${esc(r.t.id)}" aria-label="Available From for ${esc(r.t.truck_number)}" value="${esc(emptyFromValue(r.t.id))}" placeholder="Enter From" onclick="event.stopPropagation()" onkeydown="event.stopPropagation()" onchange="window.EktaTracking.saveEmptyFrom('${esc(r.t.id)}',this.value)" />`: `${esc(r.trip?.from_location||r.trip?.loading_point||"—")}${r.trip?.to_location||r.trip?.destination?'<span class="et-route-arrow" aria-hidden="true">→</span>':''}`}</td>
   <td class="et-route-cell">${esc(r.trip?.to_location||r.trip?.destination||"—")}</td>
   <td><div class="et-stage-actions">${r.trip&&r.status==="PROGRAM"?`<button type="button" class="et-stage-cancel" title="Cancel Program" onclick="event.stopPropagation();window.EktaTracking.cancelProgram('${esc(r.trip.id)}')">✕</button>`:""}<button type="button" class="et-breakdown-btn ${truckBreakdown(r.t.id)?"et-breakdown-active":""}" title="${truckBreakdown(r.t.id)?"Breakdown active — see Live Alerts":"Work / Breakdown"}" onclick="event.stopPropagation();window.EktaTracking.startTruckBreakdown('${esc(r.t.id)}')">🔧</button><span class="et-status-stack">${badge(r.status,truckBreakdown(r.t.id)?false:r.alert,!!truckBreakdown(r.t.id))}${etStatusTimer(r)}</span>${r.trip&&r.status==="PROGRAM"&&(!r.trip.party_id||!r.trip.driver_id||getNote(r.trip.notes,"PROGRAM_DETAILS_PENDING")==="YES")?'<span class="et-program-pending-pill">PENDING</span>':""}${r.status==="EMPTY"?`<button type="button" class="et-add-program" onclick="event.stopPropagation();window.EktaTracking.openQuickProgram('${esc(r.t.id)}')">＋ Add Program</button>`:""}${r.trip&&["PROGRAM","RUNNING","REPORTING"].includes(r.status)?`<button type="button" class="et-stage-next et-stage-${r.status.toLowerCase()}" title="Move to next stage" onclick="event.stopPropagation();window.EktaTracking.quickNextStage('${esc(r.trip.id)}')">➜</button>`:""}</div></td>
   <td>
      <div class="et-location-wrap">
        <span class="et-location-text">${esc(current)}</span>
        ${r.trip?`<button class="et-location-edit" onclick="event.stopPropagation();window.EktaTracking.openManualLocation('${esc(r.t.id)}')">✏ Edit</button>`:""}
      </div>
    </td>
   <td><button type="button" class="et-source-map-btn" title="Show only this truck on a small map" onclick="event.stopPropagation();window.EktaTracking.openSingleTruckLocation('${esc(r.t.id)}','${esc(gps)}')">${esc(gps)} <span aria-hidden="true">⌖</span></button></td>
   <td>${esc(last)}<div style="margin-top:5px">${action(r)}</div><div class="et-last-update-back">${r.trip&&["RUNNING","REPORTING","EMPTY"].includes(r.actualStage)?`<button type="button" class="et-stage-back" title="Undo last stage" onclick="event.stopPropagation();window.EktaTracking.undoTripStage('${esc(r.trip.id)}')">↶ BACK</button>`:""}${!r.trip&&r.status==="EMPTY"&&selectedTrackingDate()===today()&&lastCompletedTripForUndo(r.t.id)?`<button type="button" class="et-stage-back" title="Return last completed trip to REPORTING" onclick="event.stopPropagation();window.EktaTracking.undoTripStage('${esc(lastCompletedTripForUndo(r.t.id).id)}')">↶ BACK TO REPORTING</button>`:""}</div></td>
   </tr>`;
 }).join(""):`<tr><td colspan="${emptyView?12:11}" style="padding:30px;text-align:center" class="muted">No Tracking records found.</td></tr>`;
 if(etScrollWrap){etScrollWrap.scrollTop=etSavedTop;etScrollWrap.scrollLeft=etSavedLeft;}
 cards();alerts();if(!selectedMap&&data[0])selectMap(data[0]);
}

const expandedEwayTrips=new Set();
function toggleEwayBills(tripId){
 const key=String(tripId);
 if(expandedEwayTrips.has(key))expandedEwayTrips.delete(key);
 else expandedEwayTrips.add(key);
 render();
}
function ewayCountdown(b){
 const expiry=b?.valid_until?new Date(b.valid_until):null;
 if(!expiry||isNaN(expiry.getTime()))return "Expiry missing";
 const diff=expiry.getTime()-Date.now();
 if(diff<=0)return "Expired";
 const hours=Math.floor(diff/3600000),mins=Math.floor((diff%3600000)/60000);
 return `${hours}h ${mins}m left`;
}
function ewayCell(r){
 if(!r.trip)return '<span class="et-eway-state et-eway-pending">No active trip</span>';
 const id=esc(r.trip.id),list=billsForTrip(r.trip.id);
 const expanded=expandedEwayTrips.has(String(r.trip.id));
 const overall=ewayTripOverallStatus(r.trip);
 const cls=overall==='EXPIRED'?'expired':overall==='WARNING'?'warning':overall==='OK'?'ok':'pending';
 const summary=list.length?`${list.length} E-Way Bill${list.length===1?'':'s'}`:'No E-Way Bill';
 const details=expanded?`<div class="et-eway-list">${list.map((b,i)=>{
   const status=ewayBillStatus(b),tone=status==='EXPIRED'?'expired':status==='WARNING'?'warning':status==='OK'?'ok':'pending';
   return `<div class="et-eway-item"><div class="et-eway-item-top"><strong>Bill ${i+1}: ${esc(b.eway_bill_number||'—')}</strong><span class="et-eway-state et-eway-${tone}">${esc(ewayCountdown(b))}</span></div><div>Bill Date: ${esc(fmtDT(b.eway_bill_date||b.valid_from))}</div><div>Expiry: ${esc(fmtDT(b.valid_until))}</div><button type="button" class="et-eway-btn" onclick="event.stopPropagation();window.EktaTracking.openEwayEdit('${id}','${esc(b.id)}')">✎ Edit</button></div>`;
 }).join('')||'<div class="et-eway-empty">No bills entered for this trip.</div>'}
 <button type="button" class="et-eway-btn et-eway-add" onclick="event.stopPropagation();window.EktaTracking.openEwayEdit('${id}','')">＋ Add Another E-Way Bill</button></div>`:'';
 return `<div class="et-eway-cell"><button type="button" class="et-eway-toggle" aria-expanded="${expanded}" onclick="event.stopPropagation();window.EktaTracking.toggleEwayBills('${id}')"><span>${esc(summary)}</span><span class="et-eway-state et-eway-${cls}">${overall==='PENDING'?'Pending':overall==='EXPIRED'?'Expired':overall==='WARNING'?'Expiry ≤ 8h':'Valid'}</span><span aria-hidden="true">${expanded?'▴':'▾'}</span></button>${details}</div>`;
}

function badge(s,a,isBreakdown=false){const c={PROGRAM:"b-program",LOADING:"b-loading",RUNNING:"b-running",REPORTING:"b-reporting",EMPTY:"b-empty",NO_DRIVER:"b-no-driver",CANCELLED:"b-cancel"}[s]||"b-cancel";return `<span class="et-badge ${c}${isBreakdown?" et-badge-breakdown":""}">${esc(s==="EMPTY"?"EMPTY (Available)":(s==="NO_DRIVER"?"NO DRIVER":s))}${a?" ⚠":""}</span>`}
function action(r){if(r.status==="NO_DRIVER")return `<button class="action" onclick="event.stopPropagation();window.EktaTracking.openTruck('${esc(r.t.id)}')">View</button>`;if(r.status==="PROGRAM")return `<button class="action" onclick="event.stopPropagation();window.EktaTracking.openTripAction('${esc(r.trip.id)}')">Open Program</button>`;if(r.status==="LOADING")return `<button class="action" onclick="event.stopPropagation();window.EktaTracking.openTripAction('${esc(r.trip.id)}')">Enter LR</button>`;if(r.status==="RUNNING")return `<button class="action" onclick="event.stopPropagation();window.EktaTracking.openTripAction('${esc(r.trip.id)}')">Mark Reporting</button>`;if(r.status==="REPORTING")return `<button class="action" onclick="event.stopPropagation();window.EktaTracking.openTripAction('${esc(r.trip.id)}')">Complete</button>`;if(r.status==="EMPTY")return `<button class="action" onclick="event.stopPropagation();window.EktaTracking.openProgramForTruck('${esc(r.t.id)}')">New Program</button>`;return `<button class="action" onclick="event.stopPropagation();window.EktaTracking.openTruck('${esc(r.t.id)}')">View</button>`}
function updateSelectedStatusCard(){
 document.querySelectorAll('#trackingModule .cards .card[data-tracking-filter]').forEach(card=>{
  const active=!!filterStatus && card.dataset.trackingFilter===filterStatus;
  card.classList.toggle('et-status-selected',active);
  card.setAttribute('aria-pressed',String(active));
  card.setAttribute('tabindex','0');
 });
}
function cards(){
 updateSelectedStatusCard();
 const d=displayedRowsModel(),c=s=>d.filter(x=>x.status===s).length+mainMarketRows().filter(x=>x.status===s).length,h=historyCounts();
 $("etNProgram").textContent=c("PROGRAM");
 $("etNRunning").textContent=c("RUNNING");
 $("etNReporting").textContent=c("REPORTING");
 $("etNEmpty").textContent=c("EMPTY");
 $("etNNoDriver").textContent=d.filter(x=>!x.d).length;
 $("etNDelay").textContent=d.filter(x=>x.delay).length;
 $("etNAlerts").textContent=d.reduce((n,x)=>n+(!x.d?1:0)+(x.delay?1:0)+(x.alert?1:0),0)+driverRequests.length+rowsModel().filter(r=>r.trip).reduce((n,r)=>n+billsForTrip(r.trip.id).filter(b=>["WARNING","EXPIRED"].includes(ewayBillStatus(b))).length,0);
 if($("etNCompleted"))$("etNCompleted").textContent=h.completed;
 if($("etNCancelled"))$("etNCancelled").textContent=h.cancelled;
}
function alerts(){
 const a=[];

 rowsModel().forEach(r=>{
  if(r.trip&&statusOf(r.trip)==="PROGRAM"){
   const t=r.trip, pending=[];
   if(!t.party_id||getNote(t.notes,"AI_PENDING_BRANCH")==="YES")pending.push("🟠 Branch");
   if(!activeDriver(t.truck_id)||!t.driver_id)pending.push("🔴 Driver");
   if(getNote(t.notes,"FREIGHT_ENTERED_AT_PROGRAM")==="NO"&&getNote(t.notes,"FREIGHT_FINAL_ENTERED")!=="YES")pending.push("🔴 Freight");
   if(!t.lr_date&&!t.start_date)pending.push("🟡 LR");
   if(getNote(t.notes,"BILLING_CONFIRMATION")!=="CONFIRMED")pending.push("🟣 Billing");
   if(pending.length)a.push(`<div class="et-alert"><b>${esc(r.t.truck_number)}</b> — Details Pending<br>${pending.map(x=>x.replace(/[🔴🟠🟡🟣]/gu,"•")).join(" • ")}<br><button type="button" class="et-billing-edit" onclick="window.EktaTracking.openPendingProgram('${esc(t.id)}')">✎ Edit Full Program</button> <button type="button" class="et-billing-edit" onclick="window.EktaTracking.cancelProgram('${esc(t.id)}')">✕ Cancel Program</button></div>`);
  }
  if(r.trip){billsForTrip(r.trip.id).filter(b=>['WARNING','EXPIRED'].includes(ewayBillStatus(b))).forEach(b=>{a.push(`<div class="et-alert">⏰ <b>${esc(r.t.truck_number)}</b> • E-Way ${esc(b.eway_bill_number||'')}<br>${ewayBillStatus(b)==='EXPIRED'?'EXPIRED':'Expires within 8 hours'} — ${esc(fmtDT(b.valid_until))} • ${esc(ewayRemaining(b.valid_until))}</div>`);});}
  if(!r.d)a.push(`<div class="et-alert">⚠ <b>${esc(r.t.truck_number)}</b><br>No active driver assigned. Open Program Pending to assign.</div>`);
  if(r.delay)a.push(`<div class="et-alert">🔴 <b>${esc(r.trip?.trip_number||"Trip")}</b><br>Fixed route time exceeded.</div>`);
  if(r.alert&&!activeBreakdown(r.trip))a.push(`<div class="et-alert">⚠ <b>${esc(r.t.truck_number)}</b><br>Accident / emergency alert.</div>`);
 });
 trips.forEach(t=>{
  const b=activeBreakdown(t);if(!b)return;
  const tr=truck(t.truck_id);
  a.push(`<div class="et-alert et-breakdown-alert"><strong>🔧 Vehicle Breakdown — ${esc(tr?.truck_number||"Unknown truck")}</strong><br>Started: ${esc(fmtDT(b.started_at))}<br>Elapsed: <strong data-breakdown-start="${esc(b.started_at)}">${esc(breakdownDuration(b.started_at))}</strong>${b.reason?`<br>Reason: ${esc(b.reason)}`:""}<br><button type="button" class="et-billing-edit" onclick="window.EktaTracking.resolveBreakdown('${esc(t.id)}')">✓ Mark Repaired</button></div>`);
 });
 const bellItems=$("etBellItems"),bellCount=$("etBellCount");
 if(bellItems){const visible=etDismissibleAlerts(a);bellItems.dataset.allAlerts=visible.join("");bellItems.dataset.breakdownAlerts=a.filter(x=>x.includes("et-breakdown-alert")).join("");bellItems.dataset.appAlerts=[...programRequests.map(programRequestCard),...driverRequests.map(driverRequestCard)].join("");renderHeaderNotificationItems($("etBellPanel")?.dataset.mode);}
 const appCount=$("etAppNotifyCount");if(appCount)appCount.textContent=String(programRequests.length+driverRequests.length);
 if(bellCount)bellCount.textContent=String(etDismissibleAlerts(a).length);
 if($("etNAlerts"))$("etNAlerts").textContent=String(new Set(trips.filter(t=>!!activeBreakdown(t)).map(t=>String(t.truck_id))).size);
 updateBreakdownTimers();

}

/* ========================= 7. FILTERS ======================= */
function setStatusFilter(s){$("etAppNotifyBtn")?.setAttribute("aria-expanded","false");$("etBellPanel")?.classList.remove("show");$("etBellBtn")?.setAttribute("aria-expanded","false");rememberTrackingCard(clean(s).toUpperCase()==="ALL"?"":s);render()}
function resetFilters(){rememberTrackingCard("");$("etSearch").value="";if($("etPartySearch"))$("etPartySearch").value="";if($("etFromSearch"))$("etFromSearch").value="";if($("etToSearch"))$("etToSearch").value="";$("etStatusFilter").value="";$("etZoneFilter").value="";$("etDriverFilter").value="";render()}
function shiftDate(n){const input=$("etDate");if(!input)return;const d=new Date((input.value||today())+"T00:00:00");d.setDate(d.getDate()+n);input.value=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;render()}
function setToday(){if($("etDate"))$("etDate").value=today();rememberTrackingCard("");if($("etStatusFilter"))$("etStatusFilter").value="";render()}
function populateDrivers(){const x=$("etDriverFilter");if(!x)return;const cur=x.value;x.innerHTML=`<option value="">All Drivers</option>`+drivers.filter(d=>clean(d.status||"Active").toLowerCase()!=="inactive").sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""))).map(d=>`<option value="${esc(d.id)}">${esc(d.name||d.driver_code||"Driver")}</option>`).join("");x.value=cur}
function viewAllTracking(){
 rememberTrackingCard("");
 if($("etSearch"))$("etSearch").value="";
 if($("etPartySearch"))$("etPartySearch").value="";
 if($("etFromSearch"))$("etFromSearch").value="";if($("etToSearch"))$("etToSearch").value="";
 if($("etStatusFilter"))$("etStatusFilter").value="";
 if($("etZoneFilter"))$("etZoneFilter").value="";
 if($("etDriverFilter"))$("etDriverFilter").value="";
 if($("etDate"))$("etDate").value=today();
 selectedMap=null;render();
 $("etRows")?.closest(".tablewrap")?.scrollTo({top:0,left:0,behavior:"smooth"});
}

/* ========================= 8. PROGRAM ======================= */
// Optional multi-stop destinations. Existing single-stop trips remain unchanged.
function toggleSecondDestination(mode){
 const wrap=$(mode==="quick"?"etQuickSecondWrap":"etPSecondWrap");
 if(!wrap)return;
 const opening=wrap.style.display==="none";
 wrap.style.display=opening?"block":"none";
 if(!opening){const field=$(mode==="quick"?"etQuickSecond":"etPSecond");if(field)field.value="";}
}
function secondDestination(mode){
 const wrap=$(mode==="quick"?"etQuickSecondWrap":"etPSecondWrap");
 return wrap?.style.display!=="none"?clean($(mode==="quick"?"etQuickSecond":"etPSecond")?.value):"";
}
async function saveTripStops(tripId,stops){
 // No freight, POD or E-Way data is duplicated here. Existing LR/POD workflow stays intact.
 const rows=stops.map((destination,i)=>({trip_id:tripId,stop_number:i+1,destination}));
 const existing=await S.from("trip_destinations").select("id,stop_number").eq("trip_id",tripId);
 if(existing.error)throw existing.error;
 for(const row of rows){
  const old=(existing.data||[]).find(x=>x.stop_number===row.stop_number);
  const result=old?await S.from("trip_destinations").update({destination:row.destination}).eq("id",old.id):await S.from("trip_destinations").insert(row);
  if(result.error)throw result.error;
 }
 // Do not delete stop rows automatically: they may already be linked to LR/POD.
 if((existing.data||[]).some(x=>x.stop_number>rows.length))throw new Error("Extra existing stops were retained for safety. Review them before removing any destination.");
}
let quickProgramTruckId=null;
let quickProgramPartyId=null;
function searchQuickProgramParty(){
 const input=$("etQuickParty"),box=$("etQuickPartySuggestions");
 if(!input||!box)return;
 quickProgramPartyId=null;
 const q=clean(input.value);
 if(!q){box.innerHTML="";box.classList.remove("show");return;}
 const matches=parties.filter(p=>clean(p.status||"Active").toLowerCase()!=="inactive")
  .filter(p=>partySearchMatch(p,q))
  .sort((a,b)=>partySearchRank(b,q)-partySearchRank(a,q)||clean(a.party_code).localeCompare(clean(b.party_code))||clean(a.city).localeCompare(clean(b.city))).slice(0,30);
 box.innerHTML=matches.map(p=>`<div class="suggestion" data-id="${esc(p.id)}"><b>${esc(p.party_code||"—")} — ${esc(p.name||"")}</b><span>${esc(p.party_type||"")} • ${esc(p.zone||"—")} • ${esc(p.city||"")}</span></div>`).join("");
 box.classList.toggle("show",matches.length>0);
 box.dataset.activeIndex="-1";
 box.querySelectorAll(".suggestion").forEach(el=>el.addEventListener("click",()=>{
  const p=party(el.dataset.id);if(!p)return;
  quickProgramPartyId=p.id;
  input.value=`${p.party_code||""} — ${p.name||""}`;
  box.classList.remove("show");
 }));
}
// Keyboard navigation for EMPTY -> Add Program quick party search (distinct from etPParty).
function quickProgramPartyKeydown(e){
 if(!["ArrowDown","ArrowUp","Enter","Escape"].includes(e.key))return;
 const box=$("etQuickPartySuggestions");
 if(!box?.classList.contains("show"))return;
 const items=Array.from(box.querySelectorAll(".suggestion"));
 if(!items.length)return;
 e.preventDefault();
 e.stopImmediatePropagation();
 if(e.key==="Escape"){
  box.classList.remove("show");box.dataset.activeIndex="-1";return;
 }
 let index=Number.parseInt(box.dataset.activeIndex??"-1",10);
 if(!Number.isInteger(index)||index< -1||index>=items.length)index=-1;
 if(e.key==="Enter"){
  items[index<0?0:index].click();return;
 }
 index=e.key==="ArrowDown"?Math.min(index+1,items.length-1):(index<0?items.length-1:Math.max(0,index-1));
 box.dataset.activeIndex=String(index);
 items.forEach((item,i)=>{
  item.classList.toggle("et-key-active",i===index);
  item.setAttribute("aria-selected",String(i===index));
 });
 const active=items[index];
 const top=active.offsetTop-items[0].offsetTop;
 if(top<box.scrollTop)box.scrollTop=top;
 else if(top+active.offsetHeight>box.scrollTop+box.clientHeight)
  box.scrollTop=top+active.offsetHeight-box.clientHeight;
}
function openQuickProgram(id){
 const t=truck(id);if(!t)return;
 if(activeTrip(id))return alertUser("This truck already has an active trip.");
 quickProgramTruckId=id;
 quickProgramPartyId=null;
 $("etQuickParty").value="";
 $("etQuickPartySuggestions").classList.remove("show");
 $("etQuickProgramTruck").textContent=t.truck_number||"Truck";
 $("etQuickFrom").value=emptyFromValue(id);$("etQuickTo").value="";$("etQuickSecond").value="";$("etQuickSecondWrap").style.display="none";
 $("etQuickProgramModal").classList.add("show");
 setTimeout(()=>$('etQuickParty')?.focus(),50);
}
function closeQuickProgram(){quickProgramTruckId=null;$("etQuickProgramModal")?.classList.remove("show")}
function continueQuickProgram(e){
 e?.preventDefault();
 const id=quickProgramTruckId,from=clean($("etQuickFrom")?.value),to=clean($("etQuickTo")?.value),second=secondDestination("quick");
 if(second&&!to)return alertUser("Enter Destination 1 before Destination 2.");
 const chosenParty=quickProgramPartyId?party(quickProgramPartyId):null;
 if(!id)return false;
 closeQuickProgram();
 // Existing program creation requires party and other details; never insert an incomplete trip.
 openProgramForTruck(id);
 if(!$("etProgramModal")?.classList.contains("show"))return false;
 $("etPLoad").value=from;$("etPTo").value=to;
 if(second){$("etPSecondWrap").style.display="block";$("etPSecond").value=second;}
 if(chosenParty){
  selectedParty=chosenParty;
  $("etPParty").value=`${chosenParty.party_code||""} — ${chosenParty.name||""}`;
  $("etPPartyType").value=chosenParty.party_type||"";
  loadProgramPartyRates();
 }
 return false;
}
// Pre-fill From with this vehicle's last completed unloading destination.
// This is a form default only; office staff may edit it before saving.
function defaultProgramLoadingPoint(truckId){
 const point=lastUnloadingPoint(truckId);
 return emptyFromValue(truckId);
}
function fillProgramLoadingPoint(truckId){
 const field=$("etPLoad");
 if(field)field.value=defaultProgramLoadingPoint(truckId);
}
function openProgram(){setProgramRequestContext(null);resetProgram();$("etProgramModal").classList.add("show");setTimeout(()=>$('etPTruck')?.focus(),50)}
function openProgramForTruck(id){const t=truck(id);if(!t)return;if(activeTrip(id))return alertUser("This truck already has an active trip.");resetProgram();selectedTruck=t;$("etPTruck").value=t.truck_number||"";fillProgramLoadingPoint(t.id);syncFleetProgramCategory();$("etProgramModal").classList.add("show");setTimeout(()=>$('etPParty')?.focus(),50)}
function resetProgram(){etChargeFill();programEditTripId=null;selectedTruck=null;selectedParty=null;$("etPTruck").value="";$("etPDate").value=today();$("etPParty").value="";$("etPPartyType").value="";$("etPLoad").value="";$("etPTo").value="";$("etPSecond").value="";$("etPSecondWrap").style.display="none";$("etPRevenue").value="";$("etPRemark").value="";["etProgramCategory","etProgramHaier","etProgramWeight"].forEach(id=>{if($(id))$(id).value=""});programRates=[];updateProgramPartyFields();syncFleetProgramCategory();$("etTruckSuggestions").classList.remove("show");$("etPartySuggestions").classList.remove("show")}
// Fresh server check before each new Program insert. This is a client-side
// safeguard; simultaneous requests still require a database-side constraint.
async function assertNoActiveProgramInSupabase(truckId){
 const {data,error}=await S.from(T.trips)
  .select("id,trip_number,trip_status")
  .eq("truck_id",truckId)
  .or("trip_status.is.null,trip_status.not.in.(Completed,Cancelled)")
  .limit(1);
 if(error)throw new Error("Could not verify current truck trips: "+error.message);
 if(data?.length)throw new Error("Duplicate Program blocked: this truck already has an active trip ("+(data[0].trip_number||data[0].id)+"). Refresh Tracking.");
}
// Translate database duplicate-active-trip rejection into a staff-friendly warning.
// PostgreSQL 23505 may also mean a duplicate trip_number; only label our
// dedicated truck index as an active-program conflict.
function etProgramSaveError(err,vehicle){
 const message=clean(err?.message||err||"Database error");
 const detail=clean(err?.details);
 const constraint=clean(err?.constraint);
 const combined=[message,detail,constraint].join(" ");
 const duplicateActive=err?.code==="23505"&&/trips_one_active_trip_per_truck_idx/i.test(combined);
 const precheckConflict=/^Duplicate Program blocked:/i.test(message);
 if(duplicateActive||precheckConflict){
  const vehicleLabel=clean(vehicle)||"Selected vehicle";
  return `PROGRAM ALREADY ACTIVE\nVehicle: ${vehicleLabel}\n\nThis vehicle already has an active trip (PROGRAM / LOADING / RUNNING / REPORTING).\nComplete or cancel the existing trip before creating another Program.\nRefresh Tracking to see the current status.`;
 }
 if(err?.code==="23505")return `Program was NOT saved for ${clean(vehicle)||"this vehicle"}: a duplicate database value was detected. Refresh Tracking and check the existing Trip. (${message})`;
 return message;
}
let etProgramSaving=false;
async function saveProgram(e){
 e.preventDefault();
 if(etProgramSaving)return false;
 if(!selectedTruck)return alertUser("Select an EMPTY truck.");
 if(!programEditTripId&&activeTrip(selectedTruck.id))return alertUser("This truck already has an active trip.");
 const d=activeDriver(selectedTruck.id);
 if(!d&&!programEditTripId)console.warn("[EKTA] Saving Program with driver pending");
 // Party may be assigned later; the Program remains pending until completed.
 const lp=clean($("etPLoad").value),firstTo=clean($("etPTo").value),secondTo=secondDestination("program"),to=secondTo||firstTo,pd=$("etPDate").value||today(),a=activeAssignment(selectedTruck.id);
 if(secondTo&&!firstTo)return alertUser("Enter Destination 1 before Destination 2.");
 let revInput=clean($("etPRevenue").value);
 if(!revInput&&selectedParty&&isBillingClient(selectedParty)&&!isHaierBillingParty(selectedParty)){
  const rate=await findProgramRate(selectedParty,selectedTruck,lp,to,pd);
  if(rate){revInput=String(rate.rate);$("etPRevenue").value=revInput}
 }
 const rev=revInput===""?0:num(revInput);
 // Both locations may be confirmed after LR / bill arrives.
 let notes=programEditTripId?(clean(trips.find(x=>String(x.id)===String(programEditTripId))?.notes)):"";
 notes=clean(notes.replace(/\[TRACKING:[^\]]*\]/gi, "").trim()+" "+(clean(trips.find(x=>String(x.id)===String(programEditTripId))?.notes).match(/\[TRACKING:[^\]]*\]/gi)||[]).join(" ")).trim();
 const remarks=clean($("etPRemark").value);
 notes=clean(remarks+" "+(notes.match(/\[TRACKING:[^\]]*\]/gi)||[]).join(" "));
 if(!programEditTripId){notes=putNote(notes,"STAGE","PROGRAM");notes=etStampStage(notes,"PROGRAM");}
 notes=putNote(notes,"PROGRAM_DETAILS_PENDING",(!selectedParty||!d||!revInput||!lp||!to)?"YES":"NO");
 notes=putNote(notes,"HAIER_BILLING_ARRANGEMENT",$("etProgramHaier")?.value||"PENDING");
 notes=putNote(notes,"PROGRAM_RATE_CATEGORY",$("etProgramCategory")?.value||"PENDING");
 notes=putNote(notes,"TRANSPORTER_WEIGHT_TON",$("etProgramWeight")?.value||"PENDING");
 // Freight entered at PROGRAM is provisional until LR verification.
 // Keep numeric zero for compatibility with existing Supabase numeric constraints.
 notes=putNote(notes,"FREIGHT_CONFIRMATION","PENDING_LR");
 notes=putNote(notes,"FREIGHT_ENTERED_AT_PROGRAM",revInput===""?"NO":"YES");
 const base={trip_number:`ET-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}`,truck_id:selectedTruck.id,driver_id:d?.id||null,assignment_id:a?.id||null,party_id:selectedParty?.id||null,from_location:lp,to_location:to,loading_point:lp,destination:to,program_date:pd,freight_amount:rev,revenue:rev,trip_status:"Planned",start_date:null,current_location:lp,notes};
 const requestId=currentProgramRequestId;
 etProgramSaving=true;
 const saveButton=document.querySelector('#etProgramModal .et-program-save');
 if(saveButton){saveButton.disabled=true;saveButton.textContent='Saving…';}
 try{
  if(!programEditTripId)await assertNoActiveProgramInSupabase(selectedTruck.id);
  let payload={...base,tracking_status:"PROGRAM"};
  let r;
  if(programEditTripId){
   const fresh=await S.from(T.trips).select('party_id,transporter_working,notes').eq('id',programEditTripId).single();if(fresh.error)throw fresh.error;
   const old=fresh.data.transporter_working, original=trips.find(t=>String(t.id)===String(programEditTripId));
   if(JSON.stringify(old??null)!==JSON.stringify(original?.transporter_working??null)||fresh.data.notes!==original?.notes)throw Error('Trip changed; refresh and reopen before saving');
   const patch={party_id:payload.party_id,driver_id:payload.driver_id,from_location:lp,to_location:to,loading_point:lp,destination:to,program_date:pd,freight_amount:rev,revenue:rev,notes};
   if(etIsTransporter(selectedParty))patch.transporter_working={...(old||{}),...etChargeRead()};
   else if(etChargeKeys.some(k=>Number(old?.['charge_'+k]||0)>0))throw Error('Clear transporter charges before changing party type');
   let q=S.from(T.trips).update(patch).eq('id',programEditTripId);q=old==null?q.is('transporter_working',null):q.eq('transporter_working',JSON.stringify(old));q=fresh.data.notes==null?q.is('notes',null):q.eq('notes',fresh.data.notes);r=await q.select().single();
  }else{if(etIsTransporter(selectedParty))base.transporter_working=etChargeRead();payload={...base,tracking_status:'PROGRAM'};r=await S.from(T.trips).insert(payload).select().single();}
  if(!programEditTripId&&r.error&&(r.error.code==="23514"||clean(r.error.message).toLowerCase().includes("tracking_status"))){
   console.warn("[EKTA TRACKING] PROGRAM status constraint fallback used.");
   payload={...base,tracking_status:"LOADING"};
   r=await S.from(T.trips).insert(payload).select().single();
  }
  if(r.error)throw r.error;
  let destinationWarning="";
  if(firstTo){
   try{await saveTripStops(r.data.id,secondTo?[firstTo,secondTo]:[firstTo]);}
   catch(stopError){console.error("[EKTA] Destination save incomplete",stopError);destinationWarning="\nWARNING: Trip saved, but destination records were not fully saved: "+stopError.message;}
  }
  if(!programEditTripId){const tu=await S.from(T.trucks).update({status:"On Trip"}).eq("id",selectedTruck.id);
  if(tu.error)console.warn("[EKTA TRACKING] Truck PROGRAM status warning:",tu.error);}

  let requestWarning="";
  if(requestId){
   try{await completeDriverProgramRequest(requestId)}
   catch(re){
    console.error("[EKTA TRACKING] Program saved but request completion failed:",re);
    requestWarning="\n\nProgram was saved, but the Driver Program Request could not be marked COMPLETED. Refresh and review the request.";
   }
  }

  setProgramRequestContext(null);
  closeModal("etProgramModal");
  clearTrackingSearchAfterSave();
  await loadAll();
  alertUser(programEditTripId?"Program updated successfully.":`Program saved to Programming List${getNote(notes,"PROGRAM_DETAILS_PENDING")==="YES"?" — PENDING":""}.\nTrip: ${base.trip_number}${requestWarning}${destinationWarning}`);
 }catch(err){
  console.error("[EKTA TRACKING] Program save failed:",err);
  alertUser("Program save failed: "+etProgramSaveError(err,selectedTruck?.truck_number));
 }finally{
  etProgramSaving=false;
  if(saveButton){saveButton.disabled=false;saveButton.textContent='✓ Save Program';}
 }
 return false;
}

/* ========================= 9. PROGRAM -> LOADING ========= */
function openProgramToLoading(t){selectedTrip=t;const tr=truck(t.truck_id);$("etLTruck").value=tr?.truck_number||"";$("etLTrip").value=t.trip_number||"";$("etLProgramDate").value=dateOnly(t.program_date);$("etLDate").value=t.loading_date||getNote(t.notes,"LOADING_DATE")||today();$("etLPoint").value=t.loading_point||t.from_location||"";updateLoadingAttention();$("etLoadingModal").classList.add("show")}
function updateLoadingAttention(){if(!selectedTrip)return;const d=$("etLDate").value;$("etLoadingAttention").innerHTML=`<div class="et-notice">Program Date: <b>${esc(fmt(selectedTrip.program_date))}</b> • Loading Date: <b>${esc(fmt(d))}</b> • Gap: <b>${daysBetween(selectedTrip.program_date,d)} day(s)</b></div>`}
async function confirmLoading(e){e.preventDefault();if(!selectedTrip)return false;const d=$("etLDate").value;if(!d)return alertUser("Loading Date is required.");let notes=clean(selectedTrip.notes)||"";notes=putNote(notes,"LOADING_DATE",d);notes=putNote(notes,"STAGE","LOADING");const payload={tracking_status:"LOADING",trip_status:"Planned",loading_date:d,current_location:selectedTrip.loading_point||selectedTrip.from_location||null,notes};try{const r=await S.from(T.trips).update(payload).eq("id",selectedTrip.id);if(r.error)throw r.error;await S.from(T.trucks).update({status:"LOADING"}).eq("id",selectedTrip.truck_id);closeModal("etLoadingModal");await loadAll();alertUser(`Trip ${selectedTrip.trip_number} moved to LOADING.`)}catch(err){console.error(err);alertUser("Loading stage update failed: "+err.message)}return false}

/* ========================= 10. LOADING -> RUNNING ========= */
function openLR(t){selectedTrip=t;const tr=truck(t.truck_id);const ld=t.loading_date||getNote(t.notes,"LOADING_DATE")||"";$("etLRTruck").value=tr?.truck_number||"";$("etLRTrip").value=t.trip_number||"";$("etLRProgram").value=dateOnly(t.program_date);$("etLRLoadingDate").value=ld;$("etLRDate").value=t.lr_date||getNote(t.notes,"LR_DATE")||dateOnly(t.start_date)||today();$("etLREway").value="";$("etLRDetention").value=t.detention_charge??0;$("etLRRemark").value=t.notes||"";$("etLRModal").classList.add("show")}
async function confirmLR(e){e.preventDefault();if(!selectedTrip)return false;const d=$("etLRDate").value;if(!d)return alertUser("LR Date is required.");let notes=clean($("etLRRemark").value)||selectedTrip.notes||"";notes=putNote(notes,"LR_DATE",d);notes=putNote(notes,"STAGE","RUNNING");notes=etStampStage(notes,"RUNNING");const payload={tracking_status:"RUNNING",trip_status:"In Transit",lr_date:d,start_date:d,current_location:selectedTrip.loading_point||selectedTrip.from_location||null,notes};if(Object.prototype.hasOwnProperty.call(selectedTrip,"detention_charge"))payload.detention_charge=parseAmount($("etLRDetention").value);try{const r=await S.from(T.trips).update(payload).eq("id",selectedTrip.id);if(r.error)throw r.error;const ew=clean($("etLREway").value);if(ew)await saveEwayFromLoading(selectedTrip,ew,d);await S.from(T.trucks).update({status:"RUNNING"}).eq("id",selectedTrip.truck_id);closeModal("etLRModal");await loadAll();alertUser(`Trip ${selectedTrip.trip_number} moved to RUNNING.`)}catch(err){console.error(err);alertUser("LR update failed: "+err.message)}return false}

/* ========================= 10. REPORTING ==================== */
function openReporting(t){selectedTrip=t;const tr=truck(t.truck_id);$("etRTruck").value=tr?.truck_number||"";$("etRTrip").value=t.trip_number||"";$("etRDate").value=t.reporting_date||getNote(t.notes,"REPORTING_DATE")||defaultUnloadingDateIST();$("etRDestination").value=t.destination||t.to_location||"";$("etReportingModal").classList.add("show")}
async function confirmReporting(e){e.preventDefault();if(!selectedTrip)return false;const d=$("etRDate").value;if(!d)return alertUser("Reporting Date is required.");let notes=selectedTrip.notes||"";notes=putNote(notes,"REPORTING_DATE",d);notes=putNote(notes,"STAGE","REPORTING");notes=etStampStage(notes,"REPORTING");const payload={tracking_status:"REPORTING",trip_status:"Delivered",reporting_date:d,current_location:selectedTrip.destination||selectedTrip.to_location||null,notes};try{const r=await S.from(T.trips).update(payload).eq("id",selectedTrip.id);if(r.error)throw r.error;await S.from(T.trucks).update({status:"REPORTING"}).eq("id",selectedTrip.truck_id);closeModal("etReportingModal");await loadAll();alertUser(`Trip ${selectedTrip.trip_number} moved to REPORTING.`)}catch(err){console.error(err);alertUser("Reporting update failed: "+err.message)}return false}

/* ========================= 11. UNLOADING ==================== */
// Unloading date default: before 11:00 IST use yesterday, otherwise today.
// Existing saved unloading dates always take precedence.
function defaultUnloadingDateIST(){
 const parts=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"}).formatToParts(new Date());
 const part=k=>parts.find(x=>x.type===k)?.value||"";
 const iso=`${part("year")}-${part("month")}-${part("day")}`;
 if(Number(part("hour"))>=11)return iso;
 const d=new Date(`${iso}T00:00:00Z`);d.setUTCDate(d.getUTCDate()-1);
 return d.toISOString().slice(0,10);
}
function openUnloading(t){
 selectedTrip=t;
 const tr=truck(t.truck_id);
 $("etUTruck").value=tr?.truck_number||"";
 $("etUTrip").value=t.trip_number||"";
 $("etUReporting").value=t.reporting_date||getNote(t.notes,"REPORTING_DATE")||"—";
 $("etUDate").value=dateOnly(t.unloading_date)||dateOnly(t.end_date)||defaultUnloadingDateIST();
 $("etUDetention").value=unloadingDetentionCharge(t);
 $("etUUnload").value=t.unloading_charge??0;
 $("etUOther").value=t.other_charge??0;
 $("etUNgt").value=t.ngt??0;
 $("etURemark").value=t.notes||"";
 updateUnloadingAttention();
 $("etUnloadingModal").classList.add("show");
}
function updateUnloadingAttention(){
 if(!selectedTrip)return;
 const r=selectedTrip.reporting_date||getNote(selectedTrip.notes,"REPORTING_DATE"),d=$("etUDate").value,gap=unloadingGraceDays(r,d);
 if(gap>0&&parseAmount($("etUDetention").value)<=0)$("etUDetention").value=1000;
 $("etUnloadingAttention").innerHTML=`<div class="et-notice">Reporting Date: <b>${esc(fmt(r))}</b> • Unloading Date: <b>${esc(fmt(d))}</b> • Unloading Detention: <b>${gap} day(s)</b> • Default charge if blank: <b>₹1,000</b></div>`;
}
// A new completed unloading invalidates any EMPTY From saved for the previous cycle.
// A later manual edit remains authoritative until the next completion.
async function resetEmptyFromAfterUnloading(truckId){
 // All vehicles: clear only this truck's previous-cycle EMPTY From after a
 // confirmed unloading. Never modify historical trips or other trucks.
 // Retry a transient request failure; verify the database response each time.
 let lastError;
 for(let attempt=0;attempt<2;attempt++){
  try{
   const result=await S.from(T.trucks).update({empty_from_location:null}).eq("id",truckId).select("id,empty_from_location").single();
   if(result.error)throw result.error;
   if(!result.data||String(result.data.id)!==String(truckId)||result.data.empty_from_location!==null)
    throw new Error("EMPTY From reset was not confirmed");
   const tr=truck(truckId);if(tr)tr.empty_from_location=null;
   return;
  }catch(err){lastError=err;}
 }
 throw lastError||new Error("EMPTY From reset failed");
}

async function confirmUnloading(e){
 e.preventDefault();
 if(!selectedTrip)return false;
 const d=$("etUDate").value;
 if(!d)return alertUser("Unloading Date is required.");
 const reporting=selectedTrip.reporting_date||getNote(selectedTrip.notes,"REPORTING_DATE");
 const unloadDays=unloadingGraceDays(reporting,d);
 let unloadDetCharge=parseAmount($("etUDetention").value);
 if(unloadDays>0&&unloadDetCharge<=0)unloadDetCharge=1000;
 let notes=clean($("etURemark").value)||selectedTrip.notes||"";
 notes=putNote(notes,"OTHER_CHARGE",num($("etUOther").value));
 notes=putNote(notes,"NGT",num($("etUNgt").value));
 notes=putNote(notes,"UNLOADING_DETENTION_DAYS",unloadDays);
 notes=putNote(notes,"UNLOADING_DETENTION_CHARGE",unloadDetCharge);
 notes=putNote(notes,"STAGE","EMPTY");notes=etStampStage(notes,"EMPTY");
 const payload={
  tracking_status:"EMPTY",trip_status:"Completed",unloading_date:d,end_date:d,
  current_location:selectedTrip.destination||selectedTrip.to_location||null,notes
 };
 if(Object.prototype.hasOwnProperty.call(selectedTrip,"unloading_charge"))payload.unloading_charge=num($("etUUnload").value);
 if(Object.prototype.hasOwnProperty.call(selectedTrip,"other_charge"))payload.other_charge=num($("etUOther").value);
 if(Object.prototype.hasOwnProperty.call(selectedTrip,"ngt"))payload.ngt=num($("etUNgt").value);
 try{
  const r=await S.from(T.trips).update(payload).eq("id",selectedTrip.id);
  if(r.error)throw r.error;
  await S.from(T.trucks).update({status:"AVAILABLE"}).eq("id",selectedTrip.truck_id);
  try{await resetEmptyFromAfterUnloading(selectedTrip.truck_id)}
  catch(resetErr){console.error("[EKTA] EMPTY From reset failed after unloading:",resetErr);alertUser("Trip completed, but old EMPTY From could not be reset: "+resetErr.message+". Please refresh and verify From.");}
  closeModal("etUnloadingModal");
  await loadAll();
  alertUser(`Trip ${selectedTrip.trip_number} completed.\nTruck is now EMPTY / AVAILABLE.`);
 }catch(err){
  console.error(err);
  alertUser("Unloading update failed: "+err.message);
 }
 return false;
}

/* Compact date-only lifecycle: date picker is the only action input. */
function quickDateForTrip(t,label,existing,useExisting=false){
 // Reporting / Unloading: 11:00 AM India-time cutoff. Keep LR / Loading default unchanged.
 const isArrivalDate=/^(Reporting Date|Unloading Date)$/.test(label);
 let base;
 if(isArrivalDate){
  base=defaultUnloadingDateIST();
 }else{
  const now=new Date();now.setHours(12,0,0,0);now.setDate(now.getDate()-1);
  base=[now.getFullYear(),String(now.getMonth()+1).padStart(2,"0"),String(now.getDate()).padStart(2,"0")].join("-");
 }
 const defaultHint=isArrivalDate?"Date (before 11 AM IST: yesterday; from 11 AM: today)":"Date (default: previous day)";
 return new Promise(resolve=>{
  const overlay=document.createElement("div");
  overlay.className="et-quick-date-overlay";
  overlay.innerHTML=`<div class="et-quick-date-box" role="dialog" aria-modal="true" aria-label="${esc(label)}"><div class="et-quick-date-title">${esc(label)}</div><label class="et-quick-date-sub" for="etQuickDateInput">${esc(defaultHint)}</label><input id="etQuickDateInput" class="et-quick-date-input" type="date" aria-label="${esc(label)}" value="${useExisting&&existing?dateOnly(existing):base}"><div class="et-quick-date-error" aria-live="polite"></div><div class="et-quick-date-actions"><button type="button" class="et-quick-date-cancel">Cancel</button><button type="button" class="et-quick-date-confirm">Confirm</button></div></div>`;
  document.body.appendChild(overlay);
  const input=overlay.querySelector(".et-quick-date-input"),error=overlay.querySelector(".et-quick-date-error");
  const finish=value=>{document.removeEventListener("keydown",onKey,true);overlay.remove();resolve(value);};
  const confirm=()=>{
   const date=input.value;
   if(!/^\d{4}-\d{2}-\d{2}$/.test(date)){error.textContent="Select a valid date.";return;}
   const d=new Date(date+"T12:00:00");
   if(Number.isNaN(d.getTime())||d.getFullYear()!==Number(date.slice(0,4))||d.getMonth()+1!==Number(date.slice(5,7))||d.getDate()!==Number(date.slice(8,10))){error.textContent="Invalid date.";return;}
   finish(date);
  };
  const onKey=e=>{if(e.key==="Escape"){e.preventDefault();finish(null);}else if(e.key==="Enter"){e.preventDefault();confirm();}};
  document.addEventListener("keydown",onKey,true);
  overlay.querySelector(".et-quick-date-cancel").addEventListener("click",()=>finish(null));
  overlay.querySelector(".et-quick-date-confirm").addEventListener("click",confirm);
  overlay.addEventListener("click",e=>{if(e.target===overlay)finish(null);});
  input.focus();
 });
}

async function quickNextStage(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return alertUser("Trip not found.");
 const stage=statusOf(t);let label,payload,truckStatus,notes=clean(t.notes);
 if(stage==="PROGRAM"||stage==="LOADING"){
  label="LR / Loading Date";
  const d=await quickDateForTrip(t,label,t.lr_date||t.loading_date||t.program_date||today());if(!d)return;
  notes=putNote(putNote(putNote(notes,"LR_DATE",d),"LOADING_DATE",d),"STAGE","RUNNING");notes=etStampStage(notes,"RUNNING");
  payload={trip_status:"In Transit",tracking_status:"RUNNING",loading_date:d,lr_date:d,start_date:d,notes};truckStatus="On Trip";
 }else if(stage==="RUNNING"){
  label="Reporting Date";
  const d=await quickDateForTrip(t,label,t.reporting_date||today());if(!d)return;
  const lr=dateOnly(t.lr_date||t.loading_date||t.start_date);if(lr&&d<lr)return alertUser("Reporting Date cannot be before LR Date.");
  notes=putNote(putNote(notes,"REPORTING_DATE",d),"STAGE","REPORTING");notes=etStampStage(notes,"REPORTING");
  payload={trip_status:"Delivered",tracking_status:"REPORTING",reporting_date:d,notes};truckStatus="On Trip";
 }else if(stage==="REPORTING"){
  label="Unloading Date";
  const d=await quickDateForTrip(t,label,t.unloading_date||t.end_date||"",true);if(!d)return;
  const rep=dateOnly(t.reporting_date);if(rep&&d<rep)return alertUser("Unloading Date cannot be before Reporting Date.");
  notes=putNote(putNote(notes,"UNLOADING_DETENTION_DAYS",unloadingGraceDays(rep,d)),"STAGE","EMPTY");notes=etStampStage(notes,"EMPTY");
  payload={trip_status:"Completed",tracking_status:"EMPTY",unloading_date:d,end_date:d,notes};truckStatus="Available";
 }else return;
 if(!window.confirm(`${truck(t.truck_id)?.truck_number||"Truck"}\n${label}: ${fmt(payload.lr_date||payload.reporting_date||payload.unloading_date)}\nConfirm status change?`))return;
 try{
  const result=await S.from(T.trips).update(payload).eq("id",t.id);if(result.error)throw result.error;
  const tr=await S.from(T.trucks).update({status:truckStatus}).eq("id",t.truck_id);
  if(tr.error)console.warn("[EKTA] Truck status update warning:",tr.error);
  if(stage==="REPORTING"){
   try{await resetEmptyFromAfterUnloading(t.truck_id)}
   catch(resetErr){console.error("[EKTA] EMPTY From reset failed after quick unloading:",resetErr);alertUser("Trip completed, but old EMPTY From could not be reset: "+resetErr.message+". Please refresh and verify From.");}
  }
  // The confirmed trip remains visible immediately in ALL without waiting for a full reload.
  Object.assign(t,payload);
  const localTruck=truck(t.truck_id);if(localTruck)localTruck.status=truckStatus;
  render();
  await loadAll();
 }catch(err){console.error("[EKTA] Quick stage change failed:",err);alertUser("Status update failed: "+(err.message||"Database error"));}
}

/* Operator correction: one step back; preserve original trip and its history. */
async function undoTripStage(id){
 const t=trips.find(x=>String(x.id)===String(id));
 if(!t)return alertUser("Trip not found. Refresh Tracking.");
 const from=statusOf(t),previous={EMPTY:"REPORTING",REPORTING:"RUNNING",RUNNING:"PROGRAM"}[from];
 if(!previous)return alertUser("Back is available only for EMPTY, REPORTING and RUNNING.");
 if(from==="EMPTY"&&String(lastCompletedTripForUndo(t.truck_id)?.id)!==String(t.id))return alertUser("Only the latest completed trip of an available truck can be returned to REPORTING.");
 // Refuse when there is evidence of billing or POD processing. Cross-module
 // references may exist outside Tracking; never silently remove them.
 const notes=clean(t.notes);
 if(from==="EMPTY" && /\[TRACKING:(?:INVOICE|BILL_GENERATED|BILL_SENT|BILLING_CONFIRMATION)=[^\]]+\]/i.test(notes)){
  return alertUser("This trip has billing/invoice markers. Verify linked accounting records before undoing completion.");
 }
 const vehicle=truck(t.truck_id)?.truck_number||"Truck";
 const message=`${vehicle} • ${t.trip_number||"Trip"}\n\n${from} → ${previous}\n\nOnly the incorrect stage dates/markers will be cleared. Original Program, LR, Party, Freight and other historical data remain.\n\nExisting POD records will remain untouched. If an invoice or ledger is linked, CANCEL and reconcile it first.\n\nConfirm BACK?`;
 if(!window.confirm(message))return;
 const latest=await S.from(T.trips).select("*").eq("id",t.id).single();
 if(latest.error||!latest.data)return alertUser("Could not verify current trip status. Please refresh.");
 if(statusOf(latest.data)!==from)return alertUser("Trip status changed. Refresh and try again.");
 if(from==="EMPTY"&&String(lastCompletedTripForUndo(t.truck_id)?.id)!==String(t.id))return alertUser("A newer trip exists. Refresh and verify before undoing.");
 const current=latest.data;
 const removeKeys=(raw,keys)=>keys.reduce((v,key)=>v.replace(new RegExp(`\\[TRACKING:${key}=[^\\]]*\\]`,"gi"),"").trim(),clean(raw));
 let cleaned=clean(current.notes),payload={},truckStatus="On Trip";
 if(from==="EMPTY"){
  // Keep POD markers, charges and documents intact. Preserve old unloading dates
  // in the existing notes audit before clearing the lifecycle dates.
  cleaned=putNote(cleaned,"BACK_PREVIOUS_UNLOADING_DATE",dateOnly(current.unloading_date||current.end_date)||"NONE");
  payload={trip_status:"Delivered",tracking_status:"REPORTING",unloading_date:null,end_date:null};
 }else if(from==="REPORTING"){
  cleaned=removeKeys(cleaned,["REPORTING_DATE"]);
  payload={trip_status:"In Transit",tracking_status:"RUNNING",reporting_date:null};
 }else{
  cleaned=removeKeys(cleaned,["LR_DATE","LOADING_DATE"]);
  payload={trip_status:"Planned",tracking_status:"LOADING",lr_date:null,loading_date:null,start_date:null};
  truckStatus="AVAILABLE";
 }
 cleaned=etStampStage(putNote(cleaned,"STAGE",previous),previous);
 // Audit trail is append-only in the existing notes field; no schema change.
 const audit=encodeURIComponent(JSON.stringify({from,to:previous,at:new Date().toISOString(),reason:"Operator stage correction"}));
 cleaned+=(cleaned?" ":"")+`[TRACKING:STAGE_UNDO_AUDIT=${audit}]`;
 payload.notes=cleaned;
 try{
  const result=await S.from(T.trips).update(payload).eq("id",t.id).eq("trip_status",current.trip_status);
  if(result.error)throw result.error;
  const tr=await S.from(T.trucks).update({status:truckStatus}).eq("id",t.truck_id);
  if(tr.error)console.warn("[EKTA] Undo truck master status warning",tr.error);
  rememberTrackingCard(previous);
  await loadAll();
  alertUser(`${vehicle} moved back to ${previous}.`);
 }catch(e){console.error("[EKTA] Stage undo failed",e);alertUser("Undo failed: "+(e.message||"Database error"));}
}

/* Map-only trip controls. Reuse the existing verified stage and undo flows. */
function mapTripForTruck(truckId){
 const active=activeTrip(truckId);
 return active||lastCompletedTripForUndo(truckId);
}
function mapStageButtons(truckId){
 const tr=truck(truckId),t=mapTripForTruck(truckId);
 if(!tr)return "";
 const stage=t?statusOf(t):"EMPTY",tid=esc(truckId);
 const next=stage==="PROGRAM"?"→ Loading":stage==="LOADING"?"→ Running":stage==="RUNNING"?"→ Reporting":stage==="REPORTING"?"→ Empty":null;
 const back=(stage==="RUNNING"||stage==="REPORTING"||(stage==="EMPTY"&&t))?"← Back":null;
 return `<div class="et-map-stage-actions" onclick="event.stopPropagation()">
 <button type="button" class="et-map-stage-edit" onclick="window.EktaTracking.mapTripAction('${tid}','edit')">✎ ${stage==="EMPTY"?"View / Edit Truck":"View / Edit Program"}</button>
 ${stage==="PROGRAM"&&t?`<button type="button" class="et-map-stage-cancel" onclick="window.EktaTracking.mapTripAction('${tid}','cancel')">✕ Cancel Program</button>`:""}
 ${back?`<button type="button" class="et-map-stage-back" onclick="window.EktaTracking.mapTripAction('${tid}','back')">${back}</button>`:""}
 ${next?`<button type="button" class="et-map-stage-next" onclick="window.EktaTracking.mapTripAction('${tid}','next')">${next}</button>`:""}
 ${stage==="EMPTY"?`<button type="button" class="et-map-stage-next" onclick="window.EktaTracking.mapTripAction('${tid}','program')">+ New Program</button>`:""}
 </div>`;
}
function hideMapForTripForm(){
 // Map pages have a higher stacking level than Tracking forms.
 if($("etFleetMapPage")?.classList.contains("show"))closeFleetMap();
 if($("etFastagMapPage")?.classList.contains("show"))closeFastagMap();
}
async function mapTripAction(truckId,action){
 const tr=truck(truckId);if(!tr)return alertUser("Truck not found. Refresh Tracking.");
 if(action==="program"){
  if(activeTrip(truckId))return alertUser("This truck already has an active trip.");
  etAttachMapModal("etProgramModal");return openProgramForTruck(truckId);
 }
 const t=mapTripForTruck(truckId),stage=t?statusOf(t):"EMPTY";
 if(action==="edit"){
  // The exact same edit form as the Tracking table; no duplicate editor.
  if(t&&stage!=="EMPTY"&&stage!=="CANCELLED"){
   etAttachMapModal("etProgramModal");return openPendingProgram(t.id);
  }
  etAttachMapModal("etTruckModal");return openTruck(truckId);
 }
 if(!t)return alertUser("No eligible trip found.");
 if(action==="cancel"){
  if(stage!=="PROGRAM")return alertUser("Cancel Program is available in PROGRAM stage only.");
  // Existing cancellation includes a confirmation and writes the same trip record.
  await cancelProgram(t.id);
 }else if(action==="next"){
  if(!["PROGRAM","LOADING","RUNNING","REPORTING"].includes(stage))return alertUser("No forward action available for this stage.");
  await quickNextStage(t.id);
 }else if(action==="back"){
  if(!["RUNNING","REPORTING","EMPTY"].includes(stage))return alertUser("No back action available for this stage.");
  await undoTripStage(t.id);
 }else return;
 const current=trips.find(x=>String(x.id)===String(t.id));
 if(!current||statusOf(current)===stage)return;
 if($("etFleetMapPage")?.classList.contains("show")){rememberFleetCamera();await renderFleetMap();}
 if($("etFastagMapPage")?.classList.contains("show"))await renderFastagMap();
}

/* ========================= 12. TRIP ACTION ================== */
function openTripAction(id){const t=trips.find(x=>String(x.id)===String(id));if(!t)return alertUser("Trip not found.");const s=statusOf(t);if(["PROGRAM","LOADING","RUNNING","REPORTING"].includes(s))return quickNextStage(id);openTruck(t.truck_id)}

/* ========================= 13. TRUCK DETAILS ================ */
function openTruck(id){
 const t=truck(id);if(!t)return;
 const tr=activeTrip(id),d=activeDriver(id),a=activeAssignment(id),p=tr?party(tr.party_id):null,l=latestLocation(id),s=statusOf(tr);
 selectMap({t,trip:tr,d,p,loc:l,status:s,truckZone:truckZone(tr,l)});
 $("etTruckTitle").textContent=`Truck Details — ${t.truck_number||""}`;

 const photo=driverPhotoUrl(d);
 const driverVisual=photo
   ? `<img class="et-driver-photo" src="${esc(photo)}" alt="Driver photo" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><div class="et-driver-initials" style="display:none">${esc(driverInitials(d))}</div>`
   : `<div class="et-driver-initials">${esc(driverInitials(d))}</div>`;

 $("etTruckBody").innerHTML=`
 <div class="et-notice"><b>Status:</b> ${esc(s)} • <b>Driver:</b> ${esc(d?.name||"NO DRIVER")}</div>

 <div class="et-driver-summary">
   <div>${driverVisual}</div>
   <div class="et-driver-meta">
      <div><b>Name:</b> ${esc(d?.name||"NO DRIVER")}</div>
      <div><b>Phone:</b> ${esc(d?.phone||"—")}</div>
      <div><b>License:</b> ${esc(d?.license_number||"—")}</div>
      <div><b>License Expiry:</b> ${esc(fmt(d?.license_expiry))}</div>
   </div>
 </div>

 <div class="et-grid">
  <div class="et-field"><label>Truck</label><input class="et-input readonly" readonly value="${esc(t.truck_number||"—")}"></div>
  <div class="et-field"><label>Truck Current Zone</label><input class="et-input readonly" readonly value="${esc(truckZone(tr,l)||"—")}"></div>
  <div class="et-field"><label>Party</label><input class="et-input readonly" readonly value="${esc(p?.name||"—")}"></div>
  <div class="et-field"><label>Party Zone</label><input class="et-input readonly" readonly value="${esc(p?.zone||"—")}"></div>
  <div class="et-field"><label>Trip No.</label><input class="et-input readonly" readonly value="${esc(tr?.trip_number||"—")}"></div>
  <div class="et-field"><label>Program Date</label><input class="et-input readonly" readonly value="${esc(fmt(tr?.program_date))}"></div>
  <div class="et-field et-full"><label>Route</label><input class="et-input readonly" readonly value="${esc((tr?.loading_point||tr?.from_location||"—")+" → "+(tr?.destination||tr?.to_location||"—"))}"></div>
  <div class="et-field et-full"><label>Current Location</label><input class="et-input readonly" readonly value="${esc(l?.location||tr?.current_location||"—")}"></div>
 </div>

 <div class="et-footer">
  ${tr?`<button class="et-btn et-primary" onclick="window.EktaTracking.closeModal('etTruckModal');window.EktaTracking.openTripAction('${esc(tr.id)}')">Open Current Action</button>`:""}
  ${tr&&s==="PROGRAM"?`<button class="et-btn" style="border-color:#ffd0d5;color:#d9293e;background:#fff1f2" onclick="window.EktaTracking.cancelProgram('${esc(tr.id)}')">Cancel Program</button>`:""}
  ${s==="EMPTY"?`<button class="et-btn" onclick="window.EktaTracking.closeModal('etTruckModal');window.EktaTracking.openProgramForTruck('${esc(t.id)}')">New Program</button>`:""}
  <button class="et-btn" onclick="window.EktaTracking.closeModal('etTruckModal')">Close</button>
 </div>`;
 $("etTruckModal").classList.add("show");
}
async function cancelProgram(tripId){
 const t=trips.find(x=>String(x.id)===String(tripId));
 if(!t||statusOf(t)!=="PROGRAM")return alertUser("Only a PROGRAM-stage trip can be cancelled here.");
 if(!window.confirm(`Cancel Program ${t.trip_number}?`))return;
 const reason="Cancelled from Tracking table";
 const cDate=today();
 let notes=clean(t.notes)||"";
 notes=putNote(notes,"CANCELLED_DATE",cDate);
 notes=putNote(notes,"CANCEL_REASON",reason);
 notes=putNote(notes,"STAGE","CANCELLED");
 try{
  const r=await S.from(T.trips).update({trip_status:"Cancelled",notes}).eq("id",t.id);
  if(r.error)throw r.error;
  const tr=await S.from(T.trucks).update({status:"AVAILABLE"}).eq("id",t.truck_id);
  if(tr.error)console.warn("[EKTA TRACKING] Truck AVAILABLE warning:",tr.error);
  closeModal("etTruckModal");
  await loadAll();
  alertUser(`Program ${t.trip_number} cancelled.\nTruck is now EMPTY / AVAILABLE.`);
 }catch(err){
  console.error("[EKTA TRACKING] Cancel Program failed:",err);
  alertUser("Cancel Program failed: "+(err.message||"Database error"));
 }
}

/* ========================= 14. GOOGLE MAPS ================== */
function selectTruck(id){const t=truck(id);if(!t)return;const tr=activeTrip(id),d=activeDriver(id),l=latestLocation(id),p=tr?party(tr.party_id):null;selectMap({t,trip:tr,d,p,loc:l,status:statusOf(tr),truckZone:truckZone(tr,l)});document.querySelectorAll("#etRows tr").forEach(x=>x.classList.remove("selected"));document.querySelector(`#etRows tr[data-id="${CSS.escape(String(id))}"]`)?.classList.add("selected")}
function selectMap(r){selectedMap=r;if(!r?.t)return;
 if($("etMapTruck"))$("etMapTruck").textContent=`${r.t.truck_number||"Truck"} • ${r.status}`;
 const hasGPS=r.loc?.latitude!=null&&r.loc?.longitude!=null;
 if($("etMapLocation"))$("etMapLocation").textContent=r.loc?.location||(hasGPS?"Live GPS":r.trip?.current_location||r.trip?.destination||"Location not available");
 if($("etMapCoordinates"))$("etMapCoordinates").textContent=hasGPS?`${r.loc.latitude}, ${r.loc.longitude}`:"GPS coordinates not available";
 refreshMap();
}
function mapQuery(){const l=selectedMap?.loc,t=selectedMap?.trip;if(l?.latitude!=null&&l?.longitude!=null)return `${l.latitude},${l.longitude}`;return l?.location||t?.current_location||t?.destination||t?.to_location||"Noida, India"}
function refreshMap(){const f=$("etGoogleMap");if(!f)return;f.src=`https://www.google.com/maps?q=${encodeURIComponent(mapQuery())}&z=10&output=embed`}
function openSelectedInGoogleMaps(){window.open(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQuery())}`,"_blank","noopener,noreferrer")}

/* ========================= 14A. FULL SCREEN LIVE MAP ========
   API KEY SETUP:
   Define window.EKTA_GOOGLE_MAPS_API_KEY before tracking.js loads.
   Example in owner-dashboard.html (replace with your restricted key):
   <script>window.EKTA_GOOGLE_MAPS_API_KEY="YOUR_RESTRICTED_KEY";</script>
============================================================= */
let etGoogleMapsPromise=null,etFleetMap=null,etFleetMarkers=[],etFleetTrail=null,etFleetInfo=null,etFleetFilter="ALL";
let etFleetHistoryRange="LAST24",etFleetHistoryCustomStart=null,etFleetHistoryCustomEnd=null,etFleetRouteMarkers=[];
let etFastagMap=null,etFastagMarkers=[],etFastagInfo=null,etFastagRows=[],etFastagHistoryMarkers=[],etFastagHistoryLine=null,etFastagDirectionsRenderer=null,etFastagClusterer=null,etMarkerClustererPromise=null;
const etFastagGeoCache=new Map();

function googleMapsApiKey(){return clean(window.EKTA_GOOGLE_MAPS_API_KEY||"")}
function googleRoadsApiKey(){return clean(window.EKTA_GOOGLE_ROADS_API_KEY||"")}

/* Roads API is optional at runtime: if the dedicated key is not configured,
   Tracking keeps using the original raw GPS coordinates without breaking. */
async function snapPathToRoads(points){
 const key=googleRoadsApiKey();
 const src=(points||[]).filter(x=>Number.isFinite(Number(x.lat))&&Number.isFinite(Number(x.lng)));
 if(!key||src.length<2)return src;
 const segments=[]; let seg=[];
 for(const p of src){
  const prev=seg[seg.length-1];
  if(prev){
   const gapMin=Math.abs(new Date(p.time||0)-new Date(prev.time||0))/60000;
   const gapKm=gpsPointDistanceM(prev,p)/1000;
   if(gapMin>45 || gapKm>35){if(seg.length)segments.push(seg);seg=[]}
  }
  seg.push(p);
 }
 if(seg.length)segments.push(seg);
 const out=[];
 try{
  for(const segment of segments){
   if(segment.length<2){out.push(...segment);continue}
   for(let start=0;start<segment.length;start+=99){
    const chunk=segment.slice(start,Math.min(start+100,segment.length));
    if(chunk.length<2){out.push(...chunk);continue}
    const path=chunk.map(x=>`${Number(x.lat)},${Number(x.lng)}`).join("|");
    const url=`https://roads.googleapis.com/v1/snapToRoads?path=${encodeURIComponent(path)}&interpolate=true&key=${encodeURIComponent(key)}`;
    const res=await fetch(url);
    if(!res.ok)throw new Error(`Roads API HTTP ${res.status}`);
    const data=await res.json();
    if(data.error)throw new Error(data.error.message||"Roads API error");
    const snapped=(data.snappedPoints||[]).map(x=>({lat:Number(x.location?.latitude),lng:Number(x.location?.longitude)}))
      .filter(x=>Number.isFinite(x.lat)&&Number.isFinite(x.lng));
    if(snapped.length){
     if(out.length&&out[out.length-1].lat===snapped[0].lat&&out[out.length-1].lng===snapped[0].lng)snapped.shift();
     out.push(...snapped);
    }else out.push(...chunk);
   }
  }
  return out.length?out:src;
 }catch(e){
  console.warn("[EKTA TRACKING] Roads API snap unavailable; using cleaned GPS:",e.message);
  return src;
 }
}

async function snapFleetRowsToRoads(rows){
 const key=googleRoadsApiKey();
 if(!key||!rows?.length)return rows;
 return Promise.all(rows.map(async r=>{
  const snapped=await snapPathToRoads([{lat:r.lat,lng:r.lng}]);
  const p=snapped[0];
  return p?{...r,lat:p.lat,lng:p.lng}:r;
 }));
}

function legacyTruckMarkerIcon(status){
 const colors={RUNNING:"#16a34a",LOADING:"#f59e0b",REPORTING:"#8b5cf6",EMPTY:"#2563eb",PROGRAM:"#64748b"};
 const c=colors[status]||"#2563eb";
 // Compact Indian cargo-truck silhouette: cab + windshield + decorated cargo body + wheels.
 const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="62" height="44" viewBox="0 0 62 44">
 <defs><filter id="s" x="-25%" y="-35%" width="160%" height="190%"><feDropShadow dx="0" dy="2" stdDeviation="1.5" flood-color="#10263d" flood-opacity=".32"/></filter></defs>
 <g filter="url(#s)">
  <path d="M31 44l-4.6-6.3h9.2z" fill="${c}"/>
  <rect x="2" y="10" width="36" height="23" rx="3.5" fill="#f7b928" stroke="#163a63" stroke-width="2.2"/>
  <path d="M5 13h30v4H5zM5 20h30v2.4H5zM5 26h30v2.4H5z" fill="#e84b3c"/>
  <path d="M9 7h22l4 5H6z" fill="${c}" stroke="#163a63" stroke-width="1.8"/>
  <circle cx="11" cy="9.7" r="1.3" fill="#fff"/><circle cx="16" cy="9.7" r="1.3" fill="#fff"/><circle cx="21" cy="9.7" r="1.3" fill="#fff"/><circle cx="26" cy="9.7" r="1.3" fill="#fff"/>
  <path d="M38 14h9l11 9.5V33H38z" fill="${c}" stroke="#163a63" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M42 17h4.5l6.6 5.6H42z" fill="#dff4ff" stroke="#fff" stroke-width="1"/>
  <rect x="51.5" y="25" width="6" height="3" rx="1.2" fill="#fff4a8"/>
  <path d="M39.5 29h17" stroke="#f7b928" stroke-width="2"/>
  <circle cx="13" cy="34" r="5.3" fill="#172b3a"/><circle cx="13" cy="34" r="2.1" fill="#dbe5ee"/>
  <circle cx="48" cy="34" r="5.3" fill="#172b3a"/><circle cx="48" cy="34" r="2.1" fill="#dbe5ee"/>
  <text x="20" y="19.2" text-anchor="middle" font-size="4.8" font-family="Arial" font-weight="800" fill="#173653">EKTA</text>
 </g></svg>`;
 return {url:`data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,scaledSize:new google.maps.Size(62,44),anchor:new google.maps.Point(31,43)};
}

/* FASTag marker sub-label: only current active trip/program, never an old completed trip. */
function fastagProgramRoute(trip){
 if(!trip)return "";
 const from=clean(trip.loading_point||trip.from_location);
 const to=clean(trip.destination||trip.to_location);
 if(!from||!to)return "";
 const short=s=>s.length>13?s.slice(0,12)+"…":s;
 return `${short(from)} → ${short(to)}`;
}
/* FASTag map presentation only: compact status-coloured trucks + clustering. */
function fastagTruckMarkerIcon(status,vehicleNo="",programRoute=""){
 const colors={RUNNING:"#16a34a",LOADING:"#f59e0b",REPORTING:"#2563eb",EMPTY:"#64748b",PROGRAM:"#7c3aed",NO_DRIVER:"#ea580c"};
 const c=colors[clean(status).toUpperCase()]||"#2563eb";
 const no=clean(vehicleNo).toUpperCase();
 const route=clean(programRoute);
 const width=route?Math.max(108,Math.min(190,route.length*6.1+18)):88;
 const center=width/2;
 const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${route?76:58}" viewBox="0 0 ${width} ${route?76:58}">
 <defs><filter id="s" x="-30%" y="-35%" width="170%" height="190%"><feDropShadow dx="0" dy="2" stdDeviation="1.6" flood-color="#10263d" flood-opacity=".30"/></filter></defs>
 <g filter="url(#s)">
  <rect x="14" y="5" width="43" height="27" rx="4.5" fill="${c}" stroke="#fff" stroke-width="2.4"/>
  <path d="M57 14h10l10 9v9H57z" fill="${c}" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/>
  <path d="M61 17h5l6 5.3H61z" fill="#eaf6ff"/>
  <rect x="70" y="25" width="6" height="3.2" rx="1.2" fill="#fff3a6"/>
  <circle cx="26" cy="33" r="5.2" fill="#173653" stroke="#fff" stroke-width="1.4"/><circle cx="26" cy="33" r="2" fill="#dce8f3"/>
  <circle cx="65" cy="33" r="5.2" fill="#173653" stroke="#fff" stroke-width="1.4"/><circle cx="65" cy="33" r="2" fill="#dce8f3"/>
  <path d="M40 36l4 5 4-5z" fill="${c}"/>
  <rect x="3" y="41" width="82" height="14" rx="7" fill="#173653" stroke="#fff" stroke-width="1.2"/>
  <text x="44" y="51.2" text-anchor="middle" font-size="10" font-family="Arial" font-weight="900" fill="#fff">${esc(no)}</text>
  ${route?`<rect x="2" y="57" width="${width-4}" height="17" rx="6" fill="#fff" stroke="#173653" stroke-width="1.2"/><text x="${width/2}" y="68.8" text-anchor="middle" font-size="10" font-family="Arial" font-weight="800" fill="#173653">${esc(route)}</text>`:""}
 </g></svg>`;
 return {url:`data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,scaledSize:new google.maps.Size(width,route?76:58),anchor:new google.maps.Point(44,41)};
}
// Shared visual design for both Live GPS and FASTag. The GPS point itself stays unchanged.
function truckMarkerIcon(status,vehicleNo="",programRoute=""){
 return fastagTruckMarkerIcon(status,vehicleNo,programRoute);
}
// Only the selected FASTag truck is drawn just ahead of the last toll visit pin.
// This is a screen-pixel visual offset, NOT a fabricated vehicle GPS coordinate.
function fastagSelectedTruckIcon(r){
 const icon=fastagTruckMarkerIcon(etMapStatus(r),r.t.truck_number,fastagProgramRoute(r.trip));
 return {...icon,anchor:new google.maps.Point(-14,41)};
}
function loadMarkerClusterer(){
 if(window.markerClusterer?.MarkerClusterer)return Promise.resolve(window.markerClusterer.MarkerClusterer);
 if(etMarkerClustererPromise)return etMarkerClustererPromise;
 etMarkerClustererPromise=new Promise((resolve,reject)=>{
  const old=document.getElementById("etGoogleMarkerClusterer");
  if(old){old.addEventListener("load",()=>resolve(window.markerClusterer?.MarkerClusterer),{once:true});old.addEventListener("error",()=>reject(new Error("Marker clustering failed to load.")),{once:true});return}
  const s=document.createElement("script");s.id="etGoogleMarkerClusterer";s.async=true;
  s.src="https://unpkg.com/@googlemaps/markerclusterer/dist/index.min.js";
  s.onload=()=>window.markerClusterer?.MarkerClusterer?resolve(window.markerClusterer.MarkerClusterer):reject(new Error("Marker clustering library loaded without MarkerClusterer."));
  s.onerror=()=>reject(new Error("Marker clustering failed to load."));document.head.appendChild(s);
 });
 return etMarkerClustererPromise;
}
function buildFastagClusters(){
 if(etFastagClusterer){etFastagClusterer.clearMarkers();etFastagClusterer=null}
 if(!etFastagMap||!etFastagMarkers.length||!window.markerClusterer?.MarkerClusterer)return;
 const renderer={render:({count,position})=>new google.maps.Marker({position,icon:{path:google.maps.SymbolPath.CIRCLE,scale:20,fillColor:etFastagListFilter==="NO_DRIVER"?"#ea580c":"#173653",fillOpacity:.94,strokeColor:"#fff",strokeWeight:3},label:{text:String(count),color:"#fff",fontSize:"12px",fontWeight:"800"},zIndex:Number(google.maps.Marker.MAX_ZINDEX)+count})};
 etFastagClusterer=new window.markerClusterer.MarkerClusterer({
  map:etFastagMap,markers:etFastagMarkers.filter(m=>m.getMap()===etFastagMap),renderer,
  algorithmOptions:{maxZoom:7,radius:70}
 });
}

function loadGoogleMapsAPI(){
 if(window.google?.maps)return Promise.resolve(window.google.maps);
 if(etGoogleMapsPromise)return etGoogleMapsPromise;
 const key=googleMapsApiKey();
 if(!key)return Promise.reject(new Error("Google Maps API key is not configured."));
 etGoogleMapsPromise=new Promise((resolve,reject)=>{
  const old=document.getElementById("etGoogleMapsJsApi");
  if(old){old.addEventListener("load",()=>resolve(window.google.maps),{once:true});old.addEventListener("error",()=>reject(new Error("Google Maps JavaScript API failed to load.")),{once:true});return}
  const s=document.createElement("script");
  s.id="etGoogleMapsJsApi";s.async=true;s.defer=true;
  s.src=`https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly`;
  s.onload=()=>window.google?.maps?resolve(window.google.maps):reject(new Error("Google Maps API loaded without maps object."));
  s.onerror=()=>reject(new Error("Google Maps JavaScript API failed to load."));
  document.head.appendChild(s);
 });
 return etGoogleMapsPromise;
}
function showMapApiNote(message){
 const c=$("etFleetMapCanvas");if(!c)return;
 c.innerHTML=`<div class="et-map-api-note"><b>Google Maps setup required</b><br>${esc(message)}<br><br>Set <code>window.EKTA_GOOGLE_MAPS_API_KEY</code> before <code>tracking.js</code> loads. Use a key restricted to your website and Maps JavaScript API.</div>`;
}
function fleetRowsWithGPS(){
 return trucks.map(t=>{
  const trip=activeTrip(t.id),loc=latestLocation(t.id),d=activeDriver(t.id),p=trip?party(trip.party_id):null;
  const lat=Number(loc?.latitude),lng=Number(loc?.longitude);
  return {t,trip,loc,d,p,status:statusOf(trip),lat,lng,hasGPS:Number.isFinite(lat)&&Number.isFinite(lng)&&!(lat===0&&lng===0)};
 });
}
function fleetHistoryWindow(range=etFleetHistoryRange){
 const now=new Date(), end=new Date(now), start=new Date(now);
 const r=clean(range).toUpperCase();
 if(r==="TODAY"){start.setHours(0,0,0,0);}
 else if(r==="YESTERDAY"){start.setDate(start.getDate()-1);start.setHours(0,0,0,0);end.setDate(end.getDate()-1);end.setHours(23,59,59,999);}
 else if(r==="LAST7"||r==="LAST7H"||r==="7H"){start.setHours(start.getHours()-7);}
 else if(r==="LAST7D"||r==="7DAYS"||r==="7D"){start.setDate(start.getDate()-7);}
 else if(r==="CUSTOM"&&etFleetHistoryCustomStart&&etFleetHistoryCustomEnd){return {start:new Date(etFleetHistoryCustomStart),end:new Date(etFleetHistoryCustomEnd)};}
 else {start.setHours(start.getHours()-24);}
 return {start,end};
}
function gpsTrailForTruck(t,range=etFleetHistoryRange){
 const vehicle=clean(t?.truck_number).toUpperCase(),w=fleetHistoryWindow(range);
 return (gpsLocations||[]).filter(x=>clean(x.vehicle_number).toUpperCase()===vehicle)
  .map(x=>({lat:Number(x.latitude),lng:Number(x.longitude),time:x.recorded_at||x.created_at,location:clean(x.location||x.address)}))
  .filter(x=>{const tm=new Date(x.time||0);return validIndiaFastagPoint(x.lat,x.lng)&&!isNaN(tm)&&tm>=w.start&&tm<=w.end})
  .sort((a,b)=>new Date(a.time||0)-new Date(b.time||0));
}
function gpsPointDistanceM(a,b){
 const R=6371000,toRad=x=>x*Math.PI/180;
 const dLat=toRad(Number(b.lat)-Number(a.lat)),dLng=toRad(Number(b.lng)-Number(a.lng));
 const la1=toRad(Number(a.lat)),la2=toRad(Number(b.lat));
 const h=Math.sin(dLat/2)**2+Math.cos(la1)*Math.cos(la2)*Math.sin(dLng/2)**2;
 return 2*R*Math.asin(Math.min(1,Math.sqrt(h)));
}
function cleanGpsTrail(points){
 const src=(points||[]).filter(p=>Number.isFinite(Number(p.lat))&&Number.isFinite(Number(p.lng))&&!(Number(p.lat)===0&&Number(p.lng)===0))
  .sort((a,b)=>new Date(a.time||0)-new Date(b.time||0));
 const out=[];
 for(const p of src){
  const q={...p,lat:Number(p.lat),lng:Number(p.lng)};
  const prev=out[out.length-1];
  if(!prev){out.push(q);continue}
  const dt=Math.max(0,(new Date(q.time||0)-new Date(prev.time||0))/1000);
  const dist=gpsPointDistanceM(prev,q);
  if(dist<4 && dt<120)continue; // stationary GPS noise / duplicate sample
  if(dt>0 && dist/dt>55.6)continue; // >200 km/h: reject obvious GPS jump
  out.push(q);
 }
 return out;
}
async function fetchGpsTrailForTruck(t,range=etFleetHistoryRange){
 const vehicle=clean(t?.truck_number).toUpperCase(),w=fleetHistoryWindow(range);
 if(!vehicle||!dbOK())return cleanGpsTrail(gpsTrailForTruck(t,range));
 try{
  // Page through gps_locations so 7-day / 15-second history is not silently cut at one query limit.
  const pageSize=1000,maxPoints=50000,all=[];
  for(let from=0;from<maxPoints;from+=pageSize){
   const r=await S.from(T.gps)
    .select("vehicle_number,latitude,longitude,recorded_at")
    .eq("vehicle_number",vehicle)
    .gte("recorded_at",w.start.toISOString())
    .lte("recorded_at",w.end.toISOString())
    .order("recorded_at",{ascending:true})
    .range(from,from+pageSize-1);
   if(r.error)throw r.error;
   const batch=r.data||[]; all.push(...batch);
   if(batch.length<pageSize)break;
  }
  return cleanGpsTrail(all.map(x=>({lat:Number(x.latitude),lng:Number(x.longitude),time:x.recorded_at,location:""})));
 }catch(e){
  console.warn("[EKTA TRACKING] Direct GPS history fetch failed; using loaded GPS:",e.message);
  return cleanGpsTrail(gpsTrailForTruck(t,range));
 }
}
async function fetchLatestGpsPointForTruck(t){
 const vehicle=clean(t?.truck_number).toUpperCase();
 const a=liveGpsAssignment(t.id);
 if(!vehicle||!a||a.start===null)return null;
 if(dbOK()){
  try{
   const r=await S.from(T.gps)
    .select("vehicle_number,driver_mobile,latitude,longitude,recorded_at")
    .eq("vehicle_number",vehicle)
    .in("driver_mobile",[a.phone,"+91"+a.phone,"91"+a.phone])
    .gte("recorded_at",new Date(a.start).toISOString())
    .order("recorded_at",{ascending:false})
    .limit(1);
   if(r.error)throw r.error;
   const x=(r.data||[])[0];
   if(x&&validLiveGps(t.id,x)){
    const lat=Number(x.latitude),lng=Number(x.longitude);
    if(Number.isFinite(lat)&&Number.isFinite(lng)&&!(lat===0&&lng===0))return {lat,lng,time:x.recorded_at};
   }
  }catch(e){console.warn("[EKTA TRACKING] Latest GPS fetch failed; using loaded latest location:",e.message)}
 }
 const l=latestLocation(t.id),lat=Number(l?.latitude),lng=Number(l?.longitude);
 if(!l||!validLiveGps(t.id,l))return null;
 return Number.isFinite(lat)&&Number.isFinite(lng)&&!(lat===0&&lng===0)?{lat,lng,time:l?.recorded_at||l?.timestamp||l?.created_at}:null;
}
function setFleetHistoryRange(range,start=null,end=null){
 etFleetHistoryRange=clean(range).toUpperCase()||"LAST24";
 const custom=$("etFleetCustomRange");
 if(custom)custom.style.display=etFleetHistoryRange==="CUSTOM"?"flex":"none";
 if(etFleetHistoryRange==="CUSTOM"){
  etFleetHistoryCustomStart=start||etFleetHistoryCustomStart;
  etFleetHistoryCustomEnd=end||etFleetHistoryCustomEnd;
  if(!etFleetHistoryCustomStart||!etFleetHistoryCustomEnd)return;
 }
 updateFleetHistoryWindowText();
 if(selectedMap?.t)focusFleetRoute(selectedMap.t.id);
}
function updateFleetHistoryWindowText(){
 const el=$("etFleetHistoryWindowText");if(!el)return;
 const w=fleetHistoryWindow(etFleetHistoryRange);
 const labels={TODAY:"Today",YESTERDAY:"Yesterday","7H":"Last 7 Hours","24H":"Last 24 Hours","7D":"Last 7 Days",CUSTOM:"Custom"};
 el.textContent=`${labels[etFleetHistoryRange]||"Last 24 Hours"} • ${fmtDT(w.start)} → ${fmtDT(w.end)}`;
}
function applyFleetCustomHistory(){
 const a=$("etFleetCustomFrom")?.value,b=$("etFleetCustomTo")?.value;
 if(!a||!b)return alertUser("Select both From and To date/time.");
 const start=new Date(a),end=new Date(b);
 if(isNaN(start)||isNaN(end)||start>=end)return alertUser("Custom date/time range is not valid.");
 etFleetHistoryCustomStart=start;etFleetHistoryCustomEnd=end;etFleetHistoryRange="CUSTOM";
 updateFleetHistoryWindowText();
 if(selectedMap?.t)focusFleetRoute(selectedMap.t.id);
}
function closeFleetVehicleCard(){
 // Preserve the operator's current zoom and viewport.
 showAllFleetVehicles();
}
function showAllFleetVehicles(){
 selectedMap=null;
 if(etFleetTrail){Array.isArray(etFleetTrail)?etFleetTrail.forEach(x=>x?.setMap?.(null)):etFleetTrail.setMap(null);etFleetTrail=null}
 clearFleetRouteMarkers();applyFleetMarkerFilter();
 $("etFleetMapCard")?.classList.remove("show");
 if($("etFleetHistoryMeta"))$("etFleetHistoryMeta").textContent="Select a vehicle to view its road history";
 renderFleetVehicleList();
 const rows=fleetRowsWithGPS();
 // Do not reset the operator-controlled map camera on popup close.
}
function clearFleetRouteMarkers(){etFleetRouteMarkers.forEach(m=>m.setMap(null));etFleetRouteMarkers=[]}
function routeEndpointIcon(label,fill){
 return {path:google.maps.SymbolPath.CIRCLE,scale:10,fillColor:fill,fillOpacity:1,strokeColor:"#fff",strokeWeight:3,labelOrigin:new google.maps.Point(0,0)};
}
function fleetOldLocation(r){
 const pts=gpsTrailForTruck(r.t);if(pts.length<2)return null;
 const cur=pts[pts.length-1];for(let i=pts.length-2;i>=0;i--){if(pts[i].lat!==cur.lat||pts[i].lng!==cur.lng)return pts[i]}
 return pts.length>1?pts[pts.length-2]:null;
}
function fleetPlace(x,fallback){return clean(x?.location||x?.address||fallback)||"—"}
function fleetInfoHtml(r){
 const old=fleetOldLocation(r),last=r.loc?.recorded_at||r.loc?.timestamp||r.loc?.created_at;
 return `<div class="et-map-info"><b>${esc(r.t.truck_number||"Truck")}</b> • ${esc(r.status)}<br><span>Old: ${esc(fleetPlace(old,"—"))}</span><br><span>Current: ${esc(fleetPlace(r.loc,r.trip?.current_location||"Live GPS"))}</span><br><span class="muted">Driver: ${esc(r.d?.name||"—")} • Party: ${esc(r.p?.name||"—")}<br>Last GPS: ${esc(fmtDT(last))}</span></div>`;
}
function fleetStatusCounts(rows){const o={ALL:rows.length,RUNNING:0,LOADING:0,REPORTING:0,EMPTY:0,NO_DRIVER:0};rows.forEach(r=>{const status=etMapStatus(r);if(o[status]!=null)o[status]++});return o}
function setFleetFilter(v){etFleetFilter=v||"ALL";showAllFleetVehicles();applyFleetMarkerFilter();renderFleetTabs()}
function applyFleetMarkerFilter(){
 const ids=new Set(fleetFilteredRows().map(r=>String(r.t.id)));
 etFleetMarkers.forEach(m=>m.setVisible(ids.has(String(m.__truckId))));
}
function renderFleetTabs(){
 const box=$("etFleetTabs");if(!box)return;const rows=fleetRowsWithGPS(),c=fleetStatusCounts(rows);
 box.innerHTML=["ALL","RUNNING","LOADING","REPORTING","EMPTY","NO_DRIVER"].map(k=>`<button class="et-fleet-tab ${etFleetFilter===k?"active":""}" onclick="window.EktaTracking.setFleetFilter('${k}')">${k==="ALL"?"All":k[0]+k.slice(1).toLowerCase()} (${c[k]||0})</button>`).join("");
}
function fleetFilteredRows(){
 const q=clean($("etFleetSearch")?.value).toLowerCase();
 return fleetRowsWithGPS().filter(r=>etFleetFilter==="ALL"||(etMapStatus(r)===etFleetFilter)).filter(r=>!q||[r.t?.truck_number,r.status,r.loc?.location,r.loc?.address,r.trip?.current_location,r.trip?.destination].join(" ").toLowerCase().includes(q));
}
function renderFleetVehicleList(){
 const box=$("etFleetVehicleList");if(!box)return;const rows=fleetFilteredRows();
 if($("etFleetCount"))$("etFleetCount").textContent=`${rows.length} vehicle${rows.length===1?"":"s"}`;
 box.innerHTML=rows.length?rows.map(r=>{const old=fleetOldLocation(r),curTime=r.loc?.recorded_at||r.loc?.timestamp||r.loc?.created_at;return `<div class="et-fleet-row ${String(selectedMap?.t?.id)===String(r.t.id)?"selected":""}" onclick="${r.hasGPS?`window.EktaTracking.selectFleetVehicle('${esc(r.t.id)}')`:``}"><div class="et-fleet-veh">🚚 ${esc(r.t.truck_number||"—")}</div><div><span class="et-fleet-pill ${esc(etMapStatus(r))}">${!r.d?"NO DRIVER":esc(r.status)}</span></div><div class="et-fleet-cell">${esc(fleetPlace(old,"—"))}<span class="et-fleet-time">${esc(fmtDT(old?.time))}</span></div><div class="et-fleet-cell">${esc(fleetPlace(r.loc,r.trip?.current_location||"—"))}<span class="et-fleet-time">${esc(fmtDT(curTime))}</span></div></div>`}).join(""):`<div class="et-fleet-empty">No vehicles match this filter.</div>`;
}
function showFleetCard(r){
 const box=$("etFleetMapCard");if(!box)return;const old=fleetOldLocation(r),curTime=r.loc?.recorded_at||r.loc?.timestamp||r.loc?.created_at;
 box.innerHTML=`<div class="et-fleet-card-top"><b>🚚 ${esc(r.t.truck_number||"Truck")} • ${esc(r.status)}</b><button class="et-fleet-card-x" onclick="event.stopPropagation();window.EktaTracking.closeFleetVehicleCard()">×</button></div><div class="et-fleet-card-grid"><div>Driver<b>${esc(r.d?.name||"—")}</b></div><div>Party<b>${esc(r.p?.name||"—")}</b></div><div>Old Location<b>${esc(fleetPlace(old,"—"))}</b></div><div>Current Location<b>${esc(fleetPlace(r.loc,r.trip?.current_location||"—"))}</b></div><div>Old Time<b>${esc(fmtDT(old?.time))}</b></div><div>Current Time<b>${esc(fmtDT(curTime))}</b></div></div>${mapStageButtons(r.t.id)}${fastagDriverActions(r)}<div class="et-fleet-card-actions"><button class="primary" onclick="window.EktaTracking.focusFleetRoute('${esc(r.t.id)}')">View Route</button><button onclick="window.EktaTracking.fleetViewStreet()">Street View</button><button onclick="window.EktaTracking.openSelectedInGoogleMaps()">Open in Maps ↗</button></div>`;
 box.classList.add("show");
}
function clearFleetMapObjects(){etFleetMarkers.forEach(m=>m.setMap(null));etFleetMarkers=[];clearFleetRouteMarkers();if(etFleetTrail){Array.isArray(etFleetTrail)?etFleetTrail.forEach(x=>x?.setMap?.(null)):etFleetTrail.setMap(null);etFleetTrail=null}if(etFleetInfo){etFleetInfo.close();etFleetInfo=null}}
async function drawTruckTrail(r){
 if(!etFleetMap||!window.google?.maps)return;
 if(etFleetTrail){
  if(Array.isArray(etFleetTrail))etFleetTrail.forEach(x=>x?.setMap?.(null));
  else etFleetTrail.setMap(null);
  etFleetTrail=null;
 }
 clearFleetRouteMarkers();
 etFleetMarkers.forEach(m=>m.setVisible(false));
 fleetViewRoad();
 const raw=await fetchGpsTrailForTruck(r.t,etFleetHistoryRange),w=fleetHistoryWindow(etFleetHistoryRange);
 updateFleetHistoryWindowText();
 if($("etFleetHistoryMeta"))$("etFleetHistoryMeta").textContent=`${r.t.truck_number||"Truck"} • ${fmtDT(w.start)} → ${fmtDT(w.end)} • ${raw.length} clean GPS points`;
 if(raw.length<2){
  alertUser(`Selected time range has ${raw.length} usable GPS point${raw.length===1?"":"s"} for ${r.t.truck_number||"this vehicle"}.`);
  return;
 }
 const snapped=await snapPathToRoads(raw),pts=snapped.length>=2?snapped:raw;
 const path=pts.map(x=>({lat:x.lat,lng:x.lng}));
 // Google-navigation style: dark casing under a bright solid route.
 const casing=new google.maps.Polyline({path,geodesic:false,strokeColor:"#ffffff",strokeOpacity:.98,strokeWeight:9,map:etFleetMap,zIndex:18});
 const route=new google.maps.Polyline({path,geodesic:false,strokeColor:"#5b4ee8",strokeOpacity:.96,strokeWeight:6,map:etFleetMap,zIndex:20});
 etFleetTrail=[casing,route];
 const startPt=raw[0],endPt=raw[raw.length-1];
 etFleetRouteMarkers.push(new google.maps.Marker({
  position:{lat:startPt.lat,lng:startPt.lng},map:etFleetMap,
  label:{text:"S",color:"#fff",fontWeight:"800"},icon:routeEndpointIcon("S","#0b8f55"),
  title:`Start • ${fmtDT(startPt.time)}`,zIndex:70
 }));
 // IMPORTANT: the truck marker is ALWAYS the vehicle's newest GPS row from the database.
 // Never label the last point of a selected history window as the current location.
 const latestGps=await fetchLatestGpsPointForTruck(r.t);
 const currentPt=latestGps||endPt;
 const liveTruck=new google.maps.Marker({
  position:{lat:currentPt.lat,lng:currentPt.lng},map:etFleetMap,icon:truckMarkerIcon(etMapStatus(r),r.t.truck_number,fastagProgramRoute(r.trip)),
  title:`${r.t.truck_number||"Truck"} • Current • ${fmtDT(currentPt.time)}`,zIndex:90
 });
 liveTruck.__truckId=r.t.id; etFleetRouteMarkers.push(liveTruck);
 const b=new google.maps.LatLngBounds();path.forEach(x=>b.extend(x));b.extend({lat:startPt.lat,lng:startPt.lng});
 // For live ranges, keep the real current truck visible. Historical ranges keep their own route framing.
 const rr=clean(etFleetHistoryRange).toUpperCase();
 if(rr!=="YESTERDAY"&&rr!=="CUSTOM")b.extend({lat:currentPt.lat,lng:currentPt.lng});
 etFleetMap.fitBounds(b,70);
 google.maps.event.addListenerOnce(etFleetMap,"idle",()=>{if(etFleetMap&&etFleetMap.getZoom()>12)etFleetMap.setZoom(12)});
}

function selectFleetVehicle(truckId){
 const r=fleetRowsWithGPS().find(x=>String(x.t.id)===String(truckId));if(!r)return;
 selectMap({t:r.t,trip:r.trip,d:r.d,p:r.p,loc:r.loc,status:r.status,truckZone:truckZone(r.trip,r.loc)});showFleetCard(r);renderFleetVehicleList();
 // Selected-vehicle mode: hide all other truck markers.
 etFleetMarkers.forEach(m=>m.setVisible(!m.__truckId||String(m.__truckId)===String(truckId)));
 // Opening a truck must not move the map or change the chosen zoom.
}
function focusFleetRoute(truckId){const r=fleetRowsWithGPS().find(x=>String(x.t.id)===String(truckId));if(r){selectFleetVehicle(truckId);drawTruckTrail(r)}}

function fleetViewRoad(){
 if(!etFleetMap)return;
 etFleetMap.getStreetView()?.setVisible(false);
 etFleetMap.setMapTypeId("roadmap");
}
function fleetViewSatellite(){
 if(!etFleetMap)return;
 etFleetMap.getStreetView()?.setVisible(false);
 etFleetMap.setMapTypeId("hybrid");
}
function fleetViewStreet(){
 if(!etFleetMap||!window.google?.maps)return;
 let pos=null;
 if(selectedMap?.t){
  const r=fleetRowsWithGPS().find(x=>String(x.t.id)===String(selectedMap.t.id));
  if(r)pos={lat:r.lat,lng:r.lng};
 }
 if(!pos)pos=etFleetMap.getCenter();
 const openPanorama=(data)=>{
  const sv=etFleetMap.getStreetView();
  sv.setPosition(data.location.latLng);
  sv.setPov({heading:0,pitch:0});
  sv.setVisible(true);
 };
 const svc=new google.maps.StreetViewService();
 svc.getPanorama({location:pos,radius:250,preference:google.maps.StreetViewPreference.NEAREST},(data,status)=>{
  if(status===google.maps.StreetViewStatus.OK)return openPanorama(data);
  svc.getPanorama({location:pos,radius:1500,preference:google.maps.StreetViewPreference.NEAREST},(data2,status2)=>{
   if(status2===google.maps.StreetViewStatus.OK)return openPanorama(data2);
   alertUser("Street View imagery is not available near this location.");
  });
 });
}

let etFleetCamera=null;
function rememberFleetCamera(){if(etFleetMap){const p=etFleetMap.getCenter();if(p)etFleetCamera={center:{lat:p.lat(),lng:p.lng()},zoom:etFleetMap.getZoom()}}}
async function renderFleetMap(){
 const c=$("etFleetMapCanvas");if(!c)return;
 try{
  await loadGoogleMapsAPI();c.innerHTML="";const rows=await snapFleetRowsToRoads(fleetRowsWithGPS().filter(r=>r.hasGPS));const center=rows[0]?{lat:rows[0].lat,lng:rows[0].lng}:{lat:28.6139,lng:77.2090};
  const INDIA_BOUNDS={north:37.6,south:6.4,west:68.0,east:97.5};
  const ROAD_FOCUS_STYLE=[
   {featureType:"poi",stylers:[{visibility:"off"}]},
   {featureType:"transit",stylers:[{visibility:"off"}]},
   {featureType:"landscape",elementType:"labels",stylers:[{visibility:"off"}]},
   {featureType:"road.highway",elementType:"geometry",stylers:[{visibility:"on"}]},
   {featureType:"road.highway",elementType:"labels",stylers:[{visibility:"on"}]},
   {featureType:"road.arterial",elementType:"labels",stylers:[{visibility:"on"}]},
   {featureType:"road.local",elementType:"labels",stylers:[{visibility:"simplified"}]},
   {featureType:"administrative.province",elementType:"labels",stylers:[{visibility:"on"}]}
  ];
  etFleetMap=new google.maps.Map(c,{center:{lat:22.8,lng:79.0},zoom:5,minZoom:5,maxZoom:16,restriction:{latLngBounds:INDIA_BOUNDS,strictBounds:false},mapTypeId:"roadmap",styles:ROAD_FOCUS_STYLE,mapTypeControl:false,streetViewControl:false,fullscreenControl:true,gestureHandling:"greedy"});clearFleetMapObjects();const bounds=new google.maps.LatLngBounds();
  rows.forEach(r=>{const pos={lat:r.lat,lng:r.lng};bounds.extend(pos);const marker=new google.maps.Marker({position:pos,map:etFleetMap,title:r.t.truck_number||"Truck",icon:truckMarkerIcon(etMapStatus(r),r.t.truck_number,fastagProgramRoute(r.trip))});marker.__truckId=r.t.id;marker.addListener("click",()=>{selectFleetVehicle(r.t.id)});etFleetMarkers.push(marker)});
  if(etFleetCamera){etFleetMap.setCenter(etFleetCamera.center);etFleetMap.setZoom(etFleetCamera.zoom)}else if(rows.length===1)etFleetMap.setZoom(11);else if(rows.length>1)etFleetMap.fitBounds(bounds,55);renderFleetTabs();renderFleetVehicleList();applyFleetMarkerFilter();updateFleetHistoryWindowText();
  if(selectedMap?.t){const sr=rows.find(x=>String(x.t.id)===String(selectedMap.t.id));if(sr)showFleetCard(sr)}
  if(!rows.length)new google.maps.InfoWindow({content:"No valid live GPS coordinates are available yet.",position:center}).open({map:etFleetMap});
 }catch(e){console.error("[EKTA TRACKING] Fleet map failed:",e);showMapApiNote(e.message||"Google Maps could not be loaded.")}
}
function openFleetMap(){etFleetCamera=null;const p=$("etFleetMapPage");if(!p)return;p.classList.add("show");p.setAttribute("aria-hidden","false");document.body.style.overflow="hidden";renderFleetMap()}
function closeFleetMap(){[...etMapModalHomes.keys()].forEach(id=>closeModal(id));const p=$("etFleetMapPage");if(!p)return;p.classList.remove("show");p.setAttribute("aria-hidden","true")}
async function refreshFleetMap(){rememberFleetCamera();await loadAll();if($("etFleetMapPage")?.classList.contains("show"))renderFleetMap()}

/* ========================= 14B. FASTag LOCATION MAP =========================
   FASTag is used only as a location source. The query reads vehicle number,
   latitude/longitude and crossing time only to identify the newest coordinate.
   No amount, balance, fare, wallet or other financial FASTag field is loaded.
============================================================================ */
function waitFastag(ms){return new Promise(resolve=>setTimeout(resolve,ms))}
async function reverseFastagLocation(lat,lng){
 const p=offlinePoint(lat,lng);return p?{place:'Near '+p.name+' (approx.)',district:'—',state:'—',label:'Near '+p.name+' (approx.)'}:{place:'Location unavailable',district:'—',state:'—',label:'Location unavailable'};
}
function validIndiaFastagPoint(lat,lng){return Number.isFinite(lat)&&Number.isFinite(lng)&&lat>=6&&lat<=38.5&&lng>=68&&lng<=98.5}
function fastagAgeNotice(time){const ms=Date.parse(time);if(!Number.isFinite(ms))return "FASTag timestamp unavailable";const hours=(Date.now()-ms)/3600000;return hours>24?`Last FASTag record ${Math.floor(hours/24)} day(s) ago — not live GPS`:"FASTag record — not live GPS"}
function fastagTime(v){if(!v)return "—";const d=new Date(v);return Number.isNaN(d.getTime())?String(v):d.toLocaleString("en-IN",{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"})}
// FASTag feed timestamps are local IST (timestamp without time zone).
const etFastagTimeFields=["toll_txn_date_time","request_time","txn_posted_time"];
function etFastagEffective(row){
 for(const key of etFastagTimeFields){const value=clean(row[key]);if(!value)continue;const time=value.replace(" ","T")+"+05:30";if(Number.isFinite(Date.parse(time)))return {...row,effective_time:time,time_source:key};}return null;
}
function etFastagQuery(vehicle,index,coords,tollOnly=false){
 let q=S.from("fastag_transactions").select("id,vehicle_no,latitude,longitude,toll_plaza_name,toll_txn_date_time,request_time,txn_posted_time").eq("vehicle_no",clean(vehicle).toUpperCase());
 if(coords)q=q.gte("latitude",6).lte("latitude",38.5).gte("longitude",68).lte("longitude",98.5);
 if(tollOnly)q=q.eq("txn_mode","TOLLTXN");
 for(let i=0;i<index;i++)q=q.is(etFastagTimeFields[i],null);
 return q.not(etFastagTimeFields[index],"is",null);
}
async function etFastagLatest(vehicle){
 const results=await Promise.all(etFastagTimeFields.map((key,i)=>etFastagQuery(vehicle,i,true).order(key,{ascending:false}).order("id",{ascending:false}).limit(1)));
 for(const r of results)if(r.error)throw r.error;
 return results.flatMap(r=>r.data||[]).map(etFastagEffective).filter(Boolean).sort((a,b)=>Date.parse(b.effective_time)-Date.parse(a.effective_time))[0]||null;
}
async function etFastagRangeRows(vehicle,start,end,coords=true,tollOnly=false){
 const ist=v=>new Date(Number(v)+19800000).toISOString().slice(0,23);
 const rows=[];
 for(let i=0;i<etFastagTimeFields.length;i++){const key=etFastagTimeFields[i];for(let offset=0;;offset+=500){
 const r=await etFastagQuery(vehicle,i,coords,tollOnly).gte(key,ist(start)).lte(key,ist(end)).order(key).order("id").range(offset,offset+499);
 if(r.error)throw r.error;const batch=r.data||[];rows.push(...batch.map(etFastagEffective).filter(Boolean));if(batch.length<500)break;
 }}return rows.sort((a,b)=>Date.parse(a.effective_time)-Date.parse(b.effective_time)||String(a.id).localeCompare(String(b.id)));
}
function etFastagTimeLabel(key){return key==="request_time"?"Request time":key==="txn_posted_time"?"Posted time":"Toll crossing time";}
async function loadLatestFastagLocations(loadSequence=etLoadSequence){
 const jobs=(trucks||[]).map(async t=>{
  const vehicle=clean(t?.truck_number).toUpperCase();if(!vehicle)return null;
  try{
   const x=await etFastagLatest(vehicle);if(!x)return null;
   const lat=Number(x.latitude),lng=Number(x.longitude);if(!validIndiaFastagPoint(lat,lng)){console.warn("[EKTA FASTag] Ignoring out-of-India coordinates",vehicle,lat,lng);return null;}
   const d=activeDriver(t.id),trip=activeTrip(t.id);
   return {t,d,trip,status:statusOf(trip),lat,lng,time:x.effective_time,time_source:x.time_source,geo:null,hasLocation:true};
  }catch(e){console.warn("[EKTA TRACKING] FASTag latest location failed for",vehicle,e.message);return null}
 });
 const located=(await Promise.all(jobs)).filter(Boolean);
 const found=new Set(located.map(r=>String(r.t.id)));
 const missing=(trucks||[]).filter(t=>!found.has(String(t.id))).map(t=>({t,d:activeDriver(t.id),trip:activeTrip(t.id),status:statusOf(activeTrip(t.id)),lat:null,lng:null,time:null,geo:null,hasLocation:false}));
 const nextFastagRows=[...located,...missing];
 if(loadSequence!==etLoadSequence)return;
 let next=0;
 const workers=Array.from({length:4},async()=>{
  while(next<nextFastagRows.length){
   const i=next++,row=nextFastagRows[i];
   if(row.hasLocation)row.geo=await reverseFastagLocation(row.lat,row.lng);
   if(i%4===0)await waitFastag(80);
  }
 });
 await Promise.all(workers);
 if(loadSequence!==etLoadSequence)return;
 etFastagRows=nextFastagRows;
 return etFastagRows;
}
let etFastagRange="7D",etFastagCustomStart=null,etFastagCustomEnd=null,etFastagSelectedId=null,etFastagHistoryToken=0,etFastagRoadLines=[];
function fastagWindow(){
 const now=new Date(),end=new Date(now),start=new Date(now);
 if(etFastagRange==="CUSTOM"&&etFastagCustomStart&&etFastagCustomEnd)return {start:new Date(etFastagCustomStart),end:new Date(etFastagCustomEnd)};
 if(etFastagRange==="TODAY"){start.setHours(0,0,0,0)}
 else if(etFastagRange==="YESTERDAY"){start.setDate(start.getDate()-1);start.setHours(0,0,0,0);end.setHours(0,0,0,0)}
 else if(etFastagRange==="7H")start.setHours(start.getHours()-7);
 else if(etFastagRange==="24H")start.setHours(start.getHours()-24);
 else start.setDate(start.getDate()-7);
 return {start,end};
}
function fastagRangeUI(){
 document.querySelectorAll('#etFastagHistoryBar [data-fastag-range]').forEach(b=>b.classList.toggle('active',b.dataset.fastagRange===etFastagRange));
 $("etFastagCustomRange")?.classList.toggle('show',etFastagRange==="CUSTOM");
}
function setFastagHistoryRange(range){
 etFastagRange=range;fastagRangeUI();
 if(range==="CUSTOM")return;
 if(etFastagSelectedId)selectFastagVehicle(etFastagSelectedId);
}
function applyFastagCustomHistory(){
 const a=$("etFastagFrom")?.value,b=$("etFastagTo")?.value;
 const start=new Date(a),end=new Date(b);
 if(!a||!b||isNaN(start)||isNaN(end)||start>=end)return alertUser("Select a valid From and To date/time.");
 etFastagCustomStart=start;etFastagCustomEnd=end;etFastagRange="CUSTOM";fastagRangeUI();
 if(etFastagSelectedId)selectFastagVehicle(etFastagSelectedId);
}
async function loadFastagHistory(vehicle){
 try{
  const {start,end}=fastagWindow();
  const all=await etFastagRangeRows(vehicle,start,end);
  const rows=all.map(x=>({...x,lat:Number(x.latitude),lng:Number(x.longitude)}))
   .filter(x=>Number.isFinite(x.lat)&&Number.isFinite(x.lng)&&!(x.lat===0&&x.lng===0));
  // Reverse geocode only distinct places, with bounded concurrency to avoid quota bursts.
  const unique=new Map();for(const x of rows){const k=`${x.lat.toFixed(4)},${x.lng.toFixed(4)}`;if(!unique.has(k))unique.set(k,x)}
  const items=[...unique.entries()];let next=0;
  await Promise.all(Array.from({length:Math.min(3,items.length)},async()=>{while(next<items.length){const [key,x]=items[next++];x.geo=await reverseFastagLocation(x.lat,x.lng);}}));
  for(const x of rows)x.geo=unique.get(`${x.lat.toFixed(4)},${x.lng.toFixed(4)}`)?.geo||null;
  return rows;
 }catch(e){console.warn("[EKTA TRACKING] FASTag history failed",e);throw e}
}
function clearFastagHistory(){etFastagRoadLines.forEach(x=>x.setMap(null));etFastagRoadLines=[];etFastagHistoryMarkers.forEach(m=>m.setMap(null));etFastagHistoryMarkers=[];if(etFastagHistoryLine){etFastagHistoryLine.setMap(null);etFastagHistoryLine=null}if(etFastagDirectionsRenderer){etFastagDirectionsRenderer.setMap(null);etFastagDirectionsRenderer=null}}
function clearFastagMapObjects(){clearFastagHistory();if(etFastagClusterer){etFastagClusterer.clearMarkers();etFastagClusterer=null}etFastagMarkers.forEach(m=>m.setMap(null));etFastagMarkers=[];if(etFastagInfo){etFastagInfo.close();etFastagInfo=null}}
function fastagLocationHtml(r){const g=r.geo||{};return `<b>${esc(g.place||"—")}</b><br><span>${esc(g.district||"—")}, ${esc(g.state||"—")}</span><br><span class="muted">${r.hasLocation?esc(fastagTime(r.time)+(r.time_source?" ("+etFastagTimeLabel(r.time_source)+")":"")):"FASTag coordinates unavailable — not plotted"}</span>`}
function fastagInfoHtml(r){return `<div class="et-map-info"><b>${esc(r.t?.truck_number||"Truck")}</b> • ${esc(r.status||"—")}<br><span>Driver: ${esc(r.d?.name||"—")}</span><br><span>Phone: ${esc(r.d?.phone||"—")}</span><br><span>FASTag Last Location:</span><br>${fastagLocationHtml(r)}</div>`}
/* Keep driver forms in the FASTag right panel, including browser fullscreen.
   Reparent only their DOM nodes; existing save/validation/history remain unchanged.
   closeModal() restores the original parent after the form is closed. */
function etAttachFastagDriverModal(id){
 const page=etActiveMapPage(),modal=$(id);
 const side=page?.querySelector(".et-fleet-side");
 if(!page?.classList.contains("show")||!side||!modal?.classList.contains("show"))return;
 if(!etMapModalHomes.has(id))etMapModalHomes.set(id,{parent:modal.parentNode,next:modal.nextSibling});
 side.appendChild(modal);
 side.classList.add("et-fastag-driver-modal-open");
}
/* FASTag popup driver controls reuse the existing Driver Master actions and Supabase save flows. */
function fastagDriverActions(r){
 const id=esc(r.t?.id||"");
 const hasDriver=!!activeAssignment(r.t?.id);
 return `<section class="et-fastag-driver-actions" aria-label="Driver management"><div class="et-fastag-driver-actions-title">Driver Management <span>${hasDriver?"Current driver assigned":"No active driver"}</span></div><div class="et-fastag-driver-actions-row">${hasDriver?
 `<button type="button" class="et-fastag-driver-btn et-fastag-driver-change" onclick="event.stopPropagation();window.EktaTracking.openFastagDriverAction('${id}','change')">↻ Change Driver</button><button type="button" class="et-fastag-driver-btn et-fastag-driver-remove" onclick="event.stopPropagation();window.EktaTracking.openFastagDriverAction('${id}','remove')">− Remove Driver</button>`:
 `<button type="button" class="et-fastag-driver-btn et-fastag-driver-assign" onclick="event.stopPropagation();window.EktaTracking.openFastagDriverAction('${id}','assign')">+ Assign Driver</button>`}</div></section>`;
}
function openFastagDriverAction(truckId,action){
 if(!truck(truckId))return alertUser("Truck not found. Refresh Tracking.");
 const hasDriver=!!activeAssignment(truckId);
 if(action==="assign"){
  if(hasDriver)return alertUser("A driver is already assigned. Use Change Driver.");
  openAssignDriver(truckId);
  etAttachFastagDriverModal("etAssignDriverModal");
  return;
 }
 if(!hasDriver)return alertUser("No active driver. Use Assign Driver.");
 openDriverAction(truckId,action);
 etAttachFastagDriverModal("etDriverActionModal");
 if(action==="remove"){
  const selector=$("etDriverActionNew");if(selector)selector.value="";
  const preview=$("etDriverActionPreview");if(preview)preview.innerHTML="";
  const remove=$("etDriverRemoveBtn");if(remove)remove.focus();
 }else{
  const selector=$("etDriverActionNew");if(selector)selector.focus();
 }
}
function showFastagCard(r,history=[]){
 const c=$("etFastagMapCard");if(!c)return;
 const list=history.map((x,i)=>`<button class="et-fastag-visit" onclick="window.EktaTracking.focusFastagVisit(${i})"><span class="et-fastag-visit-num">${i+1}</span><span><b>${esc(x.geo?.place||x.geo?.district||"Toll location")}</b><small>${esc(fastagTime(x.effective_time)+" ("+etFastagTimeLabel(x.time_source)+")")}</small></span></button>`).join("");
 c.innerHTML=`<div class="et-fleet-card-top"><b>🚚 ${esc(r.t?.truck_number||"—")}</b><button class="et-fleet-card-x" onclick="window.EktaTracking.closeFastagVehicleCard()">×</button></div><div class="et-fleet-card-grid"><div>Status<b>${esc(r.status||"—")}</b></div><div>Driver<b>${esc(r.d?.name||"—")}</b></div><div>Phone<b>${esc(r.d?.phone||"—")}</b></div><div>FASTag Last Location<b>${esc(r.geo?.place||"—")}</b><span>${esc(r.geo?.district||"—")}, ${esc(r.geo?.state||"—")}</span></div></div>${mapStageButtons(r.t.id)}${fastagDriverActions(r)}<div class="muted" style="font-size:11px;margin:8px 0" title="Coordinates: ${esc(r.lat)}, ${esc(r.lng)}">${esc(fastagAgeNotice(r.time))} • ${esc(fastagTime(r.time)+(r.time_source?" ("+etFastagTimeLabel(r.time_source)+")":""))}</div><div class="et-fastag-timeline"><b>${history.length} toll crossing${history.length===1?"":"s"} • chronological order</b>${list||'<div class="muted" style="padding:10px">No toll crossing in this date range.</div>'}</div>`;
 c.classList.add("show");
}
let etFastagVisibleHistory=[];
function focusFastagVisit(index){
 const x=etFastagVisibleHistory[index];if(!x||!etFastagMap)return;
 const m=etFastagHistoryMarkers.find(m=>m.__visits?.includes(index));
 etFastagMap.panTo(m?.getPosition()||{lat:x.lat,lng:x.lng});if((etFastagMap.getZoom()||5)>8)etFastagMap.setZoom(8);
 if(m){if(etFastagInfo)etFastagInfo.close();etFastagInfo=new google.maps.InfoWindow({content:`<b>Visit ${index+1}</b><br>${esc(x.geo?.place||"Toll crossing")}<br>${esc(fastagTime(x.effective_time)+" ("+etFastagTimeLabel(x.time_source)+")")}`});etFastagInfo.open({map:etFastagMap,anchor:m})}
}

/* FASTag road geometry is requested through an authenticated Supabase Edge Function.
   The Google Routes key stays server-side; existing Maps/Roads keys remain unchanged. */
async function fastagComputeRoadRoute(origin,destination,intermediates=[]){
 if(!S?.functions?.invoke)throw new Error('Supabase Edge Functions client unavailable');
 const points=[origin,...intermediates,destination].map(p=>({lat:Number(p.lat),lng:Number(p.lng)}));
 const {data,error}=await S.functions.invoke('fastag-route',{body:{points}});
 if(error){
  let detail=error.message||'Edge Function request failed';
  try{const payload=await error.context?.json?.();detail=payload?.error||detail}catch(_){}
  throw new Error(detail);
 }
 if(!data?.encoded||!Number.isFinite(Number(data.km)))throw new Error(data?.error||'No road geometry returned');
 return {km:Number(data.km),encoded:data.encoded};
}
function fastagDecodePolyline(encoded){
 const points=[];let index=0,lat=0,lng=0;
 while(index<encoded.length){
  const values=[];
  for(let j=0;j<2;j++){
   let result=0,shift=0,b;
   do{if(index>=encoded.length)throw new Error('Invalid route polyline');b=encoded.charCodeAt(index++)-63;result|=(b&31)<<shift;shift+=5}while(b>=32);
   values.push((result&1)?~(result>>1):(result>>1));
  }
  lat+=values[0];lng+=values[1];points.push({lat:lat/1e5,lng:lng/1e5});
 }
 return points;
}
let etFastagListFilter="ALL";
let etFastagFitRequest=0; // Ignore stale zoom callbacks after filter changes.
function etMapStatus(r){return !r.d&&r.status==="EMPTY"?"NO_DRIVER":r.status}
function etMapMatchesStatus(r,k){return k==="ALL"||(k==="ACTIVE_TRIP"?Boolean(r.trip):etMapStatus(r)===k)}
function fastagFilteredRows(){
 const q=clean($("etFastagSearch")?.value).toLowerCase();
 return (etFastagRows||[]).filter(r=>
  etMapMatchesStatus(r,etFastagListFilter)&&
  (!q||[r.t?.truck_number,r.d?.name,r.d?.phone,r.status,r.geo?.place,r.geo?.district,r.geo?.state,r.trip?.loading_point,r.trip?.from_location,r.trip?.destination,r.trip?.to_location].join(" ").toLowerCase().includes(q))
 );
}
// Restore the active FASTag status filter after closing a truck card.
function fitFastagFilteredVehicles(){
 if(!etFastagMap)return;
 const request=++etFastagFitRequest;
 const visible=etFastagMarkers.filter(m=>m.getMap()===etFastagMap);
 if(!visible.length)return;
 // Do not zoom excessively when only one vehicle matches the filter.
 if(visible.length===1){
  etFastagMap.panTo(visible[0].getPosition());
  if((etFastagMap.getZoom()||5)>9)etFastagMap.setZoom(9);
  return;
 }
 const bounds=new google.maps.LatLngBounds();
 visible.forEach(m=>bounds.extend(m.getPosition()));
 etFastagMap.fitBounds(bounds,65);
 google.maps.event.addListenerOnce(etFastagMap,"idle",()=>{
  if(request!==etFastagFitRequest||!etFastagMap||etFastagSelectedId)return;
  if(etFastagMap.getZoom()>8)etFastagMap.setZoom(8);
 });
}
function closeFastagVehicleCard(){
 // Reuse the existing restore routine; it cancels pending history requests,
 // clears route overlays, restores filtered markers and clustering.
 showAllFastagVehicles();
}
function applyFastagMapFilter(options={}){
 if(!etFastagMap)return;
 const ids=new Set(fastagFilteredRows().map(r=>String(r.t.id)));
 // Changing a status/search filter ends the single-truck history view.
 if(etFastagSelectedId){++etFastagHistoryToken;etFastagSelectedId=null;etFastagVisibleHistory=[];clearFastagHistory();}
 $("etFastagMapCard")?.classList.remove("show");
 if(etFastagInfo){etFastagInfo.close();etFastagInfo=null;}
 for(const m of etFastagMarkers){const row=(etFastagRows||[]).find(r=>String(r.t.id)===String(m.__truckId));if(row)m.setIcon(fastagTruckMarkerIcon(etMapStatus(row),row.t.truck_number,fastagProgramRoute(row.trip)));m.setMap(ids.has(String(m.__truckId))?etFastagMap:null);}
 buildFastagClusters();
 if(!options.preserveCamera)fitFastagFilteredVehicles();
 const b=$("etFastagShowAll");if(b)b.style.display="none";
}
function setFastagListFilter(filter){
 const valid=["ALL","RUNNING","REPORTING","EMPTY","NO_DRIVER","ACTIVE_TRIP"];
 etFastagListFilter=valid.includes(filter)?filter:"ALL";
 renderFastagVehicleList();
 applyFastagMapFilter();
}
function renderFastagVehicleList(){
 const box=$("etFastagVehicleList");if(!box)return;const q=clean($("etFastagSearch")?.value).toLowerCase();
 const all=etFastagRows||[];
 const tabs=$("etFastagTabs");
 if(tabs){
  const options=[["ALL","All"],["RUNNING","Running"],["REPORTING","Reporting"],["EMPTY","Empty"],["NO_DRIVER","No Driver"],["ACTIVE_TRIP","Active Trip"]];
  tabs.innerHTML=options.map(([key,label])=>{
   const count=all.filter(r=>etMapMatchesStatus(r,key)).length;
   return `<button type="button" class="${etFastagListFilter===key?"active":""}" aria-pressed="${etFastagListFilter===key}" onclick="window.EktaTracking.setFastagListFilter('${key}')">${label} (${count})</button>`;
  }).join("");
 }
 const rows=fastagFilteredRows();
 if($("etFastagCount")){const missing=rows.filter(r=>!r.hasLocation).length;$("etFastagCount").textContent=`${rows.length} vehicles • ${rows.length-missing} on map${missing?` • ${missing} without FASTag coordinates`:""}`;}
 box.innerHTML=rows.length?rows.map(r=>`<div class="et-fleet-row" style="grid-template-columns:.90fr .62fr .76fr .80fr 1.35fr 1.25fr" onclick="${r.hasLocation?`window.EktaTracking.selectFastagVehicle('${esc(r.t.id)}')`:``}"><div class="et-fleet-veh">🚚 ${esc(r.t.truck_number||"—")}</div><div><span class="et-fleet-pill ${esc(etMapStatus(r))}">${!r.d?"NO DRIVER":esc(r.status)}</span></div><div class="et-fleet-cell">${esc(r.d?.name||"—")}</div><div class="et-fleet-cell">${esc(r.d?.phone||"—")}</div><div class="et-fleet-cell"><b>${esc(r.geo?.place||"—")}</b><br><span>${esc(r.geo?.district||"—")}, ${esc(r.geo?.state||"—")}</span><br><span class="muted">${esc(fastagTime(r.time)+(r.time_source?" ("+etFastagTimeLabel(r.time_source)+")":""))}</span></div><div class="et-fleet-cell">${r.trip?`<b>${esc(r.trip.loading_point||r.trip.from_location||"—")}</b><br><span style="color:#718096">↓</span><br><b>${esc(r.trip.destination||r.trip.to_location||"—")}</b>`:`<span class="muted">No Active Trip</span>`}</div></div>`).join(""):`<div class="et-fleet-empty">No vehicles match this filter.</div>`;
}
/* FASTag visit pins: show EACH crossing number, even repeated tolls. The little
   connector points back to the actual toll; road routes use ORIGINAL coordinates. */
function fastagOffsetVisit(center,index,total){
 const slot=index%12,ring=Math.floor(index/12);
 const radius=total===1?0:Math.min(75,28+ring*19);
 const angle=(-Math.PI/2)+(2*Math.PI*slot/Math.min(12,total));
 const north=radius*Math.cos(angle),east=radius*Math.sin(angle);
 return {lat:center.lat+north/111320,lng:center.lng+east/(111320*Math.max(.3,Math.cos(center.lat*Math.PI/180)))};
}
function fastagDirectionsSegment(points){
 return new Promise((resolve,reject)=>{
  if(!google.maps.DirectionsService)return reject(new Error('Maps Directions service unavailable'));
  const service=new google.maps.DirectionsService();
  service.route({origin:{lat:points[0].lat,lng:points[0].lng},destination:{lat:points[points.length-1].lat,lng:points[points.length-1].lng},waypoints:points.slice(1,-1).map(p=>({location:{lat:p.lat,lng:p.lng},stopover:true})),optimizeWaypoints:false,travelMode:google.maps.TravelMode.DRIVING,provideRouteAlternatives:false},(result,status)=>{
   if(status==='OK'&&result?.routes?.[0])resolve(result.routes[0]);
   else reject(new Error('Directions '+status));
  });
 });
}
async function drawFastagHistory(r,history,token){
 clearFastagHistory();etFastagVisibleHistory=history;
 if(!etFastagMap||!history.length)return;
 const bounds=new google.maps.LatLngBounds();
 const groups=[];
 for(let i=0;i<history.length;i++){
  const x=history[i];bounds.extend({lat:x.lat,lng:x.lng});
  let g=groups.find(g=>Math.abs(g.lat-x.lat)<.0008&&Math.abs(g.lng-x.lng)<.0008);
  if(!g){g={lat:x.lat,lng:x.lng,indices:[]};groups.push(g)}g.indices.push(i);
 }
 // Every crossing keeps its chronological number. Repeated toll visits fan out
 // around the real location instead of collapsing into unhelpful 2x bubbles.
 for(const g of groups){
  const center={lat:g.lat,lng:g.lng};
  for(let k=0;k<g.indices.length;k++){
   const i=g.indices[k],x=history[i],pos=fastagOffsetVisit(center,k,g.indices.length);
   const isLast=i===history.length-1;
   if(g.indices.length>1){
    etFastagRoadLines.push(new google.maps.Polyline({map:etFastagMap,path:[center,pos],strokeColor:'#64748b',strokeOpacity:.62,strokeWeight:1.5,zIndex:70}));
   }
   const marker=new google.maps.Marker({position:pos,map:etFastagMap,
    icon:{path:google.maps.SymbolPath.CIRCLE,scale:14,fillColor:isLast?'#0f766e':'#2563eb',fillOpacity:1,strokeColor:'#fff',strokeWeight:2.5},
    label:{text:String(i+1),color:'#fff',fontSize:'11px',fontWeight:'800'},
    zIndex:300+i,title:`Visit ${i+1} • ${fastagTime(x.effective_time)+" ("+etFastagTimeLabel(x.time_source)+")"}`});
   marker.__visits=[i];marker.addListener('click',()=>focusFastagVisit(i));
   etFastagHistoryMarkers.push(marker);
  }
 }
 // Keep the operator's existing zoom when opening a vehicle. Only pan if needed.
 const selectedPoint={lat:r.lat,lng:r.lng};
 if(!etFastagMap.getBounds()?.contains(selectedPoint))etFastagMap.panTo(selectedPoint);
 if((etFastagMap.getZoom()||5)>9)etFastagMap.setZoom(9);
 // Keep truck visually in FRONT of visit pins. Never hide it behind the numbers.
 etFastagMarkers.forEach(m=>{if(String(m.__truckId)===String(r.t.id)){m.setIcon(fastagSelectedTruckIcon(r));m.setZIndex(100000)}});
 if(history.length<2)return;
 // Consecutive repeats do not need a separate road request, but all visits
 // remain numbered above. Use the actual toll coordinates for road geometry.
 const distinct=history.filter((x,i)=>i===0||Math.abs(x.lat-history[i-1].lat)>.0008||Math.abs(x.lng-history[i-1].lng)>.0008);
 if(distinct.length<2)return;
 const chunks=[];for(let i=0;i<distinct.length-1;i+=8)chunks.push(distinct.slice(i,Math.min(i+9,distinct.length)));
 let success=0,failures=0,firstFailure='';
 // Render only genuine road geometry. Never present straight toll-to-toll
 // dotted connections as a road, because they can mislead dispatchers.
 for(const points of chunks){
  if(token!==etFastagHistoryToken)return;
  try{
   // Routes API v2 is called securely from the FASTag Supabase Edge Function.
   const route=await fastagComputeRoadRoute(points[0],points[points.length-1],points.slice(1,-1));
   if(token!==etFastagHistoryToken)return;
   const path=fastagDecodePolyline(route.encoded);
   if(path.length<2)throw new Error('Routes API returned no road geometry');
   etFastagRoadLines.push(new google.maps.Polyline({path,map:etFastagMap,strokeColor:'#ffffff',strokeOpacity:.95,strokeWeight:8,zIndex:12}));
   etFastagRoadLines.push(new google.maps.Polyline({path,map:etFastagMap,strokeColor:'#2563eb',strokeOpacity:.95,strokeWeight:5,zIndex:14,icons:[{icon:{path:google.maps.SymbolPath.FORWARD_CLOSED_ARROW,scale:2,fillColor:'#ffffff',fillOpacity:1,strokeColor:'#ffffff',strokeWeight:1},offset:'35px',repeat:'140px'}]}));
   success++;
  }catch(e){
   failures++;
   if(!firstFailure)firstFailure=String(e?.message||e);
   console.warn('[EKTA] FASTag road routing:',e);
  }
 }
 const meta=$('etFastagHistoryMeta');
 if(meta&&token===etFastagHistoryToken){
  // Keep this bar concise; do not dump internal API troubleshooting into the map.
  if(failures)meta.textContent+=` • Road route: ${success} of ${chunks.length} sections available`;
  else meta.textContent+=' • Road route shown';
 }
 // Diagnostic status is accessible to the operator without an oversized banner.
 if(meta&&token===etFastagHistoryToken){
  meta.title=failures?`FASTag route service: ${firstFailure}. Check Edge Function deployment and server secret.`:'Road route available';
 }

}
async function selectFastagVehicle(id){
 const r=(etFastagRows||[]).find(x=>String(x.t.id)===String(id));if(!r)return;
 etFastagSelectedId=id;++etFastagFitRequest;const token=++etFastagHistoryToken;
 if(etFastagClusterer){etFastagClusterer.clearMarkers();etFastagClusterer=null}etFastagMarkers.forEach(m=>{const row=etFastagRows.find(x=>String(x.t.id)===String(m.__truckId));if(row)m.setIcon(fastagTruckMarkerIcon(etMapStatus(row),row.t.truck_number,fastagProgramRoute(row.trip)));m.setZIndex(undefined);m.setMap(String(m.__truckId)===String(id)?etFastagMap:null)});
 const meta=$("etFastagHistoryMeta"),w=fastagWindow();if(meta)meta.textContent=`${r.t.truck_number} • ${fastagTime(w.start)} → ${fastagTime(w.end)} • Loading...`;
 try{
  const history=await loadFastagHistory(r.t.truck_number);if(token!==etFastagHistoryToken)return;
  if(meta)meta.textContent=`${r.t.truck_number} • ${history.length} toll crossings • ${fastagTime(w.start)} → ${fastagTime(w.end)}`;
  showFastagCard(r,history);await drawFastagHistory(r,history,token);
 }catch(e){if(meta&&token===etFastagHistoryToken)meta.textContent=`History could not load: ${e.message||e}`;return}
 const b=$("etFastagShowAll");if(b)b.style.display="inline-flex";
}
function showAllFastagVehicles(){
 ++etFastagFitRequest; ++etFastagHistoryToken;etFastagSelectedId=null;etFastagVisibleHistory=[];clearFastagHistory();if(etFastagInfo){etFastagInfo.close();etFastagInfo=null}
 const c=$("etFastagMapCard");if(c)c.classList.remove("show");
 etFastagMarkers.forEach(m=>{const row=etFastagRows.find(x=>String(x.t.id)===String(m.__truckId));if(row)m.setIcon(fastagTruckMarkerIcon(etMapStatus(row),row.t.truck_number,fastagProgramRoute(row.trip)));m.setZIndex(undefined);m.setMap(etFastagMap)});applyFastagMapFilter({preserveCamera:true});
 const b=$("etFastagShowAll");if(b)b.style.display="none";
}
async function renderFastagMap(){
 const canvas=$("etFastagMapCanvas");if(!canvas)return;
 try{
  await loadGoogleMapsAPI();
  try{await loadMarkerClusterer()}catch(e){console.warn("[EKTA TRACKING] FASTag clustering unavailable; using individual markers.",e.message)}
  const rows=await loadLatestFastagLocations(),center={lat:22.9734,lng:78.6569};
  if(!etFastagMap)etFastagMap=new google.maps.Map(canvas,{center,zoom:5,minZoom:3,maxZoom:10,mapTypeId:"roadmap",fullscreenControl:false,streetViewControl:true,mapTypeControl:true,gestureHandling:"greedy",restriction:{latLngBounds:{north:38.5,south:5.0,west:66.0,east:99.0},strictBounds:false}});
  const retainedCamera=etFastagMap.__ektaHasRendered ? {center:etFastagMap.getCenter(),zoom:etFastagMap.getZoom()} : null;
  clearFastagMapObjects();
  rows.forEach(r=>{
   if(!r.hasLocation) return;
   const marker=new google.maps.Marker({position:{lat:r.lat,lng:r.lng},map:etFastagMap,title:`${r.t.truck_number||"Truck"} • ${r.status||""}`,icon:fastagTruckMarkerIcon(etMapStatus(r),r.t.truck_number,fastagProgramRoute(r.trip))});
   marker.__truckId=r.t.id;marker.addListener("click",()=>selectFastagVehicle(r.t.id));etFastagMarkers.push(marker);
  });
  // Keep the operator’s chosen camera when rebuilding markers after an edit or refresh.
  renderFastagVehicleList();applyFastagMapFilter({preserveCamera:Boolean(retainedCamera)});
  if(retainedCamera){etFastagMap.setCenter(retainedCamera.center);etFastagMap.setZoom(retainedCamera.zoom);}
  etFastagMap.__ektaHasRendered=true;
  fastagRangeUI();
 }catch(e){console.error("[EKTA TRACKING] FASTag map failed:",e);canvas.innerHTML=`<div class="et-map-api-note"><b>FASTag map could not load</b><br>${esc(e.message||"Unknown error")}</div>`}
}
function toggleFastagFullScreen(){
 const page=$("etFastagMapPage");if(!page)return;
 if(document.fullscreenElement===page){document.exitFullscreen?.().catch(e=>console.warn("FASTag fullscreen exit:",e));return;}
 if(document.fullscreenElement){document.exitFullscreen?.().then(()=>page.requestFullscreen?.()).catch(e=>console.warn("FASTag fullscreen:",e));return;}
 page.requestFullscreen?.().catch(e=>console.warn("FASTag fullscreen unavailable:",e));
}
document.addEventListener("fullscreenchange",()=>{
 const btn=$("etFastagBrowserFullScreen");if(btn)btn.textContent=document.fullscreenElement===$("etFastagMapPage")?"⛶ Exit Full Screen":"⛶ Full Screen";
 if(etFastagMap&&$("etFastagMapPage")?.classList.contains("show")){
  const center=etFastagMap.getCenter(),zoom=etFastagMap.getZoom();
  requestAnimationFrame(()=>{google.maps.event.trigger(etFastagMap,"resize");if(center)etFastagMap.setCenter(center);if(zoom!=null)etFastagMap.setZoom(zoom)});
 }
});
function openFastagMap(){fastagRangeUI();const p=$("etFastagMapPage");if(!p)return;const sourceCard=clean(filterStatus).toUpperCase();etFastagListFilter=["RUNNING","REPORTING","EMPTY","NO_DRIVER"].includes(sourceCard)?sourceCard:"ALL";p.classList.add("show");p.setAttribute("aria-hidden","false");document.body.style.overflow="hidden";renderFastagMap()}
function closeFastagMap(){if(document.fullscreenElement===$("etFastagMapPage"))document.exitFullscreen?.().catch(()=>{});[...etMapModalHomes.keys()].forEach(id=>closeModal(id));const p=$("etFastagMapPage");if(!p)return;p.classList.remove("show");p.setAttribute("aria-hidden","true")}
async function refreshFastagMap(){await loadAll();if($("etFastagMapPage")?.classList.contains("show"))renderFastagMap()}

function openSelectedMapFullScreen(){
 if(!selectedMap?.t)return alertUser("Select a truck first from the Tracking table.");
 const p=$("etSelectedMapPage"),f=$("etSelectedMapFullFrame");if(!p||!f)return;
 $("etSelectedMapFullTitle").textContent=`${selectedMap.t.truck_number||"Truck"} — Live Location`;
 const l=selectedMap.loc,hasGPS=l?.latitude!=null&&l?.longitude!=null;
 $("etSelectedMapFullMeta").textContent=hasGPS?`${l.latitude}, ${l.longitude}`:(l?.location||selectedMap.trip?.current_location||"Google Maps");
 f.src=`https://www.google.com/maps?q=${encodeURIComponent(mapQuery())}&z=13&output=embed`;
 p.classList.add("show");p.setAttribute("aria-hidden","false");document.body.style.overflow="hidden";
}
function closeSelectedMapFullScreen(){const p=$("etSelectedMapPage");if(!p)return;p.classList.remove("show");p.setAttribute("aria-hidden","true")}


/* E-Way duplicate protection — read-only cross-fleet lookup before saving. */
function etEwayNumber(v){return clean(v).replace(/\s+/g,"")}
function etEwayDuplicatePopup(number,vehicle,tripLabel){
 document.getElementById("etEwayDuplicateOverlay")?.remove();
 const layer=document.createElement("div");layer.id="etEwayDuplicateOverlay";
 layer.style.cssText="position:fixed;inset:0;z-index:2147483600;background:rgba(15,35,60,.60);display:flex;align-items:center;justify-content:center;padding:18px";
 layer.innerHTML=`<div role="alertdialog" aria-modal="true" aria-labelledby="etEwayDuplicateTitle" style="width:min(420px,100%);background:#fff;border-radius:20px;padding:27px 23px;box-shadow:0 25px 80px #10233b55;text-align:center;font-family:Inter,Segoe UI,Arial,sans-serif;color:#173653"><div style="width:62px;height:62px;margin:0 auto 12px;border-radius:50%;display:grid;place-items:center;background:#fff0d5;color:#c47a00;font-size:30px">⚠</div><h2 id="etEwayDuplicateTitle" style="font-size:20px;margin:0 0 8px">E-Way Bill Already Exists!</h2><p style="font-size:13px;color:#68758a;margin:0 0 18px">यह E-Way Bill पहले से रजिस्टर है।</p><div style="background:#f5f8fc;border:1px solid #e4ebf4;border-radius:12px;padding:14px;margin-bottom:12px"><div style="font-size:11px;color:#68758a">E-Way Bill Number</div><div style="font-size:20px;font-weight:900;letter-spacing:.4px;margin:4px 0 12px">${esc(number)}</div><div style="border-top:1px solid #e4ebf4;padding-top:11px;font-size:12px;color:#68758a">Already Registered Vehicle</div><div style="font-size:19px;font-weight:900;color:#b42335;margin-top:4px">${esc(vehicle||"Vehicle not available")}</div>${tripLabel?`<div style="font-size:11px;color:#68758a;margin-top:5px">Trip: ${esc(tripLabel)}</div>`:""}</div><p style="font-size:12px;color:#5b6b82;margin:0 0 16px">कृपया Number चेक करें। Duplicate Save नहीं होगा।</p><button type="button" id="etEwayDuplicateOK" style="width:100%;background:#3677b6;color:white;border:0;border-radius:10px;padding:12px;font-weight:800;cursor:pointer">OK, समझ गया</button></div>`;
 document.body.appendChild(layer);
 const close=()=>layer.remove();layer.querySelector("#etEwayDuplicateOK").onclick=close;
 layer.addEventListener("keydown",e=>{if(e.key==="Escape"||e.key==="Enter"){e.preventDefault();close()}});
 layer.querySelector("#etEwayDuplicateOK").focus();
}
async function etEwayFetchAll(table,columns){
 const result=[];
 for(let offset=0;offset<100000;offset+=1000){
  const r=await S.from(table).select(columns).range(offset,offset+999);
  if(r.error)throw new Error(table+": "+r.error.message);
  const batch=r.data||[];result.push(...batch);
  if(batch.length<1000)return result;
 }
 throw new Error(table+" has too many records to verify safely. Contact administrator.");
}
async function etEwayFindDuplicate(number,exclude){
 const target=etEwayNumber(number);if(!target)return null;
 // Fetch from Supabase rather than trusting cached/active-only register rows.
 // Includes completed trips and Market notes, not just current active trips.
 const fleet=await etEwayFetchAll(T.eway,"id,trip_id,truck_id,eway_bill_number");
 const own=fleet.find(b=>etEwayNumber(b.eway_bill_number)===target&&!(exclude?.kind==="own"&&String(b.id)===String(exclude.id)));
 if(own){
  const v=trucks.find(t=>String(t.id)===String(own.truck_id));
  let vehicle=clean(v?.truck_number),tripLabel=clean(trips.find(t=>String(t.id)===String(own.trip_id))?.trip_number);
  if(!vehicle||!tripLabel){
   const r=await S.from(T.trips).select("id,truck_id,trip_number").eq("id",own.trip_id).maybeSingle();
   if(r.error)throw new Error("Trip lookup failed: "+r.error.message);
   if(!vehicle){const tr=await S.from(T.trucks).select("truck_number").eq("id",own.truck_id||r.data?.truck_id).maybeSingle();if(tr.error)throw new Error("Truck lookup failed: "+tr.error.message);vehicle=clean(tr.data?.truck_number)}
   tripLabel=tripLabel||clean(r.data?.trip_number);
  }
  return {vehicle:vehicle||"Vehicle not found",tripLabel};
 }
 const market=await etEwayFetchAll("market_trips","id,vehicle_id,trip_number,notes");
 let match=null;
 for(const t of market){
  if(exclude?.kind==="market"&&String(exclude.id)===String(t.id))continue;
  if(marketEwayDecode(t.notes).some(b=>etEwayNumber(b.eway_bill_number)===target)){match=t;break}
 }
 if(match){
  const r=await S.from("market_vehicles").select("truck_number").eq("id",match.vehicle_id).maybeSingle();
  if(r.error)throw new Error("Market vehicle lookup failed: "+r.error.message);
  return {vehicle:clean(r.data?.truck_number)||"Vehicle not found",tripLabel:clean(match.trip_number)};
 }
 return null;
}
/* Market E-Way integration: separate market_trips records, no fleet trip duplication. */
let etMarketEwayTrips=[];
const marketEwayMarker=/\[MARKET_EWAY_V1:([A-Za-z0-9_-]+)\]/;
function marketEwayDecode(notes){
 const m=clean(notes).match(marketEwayMarker);if(!m)return [];
 try{const b=m[1].replace(/-/g,"+").replace(/_/g,"/");const raw=decodeURIComponent(escape(atob(b)));const list=JSON.parse(raw);return Array.isArray(list)?list:[]}catch(e){console.warn("Market E-Way metadata could not be decoded",e);return []}
}
function marketEwayEncode(list){return btoa(unescape(encodeURIComponent(JSON.stringify(list)))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"")}
// Resolve Market Party from its saved Party Master ID; never guess from a similar name.
function marketLinkedPartyId(notes){
 const m=clean(notes).match(/\[MARKET_PARTY_META:([A-Za-z0-9_-]+)\]/);
 if(!m)return "";
 try{const b=m[1].replace(/-/g,"+").replace(/_/g,"/");return clean(JSON.parse(decodeURIComponent(escape(atob(b)))).partyId)}catch(e){return ""}
}
function marketResolvedPartyName(t,byId){
 const id=marketLinkedPartyId(t.notes);
 // Market screen displays the saved trip party label (including code/unit/city).
 // Do not replace it with a shorter Party Master name.
 return clean(t.party_name)||(id&&byId.get(id)?.name)||"";
}
async function loadMarketPartyNames(){
 const byId=new Map();
 try{
  for(let offset=0;offset<100000;offset+=1000){
   const r=await S.from(T.parties).select("id,name,party_type,party_code").range(offset,offset+999);
   if(r.error)throw r.error;
   const batch=r.data||[];batch.forEach(p=>byId.set(String(p.id),p));
   if(batch.length<1000)break;
  }
 }catch(e){console.warn("[EKTA] Market Party Master lookup unavailable; saved trip names retained:",e.message)}
 return byId;
}
async function loadMarketEwayTrips(){
 try{
  const [ts,vs,os,marketParties]=await Promise.all([S.from("market_trips").select("*").limit(5000),S.from("market_vehicles").select("id,truck_number,transporter_id").limit(5000),S.from("market_transporters").select("id,transporter_name").limit(5000),loadMarketPartyNames()]);
  for(const r of [ts,vs,os])if(r.error)throw r.error;
  const vehicles=new Map((vs.data||[]).map(v=>[String(v.id),v]));const owners=new Map((os.data||[]).map(o=>[String(o.id),o.transporter_name]));
  etMarketEwayTrips=(ts.data||[]).filter(t=>{
   // Match the OWN fleet's active-register lifecycle: LR required; completed/cancelled excluded.
   const stage=clean(t.trip_status).toUpperCase().replace(/[_-]/g," ");
   return !["COMPLETED","CANCELLED","CANCELED","EMPTY"].includes(stage)
    && !!dateOnly(t.lr_date||getNote(t.notes,"LR_DATE"));
  }).map(t=>{
   const v=vehicles.get(String(t.vehicle_id));
   const linkedId=marketLinkedPartyId(t.notes)||clean(t.party_id);
   let linked=linkedId?marketParties.get(String(linkedId)):null;
   // Only use an unambiguous exact party-code match when old market notes lack a party ID.
   if(!linked){
    const code=clean(t.party_name).split(/[ _]/)[0].toUpperCase();
    const matches=[...marketParties.values()].filter(p=>clean(p.party_code).toUpperCase()===code);
    if(code&&matches.length===1)linked=matches[0];
   }
   const partyKind=linked?(isBillingClient(linked)?"BILLING":"TRANSPORTER"):"UNMAPPED";
   return {...t,party_name:marketResolvedPartyName(t,marketParties),_market:true,_marketPartyKind:partyKind,
    _marketTruck:v?.truck_number||"",_marketOwner:owners.get(String(v?.transporter_id||t.transporter_id))||"",
    _marketBills:marketEwayDecode(t.notes)};
  });
 }catch(e){console.warn("[EKTA] Market E-Way records unavailable; original fleet register preserved:",e.message);etMarketEwayTrips=[]}
}
// Market transporter records need only the expiry date, as in the OWN transporter flow.
function marketTransporterEwayDate(t){return getNote(t?.notes,"TRANSPORTER_EWAY_VALID_UNTIL")||getNote(t?.notes,"TRANSPORTER_EWAY_DATE")}
function marketVisibleEwayBills(t){
 if(t._marketPartyKind!=="TRANSPORTER")return t._marketBills||[];
 return transporterExpiryBills(t);
}
function marketEwayStatus(t){const bills=marketVisibleEwayBills(t);if(!bills.length)return "PENDING";if(bills.some(b=>ewayBillStatus(b)==="EXPIRED"))return "EXPIRED";if(bills.some(b=>ewayBillStatus(b)==="WARNING"))return "WARNING";return "OK"}
function marketEwayBillColumn(bills,kind,id){
 const items=bills.length?bills:[null];
 return `<div class="et-eway-per-bill">${items.map(b=>{
  if(kind==="number")return b?`<button class="eway-number eway-text-read" type="button" onclick="window.EktaTracking.openMarketEwayEdit('${id}')">${esc(b.eway_bill_number||"Not required")}</button>`:`<span class="eway-empty-cell">Not entered</span>`;
  if(kind==="issued")return `<span>${b?esc(fmtDT(b.eway_bill_date)):"—"}</span>`;
  if(kind==="expiry")return `<span>${b?esc(fmtDT(b.valid_until)):"—"}</span>`;
  if(kind==="timer")return b?`<span class="eway-countdown" data-eway-expiry="${esc(b.valid_until||"")}">${esc(ewayRemaining(b.valid_until))}</span>`:`<span>—</span>`;
  return `<span>${ewayStatusLabel(b?ewayBillStatus(b):"PENDING")}</span>`;
 }).map(x=>`<div class="et-eway-bill-line">${x}</div>`).join("")}</div>`;
}
// E-Way register uses the actual trip lifecycle; never infer status from bill expiry.
function ewayTripStage(t){
 if(t?._market){
  const s=clean(t.trip_status).toUpperCase().replace(/[_-]/g," ");
  if(["DELIVERED","REPORTING","REPORTED","UNLOADING"].includes(s))return "REPORTING";
  if(["PLANNED","PROGRAM","PROGRAMMED","PENDING"].includes(s))return "PROGRAM";
  if(["LOADING","AT LOADING"].includes(s))return "LOADING";
  if(["RUNNING","IN TRANSIT","INTRANSIT","ON TRIP","LOADED"].includes(s))return "RUNNING";
  return s||"—";
 }
 const s=statusOf(t);
 return s==="EMPTY"||s==="CANCELLED"?"—":s;
}
function ewayTripStageCell(t){
 const s=ewayTripStage(t);
 const color=s==="RUNNING"?"running":s==="REPORTING"?"reporting":s==="LOADING"?"loading":"program";
 return `<span class="et-eway-trip-stage et-eway-trip-${color}">${esc(s)}</span>`;
}
function marketEwayRow(t){
 const bills=marketVisibleEwayBills(t),s=marketEwayStatus(t),nearest=bills.filter(b=>b.valid_until).sort((a,b)=>new Date(a.valid_until)-new Date(b.valid_until))[0];
 const latest=bills.slice().sort((a,b)=>new Date(b.eway_bill_date||0)-new Date(a.eway_bill_date||0))[0];
 const id=esc(String(t.id));return `<tr class="et-market-eway-row"><td class="eway-truck-cell"><strong>${esc(t._marketTruck||"—")} <span class="et-market-eway-tag">MARKET</span></strong><span class="et-market-eway-owner" title="${esc(t._marketOwner)}">${esc(t._marketOwner||"Owner not recorded")}</span><small>${esc(t.trip_number||"")} · ${esc(fmt(t.program_date))}</small></td>
 <td class="et-party-cell">${esc(t.party_name||"—")}</td><td><span class="et-party-kind">${esc(t._marketPartyKind==="UNMAPPED"?"PARTY UNMAPPED":t._marketPartyKind)}</span></td><td>${ewayTripStageCell(t)}</td>
 <td class="et-route-cell">${esc(t.from_location||"—")} <span class="et-route-arrow">→</span> ${esc(t.to_location||"—")}</td>
 <td>${marketEwayBillColumn(bills,"number",id)}</td>
 <td>${marketEwayBillColumn(bills,"issued",id)}</td>
 <td>${marketEwayBillColumn(bills,"expiry",id)}</td>
 <td>${marketEwayBillColumn(bills,"timer",id)}</td>
 <td>${marketEwayBillColumn(bills,"status",id)}</td><td><button type="button" class="btn eway-manage" onclick="window.EktaTracking.openMarketEwayEdit('${id}')">＋ ${t._marketPartyKind==="TRANSPORTER"?'Manage Dates':bills.length?'Manage Bills':'Enter Bill'}</button></td></tr>`;
}
function openMarketEwayEdit(id){
 const t=etMarketEwayTrips.find(t=>String(t.id)===String(id));if(!t)return alertUser("Market trip not found. Refresh the E-Way Register.");
 if(t._marketPartyKind==="UNMAPPED")return alertUser("Billing/Transporter Party mapping is missing for this Market trip. Link the correct Party Master record before entering E-Way details.");
 const transporter=t._marketPartyKind==="TRANSPORTER";
 const old=document.getElementById("etMarketEwayOverlay");if(old)old.remove();
 const overlay=document.createElement("div");overlay.id="etMarketEwayOverlay";overlay.className="modal show";overlay.style.zIndex="100600";
 const rows=(t._marketBills||[]).map(b=>({number:b.eway_bill_number,expiry:dateOnly(b.valid_until)}));
 const billRow=(number="",expiry="")=>`<div class="et-market-bill-row" style="display:grid;grid-template-columns:1fr 1fr auto;gap:8px;margin:8px 0;align-items:end"><div class="field"><label>E-Way Bill Number *</label><input class="et-input et-market-bill-number" inputmode="numeric" maxlength="12" pattern="[0-9]{12}" required placeholder="12-digit number" value="${esc(number)}"></div><div class="field"><label>Valid Upto — Expiry Date *</label><input class="et-input et-market-bill-expiry" type="date" required value="${esc(expiry)}"></div><button type="button" class="et-btn et-market-remove-bill" aria-label="Remove bill">×</button></div>`;
 overlay.innerHTML=`<div class="box" style="width:min(650px,100%);max-height:90vh;overflow:auto"><div class="mh"><b>${transporter?'TRANSPORTER — EDIT VALID UNTIL':'ADD / EDIT E-WAY BILLS'} · MARKET</b><button class="x" type="button" id="etMarketEwayClose">×</button></div><form class="mb" id="etMarketEwayForm"><div class="et-notice"><b>${esc(t._marketTruck)}</b> · ${esc(t._marketOwner)}<div style="font-size:11px">${esc(t.trip_number)} · ${esc(t.party_name)}</div></div>${transporter?`<div class="field"><label>Valid Until Date (from E-Way Bill) *</label><div id="etMarketExpiryRows"></div><button type="button" class="et-btn" id="etMarketExpiryAdd">＋ Add Another E-Way Bill</button><div class="eway-doc-note">Transporter: only the Valid Until date is required.</div></div>`:`<div class="field"><label>E-Way Bill Issue Date (from document) *</label><input class="et-input" type="date" id="etMarketEwayIssueDate" required value="${esc(dateOnly((t._marketBills||[])[0]?.eway_bill_date))}"></div><div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:12px"><b>E-Way Bills</b><button type="button" class="et-btn" id="etMarketAddBill">＋ Add Bill</button></div><div id="etMarketBillRows">${(rows.length?rows:[{number:"",expiry:""}]).map(r=>billRow(r.number,r.expiry)).join("")}</div>`}<div id="etMarketEwayError" role="alert" style="color:#b42335;font-size:11px;margin-top:8px"></div><div class="et-footer"><button type="button" class="et-btn" id="etMarketEwayCancel">Cancel</button><button class="et-btn et-primary" id="etMarketEwaySave" type="submit">Save E-Way Details</button></div></form></div>`;
 document.body.appendChild(overlay);
 const close=()=>overlay.remove();overlay.querySelector("#etMarketEwayClose").onclick=close;overlay.querySelector("#etMarketEwayCancel").onclick=close;
 if(transporter){const host=overlay.querySelector("#etMarketExpiryRows");setupExpiryRows(host,transporterDates(t));overlay.querySelector("#etMarketExpiryAdd").onclick=()=>host.insertAdjacentHTML("beforeend",expiryRow());}
 if(!transporter){
  overlay.querySelector("#etMarketAddBill").onclick=()=>overlay.querySelector("#etMarketBillRows").insertAdjacentHTML("beforeend",billRow());
  overlay.querySelector("#etMarketBillRows").addEventListener("click",e=>{
   if(!e.target.closest(".et-market-remove-bill"))return;
   const all=overlay.querySelectorAll(".et-market-bill-row");if(all.length<=1)return alertUser("Keep at least one bill row.");
   e.target.closest(".et-market-bill-row").remove();
  });
 }
 overlay.querySelector("#etMarketEwayForm").onsubmit=async e=>{
  e.preventDefault();const error=overlay.querySelector("#etMarketEwayError"),entries=[];
  let expiryDates=[];
  if(transporter){
   expiryDates=readExpiryRows(overlay.querySelector("#etMarketExpiryRows"));
   if(!expiryDates.length||!expiryDates.every(validTransporterDate)){error.textContent="Enter a valid expiry date.";return}
  }else{
   const issue=clean(overlay.querySelector("#etMarketEwayIssueDate").value);
   if(!/^\d{4}-\d{2}-\d{2}$/.test(issue)){error.textContent="Enter the E-Way issue date.";return}
   const seen=new Set();
   for(const row of overlay.querySelectorAll(".et-market-bill-row")){
    const number=clean(row.querySelector(".et-market-bill-number").value),expiry=clean(row.querySelector(".et-market-bill-expiry").value);
    if(!/^\d{12}$/.test(number)){error.textContent="Each E-Way Bill number must have 12 digits.";return}
    if(!/^\d{4}-\d{2}-\d{2}$/.test(expiry)||!Number.isFinite(Date.parse(expiry+"T12:00:00"))){error.textContent="Enter a valid expiry date.";return}
    if(expiry<issue){error.textContent="Expiry cannot be before issue date.";return}
    if(seen.has(number)){etEwayDuplicatePopup(number,t._marketTruck,t.trip_number);return}seen.add(number);
    const prior=(t._marketBills||[]).find(b=>b.eway_bill_number===number);
    entries.push({eway_bill_number:number,eway_bill_date:prior?.eway_bill_date&&dateOnly(prior.eway_bill_date)===issue?prior.eway_bill_date:issue+"T00:00:00+05:30",valid_until:expiry+"T23:59:59+05:30"});
   }
  }
  const button=overlay.querySelector("#etMarketEwaySave");button.disabled=true;
  try{
   if(!transporter){
    // An existing bill in THIS Market trip is an edit, not a duplicate.
    // A repeated number in the form was rejected above.
    for(const entry of entries){
     const match=await etEwayFindDuplicate(entry.eway_bill_number,{kind:"market",id:t.id});
     if(match){etEwayDuplicatePopup(entry.eway_bill_number,match.vehicle,match.tripLabel);return}
    }
   }
   let notes=clean(t.notes);
   if(transporter)notes=transporterNotes(notes,expiryDates);
   else{
    const base=notes.replace(marketEwayMarker,"").trim();notes=base+(base?"\n":"")+"[MARKET_EWAY_V1:"+marketEwayEncode(entries)+"]";
   }
   const r=await S.from("market_trips").update({notes}).eq("id",t.id).select("id");
   if(r.error)throw r.error;if(!r.data?.length)throw new Error("No row returned; check Market update permissions.");
   close();await loadMarketEwayTrips();renderEwayPage();alertUser("Market E-Way details saved.");
  }catch(err){error.textContent="Save failed: "+(err.message||"Database error")}finally{button.disabled=false}
 };
}

/* ========================= 15. E-WAY — SELF-CONTAINED MULTI ===== */
function ewayTripRecords(){
 return trips
  // Completed/cancelled trips disappear from the ACTIVE E-Way page only.
  // Their bills are never deleted from Supabase and remain linked to old trip IDs.
  .filter(t=>!["completed","cancelled"].includes(clean(t.trip_status).toLowerCase()))
  .filter(t=>!["EMPTY","CANCELLED"].includes(clean(t.tracking_status).toUpperCase()))
  .filter(t=>!!dateOnly(t.lr_date||getNote(t.notes,"LR_DATE")));
}

function billsForTrip(tripId){
 return (ewayBills||[])
  .filter(x=>String(x.trip_id)===String(tripId))
  .sort((a,b)=>new Date(a.created_at||a.eway_bill_date||0)-new Date(b.created_at||b.eway_bill_date||0));
}

function currentVisibleBills(tripId){
 const t=trips.find(x=>String(x.id)===String(tripId));
 if(t&&isTransporterEwayTrip(t)){
  return transporterExpiryBills(t);
 }
 return billsForTrip(tripId);
}

function ewayBillStatus(x){
 if(!x)return "PENDING";
 const ex=x.valid_until?new Date(x.valid_until):null;
 if(!ex||isNaN(ex))return "OK";
 const diff=ex.getTime()-Date.now();
 if(diff<=0)return "EXPIRED";
 if(diff<=8*60*60*1000)return "WARNING";
 return "OK";
}

function transporterEwayDate(t){return getNote(t?.notes,"TRANSPORTER_EWAY_VALID_UNTIL")||getNote(t?.notes,"TRANSPORTER_EWAY_DATE");}
function transporterDates(t){
 const list=getNote(t?.notes,"TRANSPORTER_EWAY_DATES");
 return (list?list.split(","):[transporterEwayDate(t)]).filter(validTransporterDate);
}
function validTransporterDate(d){return /^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+"T00:00:00Z"))&&new Date(d+"T00:00:00Z").toISOString().slice(0,10)===d;}
function transporterExpiryBills(t){return transporterDates(t).map(date=>({id:"",trip_id:t.id,eway_bill_number:"",eway_bill_date:null,valid_until:date+"T23:59:59+05:30",_transporterExpiryOnly:true}));}
function transporterNotes(notes,dates){return putNote(putNote(notes,"TRANSPORTER_EWAY_VALID_UNTIL",dates.slice().sort()[0]),"TRANSPORTER_EWAY_DATES",dates.join(","));}
function expiryRow(date=""){return `<div class="et-expiry-row" style="display:flex;gap:8px;margin:8px 0;align-items:center"><input class="et-input et-expiry-date" type="date" required value="${esc(date)}"><button type="button" class="et-btn et-expiry-remove">×</button></div>`;}
function setupExpiryRows(host,dates){host.innerHTML=(dates.length?dates:[""]).map(expiryRow).join("");host.onclick=e=>{if(e.target.closest(".et-expiry-remove")&&host.children.length>1)e.target.closest(".et-expiry-row").remove();};}
function readExpiryRows(host){return [...host.querySelectorAll(".et-expiry-date")].map(x=>clean(x.value));}
function isTransporterEwayTrip(t){const p=party(t?.party_id);return !!p&&!isBillingClient(p);}
function ewayTripOverallStatus(t){
 const list=currentVisibleBills(t.id);
 if(!list.length)return "PENDING";
 if(list.some(x=>ewayBillStatus(x)==="EXPIRED"))return "EXPIRED";
 if(list.some(x=>ewayBillStatus(x)==="WARNING"))return "WARNING";
 return "OK";
}

function ewayLatestValidity(t){
 const list=currentVisibleBills(t.id).filter(x=>x.valid_until);
 if(!list.length)return null;
 return list.sort((a,b)=>new Date(b.valid_until)-new Date(a.valid_until))[0].valid_until;
}

function ewayStatusLabel(s){
 if(s==="PENDING")return `<span class="eway-status-pill pending">E-Way Bill Pending</span>`;
 if(s==="WARNING")return `<span class="eway-status-pill warn">⚠ Within 8 Hours</span>`;
 if(s==="EXPIRED")return `<span class="eway-status-pill expired">⚠ Expired</span>`;
 return `<span class="eway-status-pill ok">Valid</span>`;
}

function toggleEwayMenu(id){
 document.querySelectorAll(".eway-menu.show").forEach(x=>{if(x.id!==id)x.classList.remove("show")});
 $(id)?.classList.toggle("show");
}

async function openEwayRecords(){
 refreshUploadTrips();
 await loadMarketEwayTrips();
 $("etEwayDate").value="";
 $("etEwayPartyFilter").value="";
 $("etEwaySearch").value="";
 $("etEwayNumberSearch").value="";
 $("etEwayPartySearch").value="";
 $("etEwayExpiryDate").value="";
 $("etEwayStatusFilter").value="";
 renderEwayPage();
 $("etEwayPage").classList.add("show");
}

function closeEwayPage(){
 document.querySelectorAll(".eway-menu.show").forEach(x=>x.classList.remove("show"));
 closeModal("etEwayDetailModal");
 closeModal("etEwayEditModal");
 $("etEwayPage").classList.remove("show");
}

async function refreshEwayPage(){
 await loadAll();
 await loadMarketEwayTrips();
 renderEwayPage();
}

function clearEwayFilters(){
 $("etEwaySearch").value="";
 $("etEwayNumberSearch").value="";
 $("etEwayPartySearch").value="";
 $("etEwayExpiryDate").value="";
 $("etEwayPartyFilter").value="";
 $("etEwayDate").value="";
 $("etEwayStatusFilter").value="";
 renderEwayPage();
}

function ewayToday(){
 $("etEwayDate").value=today();
 renderEwayPage();
}

function ewayRemaining(v){if(!v)return "—";const ms=new Date(v).getTime()-Date.now();if(!Number.isFinite(ms))return "—";const m=Math.ceil(Math.abs(ms)/60000),d=Math.floor(m/1440),hr=Math.floor(m%1440/60),min=m%60;return `${ms<=0?"Expired ":""}${d?d+"d ":""}${hr}h ${min}m`;}
function ewayBillColumn(bills,kind,tripId){
 const items=bills.length?bills:[null];
 return `<div class="et-eway-per-bill">${items.map(b=>{
  if(kind==="number"&&b?._transporterExpiryOnly)return `<span class="eway-empty-cell">Not required</span>`;
  if(kind==="number")return b?`<button class="eway-number eway-text-read" type="button" onclick="window.EktaTracking.openEwayEdit('${esc(tripId)}','${esc(b.id)}')">${esc(b.eway_bill_number||"—")}</button>`:`<span class="eway-empty-cell">Not entered</span>`;
  if(kind==="issued")return `<span>${b?esc(fmtDT(b.eway_bill_date||b.valid_from)):"—"}</span>`;
  if(kind==="expiry")return `<span>${b?esc(fmtDT(b.valid_until)):"—"}</span>`;
  if(kind==="timer")return b?`<span class="eway-countdown" data-eway-expiry="${esc(b.valid_until||"")}">${esc(ewayRemaining(b.valid_until))}</span>`:`<span>—</span>`;
  return `<span>${ewayStatusLabel(b?ewayBillStatus(b):"PENDING")}</span>`;
 }).map(x=>`<div class="et-eway-bill-line">${x}</div>`).join("")}</div>`;
}
function ewayExpiryDay(v){
 if(!v)return "";const d=new Date(v);if(!Number.isFinite(d.getTime()))return "";
 const parts=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(d);
 const part=k=>parts.find(x=>x.type===k)?.value||"";return `${part("year")}-${part("month")}-${part("day")}`;
}
function renderEwayPage(){
 const normalize=v=>clean(v).toLowerCase().replace(/[^a-z0-9]/g,"");
 const vehicle=normalize($("etEwaySearch")?.value),number=normalize($("etEwayNumberSearch")?.value),pq=clean($("etEwayPartySearch")?.value).toLowerCase();
 const sf=$("etEwayStatusFilter")?.value||"",pf=$("etEwayPartyFilter")?.value||"",date=$("etEwayDate")?.value||"",expiry=$("etEwayExpiryDate")?.value||"";
 const matches=(t,truckNo,partyText,kind,bills,status)=>(!vehicle||normalize(truckNo).includes(vehicle))&&(!number||bills.some(b=>normalize(b.eway_bill_number).includes(number)))&&(!pq||partyText.toLowerCase().includes(pq))&&(!pf||kind===pf)&&(!date||dateOnly(t.lr_date||getNote(t.notes,"LR_DATE"))===date)&&(!expiry||bills.some(b=>ewayExpiryDay(b.valid_until)===expiry))&&(!sf||status===sf);
 const list=ewayTripRecords().filter(t=>{const tr=truck(t.truck_id),p=party(t.party_id);return matches(t,tr?.truck_number,[p?.name,p?.party_code,p?.city].join(" "),p?(isBillingClient(p)?"BILLING":"TRANSPORTER"):"",currentVisibleBills(t.id),ewayTripOverallStatus(t));});
 const marketList=etMarketEwayTrips.filter(t=>matches(t,t._marketTruck,[t.party_name,t._marketOwner].join(" "),t._marketPartyKind,marketVisibleEwayBills(t),marketEwayStatus(t)));
 const counts={PENDING:0,OK:0,WARNING:0,EXPIRED:0};list.forEach(t=>counts[ewayTripOverallStatus(t)]++);marketList.forEach(t=>counts[marketEwayStatus(t)]++);
 const total=list.length+marketList.length;
 const expiryCount=expiry?[...list.flatMap(t=>currentVisibleBills(t.id)),...marketList.flatMap(t=>marketVisibleEwayBills(t))].filter(b=>ewayExpiryDay(b.valid_until)===expiry).length:0;
 $("etEwayCount").textContent=`${total} trips`;
 const stats=$("etEwayStats");if(stats)stats.innerHTML=`<span class="eway-stat"><b>${total}</b>Matching Trips</span><span class="eway-stat"><b>${counts.OK}</b>Valid</span><span class="eway-stat"><b>${counts.WARNING}</b>Expiring ≤8h</span><span class="eway-stat"><b>${counts.EXPIRED}</b>Expired</span><span class="eway-stat"><b>${counts.PENDING}</b>Awaiting Details</span>${expiry?`<span class="eway-stat"><b>${expiryCount}</b>Bills expiring on ${esc(fmt(expiry))}</span>`:""}`;
 // Combine both fleets before sorting. A newly created trip always comes first.
 // Updating E-Way bills does not alter this position.
 const sortedRows=[...list.map(t=>({kind:"fleet",trip:t})),...marketList.map(t=>({kind:"market",trip:t}))]
  .sort((a,b)=>{
   const x=a.trip,y=b.trip;
   const at=Date.parse(x.created_at||"")||0,bt=Date.parse(y.created_at||"")||0;
   return bt-at||String(y.id||"").localeCompare(String(x.id||""));
  });
 $("etEwayRows").innerHTML=sortedRows.map(entry=>{
 if(entry.kind==="market")return marketEwayRow(entry.trip);
 const t=entry.trip;
 const tr=truck(t.truck_id),bills=currentVisibleBills(t.id),s=ewayTripOverallStatus(t),latest=bills.slice().sort((a,b)=>new Date(b.created_at||b.eway_bill_date||0)-new Date(a.created_at||a.eway_bill_date||0))[0];
 const nearest=bills.filter(b=>b.valid_until).sort((a,b)=>new Date(a.valid_until)-new Date(b.valid_until))[0];
 const p=party(t.party_id);
 const partyKind=p?(isBillingClient(p)?"BILLING":"TRANSPORTER"):"—";
 return `<tr><td class="eway-truck-cell"><strong>${esc(tr?.truck_number||"—")}</strong><small>${esc(t.trip_number||"")} · LR ${esc(fmt(t.lr_date||getNote(t.notes,"LR_DATE")))}</small></td>
 <td class="et-party-cell">${esc(p?.name||"—")}</td>
 <td><span class="et-party-kind ${p?(isBillingClient(p)?"billing":"transporter"):""}">${esc(partyKind)}</span></td>
 <td>${ewayTripStageCell(t)}</td>
 <td class="et-route-cell">${esc(t.from_location||t.loading_point||"—")} <span class="et-route-arrow" aria-hidden="true">→</span> ${esc(t.to_location||t.destination||"—")}</td>
 <td>${ewayBillColumn(bills,"number",t.id)}</td>
 <td>${ewayBillColumn(bills,"issued",t.id)}</td>
 <td>${ewayBillColumn(bills,"expiry",t.id)}</td>
 <td>${ewayBillColumn(bills,"timer",t.id)}</td>
 <td>${ewayBillColumn(bills,"status",t.id)}</td><td><button type="button" class="btn eway-manage" onclick="window.EktaTracking.openEwayEdit('${esc(t.id)}','${esc(bills[0]?.id||"")}')">✎ ${isTransporterEwayTrip(t)?'Manage Dates':bills.length?'Edit Bill':'Enter Bill'}</button>${!isTransporterEwayTrip(t)&&bills.length?` <button type="button" class="btn eway-manage" onclick="window.EktaTracking.openEwayEdit('${esc(t.id)}','')">＋ Add</button>`:''}</td></tr>`;
 }).join("");
 if(!list.length&&!marketList.length)$("etEwayRows").innerHTML=`<tr><td colspan="11" class="empty">No active E-Way trips match this search.</td></tr>`;
}
function updateEwayCountdowns(){document.querySelectorAll('[data-eway-expiry]').forEach(el=>{const expiry=el.getAttribute('data-eway-expiry');el.textContent=ewayRemaining(expiry);const diff=new Date(expiry).getTime()-Date.now();el.classList.toggle('warn',diff>0&&diff<=28800000);el.classList.toggle('expired',diff<=0)});}
window.setInterval(()=>{updateEwayCountdowns();if($("etEwayPage")?.classList.contains("show"))renderEwayPage();},60000);
function openEwaySmartEntry(){
 const available=ewayTripRecords();if(!available.length)return alertUser("No active trips available.");
 // The OCR entry has no default truck: never silently assign the first trip.
 openEwayEdit(available[0].id,"");
 const modal=$("etEwayEditModal");modal.classList.remove("eway-manual-mode");modal.classList.add("eway-ocr-mode");
 $("etEWTransporterRows").innerHTML="";$("etEWTransporterDateWrap").style.display="none";$("etEWBillEntryWrap").style.display="block";$("etEWIssueDate").disabled=false;$("etEWBillRows").querySelectorAll("input").forEach(input=>input.disabled=false);
 $("etEwayEditTitle").textContent="SCAN / PASTE E-WAY BILL";
 $("etEWTripId").value="";$("etEWTruck").value="";
 $("etEWTruckLabel").textContent="Not selected";$("etEWTripLabel").textContent="Select active trip";
 const wrap=$("etEWOcrTruckChoice"),sel=$("etEWOcrTruckSelect");wrap.style.display="block";
 sel.innerHTML='<option value="">Select vehicle / active trip</option>'+available.map(t=>`<option value="${esc(t.id)}">${esc(truck(t.truck_id)?.truck_number||'Unknown')} — ${esc(t.trip_number||'Active')}</option>`).join('');
 sel.value="";
 sel.onchange=()=>{
  const t=available.find(x=>String(x.id)===String(sel.value));
  $("etEWTripId").value=t?.id||"";$("etEWTruck").value=t?truck(t.truck_id)?.truck_number||"":"";
  $("etEWTruckLabel").textContent=$("etEWTruck").value||"Not selected";
  $("etEWTripLabel").textContent=t?.trip_number||"Select active trip";
 };
}

function openEwayTripDetails(tripId){
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return;
 const tr=truck(t.truck_id),d=activeDriver(t.truck_id),p=party(t.party_id),bills=currentVisibleBills(t.id);
 $("etEwayDetailTitle").textContent=`E-Way Details — ${tr?.truck_number||""}`;
 $("etEwayDetailBody").innerHTML=`
   <div class="et-notice"><b>Trip:</b> ${esc(t.trip_number||"—")} • <b>E-Way Bills:</b> ${bills.length}</div>
   <div class="et-grid">
    <div class="et-field"><label>Truck</label><input class="et-input readonly" readonly value="${esc(tr?.truck_number||"—")}"></div>
    <div class="et-field"><label>Driver</label><input class="et-input readonly" readonly value="${esc(d?.name||"—")}"></div>
    <div class="et-field"><label>Driver Phone</label><input class="et-input readonly" readonly value="${esc(d?.phone||"—")}"></div>
    <div class="et-field"><label>Party</label><input class="et-input readonly" readonly value="${esc(p?.name||"—")}"></div>
    <div class="et-field"><label>Program Date</label><input class="et-input readonly" readonly value="${esc(fmt(t.program_date))}"></div>
    <div class="et-field"><label>Loading Date</label><input class="et-input readonly" readonly value="${esc(fmt(t.loading_date))}"></div>
    <div class="et-field et-full"><label>Route</label><input class="et-input readonly" readonly value="${esc((t.loading_point||t.from_location||"—")+" → "+(t.destination||t.to_location||"—"))}"></div>
   </div>
   <div class="et-footer">
    <button class="et-btn et-primary" onclick="window.EktaTracking.openEwayEdit('${esc(t.id)}','')">＋ Add New E-Way Bill</button>
    <button class="et-btn" onclick="window.EktaTracking.closeModal('etEwayDetailModal')">Close</button>
   </div>`;
 $("etEwayDetailModal").classList.add("show");
}

function toLocalInput(v){
 if(!v)return "";
 const d=new Date(v);
 if(isNaN(d))return "";
 const pad=n=>String(n).padStart(2,"0");
 return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function addEwayBillRow(number="",valid="",recordId=""){
 const host=$("etEWBillRows");if(!host)return;
 const row=document.createElement("div");row.className="eway-bill-row";row.dataset.recordId=recordId;
 row.innerHTML=`<span class="bill-index"></span><div class="field"><label>E-Way Bill Number *</label><input class="eway-row-number" inputmode="numeric" maxlength="12" pattern="[0-9]{12}" required placeholder="12-digit E-Way Bill"></div><div class="field eway-valid-field"><label>Valid Upto — Expiry Date *</label><input class="eway-row-expiry" type="date" required></div><button type="button" class="bill-remove" title="Remove this row" onclick="window.EktaTracking.removeEwayBillRow(this)">×</button>`;
 host.appendChild(row);row.querySelector('.eway-row-number').value=number;row.querySelector('.eway-row-expiry').value=valid;
 host.querySelectorAll('.bill-index').forEach((x,i)=>x.textContent=String(i+1).padStart(2,'0'));
}
function removeEwayBillRow(btn){const host=$("etEWBillRows");if(host.children.length<=1)return alertUser("Keep at least one bill row.");btn.closest('.eway-bill-row').remove();host.querySelectorAll('.bill-index').forEach((x,i)=>x.textContent=String(i+1).padStart(2,'0'));}
function openEwayEdit(tripId,recordId){
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return alertUser("Trip not found.");
 const tr=truck(t.truck_id);
 const transporterMode=isTransporterEwayTrip(t);
 const record=recordId?(ewayBills||[]).find(x=>String(x.id)===String(recordId)):null;

 $("etEWTransporterDateWrap").style.display=transporterMode?"block":"none";
 $("etEWBillEntryWrap").style.display=transporterMode?"none":"block";
 const expiryHost=$("etEWTransporterRows");
 expiryHost.innerHTML="";
 if(transporterMode){setupExpiryRows(expiryHost,transporterDates(t));$("etEWTransporterAdd").onclick=()=>expiryHost.insertAdjacentHTML("beforeend",expiryRow());}
 $("etEWIssueDate").required=!transporterMode;
 $("etEWIssueDate").disabled=transporterMode;
 $("etEWTripId").value=t.id;
 $("etEWRecordId").value=record?.id||"";
 $("etEWTruck").value=tr?.truck_number||"";$("etEWTruck").readOnly=true;$("etEWTruck").onchange=null;$("etEWTruckLabel").textContent=tr?.truck_number||"—";$("etEWTripLabel").textContent=t.trip_number||"Active";
 $("etEWProgramDate").value=dateOnly(t.program_date);
 $("etEWLoadingDate").value=dateOnly(t.loading_date);
 $("etEWBillRows").innerHTML="";addEwayBillRow(record?.eway_bill_number||"",dateOnly(record?.valid_until||""),record?.id||"");
 $("etEWBillRows").querySelectorAll("input").forEach(input=>input.disabled=transporterMode);
 $("etEWDateTime").value=toLocalInput(record?.eway_bill_date||record?.valid_from||"");
 $("etEWIssueDate").value=dateOnly(record?.eway_bill_date||record?.valid_from||"");

 $("etEWDocument").value=record?.document_file_url||"";
 $("etEWNote").value=record?.ai_note||"";
 $("etEWFile").value="";
 $("etEWFileNote").textContent="Scan or paste details, review and Save. Original file/text is not stored.";$("etEWPaste").value="";
 const modal=$("etEwayEditModal");modal.classList.add("eway-manual-mode");modal.classList.remove("eway-ocr-mode");
 $("etEWOcrTruckChoice").style.display="none";
 $("etEwayEditTitle").textContent=transporterMode?"TRANSPORTER — EDIT VALID UNTIL":record?"UPDATE E-WAY BILL":"ADD NEW E-WAY BILL";
 $("etEwayEditModal").classList.add("show");
}


function safeFileName(name){
 return clean(name||"document")
  .replace(/[^A-Za-z0-9._-]+/g,"-")
  .replace(/-+/g,"-")
  .replace(/^-|-$/g,"") || "document";
}

async function uploadEwayDocument(tripId,file){
 if(!file)return null;
 if(!S?.storage?.from)throw new Error("Supabase Storage client not available.");
 const extName=safeFileName(file.name);
 const objectPath=`${tripId}/${Date.now()}-${extName}`;
 const {data,error}=await S.storage
  .from("eway-documents")
  .upload(objectPath,file,{
    cacheControl:"3600",
    upsert:false,
    contentType:file.type||undefined
  });
 if(error)throw error;
 return data?.path||objectPath;
}

async function openEwayDocument(recordId){
 const rec=(ewayBills||[]).find(x=>String(x.id)===String(recordId));
 if(!rec)return alertUser("E-Way record not found.");
 const stored=clean(rec.document_file_url);
 if(!stored)return alertUser("No document uploaded for this E-Way Bill.");

 // Backward compatibility: if an old full URL is already stored, open it directly.
 if(/^https?:\/\//i.test(stored)){
  window.open(stored,"_blank","noopener,noreferrer");
  return;
 }

 try{
  const {data,error}=await S.storage
   .from("eway-documents")
   .createSignedUrl(stored,60*60);
  if(error)throw error;
  if(!data?.signedUrl)throw new Error("Signed URL was not created.");
  window.open(data.signedUrl,"_blank","noopener,noreferrer");
 }catch(err){
  console.error("[EKTA TRACKING] E-Way document open failed:",err);
  alertUser("Document open failed: "+(err.message||"Storage error"));
 }
}

async function saveEwayRecord(e){
 e.preventDefault();
 const tripId=clean($("etEWTripId").value);
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return alertUser("Select a valid active trip.");
 if(ewayNormalizeTruck(truck(t.truck_id)?.truck_number)!==ewayNormalizeTruck($("etEWTruck").value))return alertUser("Truck number does not match selected trip.");
 if(isTransporterEwayTrip(t)){
  const dates=readExpiryRows($("etEWTransporterRows"));
  if(!dates.length||!dates.every(validTransporterDate))return alertUser("Enter the E-Way Bill Valid Until date.");
  const saveBtn=e?.submitter;if(saveBtn)saveBtn.disabled=true;
  try{
   const notes=transporterNotes(t.notes,dates);
   const result=await S.from(T.trips).update({notes}).eq("id",t.id).select("id");
   if(result.error)throw result.error;
   if(!result.data?.length)throw new Error("Trip update not confirmed");
   closeModal("etEwayEditModal");await loadAll();renderEwayPage();alertUser("Transporter E-Way Valid Until saved.");
  }catch(err){console.error("[EKTA TRACKING] Transporter E-Way date save failed:",err);alertUser("Date was not saved: "+(err.message||"Database error"));}
  finally{if(saveBtn)saveBtn.disabled=false;}
  return false;
 }

 const rows=[...$("etEWBillRows").querySelectorAll('.eway-bill-row')].map(row=>({id:row.dataset.recordId||"",number:clean(row.querySelector('.eway-row-number').value),expiry:clean(row.querySelector('.eway-row-expiry').value)}));
 if(!rows.length)return alertUser("Add at least one E-Way Bill.");
 const seen=new Set();
 for(const r of rows){
  if(!/^\d{12}$/.test(r.number))return alertUser("Each E-Way Bill number must contain exactly 12 digits.");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(r.expiry)||!Number.isFinite(new Date(r.expiry+"T00:00:00").getTime()))return alertUser("Enter a valid expiry date for every bill.");
  if(seen.has(r.number)){etEwayDuplicatePopup(r.number,clean(truck(t.truck_id)?.truck_number),t.trip_number);return false}seen.add(r.number);
  if(billsForTrip(tripId).some(b=>String(b.id)!==String(r.id)&&clean(b.eway_bill_number)===r.number)){etEwayDuplicatePopup(r.number,clean(truck(t.truck_id)?.truck_number),t.trip_number);return false}
 }
 const issueDate=clean($("etEWIssueDate").value);
 if(!issueDate)return alertUser("Enter the E-Way Bill issue date from the document.");
 const saveBtn=e?.submitter;if(saveBtn)saveBtn.disabled=true;
 try{
  for(const r of rows){
   const match=await etEwayFindDuplicate(r.number,{kind:"own",id:r.id});
   if(match){etEwayDuplicatePopup(r.number,match.vehicle,match.tripLabel);return false}
  }
  for(const r of rows){
   const existing=r.id?(ewayBills||[]).find(x=>String(x.id)===String(r.id)):null;
   // Use the actual E-Way issue date entered by staff, not a trip date.
   const expiryEnd=new Date(r.expiry+"T23:59:59");
   const issue=new Date(issueDate+"T00:00:00");
   if(!Number.isFinite(issue.getTime())||issue>expiryEnd)throw new Error("E-Way issue date must be on or before expiry.");
   const fallback=issue.toISOString();
   const payload={trip_id:t.id,truck_id:t.truck_id,eway_bill_number:r.number,eway_bill_date:fallback,valid_from:fallback,valid_until:expiryEnd.toISOString(),document_file_url:existing?.document_file_url||null,ai_note:existing?.ai_note||null,verified:false,updated_at:new Date().toISOString()};
   const result=r.id?await S.from(T.eway).update(payload).eq('id',r.id):await S.from(T.eway).insert(payload);
   if(result.error)throw result.error;
  }
  closeModal("etEwayEditModal");await loadAll();renderEwayPage();alertUser(`${rows.length} E-Way Bill(s) saved successfully.`);
 }catch(err){console.error("[EKTA TRACKING] E-Way save failed:",err);alertUser("E-Way save failed: "+(err.message||"Database error")+". Some earlier rows may have saved; refresh before retrying.");}
 finally{if(saveBtn)saveBtn.disabled=false;}
 return false;
}
function ewayNormalizeTruck(s){return clean(s).replace(/[^A-Z0-9]/gi,"").toUpperCase()}
function ewayDateFromText(value){
 const raw=clean(value).replace(/\s+/g," ");if(!raw)return "";
 const m=raw.match(/(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})(?:\s+([01]?\d|2[0-3]):([0-5]\d)(?:\s*(AM|PM))?)?/i);
 if(!m)return "";
 const day=Number(m[1]),month=Number(m[2]),year=Number(m[3]);
 if(month<1||month>12||day<1||day>31)return "";
 // Missing time must be confirmed manually, never invented for an expiry.
 if(!m[4])return "";
 let h=Number(m[4]);if(m[6])h=h%12+(m[6].toUpperCase()==="PM"?12:0);
 const d=new Date(year,month-1,day,h,Number(m[5]));
 if(d.getDate()!==day||d.getMonth()!==month-1)return "";
 return `${year}-${String(month).padStart(2,"0")}-${String(day).padStart(2,"0")}T${String(h).padStart(2,"0")}:${m[5]}`;
}
function ewayExtractPlainText(txt){
 const text=String(txt||"").replace(/\r/g,"\n").replace(/\u00a0/g," ");
 const numberMatch=text.match(/(?:e[\s-]*way\s*bill\s*(?:no\.?|number|#)|eway\s*bill\s*no\.?)\s*[:#-]?\s*((?:\d[\s-]*){12})/i);
 const number=numberMatch?numberMatch[1].replace(/\D/g,""):"";
 // Vehicle Details may be at the bottom, below 'Vehicle / Trans Doc No & Dt'.
 const vehicleMatches=[...text.matchAll(/\b([A-Z]{2})[\s-]*(\d{1,2})[\s-]*([A-Z]{1,3})[\s-]*(\d{4})\b/gi)];
 const vehicles=[...new Set(vehicleMatches.map(m=>m.slice(1,5).join("").toUpperCase()))];
 const lines=text.split(/\n/);
 function labelledDate(labels){
  for(let i=0;i<lines.length;i++){
   if(!labels.test(lines[i]))continue;
   const matched=lines[i].match(/\d{1,2}[\/-]\d{1,2}[\/-]\d{4}(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?/i);
   if(matched)return {raw:matched[0],parsed:ewayDateFromText(matched[0])};
  }
  // PDF extracted text can flatten all lines into one.
  const re=new RegExp('(?:'+labels.source+')\\s*[:#-]?\\s*(\\d{1,2}[\\/-]\\d{1,2}[\\/-]\\d{4}(?:\\s+\\d{1,2}:\\d{2}(?:\\s*[AP]M)?)?)','i');
  const m=text.match(re);return m?{raw:m[1],parsed:ewayDateFromText(m[1])}:{raw:"",parsed:""};
 }
 const issued=labelledDate(/(?:generated\s*(?:date|on)|e[\s-]*way\s*bill\s*date|issue\s*date)/i);
 const expiry=labelledDate(/(?:valid\s*(?:upto|up\s*to|until|till)|expiry\s*(?:date|time)?|expires\s*(?:on|at)?)/i);
 return {eway_bill_number:/^\d{12}$/.test(number)?number:"",truck_number:vehicles.length===1?vehicles[0]:"",eway_bill_date:issued.parsed,valid_until:expiry.parsed,missing_time:!!(expiry.raw&&!expiry.parsed),ambiguous_vehicle:vehicles.length>1};
}
/* Read all bill numbers and their own expiry dates, not just the first match.
   PDF pages are separated before extraction so dates cannot leak between bills. */
function ewayExtractBills(text){
 // Keep pages separate: never assign one page's expiry to another bill.
 const pages=String(text||"").split(/\n\s*\[EWAY_PAGE_\d+\]\s*\n/i);
 const results=new Map();
 const dateValue=v=>{
  const m=String(v||"").replace(/\s/g,"").match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/);
  if(!m)return "";
  const d=+m[1],mo=+m[2],y=+m[3],dt=new Date(y,mo-1,d);
  return dt.getFullYear()===y&&dt.getMonth()===mo-1&&dt.getDate()===d?`${y}-${String(mo).padStart(2,"0")}-${String(d).padStart(2,"0")}`:"";
 };
 for(const page of pages){
  // OCR often inserts spaces/newlines between digits, or reads 'Way Bill' as 'W ay Bill'.
  const normalized=page.replace(/\r/g,"\n").replace(/[|]/g,"I");
  const label=/(?:[e£f]\s*[-–]?\s*)?w\s*a\s*y\s*b\s*i\s*l\s*l\s*(?:n\s*[o0]\.?|number|#)\s*[:#.;-]?/gi;
  const matches=[...normalized.matchAll(label)];
  const candidates=[];
  for(const match of matches){
   const nearby=normalized.slice(match.index+match[0].length,match.index+match[0].length+85);
   const digits=nearby.match(/(?:[0-9][\s.-]*){12}/);
   if(digits)candidates.push({number:digits[0].replace(/\D/g,""),index:match.index});
  }
  // Date can appear before the bill number in the right-hand column.
  const dateMatch=normalized.match(/valid\s*(?:up\s*to|upto|until|till|up\s*tp)\s*[:#.;-]?\s*(\d{1,2}\s*[\/.-]\s*\d{1,2}\s*[\/.-]\s*\d{4})/i);
  const expiry=dateValue(dateMatch?.[1]);
  const distinct=[...new Set(candidates.map(x=>x.number).filter(n=>/^\d{12}$/.test(n)))];
  // One bill per page is usual. For multiple bills on a page, don't guess
  // which expiry belongs to which number unless there is only one candidate.
  for(const number of distinct){
   const value=distinct.length===1?expiry:"";
   const old=results.get(number);
   if(!old||(!old.expiry_date&&value))results.set(number,{eway_bill_number:number,expiry_date:value});
  }
 }
 return [...results.values()];
}
function applyEwayExtracted(data){
 const bills=Array.isArray(data)?data:ewayExtractBills(data?.raw_text||"");
 const host=$("etEWBillRows");host.innerHTML="";
 if(!bills.length)addEwayBillRow();
 else bills.forEach(b=>addEwayBillRow(b.eway_bill_number,b.expiry_date));
 const missing=bills.filter(b=>!b.expiry_date).length;
 $("etEWFileNote").textContent=bills.length?`${bills.length} E-Way Bill(s) found. ${missing?missing+" expiry date(s) unreadable — enter manually. ":""}Select the correct active trip and verify both fields before Save. Expiry date is stored as end of that day (11:59:59 PM).`:
  "No reliable E-Way Bill number found. Please enter details manually.";
}
function readEwayPastedText(){
 const txt=clean($("etEWPaste")?.value);if(!txt)return alertUser("Paste E-Way Bill text first.");
 applyEwayExtracted(ewayExtractBills(txt));
}
/* Diagnostic preview: memory only; never saved to Supabase or localStorage. */
let etOcrDebugPages=[];
function etOcrDebugPanel(){
 const area=$("etEWOcrSection");if(!area)return null;
 let panel=$("etEWOcrDebugPanel");if(panel)return panel;
 panel=document.createElement("details");panel.id="etEWOcrDebugPanel";panel.className="eway-ocr-debug";
 panel.innerHTML=`<summary>Show OCR Debug Result (Local Test)</summary>
 <div class="eway-ocr-debug-note">Page-wise PDF text and OCR passes. This is a local preview only; do not share unredacted text if it contains private details.</div>
 <div id="etEWOcrDebugContent" class="eway-ocr-debug-content">Run Read with OCR (Local) first.</div>
 <button type="button" class="btn" id="etEWOcrCopyDebug">Copy OCR Debug Text</button>`;
 area.appendChild(panel);
 panel.querySelector("#etEWOcrCopyDebug").addEventListener("click",async()=>{
  const output=etOcrDebugPages.map(p=>`PAGE ${p.page}\n${p.passes.map(x=>`--- ${x.name} (${x.text.length} chars) ---\n${x.text}`).join("\n")}`).join("\n\n");
  try{await navigator.clipboard.writeText(output);alertUser("OCR diagnostic copied. Review before sharing.")}
  catch(e){const t=document.createElement("textarea");t.value=output;panel.appendChild(t);t.select();document.execCommand("copy");t.remove();alertUser("OCR diagnostic copied. Review before sharing.")}
 });
 return panel;
}
function etOcrDebugUpdate(){
 const panel=etOcrDebugPanel(),target=panel?.querySelector("#etEWOcrDebugContent");if(!target)return;
 target.replaceChildren();
 if(!etOcrDebugPages.length){target.textContent="No page results yet.";return}
 for(const page of etOcrDebugPages){
  const wrapper=document.createElement("div");wrapper.className="eway-ocr-debug-page";
  const header=document.createElement("b");header.textContent=`Page ${page.page}: ${page.passes.length} reading pass(es)`;wrapper.appendChild(header);
  for(const pass of page.passes){
   const section=document.createElement("details");section.open=pass.name==="PDF embedded text";
   const summary=document.createElement("summary");summary.textContent=`${pass.name} — ${pass.text.length} characters`;section.appendChild(summary);
   const pre=document.createElement("pre");pre.textContent=pass.text||"[No text detected]";section.appendChild(pre);wrapper.appendChild(section);
  }
  target.appendChild(wrapper);
 }
}
/* E-Way OCR is browser-only: no Gemini, no API upload, no source persistence. */
let etOcrLibPromise=null;
function etLoadScript(url,ready){
 if(ready())return Promise.resolve();
 return new Promise((resolve,reject)=>{
  const script=document.createElement("script");script.src=url;script.async=true;
  script.onload=()=>ready()?resolve():reject(new Error("OCR library failed to initialize"));
  script.onerror=()=>reject(new Error("Could not load OCR library. Check internet access."));
  document.head.appendChild(script);
 });
}
async function etOcrLibraries(){
 if(!etOcrLibPromise)etOcrLibPromise=Promise.all([
  etLoadScript("https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js",()=>!!window.Tesseract),
  etLoadScript("https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js",()=>!!window.pdfjsLib)
 ]).then(()=>{
  window.pdfjsLib.GlobalWorkerOptions.workerSrc="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
 }).catch(e=>{etOcrLibPromise=null;throw e});
 return etOcrLibPromise;
}
async function etOcrImage(image,notify){
 let source=image;
 try{
  const img=typeof image==="string"?await new Promise((resolve,reject)=>{const el=new Image();el.onload=()=>resolve(el);el.onerror=reject;el.src=image;}):image;
  const w=img.naturalWidth||img.width,h=img.naturalHeight||img.height;
  if(w&&h){const scale=Math.min(2.2,Math.max(1,1800/w));const c=document.createElement("canvas");c.width=Math.round(w*scale);c.height=Math.round(h*scale);const ctx=c.getContext("2d",{willReadFrequently:true});ctx.filter="grayscale(1) contrast(1.65) brightness(1.12)";ctx.drawImage(img,0,0,c.width,c.height);source=c;}
 }catch(err){console.warn("OCR enhancement skipped",err)}
 const result=await window.Tesseract.recognize(source,"eng",{
  logger:m=>{if(m.status==="recognizing text"&&notify)notify(`Reading image: ${Math.round((m.progress||0)*100)}%`)}
 });
 return result?.data?.text||"";
}
// Read the header as separate left/right regions, as a human would.
// Crop at full resolution and try both contrast-enhanced and thresholded images.
// Local Tesseract only; no bill data leaves the browser.
async function etOcrHeaderRegion(canvas,x,y,w,h,notify,threshold=false){
 const zoom=Math.min(4,Math.max(2,2200/Math.max(w,1)));
 const crop=document.createElement("canvas");crop.width=Math.round(w*zoom);crop.height=Math.round(h*zoom);
 const ctx=crop.getContext("2d",{willReadFrequently:true});
 ctx.fillStyle="#fff";ctx.fillRect(0,0,crop.width,crop.height);
 ctx.filter=threshold?"grayscale(1) contrast(2.4)":"grayscale(1) contrast(1.65) brightness(1.1)";
 ctx.drawImage(canvas,x,y,w,h,0,0,crop.width,crop.height);
 if(threshold){
  const img=ctx.getImageData(0,0,crop.width,crop.height),pixels=img.data;
  for(let i=0;i<pixels.length;i+=4){const v=pixels[i]<165?0:255;pixels[i]=pixels[i+1]=pixels[i+2]=v;}
  ctx.putImageData(img,0,0);
 }
 try{
  const out=await window.Tesseract.recognize(crop,"eng",{
   tessedit_pageseg_mode:6,
   logger:m=>{if(m.status==="recognizing text"&&notify)notify(`Reading header ${Math.round((m.progress||0)*100)}%`)}
  });
  return out?.data?.text||"";
 }finally{crop.width=0;crop.height=0}
}
async function etOcrPdf(file,notify){
 const bytes=await file.arrayBuffer();
 const pdf=await window.pdfjsLib.getDocument({data:new Uint8Array(bytes)}).promise;
 if(pdf.numPages>12)throw new Error("PDF has more than 12 pages. Upload relevant pages.");
 const pageTexts=[];
 etOcrDebugPages=[];etOcrDebugUpdate();
 for(let p=1;p<=pdf.numPages;p++){
  notify(`Reading PDF page ${p}/${pdf.numPages}…`);
  const page=await pdf.getPage(p);
  const content=await page.getTextContent();
  const extracted=content.items.map(x=>x.str||"").join(" ");
  const debug={page:p,passes:[{name:"PDF embedded text",text:extracted}]};etOcrDebugPages.push(debug);etOcrDebugUpdate();
  if(ewayExtractBills(extracted).some(x=>x.expiry_date)){pageTexts.push(extracted);continue;}
  const viewport=page.getViewport({scale:3});
  const canvas=document.createElement("canvas");canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
  try{
   await page.render({canvasContext:canvas.getContext("2d"),viewport}).promise;
   const w=canvas.width,h=canvas.height;
   // On the sample scanned bills, the header is near 19-30% of page height.
   // The wide crop retains number and expiry together for page-wise pairing.
   const regions=[
    [0,Math.floor(h*.16),w,Math.floor(h*.20)],
    [0,Math.floor(h*.19),Math.floor(w*.68),Math.floor(h*.13)],
    [Math.floor(w*.48),Math.floor(h*.19),Math.floor(w*.52),Math.floor(h*.13)]
   ];
   const parts=[extracted];
   for(let i=0;i<regions.length;i++){
    notify(`Page ${p}/${pdf.numPages}: header ${i+1}/${regions.length}…`);
    const reading=await etOcrHeaderRegion(canvas,...regions[i],notify,false);parts.push(reading);debug.passes.push({name:`Header crop ${i+1}`,text:reading});etOcrDebugUpdate();
   }
   // Only run more expensive threshold passes if first pass did not get both fields.
   if(!ewayExtractBills(parts.join("\n")).some(x=>x.expiry_date)){
    notify(`Page ${p}: enhanced OCR pass…`);
    const threshold1=await etOcrHeaderRegion(canvas,...regions[0],notify,true);parts.push(threshold1);debug.passes.push({name:"Threshold crop 1",text:threshold1});etOcrDebugUpdate();
    const threshold2=await etOcrHeaderRegion(canvas,...regions[1],notify,true);parts.push(threshold2);debug.passes.push({name:"Threshold crop 2",text:threshold2});etOcrDebugUpdate();
    const threshold3=await etOcrHeaderRegion(canvas,...regions[2],notify,true);parts.push(threshold3);debug.passes.push({name:"Threshold crop 3",text:threshold3});etOcrDebugUpdate();
   }
   if(!ewayExtractBills(parts.join("\n")).length){
    notify(`Page ${p}: full-page fallback…`);
    const full=await etOcrImage(canvas,notify);parts.push(full);debug.passes.push({name:"Full page fallback",text:full});etOcrDebugUpdate();
   }
   pageTexts.push(parts.join("\n"));
  }finally{canvas.width=0;canvas.height=0}
 }
 return pageTexts.map((x,i)=>`\n[EWAY_PAGE_${i+1}]\n${x}`).join("");
}
async function tryEwayAIRead(){
 const file=$("etEWFile")?.files?.[0];if(!file)return readEwayPastedText();
 const note=$("etEWFileNote");
 if(file.size>8*1024*1024){note.textContent="File exceeds 8 MB. Use a smaller image/PDF.";return;}
 if(!/^image\//.test(file.type)&&file.type!=="application/pdf"){note.textContent="Select a photo or PDF.";return;}
 const button=document.querySelector('#etEwayEditModal button[onclick*="tryEwayAIRead"]');
 if(button)button.disabled=true;
 const notify=m=>{note.textContent=m+" File remains in your browser; nothing is uploaded."};
 try{
  etOcrDebugPages=[];etOcrDebugPanel();etOcrDebugUpdate();
  notify("Loading local OCR libraries…");
  await etOcrLibraries();
  let text="";
  if(file.type==="application/pdf")text=await etOcrPdf(file,notify);
  else{
   const url=URL.createObjectURL(file);
   try{text=await etOcrImage(url,notify);etOcrDebugPages=[{page:1,passes:[{name:"Image OCR",text}]}];etOcrDebugUpdate()}finally{URL.revokeObjectURL(url)}
  }
  if(!clean(text))throw new Error("No readable text found. Try a clearer photo or manual entry.");
  const fields=ewayExtractBills(text);
  applyEwayExtracted(fields);
  if(!fields.length)note.textContent+=" OCR could not read the printed header. Please try a clearer scan; no values were guessed.";
 }catch(e){console.warn("Local E-Way OCR error",e);note.textContent="Local OCR failed: "+(e.message||"Unknown error")+". You can paste text or enter fields manually.";}
 finally{if(button)button.disabled=false}
}

/* ========================= 15A. HISTORY ====================== */
function openHistoryRecords(){
 if($("etHistoryFilter"))$("etHistoryFilter").value="ALL";
 renderHistoryRecords();
 $("etHistoryModal").classList.add("show");
}
function historyRecords(){
 const d=selectedTrackingDate();
 return trips.filter(t=>{
  const rel=clean(t.trip_status).toLowerCase();
  if(rel==="completed")return dateOnly(t.unloading_date||t.end_date)===d;
  if(rel==="cancelled")return cancelledDate(t)===d;
  return false;
 });
}
function renderHistoryRecords(){
 const filter=$("etHistoryFilter")?.value||"ALL",d=selectedTrackingDate();
 let list=historyRecords();
 if(filter==="COMPLETED")list=list.filter(t=>clean(t.trip_status).toLowerCase()==="completed");
 if(filter==="CANCELLED")list=list.filter(t=>clean(t.trip_status).toLowerCase()==="cancelled");
 $("etHistoryDateText").textContent=`Selected Date: ${fmt(d)}`;
 $("etHistoryCount").textContent=`${list.length} record(s)`;
 $("etHistoryRows").innerHTML=list.length?list.map(t=>{
  const tr=truck(t.truck_id),p=party(t.party_id),rel=clean(t.trip_status).toLowerCase();
  const finalDate=rel==="completed"?dateOnly(t.unloading_date||t.end_date):cancelledDate(t);
  return `<tr>
   <td>${esc(tr?.truck_number||"—")}</td><td>${esc(t.trip_number||"—")}</td><td>${esc(p?.name||"—")}</td>
   <td>${esc(fmt(t.program_date))}</td><td>${esc(fmt(t.loading_date))}</td>
   <td>${rel==="completed"?'<span class="et-badge b-empty">COMPLETED</span>':'<span class="et-badge b-cancel">CANCELLED</span>'}</td>
   <td>${esc(fmt(finalDate))}</td><td>${esc(rel==="cancelled"?cancellationReason(t):"—")}</td>
  </tr>`;
 }).join(""):`<tr><td colspan="8" class="muted" style="padding:25px;text-align:center">No records for selected date.</td></tr>`;
}

/* ========================= 16. FINAL REPORT ================= */
let etFinalAllDates=true;
function finalTripDate(t){return dateOnly(t.unloading_date||t.end_date||t.updated_at||t.created_at)}
async function openFinalReport(){finalAll();$("etFinalPage").classList.add("show");await loadMarketFinalTrips();renderFinal()}
function closeFinal(){$("etFinalPage").classList.remove("show")}
function finalAll(){etFinalAllDates=true;["etFinalFrom","etFinalTo","etFinalSearch"].forEach(id=>{if($(id))$(id).value=""});renderFinal()}
function finalDateChanged(){etFinalAllDates=!($("etFinalFrom")?.value||$("etFinalTo")?.value||clean($("etFinalSearch")?.value));renderFinal()}
/* Market completed trips are displayed in the original Final Report, without
   inserting them into the own-fleet trips table or changing its POD markers. */
let etMarketFinalTrips=[];
async function loadMarketFinalTrips(){
 try{
  const [ts,vs,os,marketParties]=await Promise.all([
   S.from("market_trips").select("*").limit(5000),
   S.from("market_vehicles").select("id,truck_number,transporter_id").limit(5000),
   S.from("market_transporters").select("id,transporter_name").limit(5000),
   loadMarketPartyNames()
  ]);
  for(const r of [ts,vs,os])if(r.error)throw r.error;
  const vehicles=new Map((vs.data||[]).map(v=>[String(v.id),v]));
  const owners=new Map((os.data||[]).map(o=>[String(o.id),o.transporter_name]));
  etMarketFinalTrips=(ts.data||[]).filter(t=>clean(t.trip_status).toUpperCase()==="COMPLETED").map(t=>{
   const v=vehicles.get(String(t.vehicle_id));
   return {...t,party_name:marketResolvedPartyName(t,marketParties),_market:true,_marketTruck:v?.truck_number||"",_marketOwner:owners.get(String(v?.transporter_id||t.transporter_id))||""};
  });
 }catch(e){console.warn("[EKTA] Market Final Report unavailable:",e);etMarketFinalTrips=[];}
}
function marketFinalView(id){
 const t=etMarketFinalTrips.find(x=>String(x.id)===String(id));if(!t)return alertUser("Market trip not found. Reopen Final Report.");
 const customer=num(t.customer_freight),hire=num(t.hire_freight);
 const overlay=document.createElement("div");overlay.className="modal show";overlay.style.zIndex="100700";
 overlay.innerHTML=`<div class="box" style="width:min(540px,100%)"><div class="mh"><b>Market Trip — ${esc(t.trip_number||"")}</b><button type="button" class="x" data-close>×</button></div><div class="mb">
 <p><b>${esc(t._marketTruck)}</b> · ${esc(t._marketOwner||"Owner not recorded")}</p>
 <p>Party: ${esc(t.party_name||"—")}</p><p>Route: ${esc(t.from_location||"—")} → ${esc(t.to_location||"—")}</p>
 <p>Customer Freight: <b>₹${customer.toLocaleString("en-IN")}</b></p>
 <p>Owner Hire Freight: <b>₹${hire.toLocaleString("en-IN")}</b></p>
 <p>Gross Margin: <b>₹${(customer-hire).toLocaleString("en-IN")}</b></p>
 <p class="muted" style="font-size:11px">Customer billing is for full freight, not margin. Market POD is linked by Market Trip ID. Invoice and Party Ledger posting still require validation.</p>
 <div class="et-footer"><button class="et-btn" type="button" data-close>Close</button></div></div></div>`;
 document.body.append(overlay);overlay.querySelectorAll("[data-close]").forEach(b=>b.onclick=()=>overlay.remove());
}
function marketFinalRow(t){
 const id=esc(String(t.id));const program=fmt(t.program_date),loading=fmt(t.loading_date);
 return `<tr class="et-market-final-row"><td>${esc(fmt(finalTripDate(t)))}</td><td>${esc(t.trip_number||"—")}</td>
 <td class="et-market-final-truck"><div class="et-market-final-box"><div><strong>${esc(t._marketTruck||"—")}</strong> <span class="et-market-final-tag">MARKET</span></div><span class="et-market-final-owner" title="${esc(t._marketOwner||"")}">${esc(t._marketOwner||"Owner not recorded")}</span></div></td>
 <td>${esc(program)}</td><td>${esc(loading)}</td><td>${esc(t.party_name||"—")}</td><td>—</td><td>—</td><td>—</td>
 <td>${esc(fmt(t.reporting_date))}</td><td>${esc(fmt(t.unloading_date))}</td>
 <td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>
 <td><span class="et-badge ${clean(getNote(t.notes,"POD_SENT")).toUpperCase()==="YES"?"b-running":"b-cancel"}">${clean(getNote(t.notes,"POD_SENT")).toUpperCase()==="YES"?"SENT TO POD":"NOT SENT"}</span></td>
 <td><button class="action" onclick="window.EktaTracking.marketFinalView('${id}')">View</button></td></tr>`;
}
function finalTrips(){
 const from=$("etFinalFrom")?.value||"",to=$("etFinalTo")?.value||"",q=clean($("etFinalSearch")?.value).toLowerCase();
 return [...trips.filter(t=>clean(t.trip_status).toLowerCase()==="completed"),...etMarketFinalTrips]
  .filter(t=>{const d=finalTripDate(t);return (!from||d>=from)&&(!to||d<=to)})
  .filter(t=>!q||(t._market?[t.trip_number,t._marketTruck,t._marketOwner,t.party_name,t.from_location,t.to_location]:[t.trip_number,truck(t.truck_id)?.truck_number,party(t.party_id)?.name,party(t.party_id)?.party_code,party(t.party_id)?.city]).some(v=>clean(v).toLowerCase().includes(q)))
  .sort((a,b)=>finalTripDate(a).localeCompare(finalTripDate(b))||clean(a.trip_number).localeCompare(clean(b.trip_number)));
}
let finalEditingTripId=null;
function finalEditInput(id,type,value,extra=""){
 return `<input id="${id}" class="detention-input" type="${type}" value="${esc(value??"")}" ${extra} style="width:100%;min-width:105px">`;
}
function finalTruckSelect(t){
 return `<select id="etIFTruck" class="detention-input" style="width:135px">${trucks.slice().sort((a,b)=>String(a.truck_number||"").localeCompare(String(b.truck_number||""))).map(x=>`<option value="${esc(x.id)}" ${String(x.id)===String(t.truck_id)?"selected":""}>${esc(x.truck_number||"Truck")}</option>`).join("")}</select>`;
}
function finalPartySelect(t){
 return `<select id="etIFParty" class="detention-input" onchange="window.EktaTracking.refreshInlineFinalDerived()" style="width:135px">${parties.slice().sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""))).map(x=>`<option value="${esc(x.id)}" ${String(x.id)===String(t.party_id)?"selected":""}>${esc(x.name||"Party")}</option>`).join("")}</select>`;
}
function renderFinal(){
 const list=finalTrips();
 const pending=[...trips,...etMarketFinalTrips].filter(t=>clean(t.trip_status).toLowerCase()==="completed"&&clean(getNote(t.notes,"POD_SENT")).toUpperCase()!=="YES");
 const from=$("etFinalFrom")?.value,to=$("etFinalTo")?.value,q=clean($("etFinalSearch")?.value);
 $("etSendDateText").textContent=`ALL completed trips • ${pending.length} not yet sent to POD`;
 const allBtn=$("etFinalAllBtn");if(allBtn){allBtn.classList.toggle("primary",!from&&!to&&!q);allBtn.setAttribute("aria-pressed",String(!from&&!to&&!q));}
 const sendBtn=$("etFinalSendPODBtn");if(sendBtn){sendBtn.disabled=!pending.length;sendBtn.title="Send only completed trips not previously sent to POD, regardless of search filters";sendBtn.textContent=`SEND ${pending.length} NEW COMPLETED TRIP(S) TO POD`;}
 $("etFinalCount").textContent=`${list.length} completed trip(s) shown`;
 if(finalEditingTripId && !list.some(t=>String(t.id)===String(finalEditingTripId))) finalEditingTripId=null;
 $("etFinalRows").innerHTML=list.length?list.map(t=>{
  if(t._market)return marketFinalRow(t);
  const tr=truck(t.truck_id),p=party(t.party_id),l=latestLocation(t.truck_id);
  const ld=loadingDetentionDays(t),ud=unloadingDetentionDays(t),lc=loadingDetentionCharge(t),uc=unloadingDetentionCharge(t);
  const editing=String(finalEditingTripId)===String(t.id);
  if(editing){
   return `<tr class="et-inline-edit-row" data-trip-id="${esc(t.id)}">
    <td>${esc(fmt(finalTripDate(t)))}</td>
    <td>${finalEditInput("etIFTripNo","text",t.trip_number||"")}</td>
    <td>${finalTruckSelect(t)}</td>
    <td>${finalEditInput("etIFProgramDate","date",dateOnly(t.program_date))}</td>
    <td>${finalEditInput("etIFLoadingDate","date",dateOnly(t.loading_date))}</td>
    <td>${finalPartySelect(t)}</td>
    <td id="etIFPartyType">${esc(p?.party_type||"—")}</td>
    <td id="etIFPartyZone">${esc(p?.zone||"—")}</td>
    <td>${esc(truckZone(t,l)||"—")}</td>
    <td>${finalEditInput("etIFReportingDate","date",dateOnly(t.reporting_date))}</td>
    <td>${finalEditInput("etIFUnloadingDate","date",dateOnly(t.unloading_date||t.end_date))}</td>
    <td>${ld} day(s)</td>
    <td>${finalEditInput("etIFLoadDet","number",lc,'min="0" step="1"')}</td>
    <td>${ud} day(s)</td>
    <td>${finalEditInput("etIFUnloadDet","number",uc,'min="0" step="1"')}</td>
    <td>${finalEditInput("etIFUnloadingCharge","number",num(t.unloading_charge),'min="0" step="0.01"')}</td>
    <td>${finalEditInput("etIFOther","number",num(t.other_charge??getNote(t.notes,"OTHER_CHARGE")),'min="0" step="0.01"')}</td>
    <td>${finalEditInput("etIFNGT","number",num(t.ngt??getNote(t.notes,"NGT")),'min="0" step="0.01"')}</td>
    <td><span class="et-badge b-cancel">PENDING</span></td>
    <td><div style="display:flex;gap:5px;white-space:nowrap"><button class="action" onclick="window.EktaTracking.saveInlineFinalEdit('${esc(t.id)}')">Save</button><button class="action" onclick="window.EktaTracking.cancelInlineFinalEdit()">Cancel</button></div></td>
   </tr>`;
  }
  return `<tr>
   <td>${esc(fmt(finalTripDate(t)))}</td>
   <td>${esc(t.trip_number||"—")}</td><td>${esc(tr?.truck_number||"—")}</td>
   <td>${esc(fmt(t.program_date))}</td><td>${esc(fmt(t.loading_date))}</td>
   <td>${esc(p?.name||"—")}</td><td>${esc(p?.party_type||"—")}</td><td>${esc(p?.zone||"—")}</td>
   <td>${esc(truckZone(t,l)||"—")}</td><td>${esc(fmt(t.reporting_date))}</td><td>${esc(fmt(t.unloading_date||t.end_date))}</td>
   <td>${ld} day(s)</td>
   <td><input class="detention-input" type="number" min="0" step="1" value="${lc}" onchange="window.EktaTracking.saveDetentionCharge('${esc(t.id)}','loading',this.value)"></td>
   <td>${ud} day(s)</td>
   <td><input class="detention-input" type="number" min="0" step="1" value="${uc}" onchange="window.EktaTracking.saveDetentionCharge('${esc(t.id)}','unloading',this.value)"></td>
   <td>₹${num(t.unloading_charge).toFixed(2)}</td><td>₹${num(t.other_charge??getNote(t.notes,"OTHER_CHARGE")).toFixed(2)}</td>
   <td>₹${num(t.ngt??getNote(t.notes,"NGT")).toFixed(2)}</td>
   <td><span class="et-badge b-cancel">PENDING</span></td>
   <td><div style="display:flex;gap:5px;white-space:nowrap"><button class="action" onclick="window.EktaTracking.openFinalView('${esc(t.id)}')">View</button><button class="action" onclick="window.EktaTracking.openFinalEdit('${esc(t.id)}')">Edit</button></div></td>
  </tr>`;
 }).join(""):`<tr><td colspan="20" style="padding:30px;text-align:center" class="muted">No completed trips for selected date.</td></tr>`;
}
function refreshInlineFinalDerived(){
 const p=party($("etIFParty")?.value);
 if($("etIFPartyType")) $("etIFPartyType").textContent=p?.party_type||"—";
 if($("etIFPartyZone")) $("etIFPartyZone").textContent=p?.zone||"—";
}
function openFinalEdit(tripId){
 finalEditingTripId=tripId;
 renderFinal();
 setTimeout(()=>document.querySelector('.et-inline-edit-row')?.scrollIntoView({block:'nearest',behavior:'smooth'}),0);
}
function cancelInlineFinalEdit(){finalEditingTripId=null;renderFinal()}
async function saveInlineFinalEdit(tripId){
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return alertUser("Trip not found.");
 const reportingDate=$("etIFReportingDate").value||null,unloadingDate=$("etIFUnloadingDate").value||null;
 let notes=t.notes||"";
 notes=putNote(notes,"OTHER_CHARGE",num($("etIFOther").value));
 notes=putNote(notes,"NGT",num($("etIFNGT").value));
 notes=putNote(notes,"LOADING_DETENTION_CHARGE",num($("etIFLoadDet").value));
 notes=putNote(notes,"UNLOADING_DETENTION_CHARGE",num($("etIFUnloadDet").value));
 notes=putNote(notes,"UNLOADING_DETENTION_DAYS",unloadingGraceDays(reportingDate,unloadingDate));
 const payload={
  trip_number:clean($("etIFTripNo").value),truck_id:$("etIFTruck").value||t.truck_id,party_id:$("etIFParty").value||t.party_id,
  program_date:$("etIFProgramDate").value||null,loading_date:$("etIFLoadingDate").value||null,
  reporting_date:reportingDate,unloading_date:unloadingDate,end_date:unloadingDate,notes
 };
 if(Object.prototype.hasOwnProperty.call(t,"detention_charge"))payload.detention_charge=num($("etIFLoadDet").value);
 if(Object.prototype.hasOwnProperty.call(t,"unloading_charge"))payload.unloading_charge=num($("etIFUnloadingCharge").value);
 if(Object.prototype.hasOwnProperty.call(t,"other_charge"))payload.other_charge=num($("etIFOther").value);
 if(Object.prototype.hasOwnProperty.call(t,"ngt"))payload.ngt=num($("etIFNGT").value);
 if(!payload.trip_number)return alertUser("Trip No. cannot be blank.");
 try{
  const r=await S.from(T.trips).update(payload).eq("id",tripId);if(r.error)throw r.error;
  finalEditingTripId=null;await loadAll();renderFinal();alertUser("Final Report row updated successfully.");
 }catch(err){console.error("[EKTA TRACKING] Inline Final Report edit failed:",err);alertUser("Final Report update failed: "+(err.message||"Database error"));}
}


function openFinalView(tripId){
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return alertUser("Trip not found.");
 const tr=truck(t.truck_id),p=party(t.party_id);
 $("etFinalViewTitle").textContent=`Final Report — ${t.trip_number||""}`;
 $("etFinalViewBody").innerHTML=`
  <div class="et-grid">
   <div class="et-field"><label>Trip No.</label><input class="et-input readonly" readonly value="${esc(t.trip_number||"—")}"></div>
   <div class="et-field"><label>Truck</label><input class="et-input readonly" readonly value="${esc(tr?.truck_number||"—")}"></div>
   <div class="et-field"><label>Party / Client</label><input class="et-input readonly" readonly value="${esc(p?.name||"—")}"></div>
   <div class="et-field"><label>Party Type</label><input class="et-input readonly" readonly value="${esc(p?.party_type||"—")}"></div>
   <div class="et-field"><label>Party Zone</label><input class="et-input readonly" readonly value="${esc(p?.zone||"—")}"></div>
   <div class="et-field"><label>Freight / Revenue</label><input class="et-input readonly" readonly value="₹${num(t.freight_amount??t.revenue).toFixed(2)}"></div>
   <div class="et-field et-full"><label>Route</label><input class="et-input readonly" readonly value="${esc((t.loading_point||t.from_location||"—")+" → "+(t.destination||t.to_location||"—"))}"></div>
   <div class="et-field"><label>Program Date</label><input class="et-input readonly" readonly value="${esc(fmt(t.program_date))}"></div>
   <div class="et-field"><label>Loading Date</label><input class="et-input readonly" readonly value="${esc(fmt(t.loading_date))}"></div>
   <div class="et-field"><label>LR Date</label><input class="et-input readonly" readonly value="${esc(fmt(t.lr_date||t.start_date))}"></div>
   <div class="et-field"><label>Reporting Date</label><input class="et-input readonly" readonly value="${esc(fmt(t.reporting_date))}"></div>
   <div class="et-field"><label>Unloading Date</label><input class="et-input readonly" readonly value="${esc(fmt(t.unloading_date||t.end_date))}"></div>
   <div class="et-field"><label>Loading Detention</label><input class="et-input readonly" readonly value="${loadingDetentionDays(t)} day(s) / ₹${loadingDetentionCharge(t)}"></div>
   <div class="et-field"><label>Unloading Detention</label><input class="et-input readonly" readonly value="${unloadingDetentionDays(t)} day(s) / ₹${unloadingDetentionCharge(t)}"></div>
   <div class="et-field"><label>Unloading Charge</label><input class="et-input readonly" readonly value="₹${num(t.unloading_charge).toFixed(2)}"></div>
   <div class="et-field"><label>Other</label><input class="et-input readonly" readonly value="₹${num(t.other_charge??getNote(t.notes,"OTHER_CHARGE")).toFixed(2)}"></div>
   <div class="et-field"><label>NGT</label><input class="et-input readonly" readonly value="₹${num(t.ngt??getNote(t.notes,"NGT")).toFixed(2)}"></div>
   <div class="et-field et-full"><label>Current Location</label><input class="et-input readonly" readonly value="${esc(t.current_location||"—")}"></div>
  </div>
  <div class="et-footer">
    <button class="et-btn et-primary" onclick="window.EktaTracking.closeModal('etFinalViewModal');window.EktaTracking.openFinalEdit('${esc(t.id)}')">Edit</button>
    <button class="et-btn" onclick="window.EktaTracking.closeModal('etFinalViewModal')">Close</button>
  </div>`;
 $("etFinalViewModal").classList.add("show");
}

async function saveDetentionCharge(tripId,kind,value){
 const t=trips.find(x=>String(x.id)===String(tripId));if(!t)return;
 const amount=Math.max(0,num(value));
 try{
  if(kind==="loading"&&Object.prototype.hasOwnProperty.call(t,"detention_charge")){
   const r=await S.from(T.trips).update({detention_charge:amount}).eq("id",t.id);if(r.error)throw r.error;
  }else{
   let notes=clean(t.notes)||"";
   notes=putNote(notes,kind==="loading"?"LOADING_DETENTION_CHARGE":"UNLOADING_DETENTION_CHARGE",amount);
   const r=await S.from(T.trips).update({notes}).eq("id",t.id);if(r.error)throw r.error;
  }
  await loadAll();renderFinal();
 }catch(err){
  console.error("[EKTA TRACKING] Detention charge save failed:",err);
  alertUser("Detention charge save failed: "+(err.message||"Database error"));
 }
}
function finalShift(n){renderFinal()}
function finalToday(){finalAll()}
let etPodSending=false;
async function sendSelectedDateToPOD(){
 if(etPodSending)return;
 const list=[...trips,...etMarketFinalTrips].filter(t=>clean(t.trip_status).toLowerCase()==="completed"&&clean(getNote(t.notes,"POD_SENT")).toUpperCase()!=="YES");
 if(!list.length)return alertUser("All completed trips have already been sent to POD. No new trips to send.");
 if(!window.confirm(`Send ${list.length} NEW completed trip(s) to POD Section?\nPreviously sent trips will not be sent again.\nDate/search filters do not affect POD sending.`))return;
 etPodSending=true;
 const btn=$("etFinalSendPODBtn");if(btn)btn.disabled=true;
 let sent=0,already=0,failed=0;
 try{
  for(const t of list){
   try{
    // Re-check database marker immediately before update, not just the cached UI list.
    const check=await S.from(t._market?"market_trips":T.trips).select("id,notes").eq("id",t.id).single();
    if(check.error)throw check.error;
    let notes=clean(check.data?.notes)||"";
    if(clean(getNote(notes,"POD_SENT")).toUpperCase()==="YES"){already++;continue;}
    notes=putNote(notes,"POD_SENT","YES");
    notes=putNote(notes,"POD_SENT_AT",new Date().toISOString());
    if(!getNote(notes,"POD_STATUS"))notes=putNote(notes,"POD_STATUS","PENDING");
    const r=await S.from(t._market?"market_trips":T.trips).update({notes}).eq("id",t.id).select("id");
    if(r.error)throw r.error;
    if(!r.data?.length)throw new Error("POD handoff not saved; check table permissions.");
    sent++;
   }catch(err){failed++;console.error("[EKTA TRACKING] POD hand-off failed:",t?.id,err);}
  }
  await loadAll();await loadMarketFinalTrips();renderFinal();
  alertUser(`POD hand-off complete.\nNewly sent: ${sent}\nAlready in POD: ${already}\nFailed: ${failed}\nPOD register groups trips by Loading Date.`);
 }finally{etPodSending=false;renderFinal()}
}

/* Header notification drawer and safe read-only record search. */
// ERP bell dismissals are local to this browser; never delete source records.
function etDismissibleAlerts(list){
 let dismissed={};try{dismissed=JSON.parse(localStorage.getItem('ekta.erp.dismissed.v1')||'{}')||{};}catch(_){}
 return list.flatMap(html=>{const el=document.createElement('div');el.innerHTML=html;const card=el.firstElementChild;if(!card)return [];
 const key=card.textContent.replace(/Elapsed:.*?(?=Reason:|Mark Repaired|$)/,'').replace(/ • [^•]*$/,'').trim();
 if(dismissed[key])return [];const btn=document.createElement('button');btn.type='button';btn.textContent='×';btn.title='Dismiss notification';btn.setAttribute('aria-label','Dismiss notification');btn.style.cssText='float:right;margin-left:8px;border:1px solid #e5b8bf;border-radius:5px;background:white;color:#a21d32;cursor:pointer';btn.dataset.erpDismiss=key;card.prepend(btn);return [card.outerHTML];});
}
document.addEventListener('click',e=>{const b=e.target.closest('[data-erp-dismiss]');if(!b)return;e.preventDefault();e.stopPropagation();try{const d=JSON.parse(localStorage.getItem('ekta.erp.dismissed.v1')||'{}')||{};d[b.dataset.erpDismiss]=true;localStorage.setItem('ekta.erp.dismissed.v1',JSON.stringify(d));}catch(err){return alertUser('Unable to save dismissal in this browser.');}alerts();});

/* Driver App request workspace: presentation only; existing review handlers retained. */
let etAppCategory='RUNNING',etAppSelected='',etAppSignature='';
const etAppCategories=['RUNNING','REPORTING','EMPTY','OTHER'];
function etAppGroup(r){const k=clean(r.requested_status).toUpperCase();return etAppCategories.slice(0,3).includes(k)?k:'OTHER';}
function etAppClose(){const d=$('etAppWorkspace');if(d?.open)d.close();}
function etAppRender(){
 const d=$('etAppWorkspace');if(!d?.open)return;
 const sorted=[...driverRequests].sort((a,b)=>(Date.parse(a.requested_at||a.created_at)||0)-(Date.parse(b.requested_at||b.created_at)||0));
 const groups=Object.fromEntries(etAppCategories.map(k=>[k,sorted.filter(r=>etAppGroup(r)===k)]));
 const list=groups[etAppCategory];const req=list.find(r=>String(r.id)===etAppSelected)||list[0];etAppSelected=req?String(req.id):'';
 const t=req?trips.find(x=>String(x.id)===String(req.trip_id)):null,tr=req?truck(req.truck_id):null,dr=req?driver(req.driver_id):null,loc=req?latestLocation(req.truck_id):null,p=t?party(t.party_id):null;
 const stage=t?statusOf(t):'UNKNOWN';const timer=t&&tr?etTimerStart({t:tr,trip:t,actualStage:stage,status:stage}):null;
 const photo=driverPhotoUrl(dr);const place=clean(loc?.location||loc?.address||t?.current_location);const lat=loc?.latitude,lng=loc?.longitude;const coords=lat!=null&&lng!=null&&clean(String(lat))!==''&&clean(String(lng))!==''&&Number.isFinite(Number(lat))&&Number.isFinite(Number(lng))&&Math.abs(Number(lat))<=90&&Math.abs(Number(lng))<=180&&(Number(lat)!==0||Number(lng)!==0);const query=coords?`${lat},${lng}`:place;
 const sig=JSON.stringify([etAppCategory,etAppSelected,sorted,programRequests,t,tr,dr,loc,photo,p]);if(sig===etAppSignature)return;etAppSignature=sig;
 d.querySelector('[data-tabs]').innerHTML=etAppCategories.map(k=>`<button type="button" data-cat="${k}" aria-pressed="${k===etAppCategory}" class="${k===etAppCategory?'active':''}"><small>${k}</small><strong>${groups[k].length+(k==='OTHER'?programRequests.length:0)}</strong><small>Pending</small></button>`).join('');
 d.querySelector('[data-total]').textContent=`${sorted.length+programRequests.length} pending`;
 d.querySelector('[data-list]').innerHTML=list.map(r=>`<button type="button" data-req="${esc(r.id)}" class="${String(r.id)===etAppSelected?'active':''}"><b>${esc(driverRequestTruckNumber(r))}</b><small>${esc(fmtDT(r.requested_at||r.created_at))}</small><small>${esc(r.requested_status)}</small></button>`).join('')||'<p>No status requests in this category.</p>';
 d.querySelector('[data-detail]').innerHTML=(req?`<div class="eaw-profile">${/^https:\/\//i.test(photo)?`<img src="${esc(photo)}" alt="Driver photo">`:''}<div><h2>${esc(driverRequestTruckNumber(req))}</h2><b>${esc(dr?.name||'Driver unavailable')}</b><small>${esc(dr?.phone||'—')}</small></div><span class="eaw-pill">PENDING</span></div><div class="eaw-section"><small>Party / Trip</small><b>${esc(p?.name||'—')}</b><small>${esc(t?.trip_number||'Trip unavailable')}</small><div class="eaw-route">${esc(t?.loading_point||t?.from_location||'—')} → ${esc(t?.destination||t?.to_location||'—')}</div></div><div class="eaw-section"><div class="eaw-pair"><div><small>Current status</small><b>${esc(stage)}</b></div><div><small>Requested status</small><b>${esc(req.requested_status)}</b></div></div><small>Status timer: ${timer?`<span data-et-timer-start="${esc(timer.time)}"><span>${timer.approx?'~':''}${esc(etTimerText(timer.time))}</span></span>`:'—'}</small><small>Request received: ${esc(fmtDT(req.requested_at||req.created_at))}</small><p>${esc(req.driver_message||'')}</p></div><div class="eaw-section"><small>Latest available location</small><b>${esc(place||(coords?query:'Location unavailable'))}</b><small>${esc(loc?.source||'Trip location')} · ${esc(fmtDT(loc?.timestamp||loc?.recorded_at))}</small>${query?`<button type="button" data-map="${esc(query)}">View Map</button><div data-map-host></div>`:''}</div><div class="eaw-actions"><button type="button" class="reject" onclick="window.EktaTracking.rejectDriverRequest('${esc(req.id)}',this)">Reject</button><button type="button" class="approve" onclick="window.EktaTracking.approveDriverRequest('${esc(req.id)}',this)">${req.odometer_reading_id?'Review KM & approve':'Approve '+esc(req.requested_status)}</button></div>`:'<p>No pending status request selected.</p>')+(etAppCategory==='OTHER'?programRequests.map(programRequestCard).join(''):'');
}
function etAppOpen(){
 let d=$('etAppWorkspace');if(d?.open){etAppClose();return;}
 d=document.createElement('dialog');d.id='etAppWorkspace';d.setAttribute('aria-label','Driver App Notifications');
 d.innerHTML=`<style>#etAppWorkspace{box-sizing:border-box;width:min(1050px,96vw);max-height:92vh;border:1px solid #cbd5e1;border-radius:16px;padding:20px;color:#173653;background:#fff;font:14px system-ui,sans-serif;overflow:auto}#etAppWorkspace::backdrop{background:#172b4666;backdrop-filter:blur(2px)}#etAppWorkspace button{font:inherit;font-weight:650;border:1px solid #cbd5e1;border-radius:8px;background:white;color:#173653;padding:9px 12px;cursor:pointer}#etAppWorkspace button:disabled{opacity:.5;cursor:wait}#etAppWorkspace header,#etAppWorkspace .eaw-profile,#etAppWorkspace .eaw-pair,#etAppWorkspace .eaw-actions{display:flex;align-items:center;gap:12px;justify-content:space-between}#etAppWorkspace h2{margin:0;font-size:20px}#etAppWorkspace small{display:block;color:#60758b;margin:4px 0}#etAppWorkspace [data-tabs]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:16px 0}#etAppWorkspace [data-tabs] strong{display:block;font-size:24px}#etAppWorkspace button.active{border-color:#2563eb;background:#eaf1ff}#etAppWorkspace .eaw-body{display:grid;grid-template-columns:minmax(180px,1fr) minmax(0,2.5fr);gap:14px}#etAppWorkspace [data-list] button{display:block;width:100%;text-align:left;margin-bottom:7px}#etAppWorkspace [data-detail]{min-width:0;border:1px solid #dbe4ef;border-radius:12px;padding:14px}#etAppWorkspace .eaw-profile img{width:54px;height:54px;border-radius:50%;object-fit:cover}#etAppWorkspace .eaw-profile div{flex:1}#etAppWorkspace .eaw-pill{background:#fff2d9;color:#925c0b;padding:6px;border-radius:6px}#etAppWorkspace .eaw-section{background:#f1f5f9;padding:12px;border-radius:9px;margin:10px 0}#etAppWorkspace .eaw-section b{display:block}#etAppWorkspace .eaw-route{font-weight:700;margin-top:8px}#etAppWorkspace .approve{background:#15803d;color:white;flex:1}#etAppWorkspace .reject{color:#b42318}#etAppWorkspace iframe{width:100%;height:260px;border:0;margin-top:8px} @media(max-width:650px){#etAppWorkspace .eaw-body{grid-template-columns:1fr}#etAppWorkspace [data-list]{max-height:150px;overflow:auto}#etAppWorkspace [data-tabs]{grid-template-columns:repeat(2,1fr)}}</style><header><div><h2>Driver App Notifications</h2><small data-total></small></div><button type="button" data-close>✕ Close</button></header><div data-tabs></div><div class="eaw-body"><aside data-list></aside><section data-detail></section></div>`;
 document.body.appendChild(d);d.addEventListener('close',()=>{d.remove();etAppSignature='';$('etAppNotifyBtn')?.setAttribute('aria-expanded','false');});
 d.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;if(b.hasAttribute('data-close'))return etAppClose();if(b.dataset.cat){etAppCategory=b.dataset.cat;etAppSelected='';etAppRender();}else if(b.dataset.req){etAppSelected=b.dataset.req;etAppRender();}else if(b.dataset.map){const host=d.querySelector('[data-map-host]');if(host.firstChild){host.replaceChildren();b.textContent='View Map';}else{const f=document.createElement('iframe');f.title='Latest known vehicle location';f.src='https://www.google.com/maps?q='+encodeURIComponent(b.dataset.map)+'&z=10&output=embed';host.append(f);b.textContent='Hide Map';}}});
 // Program requests open the existing ERP form, outside the native dialog.
 d.addEventListener('click',e=>{if(e.target.closest('.et-program-open-btn'))etAppClose();},true);
 etAppCategory='RUNNING';etAppSelected='';etAppSignature='';d.showModal();$('etAppNotifyBtn')?.setAttribute('aria-expanded','true');etAppRender();
}

function renderHeaderNotificationItems(mode){
 etAppRender();
 const items=$("etBellItems");if(!items)return;
 const key=mode==="app"?"appAlerts":mode==="breakdown"?"breakdownAlerts":"allAlerts";
 const empty=mode==="app"?"No active Driver App requests.":mode==="breakdown"?"No active breakdowns.":"No active notifications.";
 items.innerHTML=items.dataset[key]||`<div class="muted">${empty}</div>`;
}
function toggleHeaderPanel(which){
 if(which==="app"){$("etBellPanel")?.classList.remove("show");$("etLocationImportPanel")?.classList.remove("show");etAppOpen();return;} 
 const bell=$("etBellPanel"),ai=$("etLocationImportPanel");
 const b=["bell","breakdown","app"].includes(which)&&(!bell?.classList.contains("show")||bell?.dataset.mode!==which),a=which==="locations"&&!ai?.classList.contains("show");
 if(bell&&b){bell.dataset.mode=which;renderHeaderNotificationItems(which);const title=bell.querySelector(".et-head-panel-title b");if(title)title.textContent=which==="app"?"📱 Driver App Notifications":which==="breakdown"?"🔧 Active Breakdowns":"🔔 Notifications";}
 bell?.classList.toggle("show",b);ai?.classList.toggle("show",a);
 $("etBellBtn")?.setAttribute("aria-expanded",String(b&&which!=="app"));$("etAppNotifyBtn")?.setAttribute("aria-expanded",String(b&&which==="app"));$("etLocationImportBtn")?.setAttribute("aria-expanded",String(a));
}

/* EKTA LOCATION MASTER — separate from GPS/truck location history. */
let ektaMasterPlaces=[],ektaImportRows=[];
const etLocationKey=r=>[r.state,r.district,r.location_name].map(x=>clean(x).toLocaleLowerCase('en-IN')).join('|');
async function ektaLoadMasterLocations(){
 if(!dbOK())return;
 try{
  const result=[];
  for(let from=0;from<100000;from+=1000){
   const {data,error}=await S.from('ekta_location_master').select('state,district,location_name,location_type,location_code').order('id',{ascending:true}).range(from,from+999);
   if(error)throw error;
   result.push(...(data||[]));if(!data||data.length<1000)break;
  }
  ektaMasterPlaces=result;
  if($("trackingModule")?.style.display!=="none"&&$("etRows"))render();
 }catch(e){console.warn('[EKTA] Location master read unavailable:',e.message)}
}
function ektaImportCell(row,patterns){
 const key=Object.keys(row).find(k=>patterns.some(p=>p.test(k.trim())));
 return clean(key?row[key]:'');
}
function ektaNormalizeImportRow(r){
 const state=ektaImportCell(r,[/^state\s*\/\s*ut$/i,/^state$/i,/^state_name$/i]);
 const district=ektaImportCell(r,[/^district/i])||'District Pending';
 const location_name=ektaImportCell(r,[/^location name$/i,/^city$/i,/^village$/i,/^place$/i,/^town$/i]);
 const location_type=ektaImportCell(r,[/^location type$/i,/^type$/i])||'City';
 const location_code=ektaImportCell(r,[/^lgd code/i,/^location code$/i])||null;
 return {state,district,location_name,location_type,location_code};
}
async function saveLocationImport(){
 const status=$('etLocationImportStatus'),btn=$('etLocationImportSave');
 if(!ektaImportRows.length)return alertUser('First choose a valid Excel file.');
 if(!dbOK())return alertUser('Supabase is not connected.');
 if(!window.confirm(`Import ${ektaImportRows.length} valid locations to Supabase?`))return;
 btn.disabled=true;status.textContent='Checking existing locations...';
 let saved=0,skipped=0,failed=0;
 try{
  await ektaLoadMasterLocations();
  const existing=new Set(ektaMasterPlaces.map(etLocationKey));
  const pending=ektaImportRows.filter(r=>{const k=etLocationKey(r);if(existing.has(k)){skipped++;return false;}existing.add(k);return true;});
  for(let i=0;i<pending.length;i+=100){
   const batch=pending.slice(i,i+100);
   const {error}=await S.from('ekta_location_master').insert(batch);
   if(!error){saved+=batch.length;}
   else{
    // Recover partial batches safely, without overwriting any existing row.
    for(const r of batch){
     const one=await S.from('ekta_location_master').insert(r);
     if(one.error){if(one.error.code==='23505')skipped++;else{failed++;console.warn('[EKTA] Location insert:',one.error.message)}}else saved++;
    }
   }
   status.textContent=`Saving... ${Math.min(i+100,pending.length)}/${pending.length} checked`;
  }
  await ektaLoadMasterLocations();
  status.textContent=`Import complete: ${saved} saved, ${skipped} duplicates skipped, ${failed} failed. Total master: ${ektaMasterPlaces.length}.`;
  if(failed)alertUser('Some locations could not be saved. Check Supabase table permissions and console. No RLS changes were made.');
 }catch(e){status.textContent='Import stopped: '+(e.message||e);console.error('[EKTA] Location import:',e)}
 finally{btn.disabled=false;}
}
/* Location master file preview only: never writes without verified master schema. */
async function previewLocationImport(){
 const input=$("etLocationImportFile"),status=$("etLocationImportStatus"),preview=$("etLocationImportPreview");
 const file=input?.files?.[0];if(!status||!preview)return;
 preview.innerHTML='';ektaImportRows=[];if($('etLocationImportSave'))$('etLocationImportSave').disabled=true;if(!file){status.textContent="No file selected.";return;}
 try{
  if(typeof XLSX==="undefined")throw new Error("Excel reader not loaded. Please check your internet connection.");
  const buffer=await file.arrayBuffer();const workbook=XLSX.read(buffer,{type:"array"});
  const sheet=workbook.Sheets[workbook.SheetNames[0]];
  const rows=XLSX.utils.sheet_to_json(sheet,{defval:"",raw:false});
  if(!rows.length)throw new Error("The first sheet contains no data.");
  const unique=new Map();let invalid=0;
  rows.forEach(r=>{const item=ektaNormalizeImportRow(r);if(!item.state||!item.location_name){invalid++;return;}unique.set(etLocationKey(item),item)});
  ektaImportRows=[...unique.values()];
  $('etLocationImportSave').disabled=!ektaImportRows.length;
  const keys=Object.keys(rows[0]);
  status.textContent=`${file.name} — ${rows.length.toLocaleString("en-IN")} rows found; ${ektaImportRows.length} valid unique; ${invalid} missing state/name. Nothing saved yet.`;
  const columns=keys.slice(0,6);
  preview.innerHTML='<div class="tablewrap"><table style="min-width:500px"><thead><tr>'+columns.map(k=>`<th>${esc(k)}</th>`).join("")+'</tr></thead><tbody>'+rows.slice(0,20).map(r=>'<tr>'+columns.map(k=>`<td>${esc(String(r[k]??""))}</td>`).join("")+'</tr>').join("")+'</tbody></table></div>'+(rows.length>20?'<p class="muted">Showing first 20 rows.</p>':'');
 }catch(e){status.textContent="Could not read file: "+(e.message||e);}
}
/* File-only intake. Never auto-insert a trip or bill from an unverified file. */
function refreshUploadTrips(){
 const el=$("etEwayQuickTrip");if(!el)return;
 const current=el.value;
 el.innerHTML='<option value="">Select active trip</option>'+ewayTripRecords().map(t=>`<option value="${esc(t.id)}">${esc(truck(t.truck_id)?.truck_number||"Truck")} — ${esc(t.trip_number||"Trip")}</option>`).join("");
 if([...el.options].some(o=>o.value===current))el.value=current;
}
function previewAIUpload(kind){
 const program=kind==="program";
 const el=$(program?"etProgramUpload":"etEwayQuickUpload"),status=$(program?"etProgramUploadStatus":"etEwayUploadStatus");
 const f=el?.files?.[0];if(!status)return;
 if(!f){status.textContent="No file selected";return}
 const allowed=program?/\.(xlsx|xls|csv|pdf|png|jpe?g|webp)$/i:/\.(pdf|png|jpe?g|webp)$/i;
 if(!allowed.test(f.name)){el.value="";status.textContent="Unsupported file type.";return}
 if(f.size>20*1024*1024){el.value="";status.textContent="Maximum file size is 20 MB.";return}
 status.textContent=`Selected: ${f.name} (${(f.size/1024).toFixed(0)} KB). Not saved yet.`;
}
let aiProgramRows=[];
function normalizeTruck(v){return clean(v).toUpperCase().replace(/[^A-Z0-9]/g,"")}
function programDateISO(v){const s=clean(v);if(/^\d{4}-\d{2}-\d{2}$/.test(s))return s;const m=s.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/);return m?`${m[3]}-${m[2].padStart(2,"0")}-${m[1].padStart(2,"0")}`:""}
function partyCandidates(r){
 const value=clean(r.party_text).toUpperCase(),from=clean(r.from_location).toUpperCase();
 const code=(value.match(/^\d+/)||[])[0];
 return parties.filter(p=>code?clean(p.party_code)===code:!!value&&clean(p.name).toUpperCase().includes(value)).sort((a,b)=>Number(clean(b.city).toUpperCase()===from)-Number(clean(a.city).toUpperCase()===from));
}
function matchProgramParty(r){
 if(r._partyId)return parties.find(p=>String(p.id)===String(r._partyId))||null;
 const candidates=partyCandidates(r),from=clean(r.from_location).toUpperCase();
 const local=candidates.filter(p=>clean(p.city).toUpperCase()===from);
 return local.length===1?local[0]:candidates.length===1?candidates[0]:null;
}
function aiRowIssues(r){
 const t=trucks.find(x=>normalizeTruck(x.truck_number)===normalizeTruck(r.truck_number));
 const p=matchProgramParty(r),d=t?activeDriver(t.id):null;
 const issues=[];
 if(!t)issues.push("Truck not found");
 if(t&&activeTrip(t.id))issues.push("Active trip / possible duplicate");
 if(!programDateISO(r.program_date))issues.push("Date pending");
 if(!clean(r.from_location)||!clean(r.to_location))issues.push("Route pending");
 if(!p)issues.push("Branch pending");
 if(!d)issues.push("Driver pending");
 if(r.freight_amount===null||r.freight_amount===undefined||clean(r.freight_amount)==="")issues.push("Freight pending");
 if(r.needsReview)issues.push("AI review required");
 r._truck=t;r._party=p;r._driver=d;r._issues=issues;
 return issues;
}
function aiPartyOptions(r){
 const opts=partyCandidates(r);
 const options=opts.length?opts:parties;
 return `<option value="">— Branch Pending —</option>`+options.map(p=>`<option value="${esc(p.id)}" ${String(r._partyId||r._party?.id||"")===String(p.id)?"selected":""}>${esc(p.party_code||"")} ${esc(p.name)} • ${esc(p.city||"No city")}</option>`).join("");
}
function showAIProgramPreview(){
 const el=$("etAIProgramPreview");if(!el)return;
 const active=aiProgramRows.filter(r=>!r._skip);
 el.innerHTML=`<div style="font-weight:800;margin:8px 0">${aiProgramRows.length} rows read • ${active.length} selected • ${aiProgramRows.length-active.length} excluded</div>`+
 aiProgramRows.map((r,i)=>{
 const issues=aiRowIssues(r);
 return `<div style="border:1px solid ${r._skip?"#ccd3dd":issues.length?"#ffd2a1":"#a5e3ca"};background:${r._skip?"#f3f5f7":"#fff"};border-radius:9px;padding:9px;margin:6px 0;font-size:11px;opacity:${r._skip?".65":"1"}">
 <b>${i+1}. ${esc(r.truck_number||"Truck pending")}</b> • ${esc(programDateISO(r.program_date)||"Date pending")} <div>${esc(r.from_location)} → ${esc(r.to_location)}</div>
 <div>${esc(r.party_text)} → ${r._party?esc(r._party.name+" "+(r._party.city||"")):"🟠 Branch Pending"}</div>
 <div>${r.freight_amount===null||r.freight_amount===undefined||clean(r.freight_amount)===""?"🔴 Freight Pending":"₹"+esc(r.freight_amount)+" (Provisional)"}</div>
 <div style="color:${issues.length?"#b04e09":"#087d50"}">${issues.map(x=>"● "+esc(x)).join(" • ")||"✓ Ready"}</div>
 <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:6px"><button type="button" class="et-billing-edit" onclick="window.EktaTracking.toggleAIProgramEdit(${i})">✎ Edit Full Program</button><button type="button" class="et-billing-edit" onclick="window.EktaTracking.toggleAIProgramRow(${i})">${r._skip?"↩ Include":"✕ Exclude"}</button></div>
 <div id="etAIRowEdit${i}" style="display:none;background:#f2f7ff;padding:8px;margin-top:6px;border-radius:7px">
 <label>Branch / Party Master</label><select style="width:100%" onchange="window.EktaTracking.editAIProgramRow(${i},'party',this.value)">${aiPartyOptions(r)}</select>
 <label>Truck</label><select style="width:100%" onchange="window.EktaTracking.editAIProgramRow(${i},'truck',this.value)"><option value="">Select Truck</option>${trucks.map(t=>`<option value="${esc(t.truck_number)}" ${normalizeTruck(t.truck_number)===normalizeTruck(r.truck_number)?"selected":""}>${esc(t.truck_number)}</option>`).join("")}</select>
 <label>Date</label><input style="width:100%" type="date" value="${esc(programDateISO(r.program_date))}" onchange="window.EktaTracking.editAIProgramRow(${i},'date',this.value)">
 <label>From</label><input style="width:100%" value="${esc(r.from_location)}" onchange="window.EktaTracking.editAIProgramRow(${i},'from',this.value)">
 <label>To</label><input style="width:100%" value="${esc(r.to_location)}" onchange="window.EktaTracking.editAIProgramRow(${i},'to',this.value)">
 <label>Freight (optional)</label><input style="width:100%" type="number" min="0" value="${esc(r.freight_amount??"")}" onchange="window.EktaTracking.editAIProgramRow(${i},'freight',this.value)">
 <div style="font-size:10px;color:#785b22;margin-top:5px">Driver assignment: save Program, then use Notification → Assign Driver (from Driver Master).</div>
 </div></div>`;
 }).join("")+
 `<button type="button" class="et-ai-send" onclick="window.EktaTracking.confirmAIPrograms()">Save All Selected Programs (${active.length})</button>`;
}
function toggleAIProgramEdit(i){const el=$("etAIRowEdit"+i);if(el)el.style.display=el.style.display==="none"?"block":"none"}
function toggleAIProgramRow(i){const r=aiProgramRows[i];if(!r)return;r._skip=!r._skip;showAIProgramPreview()}
function editAIProgramRow(i,k,v){const r=aiProgramRows[i];if(!r)return;
 if(k==="party")r._partyId=v;else if(k==="truck")r.truck_number=v;else if(k==="date")r.program_date=v;else if(k==="from")r.from_location=v;else if(k==="to")r.to_location=v;else if(k==="freight")r.freight_amount=v===""?null:Number(v);
 showAIProgramPreview();const el=$("etAIRowEdit"+i);if(el)el.style.display="block";
}
async function prepareProgramUpload(){
 const f=$("etProgramUpload")?.files?.[0],pasted=clean($("etProgramPaste")?.value),out=$("etAIUploadMessage");
 if(!f&&!pasted){out.textContent="Upload a sheet or paste Excel rows first.";return}
 out.textContent="Reading sheet and requesting Gemini preview… No programs saved.";
 try{
  let sheetText=pasted,fileBase64="",mimeType="";
  if(f){
   if(/\.(xlsx|xls|csv)$/i.test(f.name)){
    if(!window.XLSX)throw new Error("Excel reader could not load. Paste Excel cells instead.");
    const book=window.XLSX.read(await f.arrayBuffer(),{type:"array",cellDates:true});
    sheetText=book.SheetNames.map(name=>"SHEET: "+name+"\n"+window.XLSX.utils.sheet_to_csv(book.Sheets[name],{FS:"\t"})).join("\n");
   }else{mimeType=f.type||(/\.pdf$/i.test(f.name)?"application/pdf":"image/jpeg");fileBase64=await new Promise((resolve,reject)=>{const rd=new FileReader();rd.onload=()=>resolve(String(rd.result).split(",")[1]||"");rd.onerror=reject;rd.readAsDataURL(f)})}
  }
  const result=await S.functions.invoke("gemini-chat",{body:{mode:"tracking_program_import",sheetText,fileBase64,mimeType}});
  if(result.error)throw result.error;
  if(!result.data?.success)throw new Error(result.data?.error||"Gemini extraction failed");
  aiProgramRows=(result.data.programs||[]).map(r=>({...r}));
  out.textContent=`Gemini read ${aiProgramRows.length} rows. All rows are selected by default; edit or exclude individually.`;
  showAIProgramPreview();
 }catch(err){console.error(err);out.textContent="AI import failed: "+(err.message||err)+". Nothing saved."}
}
async function confirmAIPrograms(){
 const selected=aiProgramRows.filter(r=>!r._skip),out=$("etAIUploadMessage");
 if(!selected.length){out.textContent="No rows selected.";return}
 const seen=new Set(),blocked=[];
 selected.forEach(r=>{aiRowIssues(r);if(r._truck){if(seen.has(r._truck.id))blocked.push(r.truck_number+" repeated in sheet");seen.add(r._truck.id)}
 if(!r._truck||!programDateISO(r.program_date)||!clean(r.from_location)||!clean(r.to_location)||activeTrip(r._truck?.id))blocked.push(r.truck_number+": missing truck/date/route or existing active trip")});
 if(blocked.length){out.textContent="Fix or Exclude these rows before saving: "+blocked.join("; ");return}
 if(!window.confirm(`Save ALL ${selected.length} selected Programs to Supabase, including pending Driver/Branch/Freight? Excluded rows: ${aiProgramRows.length-selected.length}.`))return;
 let saved=0,failed=[],savedRows=[];
 for(const r of selected){
  const t=r._truck,p=r._party,d=activeDriver(t.id),a=activeAssignment(t.id);
  const amt=r.freight_amount===null||r.freight_amount===undefined||clean(r.freight_amount)===""?null:Number(String(r.freight_amount).replace(/[,₹]/g,""));
  if(amt!==null&&(!Number.isFinite(amt)||amt<0)){failed.push(r.truck_number+": invalid freight");continue}
  let notes=etStampStage(putNote("AI Program Import","STAGE","PROGRAM"),"PROGRAM");
  notes=putNote(notes,"FREIGHT_CONFIRMATION","PENDING_LR");
  notes=putNote(notes,"FREIGHT_ENTERED_AT_PROGRAM",amt===null?"NO":"YES");
  notes=putNote(notes,"BILLING_CONFIRMATION","PENDING");
  notes=putNote(notes,"AI_SOURCE_PARTY",clean(r.party_text).replace(/[\[\]]/g,""));
  notes=putNote(notes,"AI_PENDING_BRANCH",p?"NO":"YES");
  notes=putNote(notes,"AI_PENDING_DRIVER",d?"NO":"YES");
  notes=putNote(notes,"AI_REVIEW",r.needsReview?"YES":"NO");
  const base={trip_number:`ET-${new Date().getFullYear()}-${String(Date.now()+saved).slice(-7)}`,truck_id:t.id,driver_id:d?.id||null,assignment_id:a?.id||null,party_id:p?.id||null,from_location:clean(r.from_location),to_location:clean(r.to_location),loading_point:clean(r.from_location),destination:clean(r.to_location),program_date:programDateISO(r.program_date),freight_amount:amt??0,revenue:amt??0,trip_status:"Planned",start_date:null,current_location:clean(r.from_location),notes};
  try{
   await assertNoActiveProgramInSupabase(t.id);
   let q=await S.from(T.trips).insert({...base,tracking_status:"PROGRAM"}).select().single();
   if(q.error&&(/tracking_status/i.test(q.error.message||"")||q.error.code==="23514"))q=await S.from(T.trips).insert({...base,tracking_status:"LOADING"}).select().single();
   if(q.error)throw q.error;
   await S.from(T.trucks).update({status:"PROGRAM"}).eq("id",t.id);
   saved++;savedRows.push(r);
  }catch(err){failed.push(r.truck_number+": "+etProgramSaveError(err,r.truck_number))}
 }
 aiProgramRows=aiProgramRows.filter(r=>!savedRows.includes(r));
 showAIProgramPreview();
 out.textContent=`Saved ${saved}/${selected.length} selected Programs. ${failed.length?"Not saved: "+failed.join("; "):"All selected Programs saved."} Pending details remain in Notifications.`;
 await loadAll();
}

function openPendingProgram(id){
 const t=trips.find(x=>String(x.id)===String(id));if(!t)return alertUser("Program not found.");
 resetProgram();programEditTripId=t.id;selectedTruck=truck(t.truck_id);selectedParty=party(t.party_id);syncFleetProgramCategory();
 $("etPTruck").value=selectedTruck?.truck_number||"";$("etPDate").value=dateOnly(t.program_date)||today();
 $("etPParty").value=selectedParty?`${selectedParty.party_code||""} — ${selectedParty.name||""}`:"";
 $("etPPartyType").value=selectedParty?.party_type||"";$("etPLoad").value=t.from_location||t.loading_point||"";$("etPTo").value=t.to_location||t.destination||"";
 // Load previously saved stops before allowing an edited Program to overwrite them.
 S.from("trip_destinations").select("stop_number,destination").eq("trip_id",t.id).order("stop_number").then(({data,error})=>{
  if(error){console.warn("Destination read unavailable",error);return;}
  if(programEditTripId!==t.id)return;
  if(data?.length){$("etPTo").value=data[0].destination||"";if(data[1]){$("etPSecondWrap").style.display="block";$("etPSecond").value=data[1].destination||"";}}
 });
 $("etPRevenue").value=getNote(t.notes,"FREIGHT_ENTERED_AT_PROGRAM")==="NO"?"":(t.freight_amount??"");$("etPRemark").value=clean(t.notes).replace(/\[[^\]]+\]/g,"").trim();
 etChargeFill(t.transporter_working||{});
 $("etProgramModal").classList.add("show");
 loadProgramPartyRates().then(()=>{if(programEditTripId!==t.id)return;$("etProgramHaier").value=getNote(t.notes,"HAIER_BILLING_ARRANGEMENT")==="PENDING"?"":getNote(t.notes,"HAIER_BILLING_ARRANGEMENT");$("etProgramWeight").value=getNote(t.notes,"TRANSPORTER_WEIGHT_TON")==="PENDING"?"":getNote(t.notes,"TRANSPORTER_WEIGHT_TON");const cat=getNote(t.notes,"PROGRAM_RATE_CATEGORY");if([...$("etProgramCategory").options].some(x=>x.value===cat))$("etProgramCategory").value=cat});
}
async function savePendingProgram(e){
 e.preventDefault();
 const t=trips.find(x=>String(x.id)===String($("etPendingTripId").value));if(!t)return false;
 const partyId=$("etPendingParty").value,driverId=$("etPendingDriver").value,raw=clean($("etPendingFreight").value);
 if(raw!==""&&(!Number.isFinite(Number(raw))||Number(raw)<0)){alertUser("Invalid freight");return false}
 let notes=clean(t.notes);
 notes=putNote(notes,"AI_PENDING_BRANCH",partyId?"NO":"YES");
 notes=putNote(notes,"AI_PENDING_DRIVER",driverId?"NO":"YES");
 notes=putNote(notes,"FREIGHT_ENTERED_AT_PROGRAM",raw===""?"NO":"YES");
 const payload={party_id:partyId||null,driver_id:driverId||null,notes};
 if(raw!==""){payload.freight_amount=Number(raw);payload.revenue=Number(raw)}
 try{
  const result=await S.from(T.trips).update(payload).eq("id",t.id);
  if(result.error)throw result.error;
  closeModal("etPendingModal");await loadAll();
 }catch(err){alertUser("Could not update Program: "+(err.message||err))}
 return false;
}
function prepareEwayUpload(){
 const f=$("etEwayQuickUpload")?.files?.[0],tripId=$("etEwayQuickTrip")?.value,out=$("etEwayUploadMessage");
 if(!f){if(out)out.textContent="Please select an E-Way Bill PDF or photo.";return}
 if(!tripId){out.textContent="Select the active Trip for this E-Way Bill.";return}
 const t=ewayTripRecords().find(x=>String(x.id)===String(tripId));
 if(!t){out.textContent="Trip is no longer active. Refresh and select another Trip.";refreshUploadTrips();return}
 openEwayEdit(t.id,null);
 const target=$("etEWFile");
 if(target){try{target.files=$("etEwayQuickUpload").files}catch(e){console.warn("File handoff unavailable",e)}}
 out.textContent="E-Way entry opened. Check the attached file, enter/verify bill number and dates, then Save.";
}
/* ========================= 17. EXPORT ======================= */
function csvDownload(rows,name){const csv=rows.map(r=>r.map(v=>`"${String(v??"").replace(/"/g,'""')}"`).join(",")).join("\n"),u=URL.createObjectURL(new Blob(["\ufeff"+csv],{type:"text/csv;charset=utf-8;"})),a=document.createElement("a");a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(u)}
function trackingExportPlace(row){
 const g=row?.geo||{};
 const label=clean(g.label);
 if(label && label!=="Location unavailable")return label;
 const parts=[g.place,g.district,g.state].map(clean).filter(Boolean);
 return parts.length?Array.from(new Set(parts)).join(", "):"Not Available";
}
function trackingExportGPS(r){
 const l=r.loc||{},lat=Number(l.latitude),lng=Number(l.longitude);
 const coords=l.latitude!=null&&l.longitude!=null&&Number.isFinite(lat)&&Number.isFinite(lng)&&(lat!==0||lng!==0);
 const place=clean(l.location)||clean(l.address);
 return place||(coords?`${lat.toFixed(5)}, ${lng.toFixed(5)}`:"Not Available");
}
async function exportTracking(){
 const category=$("etExcelCategory")?.value||"FASTAG";
 const allowed=["FASTAG","GPS","PROGRAM_DETAILS","ALL","PROGRAM","LOADING","RUNNING","REPORTING","EMPTY","DATE_PROGRAM","DATE_LOADING","DATE_REPORTING","DATE_UNLOADING"];
 if(!allowed.includes(category)){alertUser("Select a valid Excel report.");return}
 const model=rowsModel();
 let headers=[],list=[],sheetName="Tracking";
 if(category.startsWith("DATE_")){
  // Date-wise exports intentionally use ALL loaded trip history, not rowsModel()
  // (which has only the latest active trip per vehicle).
  const dateFields={DATE_PROGRAM:"program_date",DATE_LOADING:"loading_date",DATE_REPORTING:"reporting_date",DATE_UNLOADING:"unloading_date"};
  const dateField=dateFields[category];
  const fromDate=$("etExcelDate")?.value||"";
  const toDate=$("etExcelToDate")?.value||fromDate;
  if(!fromDate){alertUser("Please select the Excel report From Date.");return}
  if(toDate<fromDate){alertUser("To Date cannot be before From Date.");return}
  // Read market trips separately; never insert or merge them into own-fleet tables.
  // Fetch paginated records so the report is not silently truncated at 1,000/5,000 rows.
  let marketTrips=[],marketVehicles=[];
  try{
   async function readMarketTable(table,columns){
    const out=[];
    for(let offset=0;offset<100000;offset+=1000){
     const r=await S.from(table).select(columns).range(offset,offset+999);
     if(r.error)throw r.error;
     const batch=r.data||[];out.push(...batch);
     if(batch.length<1000)return out;
    }
    throw new Error(table+" exceeds the supported export row limit");
   }
   [marketTrips,marketVehicles]=await Promise.all([
    readMarketTable("market_trips","*"),
    readMarketTable("market_vehicles","id,truck_number")
   ]);
  }catch(e){
   console.error("[EKTA TRACKING] Market Excel load failed",e);
   alertUser("Market trip details could not be loaded. Excel export stopped to avoid an incomplete report: "+(e.message||"Database error"));
   return;
  }
  const marketVehicleById=new Map(marketVehicles.map(v=>[String(v.id),v]));
  const partyByName=new Map();
  for(const p of parties){const k=clean(p.name).toLowerCase();if(k){
   if(!partyByName.has(k))partyByName.set(k,[]);
   partyByName.get(k).push(p);
  }}
  const matching=[
   ...trips.filter(t=>{const d=dateOnly(t[dateField]);return d&&d>=fromDate&&d<=toDate}).map(t=>({t,market:false})),
   ...marketTrips.filter(t=>{const d=dateOnly(t[dateField]);return d&&d>=fromDate&&d<=toDate}).map(t=>({t,market:true}))
  ].sort((a,b)=>dateOnly(a.t[dateField]).localeCompare(dateOnly(b.t[dateField]))||
   clean(a.market?marketVehicleById.get(String(a.t.vehicle_id))?.truck_number:truck(a.t.truck_id)?.truck_number)
   .localeCompare(clean(b.market?marketVehicleById.get(String(b.t.vehicle_id))?.truck_number:truck(b.t.truck_id)?.truck_number)));
  headers=[{DATE_PROGRAM:"Program Date",DATE_LOADING:"Loading Date",DATE_REPORTING:"Reporting Date",DATE_UNLOADING:"Unloading Date"}[category],"Vehicle No.","Fleet Type","Party Code","Party Name",category==="DATE_LOADING"?"Party Type":"Party Status","From","To","Trip Status",category==="DATE_LOADING"?"Freight Amount":"Freight"];
  // Loading Date Wise only: show the actual Program Date from the same trip.
  // No changes to database writes, date filters, or other export categories.
  if(category==="DATE_LOADING")headers=["Program Date","Loading Date","Vehicle No.","Party Code","Party Name","Party Type","Freight Amount","Fleet Type","From","To","Trip Status"];
  list=matching.map(({t,market})=>{
   if(!market){const p=party(t.party_id);return [
    dateOnly(t[dateField]).split("-").reverse().join("-"),...(category==="DATE_LOADING"?[dateOnly(t.program_date).split("-").reverse().join("-")]:[]),truck(t.truck_id)?.truck_number||"","OWN",
    p?.party_code||"",p?.name||"",p?.party_type||"",t.from_location||t.loading_point||"",t.to_location||t.destination||"",statusOf(t),
    t.freight_amount??t.revenue??""
   ];}
   // Prefer explicit party_id; only infer from name when there is exactly one matching master.
   const namedParties=partyByName.get(clean(t.party_name).toLowerCase())||[];
   const p=party(t.party_id)||(namedParties.length===1?namedParties[0]:null);
   return [
    dateOnly(t[dateField]).split("-").reverse().join("-"),
    ...(category==="DATE_LOADING"?[dateOnly(t.program_date).split("-").reverse().join("-")]:[]),
    marketVehicleById.get(String(t.vehicle_id))?.truck_number||t.truck_number||"","MTK",
    p?.party_code||t.party_code||"",t.party_name||p?.name||"",p?.party_type||t.party_type||"",
    t.from_location||"",t.to_location||"",clean(t.trip_status).toUpperCase(),
    t.customer_freight??t.freight_amount??""
   ];
  });
  // Reorder only Loading Date Wise export; preserve all existing values and other exports.
  if(category==="DATE_LOADING")list=list.map(row=>[row[1],row[0],row[2],row[4],row[5],row[6],row[10],row[3],row[7],row[8],row[9]]);
  sheetName={DATE_PROGRAM:"Program Date",DATE_LOADING:"Loading Date",DATE_REPORTING:"Reporting Date",DATE_UNLOADING:"Unloading Date"}[category];
 }else if(category==="FASTAG"){
  // The very same FASTag rows/geocoded label that power the Tracking screen.
  // No GPS/manual fallback: never mislabel another source as FASTag.
  const byTruck=new Map((etFastagRows||[]).map(r=>[String(r.t?.id),r]));
  list=model.filter(r=>byTruck.has(String(r.t.id))).map(r=>{
   const f=byTruck.get(String(r.t.id));
   return [r.t.truck_number||"",r.d?.name||"",r.d?.phone||"",r.trip?.from_location||r.trip?.loading_point||"",r.trip?.to_location||r.trip?.destination||"",trackingExportPlace(f),f.time?fmtDT(f.time):"",r.actualStage];
  });
  headers=["Truck Number","Driver Name","Driver Mobile","From","To","FASTag Last Location","FASTag Last Updated","Status"];
  sheetName="FASTag Location";
 }else if(category==="GPS"){
  list=model.map(r=>[r.t.truck_number||"",r.d?.name||"",r.d?.phone||"",r.trip?.from_location||r.trip?.loading_point||"",r.trip?.to_location||r.trip?.destination||"",trackingExportGPS(r),(r.loc?.timestamp||r.loc?.recorded_at||r.loc?.created_at)?fmtDT(r.loc.timestamp||r.loc.recorded_at||r.loc.created_at):"",r.actualStage]);
  headers=["Truck Number","Driver Name","Driver Mobile","From","To","GPS Last Location","GPS Last Updated","Status"];
  sheetName="GPS Location";
 }else if(category==="PROGRAM_DETAILS"){
  list=model.filter(r=>!!r.trip).map(r=>[r.trip.trip_number||"",r.t.truck_number||"",r.d?.name||"",r.d?.phone||"",r.p?.name||"",r.trip.from_location||r.trip.loading_point||"",r.trip.to_location||r.trip.destination||"",dateOnly(r.trip.program_date),dateOnly(r.trip.loading_date),r.actualStage,r.trip?.current_location||trackingExportGPS(r),r.trip?.expected_arrival_date?dateOnly(r.trip.expected_arrival_date):""]);
  headers=["Trip / Program No","Truck Number","Driver Name","Driver Mobile","Party","From","To","Program Date","Loading Date","Status","Current Location","Expected Arrival"];
  sheetName="Program Details";
 }else{
  const filtered=model.filter(r=>category==="ALL"||r.actualStage===category);
  if(category==="EMPTY"){
   // MT report is a truck-number-only list. Never carry forward an old trip.
   headers=["Truck Number"];
   list=filtered.map(r=>[r.t.truck_number||""]);
   sheetName="Empty MT";
  }else{
   // Full route/program/driver details for Loading, Running and Reporting.
   // ALL and PROGRAM retain the same complete set of columns.
   list=filtered.map((r,i)=>[i+1,r.trip?.trip_number||"",r.t.truck_number||"",r.d?.name||"NO DRIVER",r.d?.phone||"",r.p?.name||"",r.partyZone,r.truckZone,r.actualStage,r.trip?.from_location||r.trip?.loading_point||"",r.trip?.to_location||r.trip?.destination||"",dateOnly(r.trip?.program_date),dateOnly(r.trip?.loading_date),dateOnly(r.trip?.reporting_date),r.loc?.location||r.trip?.current_location||"",(r.loc?.timestamp||r.loc?.recorded_at)?fmtDT(r.loc.timestamp||r.loc.recorded_at):""]);
   headers=["#","Trip No","Truck No","Driver","Driver Mobile","Party","Party Zone","Truck Zone","Status","From","To","Program Date","Loading Date","Reporting Date","Current Location","Last Update"];
   sheetName=category==="ALL"?"All Vehicles":category;
  }
 }
 if(!list.length){alertUser(category==="FASTAG"?"No FASTag location data loaded. Wait for FASTag locations to appear on Tracking, then export again.":"No records available for this report.");return}
 const filename=`ekta-tracking-${category.toLowerCase()}-${category.startsWith("DATE_")?($("etExcelDate")?.value+"_to_"+($("etExcelToDate")?.value||$("etExcelDate")?.value)):today()}`;
 showTrackingReportPreview({headers,list,sheetName,filename,category});
}

function showTrackingReportPreview(report){
 const module=$("trackingModule");if(!module)return;
 let modal=$("etTrackingReportPreview");
 if(!modal){modal=document.createElement("div");modal.id="etTrackingReportPreview";modal.className="modal";module.appendChild(modal);}
 modal.innerHTML=`<section role="dialog" aria-modal="true" aria-label="Report preview" class="et-report-preview"><header><div><strong>${esc($("etExcelCategory")?.selectedOptions[0]?.textContent||report.sheetName)}</strong><small>EKTA TRANSPORT — Report Preview</small></div><button type="button" data-close aria-label="Close">✕</button></header><div class="et-report-tools"><input type="search" placeholder="Search all columns…" aria-label="Search report"><b data-count></b><button type="button" data-export>Export Excel</button></div><div class="et-report-scroll" tabindex="0"><table><thead><tr>${report.headers.map(h=>`<th>${esc(h)}</th>`).join("")}</tr></thead><tbody></tbody></table></div><footer>Excel exports the displayed records in the original column order.</footer></section>`;
 const search=modal.querySelector("input"),body=modal.querySelector("tbody"),count=modal.querySelector("[data-count]");
 let visible=report.list;
 function draw(){const q=search.value.trim().toLowerCase();visible=q?report.list.filter(r=>r.some(v=>String(v??"").toLowerCase().includes(q))):report.list;body.innerHTML=visible.map(r=>`<tr>${report.headers.map((_,i)=>`<td>${esc(r[i])}</td>`).join("")}</tr>`).join("");count.textContent=`${visible.length} / ${report.list.length} records`;modal.querySelector("[data-export]").disabled=!visible.length;}
 search.oninput=draw;modal.querySelector("[data-close]").onclick=()=>modal.classList.remove("show");modal.querySelector("[data-export]").onclick=()=>downloadTrackingReport({...report,list:visible});draw();modal.classList.add("show");search.focus();
}
function downloadTrackingReport({headers,list,sheetName,filename}){
 const rows=[headers,...list];
 if(window.XLSX?.utils?.aoa_to_sheet&&window.XLSX?.writeFile){
  const sheet=window.XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols']=headers.map((head,i)=>({wch:Math.min(42,Math.max(15,head.length+3,...list.slice(0,150).map(r=>String(r[i]??"").length+2)))}));
  sheet['!autofilter']={ref:sheet['!ref']};
  sheet['!freeze']={xSplit:0,ySplit:1};
  const workbook=window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(workbook,sheet,sheetName);
  window.XLSX.writeFile(workbook,filename+".xlsx");
 }else{
  csvDownload(rows,filename+".csv");
  alertUser("Excel library unavailable; downloaded a CSV that opens in Excel.");
 }
}

function exportFinal(){
 const list=finalTrips();
 csvDownload([
  ["Completed Date","Trip No","Truck","Program Date","Loading Date","Party","Party Type","Party Zone","Truck Zone","Reporting Date","Unloading Date","Loading Detention","Loading Detention Charge","Unloading Detention","Unloading Detention Charge","Unloading","Other","NGT","POD"],
  ...list.map(t=>{
   if(t._market)return[finalTripDate(t),t.trip_number,t._marketTruck,dateOnly(t.program_date),dateOnly(t.loading_date),t.party_name,"MARKET","","",dateOnly(t.reporting_date),dateOnly(t.unloading_date),"","","","","","","","POD TO LINK"];
   const tr=truck(t.truck_id),p=party(t.party_id),l=latestLocation(t.truck_id);
   return[finalTripDate(t),t.trip_number,tr?.truck_number,dateOnly(t.program_date),dateOnly(t.loading_date),p?.name,p?.party_type,p?.zone,truckZone(t,l),
    dateOnly(t.reporting_date),dateOnly(t.unloading_date||t.end_date),loadingDetentionDays(t),loadingDetentionCharge(t),
    unloadingDetentionDays(t),unloadingDetentionCharge(t),t.unloading_charge||0,
    (t.other_charge??getNote(t.notes,"OTHER_CHARGE")??0),(t.ngt??getNote(t.notes,"NGT")??0),"PENDING"];
  })
 ],`ekta-final-report-${today()}.csv`);
}


/* Driver popup: keyboard arrows scroll the popup, never the Tracking worksheet.
   Inputs, select dropdowns, and text editing retain their native arrow behavior. */
document.addEventListener("keydown",function(e){
 if(!["ArrowUp","ArrowDown","PageUp","PageDown","Home","End"].includes(e.key))return;
 const modal=[document.getElementById("etDriverActionModal"),document.getElementById("etAssignDriverModal")]
  .find(el=>el?.classList.contains("show"));
 if(!modal)return;
 const target=e.target;
 if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||
    (target instanceof Element&&target.closest("input,textarea,select,[contenteditable='true'],[role='combobox']")))return;
 const pane=modal.querySelector(".box");if(!pane)return;
 const step=e.key==="ArrowDown"?100:e.key==="ArrowUp"?-100:
  e.key==="PageDown"?pane.clientHeight*.8:e.key==="PageUp"?-pane.clientHeight*.8:0;
 if(e.key==="Home")pane.scrollTop=0;
 else if(e.key==="End")pane.scrollTop=pane.scrollHeight;
 else pane.scrollTop+=step;
 e.preventDefault();e.stopImmediatePropagation();
},true);

/* Final Report worksheet: arrows scroll its own table, not the underlying Tracking page.
   Never intercept keyboard editing, date fields, dropdowns, dialogs, or modifiers. */
document.addEventListener("keydown",function(e){
 if(!["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"].includes(e.key))return;
 if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
 const page=document.getElementById("etFinalPage");
 if(!page||!page.classList.contains("show"))return;
 if(document.querySelector("#trackingModule .modal.show"))return;
 const target=e.target;
 if(target instanceof Element && target.closest("input,textarea,select,button,[contenteditable='true'],[role='combobox'],[role='dialog']"))return;
 const wrap=page.querySelector(".tablewrap");
 if(!wrap)return;
 const delta=110*(e.key==="ArrowDown"||e.key==="ArrowRight"?1:-1);
 if(e.key==="ArrowLeft"||e.key==="ArrowRight"){
  wrap.scrollLeft+=delta;
 }else{
  // Prefer worksheet vertical scrolling; fall back to report page if no worksheet overflow.
  if(wrap.scrollHeight>wrap.clientHeight+2)wrap.scrollTop+=delta;
  else page.scrollTop+=delta;
 }
 e.preventDefault();
},true);

/* ========================= 18. KEYBOARD ===================== */
let etKeyboardZone="worksheet";
function resizeTrackingWorksheet(){
 const module=$("trackingModule"),wrap=$("etRows")?.closest(".tablewrap");
 if(!module||!wrap||getComputedStyle(module).display==="none")return;
 const available=module.getBoundingClientRect().bottom-wrap.getBoundingClientRect().top-14;
 const next=Math.max(160,Math.floor(available))+"px";
 if(wrap.style.getPropertyValue("--et-worksheet-height")!==next)wrap.style.setProperty("--et-worksheet-height",next);
}
function selectedKeyboardCard(){
 const cards=[...document.querySelectorAll("#trackingModule .cards [data-tracking-filter]")];
 return cards.find(c=>c.dataset.trackingFilter===filterStatus)||cards[0]||null;
}
function focusTrackingCard(){
 const card=selectedKeyboardCard();
 if(!card)return false;
 card.setAttribute("tabindex","0");
 card.focus({preventScroll:true});
 etKeyboardZone="cards";
 return true;
}
function focusTrackingWorksheet(){
 const wrap=$("etRows")?.closest(".tablewrap");
 const row=$("etRows")?.querySelector('tr[tabindex="0"]');
 if(!wrap)return false;
 etKeyboardZone="worksheet";
 if(row)row.focus({preventScroll:true});
 else {wrap.setAttribute("tabindex","0");wrap.focus({preventScroll:true});}
 return true;
}
function scrollTrackingByArrow(e){
 if(!["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"].includes(e.key))return;
 if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
 const module=$("trackingModule");
 if(!module||getComputedStyle(module).display==="none")return;
 if(document.querySelector("#trackingModule .modal.show, #trackingModule .fullpage.show"))return;
 if(e.target.closest("input,textarea,select,button,[contenteditable],[role=combobox]"))return;
 const card=e.target.closest("#trackingModule .cards [data-tracking-filter]");
 if(card||etKeyboardZone==="cards"&&!e.target.closest("#etRows")){
  if(e.key==="ArrowUp"){
   const search=$("etSearch");
   if(search){e.preventDefault();search.focus({preventScroll:true});etKeyboardZone="search";}
   return;
  }
  if(e.key==="ArrowDown"){
   if(focusTrackingWorksheet())e.preventDefault();
   return;
  }
  const cards=[...module.querySelectorAll(".cards [data-tracking-filter]")];
  const current=card||selectedKeyboardCard();
  const index=cards.indexOf(current);
  if(index<0||!cards.length)return;
  const next=cards[(index+(e.key==="ArrowLeft"?-1:1)+cards.length)%cards.length];
  if(next){next.setAttribute("tabindex","0");next.focus({preventScroll:true});etKeyboardZone="cards";next.click();e.preventDefault();}
  return;
 }
 const wrap=$("etRows")?.closest(".tablewrap");if(!wrap)return;
 // First row / top of worksheet goes to selected status card, not straight to Search.
 if(e.key==="ArrowUp"&&wrap.scrollTop<=2){
  if(focusTrackingCard())e.preventDefault();
  return;
 }
 const amount=(e.key==="ArrowDown"||e.key==="ArrowRight")?110:-110;
 if(e.key==="ArrowUp"||e.key==="ArrowDown")wrap.scrollBy({top:amount,behavior:"auto"});
 else wrap.scrollBy({left:amount,behavior:"auto"});
 e.preventDefault();
}
function clearTrackingSearchAfterSave(){
 const search=$("etSearch");
 if(search&&search.value){search.value="";render();}
}
function rowKey(e,id){
 if(e.key==="Enter"){e.preventDefault();openTruck(id);return}
 scrollTrackingByArrow(e);
}

/* ========================= 19. DATE / EVENTS =============== */
function setupEvents(){
 // Search -> selected Status Card -> Working Table.
 ["etSearch","etPartySearch","etFromSearch","etToSearch"].forEach(id=>$(id)?.addEventListener("keydown",e=>{
  if(e.key!=="ArrowDown"||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
  if(document.querySelector("#trackingModule .modal.show, #trackingModule .fullpage.show"))return;
  if(focusTrackingCard())e.preventDefault();
 }));
 window.addEventListener("resize",resizeTrackingWorksheet);
 document.addEventListener("pointerdown",e=>{
  if(e.target.closest("#trackingModule .cards"))etKeyboardZone="cards";
  else if(e.target.closest("#trackingModule .et-tracking-fullwidth"))etKeyboardZone="worksheet";
 });
 document.addEventListener("pointerdown",e=>{
  const panel=$("etBellPanel"),ai=$("etLocationImportPanel");
  if(panel?.classList.contains("show")&&!panel.contains(e.target)&&!$("etBellBtn")?.contains(e.target)){
   panel.classList.remove("show");$("etBellBtn")?.setAttribute("aria-expanded","false");
  }
  if(ai?.classList.contains("show")&&!ai.contains(e.target)&&!$("etLocationImportBtn")?.contains(e.target)){
   ai.classList.remove("show");$("etLocationImportBtn")?.setAttribute("aria-expanded","false");
  }
 });
 $("etLDate")?.addEventListener("change",updateLoadingAttention);$("etUDate")?.addEventListener("change",updateUnloadingAttention);document.addEventListener("click",e=>{if(!e.target.closest("#trackingModule .typeahead")){document.querySelectorAll("#trackingModule .suggestions").forEach(x=>x.classList.remove("show"))}});document.addEventListener("keydown",e=>{
 if(e.key==="Escape")document.querySelector("#trackingModule .modal.show")?.classList.remove("show");
 // Party dropdown owns its Arrow/Enter keys while selecting a Unit.
 if(["etPParty","etQuickParty"].includes(e.target.id) && ["ArrowDown","ArrowUp","Enter"].includes(e.key))return;
 // Row keydown already handles arrows when a row is focused.
 if(e.target.closest("#etRows tr[tabindex]"))return;
 scrollTrackingByArrow(e);
})}
function setupAutoRateInputs(){
 setupProgramLocationAutocomplete();
 ["etProgramCategory","etProgramHaier"].forEach(id=>$(id)?.addEventListener("change",suggestProgramFreight));
 ["etPLoad","etPTo","etPDate"].forEach(id=>$(id)?.addEventListener("change",suggestProgramFreight));
 $("etPRevenue")?.addEventListener("input",()=>{$("etPRevenue").dataset.autoRate="no"});
}
// Search individual words across code, company name, branch and city.
// Example: "315 noida", "haier pune", "315_unit_pune".
function partySearchTokens(value){return clean(value).toLowerCase().replace(/[^a-z0-9]+/g," ").split(/\s+/).filter(Boolean)}
function partySearchMatch(p,query){
 const words=partySearchTokens(query);
 const text=partySearchTokens([p.party_code,p.name,p.party_type,p.city,p.zone].join(" ")).join(" ");
 const compact=text.replace(/ /g,"");
 return words.every(w=>text.includes(w)||compact.includes(w));
}
function partySearchRank(p,query){
 const q=clean(query).toLowerCase(),code=clean(p.party_code).toLowerCase(),name=clean(p.name).toLowerCase(),city=clean(p.city).toLowerCase();
 const tokens=partySearchTokens(q),codeBase=code.split(/[^a-z0-9]+/)[0];
 let rank=0;
 if(q===code||q===name)rank+=100;
 if(tokens.includes(codeBase))rank+=50;
 if(tokens.some(t=>city===t))rank+=35;
 if(tokens.some(t=>name.startsWith(t)))rank+=15;
 if(code.startsWith(q))rank+=10;
 return rank;
}
function setupTypeaheads(){
 const ti=$("etPTruck"),tb=$("etTruckSuggestions"),pi=$("etPParty"),pb=$("etPartySuggestions");
 ti?.addEventListener("input",()=>{
  selectedTruck=null;$("etPLoad").value="";syncFleetProgramCategory();
  const q=clean(ti.value).toLowerCase();
  const m=trucks.filter(t=>!activeTrip(t.id)&&activeDriver(t.id)).filter(t=>String(t.truck_number||"").toLowerCase().includes(q)).slice(0,12);
  tb.innerHTML=m.map(t=>`<div class="suggestion" data-id="${esc(t.id)}"><b>${esc(t.truck_number)}</b><span>Driver: ${esc(activeDriver(t.id)?.name||"NO DRIVER")}</span></div>`).join("");
  tb.classList.toggle("show",m.length>0);
  tb.querySelectorAll(".suggestion").forEach(x=>x.onclick=()=>{
   selectedTruck=truck(x.dataset.id);ti.value=selectedTruck.truck_number;
   fillProgramLoadingPoint(selectedTruck.id);syncFleetProgramCategory();tb.classList.remove("show");suggestProgramFreight();
  });
 });
 // Bind directly to the actual party input for both New Program entry paths.
 // Capture phase prevents higher-level worksheet arrow handlers from taking these keys.
 pi?.addEventListener("keydown",programPartyKeydown,true);
 $("etQuickParty")?.addEventListener("keydown",quickProgramPartyKeydown,true);
 pi?.addEventListener("input",()=>{
  selectedParty=null;
  const q=clean(pi.value);
  const m=parties.filter(p=>clean(p.status||"Active").toLowerCase()!=="inactive")
   .filter(p=>partySearchMatch(p,q))
   .sort((a,b)=>partySearchRank(b,q)-partySearchRank(a,q)||clean(a.party_code).localeCompare(clean(b.party_code))||clean(a.city).localeCompare(clean(b.city)))
   .slice(0,30);
  pb.innerHTML=m.map(p=>`<div class="suggestion" data-id="${esc(p.id)}"><b>${esc(p.party_code||"—")} — ${esc(p.name||"")}</b><span>${esc(p.party_type||"")} • ${esc(p.zone||"—")} • ${esc(p.city||"")}</span></div>`).join("");
  pb.classList.toggle("show",m.length>0);
  pb.dataset.activeIndex="-1";
  pb.querySelectorAll(".suggestion").forEach(x=>x.onclick=()=>selectProgramPartySuggestion(x));
 });
}

/* Program party autocomplete: keyboard selection without changing existing mouse behavior. */
function selectProgramPartySuggestion(item){
 const pi=$("etPParty"),pb=$("etPartySuggestions");
 selectedParty=party(item.dataset.id);
 if(!selectedParty)return;
 pi.value=`${selectedParty.party_code||""} — ${selectedParty.name||""}`;
 $("etPPartyType").value=selectedParty.party_type||"";
 // Keep the truck's last unloading point (or any manual edit); party selection must not overwrite From.
 pb.classList.remove("show");pb.dataset.activeIndex="-1";
 loadProgramPartyRates();
}
function programPartyKeydown(e){
 if(!["ArrowDown","ArrowUp","Enter","Escape"].includes(e.key))return;
 const pb=$("etPartySuggestions");
 if(!pb || !pb.classList.contains("show"))return;
 const items=Array.from(pb.querySelectorAll(".suggestion"));
 if(!items.length)return;
 // Own the keyboard inside the Add Program party input, before any page scrolling.
 e.preventDefault();
 e.stopImmediatePropagation();
 if(e.key==="Escape"){
  pb.classList.remove("show");pb.dataset.activeIndex="-1";return;
 }
 let index=Number.parseInt(pb.dataset.activeIndex||"-1",10);
 if(!Number.isInteger(index)||index < -1||index>=items.length)index=-1;
 if(e.key==="Enter"){
  selectProgramPartySuggestion(items[index<0?0:index]);return;
 }
 index=e.key==="ArrowDown"?Math.min(index+1,items.length-1):(index<0?items.length-1:Math.max(0,index-1));
 pb.dataset.activeIndex=String(index);
 items.forEach((item,i)=>{
  item.classList.toggle("et-key-active",i===index);
  item.setAttribute("aria-selected",String(i===index));
 });
 // Scroll the dropdown itself, including when the operator entered from EMPTY + Add Program.
 const active=items[index];
 const itemTop=active.offsetTop-items[0].offsetTop;
 if(itemTop<pb.scrollTop)pb.scrollTop=itemTop;
 else if(itemTop+active.offsetHeight>pb.scrollTop+pb.clientHeight)
  pb.scrollTop=itemTop+active.offsetHeight-pb.clientHeight;
}

/* Edit a lifecycle date on the existing trip; never move its stage backwards. */
async function editProgramStageDate(stage){
 if(!programEditTripId)return alertUser("पहले existing trip को Edit में खोलें। New Program में stage बदलना उपलब्ध नहीं है।");
 const t=trips.find(x=>String(x.id)===String(programEditTripId));
 if(!t)return alertUser("Trip not found.");
 const fields={LOADING:["loading_date","Loading Date"],RUNNING:["lr_date","LR / Running Date"],REPORTING:["reporting_date","Reporting Date"],EMPTY:["unloading_date","Unloading Date"]};
 if(stage==="PROGRAM")return $("etPDate")?.focus();
 const entry=fields[stage];if(!entry)return;
 const [field,label]=entry;
 const existing=dateOnly(t[field]||(field==="lr_date"?t.loading_date:field==="unloading_date"?t.end_date:null));
 if(!existing)return alertUser(label+" अभी दर्ज नहीं है। पहले normal stage action से दर्ज करें।");
 const d=await quickDateForTrip(t,"Correct "+label,existing,true);if(!d||d===existing)return;
 const lr=dateOnly(field==="lr_date"?d:(t.lr_date||t.loading_date));
 const reporting=dateOnly(field==="reporting_date"?d:t.reporting_date);
 const unloading=dateOnly(field==="unloading_date"?d:(t.unloading_date||t.end_date));
 if(lr&&reporting&&reporting<lr)return alertUser("Reporting Date cannot be before LR Date.");
 if(reporting&&unloading&&unloading<reporting)return alertUser("Unloading Date cannot be before Reporting Date.");
 const payload={notes:putNote(t.notes,field==="lr_date"?"LR_DATE":field.toUpperCase(),d)};
 payload[field]=d;
 if(field==="lr_date"){payload.loading_date=d;payload.start_date=d;payload.notes=putNote(payload.notes,"LOADING_DATE",d);}
 if(field==="loading_date"&&dateOnly(t.lr_date)===existing){payload.lr_date=d;payload.start_date=d;payload.notes=putNote(payload.notes,"LR_DATE",d);}
 if(field==="unloading_date")payload.end_date=d;
 if(!window.confirm(`${t.trip_number||"Trip"}\n${label}: ${fmt(existing)} → ${fmt(d)}\nSave correction?`))return;
 try{
  const r=await S.from(T.trips).update(payload).eq("id",t.id);
  if(r.error)throw r.error;
  await loadAll();
  alertUser(label+" corrected successfully. Trip status unchanged.");
 }catch(err){console.error("[EKTA] Date correction failed",err);alertUser("Date correction failed: "+(err.message||err));}
}

/* ========================= 20. FULL SCREEN ================== */
async function closeTracking(){
 ++etLoadSequence; // Invalidate pending refresh before returning to dashboard.
 closeAllModals();
 closeFinal();
 document.body.style.overflow="";
 try{
  if(typeof window.loadDefaultDashboardHome==="function"){await window.loadDefaultDashboardHome();return}
  if(typeof window.loadModule==="function"){await window.loadModule("dashboard-home.html");return}
  if($("trackingModule"))$("trackingModule").style.display="none";
  console.warn("[EKTA TRACKING] Dashboard loader was not found.")
 }catch(e){
  console.error("[EKTA TRACKING] Dashboard return failed:",e);
  if($("trackingModule"))$("trackingModule").style.display="none";
 }
}
function refresh(){selectedMap=null;loadAll()}


function driverProfileMarkup(d,truckNumber){
 const name=clean(d?.name)||"No Driver",photo=driverPhotoUrl(d);
 const safe=/^https:\/\//i.test(photo)?photo:"";
 const visual=safe?`<img class="et-dm-photo" src="${esc(safe)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><span class="et-dm-photo" style="display:none;align-items:center;justify-content:center;font-size:24px;font-weight:900">${esc(driverInitials(d))}</span>`:`<span class="et-dm-photo" style="display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:900">${esc(driverInitials(d))}</span>`;
 return `${visual}<div style="flex:1;min-width:0"><b>${esc(name)} (${esc(d?.driver_code||"—")})</b><p>📞 ${truckNumber&&etDriverWaPhone(d?.phone)?`<a href="${esc(etDriverWaLink(etDriverWaPhone(d.phone)))}" target="_blank" rel="noopener noreferrer" style="color:#087a4b;text-decoration:underline">${esc(d.phone)}</a>`:esc(d?.phone||"—")} &nbsp; | &nbsp; 🪪 DL: ${esc(d?.license_number||"—")}</p>${truckNumber?`<span class="et-dm-chip">🚚 ${esc(truckNumber)}</span>`:""}</div>`;
}
function previewNewDriver(){const d=driver(clean($("etDriverActionNew")?.value));$("etDriverActionPreview").innerHTML=d?`<div class="et-dm-profile">${driverProfileMarkup(d,"")}</div>`:"";}
function toggleNewDriverForm(){$("etDriverActionCreate")?.classList.toggle("show");}
async function createDriverForChange(){
 const name=clean($("etDriverCreateName").value),phone=clean($("etDriverCreatePhone").value).replace(/\D/g,""),license=clean($("etDriverCreateLicense").value);
 if(!name||!/^\d{10}$/.test(phone))return alertUser("Enter name and valid 10-digit mobile number.");
 const btn=$("etDriverCreateBtn");if(btn.disabled)return;btn.disabled=true;
 try{
  const result=await S.from(T.drivers).select("id,driver_code,name,phone,license_number,status");if(result.error)throw result.error;
  const all=result.data||[];
  if(all.some(d=>clean(d.phone).replace(/\D/g,"").slice(-10)===phone))throw new Error("Mobile already exists in Driver Master. Select that driver instead.");
  const code=nextQuickDriverCode(all);
  const ins=await S.from(T.drivers).insert({driver_code:code,name,phone,license_number:license||null,status:"Active"}).select("id,driver_code,name,phone,license_number,status").single();if(ins.error)throw ins.error;
  drivers.push(ins.data);
  const sel=$("etDriverActionNew");sel.add(new Option(`${code} — ${name} (${phone})`,String(ins.data.id)));sel.value=String(ins.data.id);previewNewDriver();$("etDriverActionCreate").classList.remove("show");
  alertUser(`${name} (${code}) saved in Driver Master. Click Change Driver to assign.`);
 }catch(e){alertUser("Could not create driver: "+e.message)}finally{btn.disabled=false;}
}

/* =============== QUICK DRIVER ASSIGNMENT (Driver Master compatible) =============== */
function quickDriverPhoneChanged(){
 const phone=clean($("etAssignPhone")?.value).replace(/\D/g,"");
 const found=drivers.find(d=>clean(d.phone).replace(/\D/g,"").slice(-10)===phone&&phone.length===10);
 const name=$("etAssignName"),hint=$("etAssignHint");
 if(found){name.value=found.name||"";name.readOnly=true;$("etAssignLicense").value=found.license_number||"";$("etAssignLicense").readOnly=true;$("etAssignDriverPreview").innerHTML=`<div class="et-dm-profile">${driverProfileMarkup(found,"")}</div>`;if(hint)hint.textContent=`Existing Driver Master: ${found.driver_code||""} — will assign without creating a duplicate.`;}
 else{name.readOnly=false;$("etAssignLicense").readOnly=false;$("etAssignDriverPreview").textContent="New Driver — will be added to Driver Master.";if(hint)hint.textContent="New driver: next DRV number will be generated using Driver Master numbering.";}
}
function openAssignDriver(truckId){
 const t=truck(truckId);if(!t)return alertUser("Truck not found.");
 if(activeAssignment(truckId))return alertUser("This truck already has an active driver.");
 $("etAssignTruckId").value=t.id;$("etAssignTruckNumber").value=t.truck_number||"";
 $("etAssignPhone").value="";$("etAssignName").value="";$("etAssignName").readOnly=false;$("etAssignLicense").value="";$("etAssignLicense").readOnly=false;$("etAssignTime").value="";$("etAssignTruckNumberDisplay").textContent="🚚 "+(t.truck_number||"");$("etAssignDriverPreview").textContent="Enter a mobile number to check Driver Master.";
 $("etAssignHint").textContent="Existing mobile number will reuse the Driver Master record. New drivers receive the next DRV code.";
 $("etAssignDriverModal").classList.add("show");$("etAssignPhone").focus();
}
function nextQuickDriverCode(list){
 let max=0;for(const d of list){const m=clean(d.driver_code).toUpperCase().match(/^DRV(\d+)$/);if(m)max=Math.max(max,Number(m[1])||0);}
 return "DRV"+String(max+1).padStart(3,"0");
}
async function saveQuickDriverAssignment(e){
 e?.preventDefault();
 const truckId=clean($("etAssignTruckId")?.value),name=clean($("etAssignName")?.value),phone=clean($("etAssignPhone")?.value),license=clean($("etAssignLicense")?.value);
 const localTime=clean($("etAssignTime")?.value);const when=new Date(localTime+"+05:30");if(!localTime||!Number.isFinite(when.getTime())||when.getTime()>Date.now()+60000)return alertUser("Enter a valid effective date/time (not in the future).");
 if(!truck(truckId))return false;
 if(!/^\d{10}$/.test(phone)){alertUser("Enter a valid 10-digit mobile number.");return false;}
 if(!name){alertUser("Enter driver name.");return false;}
 const btn=$("etAssignSaveBtn");if(btn?.disabled)return false;
 if(btn)btn.disabled=true;
 try{
  // Recheck from the database immediately before saving, not only the page cache.
  const [driverResult,assignmentResult]=await Promise.all([
   S.from(T.drivers).select("id,driver_code,name,phone,license_number,status"),
   S.from(T.assignments).select("id,truck_id,driver_id,status")
  ]);
  if(driverResult.error)throw driverResult.error;
  if(assignmentResult.error)throw assignmentResult.error;
  const allDrivers=driverResult.data||[],allAssignments=assignmentResult.data||[];
  if(allAssignments.some(a=>String(a.truck_id)===String(truckId)&&clean(a.status).toLowerCase()==="active"))throw new Error("This truck already has an active driver assignment.");
  let d=allDrivers.find(x=>clean(x.phone).replace(/\D/g,"").slice(-10)===phone);
  if(d&&clean(d.status).toLowerCase()!=="active")throw new Error("This driver is inactive. Activate them in Driver Master first.");
  if(d&&clean(d.name).toLowerCase()!==name.toLowerCase())throw new Error("This mobile belongs to "+d.name+". Please use the existing Driver Master name.");
  if(d&&allAssignments.some(a=>String(a.driver_id)===String(d.id)&&clean(a.status).toLowerCase()==="active"))throw new Error("This driver is already assigned to another truck.");
  if(!d){
   const code=nextQuickDriverCode(allDrivers);
   const ins=await S.from(T.drivers).insert({driver_code:code,name,phone,license_number:license||null,status:"Active"}).select("id,driver_code,name,phone,license_number,status").single();
   if(ins.error)throw new Error("Driver Master save failed: "+ins.error.message);
   d=ins.data;
  }
  const assigned=await S.from(T.assignments).insert({truck_id:truckId,driver_id:d.id,assigned_from:localTime.slice(0,10),assigned_at:when.toISOString(),assigned_until:null,unassigned_at:null,status:"Active",notes:null}).select("id").single();
  if(assigned.error)throw new Error("Assignment failed: "+assigned.error.message+". If a new driver was created, it remains in Driver Master; retry assignment without creating another driver.");
  closeModal("etAssignDriverModal");
  await loadAll();
  alertUser(`${d.name} (${d.driver_code}) assigned to ${truck(truckId)?.truck_number||"truck"}.`);
 }catch(err){console.error("[EKTA TRACKING] Quick driver assignment:",err);alertUser(err.message||"Driver assignment failed.");}
 finally{if(btn)btn.disabled=false;}
 return false;
}


/* TRACKING DRIVER ACTION — close old assignment without altering Driver Master status. */
function driverLocalNow(){
 const d=new Date(),p=n=>String(n).padStart(2,"0");
 return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function driverActionTime(){
 const value=clean($("etDriverActionTime")?.value);
 if(!value)throw new Error("Select the assignment date and time.");
 const d=new Date(value+"+05:30");
 if(!Number.isFinite(d.getTime()))throw new Error("Invalid date and time.");
 if(d.getTime()>Date.now()+60000)throw new Error("Future date/time is not allowed.");
 return {iso:d.toISOString(),date:value.slice(0,10)};
}
async function copyCurrentDriverDetails(){
 const truckId=clean($("etDriverActionTruckId")?.value);
 const t=truck(truckId),a=activeAssignment(truckId),d=a?driver(a.driver_id):null;
 if(!t||!d)return alertUser("Current Driver details not found. Refresh Tracking.");
 const value=`Truck No: ${clean(t.truck_number)||"—"}\nDriver Name: ${clean(d.name)||"—"}\nMobile No: ${clean(d.phone)||"—"}`;
 const feedback=$("etDriverCopyFeedback");
 try{
  if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(value);}
  else{
   const input=document.createElement("textarea");input.value=value;input.setAttribute("readonly","");input.style.position="fixed";input.style.left="-9999px";document.body.appendChild(input);input.select();const ok=document.execCommand("copy");input.remove();if(!ok)throw new Error("Clipboard unavailable");
  }
  if(feedback)feedback.textContent="✓ Copied";
 }catch(e){if(feedback)feedback.textContent="Copy failed — check browser permission";}
}
function etWhatsAppNumber(value){
 const raw=clean(value);if(!/^\+?[\d\s().-]+$/.test(raw))return "";
 const n=raw.replace(/\D/g,"");if(/^[6-9]\d{9}$/.test(n))return "91"+n;
 if(/^91[6-9]\d{9}$/.test(n))return n;if(/^0[6-9]\d{9}$/.test(n))return "91"+n.slice(1);return "";
}
function etWaLink(phone,label,message=""){
 const n=etWhatsAppNumber(phone);return n?`<a class="et-wa-link" target="_blank" rel="noopener noreferrer" href="https://wa.me/${n}${message?"?text="+esc(encodeURIComponent(message)):""}">${esc(label)}</a>`:`<span class="et-wa-missing">${esc(label)} — valid mobile required</span>`;
}
let etWaRequest=0;
async function etRenderPartyShare(truckId){
 const seq=++etWaRequest,el=$("etDriverPartyShare");if(!el)return;
 const t=truck(truckId),a=activeAssignment(truckId),d=a?driver(a.driver_id):null;
 const trip=activeTrip(truckId);el.innerHTML="";el.hidden=true;
 if(!t||!d||!trip||!["PROGRAM","LOADING","RUNNING","REPORTING"].includes(statusOf(trip)))return;
 el.hidden=false;el.innerHTML='<div class="et-wa-party">Loading party contact…</div>';
 if(!trip.party_id){el.innerHTML='<div class="et-wa-party">Party not assigned to active trip.</div>';return;}
 try{
 const res=await S.from(T.parties).select("id,name,mobile,party_type").eq("id",trip.party_id).maybeSingle();
 if(seq!==etWaRequest||clean($("etDriverActionTruckId")?.value)!==String(truckId))return;
 if(res.error)throw res.error;const p=res.data;if(!p)throw new Error("Party not found");
 const name=clean(p.name)||"—",phone=clean(p.mobile),dp=clean(d.phone);
 const from=clean(trip.from_location||trip.loading_point)||"Pending",to=clean(trip.to_location||trip.destination)||"Pending";
 const w=clean(getNote(trip.notes,"TRANSPORTER_WEIGHT_TON"));
 const weight=w&&w.toUpperCase()!=="PENDING"?w+" TON":"Pending";
 const f=trip.freight_amount??trip.revenue,entered=getNote(trip.notes,"FREIGHT_FINAL_ENTERED")==="YES"||getNote(trip.notes,"FREIGHT_ENTERED_AT_PROGRAM")==="YES"||(getNote(trip.notes,"FREIGHT_ENTERED_AT_PROGRAM")!=="NO"&&Number(f)>0);
 const freight=entered&&f!==null&&f!==undefined&&clean(f)!==""&&Number.isFinite(Number(f))?"₹"+Number(f).toLocaleString("en-IN"):"Pending";
 const toDriver=`Party Name: ${name}\nMobile No: ${phone}`;
 const toParty=`*EKTA TRANSPORT*\n*Vehicle Placement Confirmation*\n\nVehicle No: ${clean(t.truck_number)}\nDriver Name: ${clean(d.name)}\nDriver Mobile: ${dp}\nFrom: ${from}\nTo: ${to}\nWeight: ${weight}\nFreight: ${freight}`;
 el.innerHTML=`<div class="et-wa-party"><small>DRIVER WHATSAPP</small><b>${esc(d.name)}</b>${etWaLink(dp,dp||"Mobile missing")}${etWhatsAppNumber(phone)?etWaLink(dp,"Send Party Details",toDriver):'<span class="et-wa-missing">Party mobile missing or invalid</span>'}</div><div class="et-wa-party"><small>PROGRAM PARTY</small><b>${esc(name)}</b>${etWaLink(phone,phone||"Mobile missing")}<span>${esc(from)} → ${esc(to)}</span><span>Weight: ${esc(weight)} · Freight: ${esc(freight)}</span>${etWhatsAppNumber(dp)?etWaLink(phone,"Send Driver Details",toParty):'<span class="et-wa-missing">Driver mobile missing or invalid</span>'}</div>`;
 if(['transporter','transporters'].includes(String(p.party_type||'').toLowerCase().trim())){
 const box=document.createElement('details');box.style.cssText='grid-column:1/-1;border:1px solid #b9d7c5;border-radius:10px;padding:10px 12px;background:#f3faf6;box-sizing:border-box;min-width:0';el.appendChild(box);
 const keys=['driver_advance','diesel_litres','diesel_amount','tripal_extra','advance_other_deduction'];const labels=['Driver Advance ₹','Diesel Litres','Diesel Amount ₹','Tripal ₹','Other Deduction ₹'];
 const fresh=await S.from(T.trips).select('id,party_id,truck_id,driver_id,assignment_id,loading_date,trip_status,transporter_working').eq('id',trip.id).single();if(seq!==etWaRequest)return;if(fresh.error){box.textContent='Advance unavailable: '+fresh.error.message;return;}
 const row=fresh.data;let old=row.transporter_working;const w=old||{};const total=v=>keys.filter(k=>k!=='diesel_litres').reduce((n,k)=>n+Number(v[k]||0),0);
 box.innerHTML='<summary style="cursor:pointer;font-weight:800;color:#14532d;padding:5px 2px">Driver Advance Details · ₹'+esc(total(w).toLocaleString('en-IN'))+'</summary><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:10px 14px;margin-top:12px">'+keys.map((k,i)=>'<label style="display:block;font-size:12px;font-weight:700;color:#475569;min-width:0">'+labels[i]+'<input style="display:block;width:100%;box-sizing:border-box;height:36px;margin-top:5px;border:1px solid #b8c9dc;border-radius:7px;background:#fff;padding:7px 10px;color:#172b45;font:inherit;outline-color:#2563eb" type="number" min="0" max="100000000" step="0.01" data-ta="'+k+'" value="'+esc(w[k]??'')+'"></label>').join('')+'<label style="display:block;font-size:12px;font-weight:700;color:#475569;min-width:0">Remarks<input style="display:block;width:100%;box-sizing:border-box;height:36px;margin-top:5px;border:1px solid #b8c9dc;border-radius:7px;background:#fff;padding:7px 10px;color:#172b45;font:inherit;outline-color:#2563eb" data-ta="advance_remarks" value="'+esc(w.advance_remarks??'')+'"></label></div><div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" data-ta-save style="background:#15803d;color:#fff;border:1px solid #166534;border-radius:8px;padding:9px 20px;font-weight:800;font-size:13px;cursor:pointer;box-shadow:0 2px 4px #16653422">✓ Save Advance</button></div><small data-ta-status style="display:block;color:#334155;font-size:12px;margin-top:5px" role="status"></small>';
 const btn=box.querySelector('[data-ta-save]'),msg=box.querySelector('[data-ta-status]');btn.onclick=async()=>{btn.disabled=true;try{if(!row.loading_date||!row.driver_id||!row.assignment_id||String(row.driver_id)!==String(d.id)||String(row.assignment_id)!==String(a.id))throw Error('Loading date and matching driver assignment required.');const next={...(old||{})};if(next._transport_advance_owner&&(String(next._transport_advance_owner.driver_id)!==String(d.id)||String(next._transport_advance_owner.assignment_id)!==String(a.id)))throw Error('Previous driver entry: correction requires original driver review.');for(const input of box.querySelectorAll('[data-ta]')){if(!input.checkValidity())throw Error('Invalid amount');next[input.dataset.ta]=input.type==='number'?(input.value===''?null:Number(input.value)):input.value;}if((Number(next.diesel_litres||0)>0)!==(Number(next.diesel_amount||0)>0))throw Error('Enter both diesel litres and amount.');next._transport_advance_owner={driver_id:row.driver_id,assignment_id:row.assignment_id,date:row.loading_date};next.driver_advance_date=next.driver_advance_date||row.loading_date;next._daily_advance_done=false;let q=S.from(T.trips).update({transporter_working:next}).eq('id',row.id).eq('party_id',row.party_id).eq('driver_id',row.driver_id).eq('assignment_id',row.assignment_id).eq('trip_status',row.trip_status);q=old==null?q.is('transporter_working',null):q.eq('transporter_working',JSON.stringify(old));const r=await q.select('id,transporter_working').single();if(r.error||!r.data)throw r.error||Error('Save not confirmed');old=r.data.transporter_working;trip.transporter_working=old;box.querySelector('summary').textContent='Transporter Advance · ₹'+total(old).toLocaleString('en-IN');msg.textContent='Saved. Refresh Transporter Working and Driver Khata.';}catch(e){msg.textContent='Not saved: '+e.message;}finally{btn.disabled=false;}};
 }
 }catch(e){if(seq===etWaRequest)el.innerHTML='<div class="et-wa-party">Party contact unavailable. Check Party Master or refresh.</div>';}
}

function etDriverWaPhone(v){return etWhatsAppNumber(v);}
function etDriverWaLink(phone,message=""){return "https://wa.me/"+phone+(message?"?text="+encodeURIComponent(message):"");}
function setDriverActionMode(mode){
 const modal=$("etDriverActionModal");if(!["choose","remove","change","requests"].includes(mode))return;
 modal.dataset.mode=mode==="requests"?"choose":mode;
 $("etDriverLegacyDetails").style.display=(mode==="requests"||mode==="choose")?"block":"none";
 $("etDriverCompactTitle").textContent=mode==="remove"?"REMOVE DRIVER":mode==="change"?"CHANGE DRIVER":"Change / Remove Driver";
 $("etDriverCompactSubtitle").textContent=modal.dataset.mode==="choose"?"Update the driver assigned to this vehicle":$("etDriverActionInfo").textContent;
 modal.querySelector(".box").scrollTop=0;
 if(mode==="remove"||mode==="change")$("etDriverActionTime").focus();
}
function openDriverAction(truckId,mode="choose"){
 const t=truck(truckId),a=activeAssignment(truckId),d=a?driver(a.driver_id):null;
 if(!t||!a||!d)return alertUser("No active assignment found. Refresh Tracking.");
 $("etDriverActionTruckId").value=t.id;
 $("etDriverActionInfo").textContent=`${t.truck_number} — ${d.name} (${d.driver_code||""})`;$("etDriverActionProfile").innerHTML=driverProfileMarkup(d,t.truck_number);$("etDriverActionCreate").classList.remove("show");$("etDriverActionPreview").innerHTML="";
 $("etDriverActionTime").value="";$("etDriverJoinTime").value="";$("etDriverExitReason").value="";$("etDriverExitRemark").value="";$("etDriverActionModal").dataset.assignmentId=String(a.id);if($("etDriverCopyFeedback"))$("etDriverCopyFeedback").textContent="";
 const options=drivers.filter(x=>clean(x.status).toLowerCase()==="active"&&String(x.id)!==String(d.id)&&!assignments.some(a=>String(a.driver_id)===String(x.id)&&clean(a.status).toLowerCase()==="active"));
 $("etDriverActionNew").innerHTML='<option value="">Select available driver</option>'+options.map(x=>`<option value="${esc(x.id)}">${esc(x.driver_code||"")} — ${esc(x.name)} (${esc(x.phone||"")})</option>`).join("");
 etRenderPartyShare(truckId);
 $("etDriverCompactSubtitle").textContent=`${t.truck_number} · ${d.name}`;document.querySelectorAll("#etDriverActionModal input[name=etExitChoice]").forEach(x=>x.checked=false);setDriverActionMode(mode);
 renderDriverRequestsInModal(truckId);$("etDriverActionModal").classList.add("show");loadTrackingDriverPhotos().then(()=>{if($("etDriverActionModal")?.classList.contains("show"))$("etDriverActionProfile").innerHTML=driverProfileMarkup(d,t.truck_number)});
}
async function saveDriverAction(mode){
 const btn1=$("etDriverRemoveBtn"),btn2=$("etDriverChangeBtn");
 if(btn1?.disabled||btn2?.disabled)return;
 const truckId=clean($("etDriverActionTruckId")?.value),t=truck(truckId);
 if(!t)return alertUser("Truck not found.");
 let when;try{when=driverActionTime()}catch(e){return alertUser(e.message)}
 const newId=clean($("etDriverActionNew")?.value);
 if(mode==="change"&&!newId)return alertUser("Choose the new driver.");
 const reason=clean($("etDriverExitReason").value),remark=clean($("etDriverExitRemark").value);
 if(!["NORMAL_REMOVAL","LEFT_EN_ROUTE"].includes(reason))return alertUser("Select the removal reason.");
 const joinValue=clean($("etDriverJoinTime").value),join=new Date(joinValue+"+05:30");
 if(mode==="change"&&(!joinValue||!Number.isFinite(+join)||+join<Date.parse(when.iso)||+join>Date.now()+60000))return alertUser("Enter new driver joining date/time, at or after removal and not in the future.");
 if(!window.confirm(`${mode==="remove"?"Remove driver from":"Change driver on"} ${t.truck_number}?\nRemoval (IST): ${$("etDriverActionTime").value.replace("T"," ")}\nReason: ${reason==="NORMAL_REMOVAL"?"Normal removal":"Driver left en route"}${mode==="change"?"\nJoining (IST): "+joinValue.replace("T"," "):""}`))return;
 if(btn1)btn1.disabled=true;if(btn2)btn2.disabled=true;
 try{
  const [ar,dr]=await Promise.all([S.from(T.assignments).select("id,truck_id,driver_id,status,assigned_from,assigned_until,assigned_at,unassigned_at,notes"),S.from(T.drivers).select("id,name,status")]);
  if(ar.error)throw ar.error;if(dr.error)throw dr.error;
  const active=(ar.data||[]).filter(a=>clean(a.status).toLowerCase()==="active");
  const old=active.filter(a=>String(a.truck_id)===String(truckId));
  if(old.length!==1||String(old[0].id)!==$("etDriverActionModal").dataset.assignmentId)throw new Error("Expected exactly one active assignment on this truck. No changes made.");
  if(Date.parse(old[0].assigned_at||old[0].assigned_from+"T00:00:00+05:30")>Date.parse(when.iso))throw new Error("Removal time is before assignment time.");
  let next=null;
  if(mode==="change"){
   next=(dr.data||[]).find(d=>String(d.id)===String(newId));
   if(!next||clean(next.status).toLowerCase()!=="active")throw new Error("New driver is not Active in Driver Master.");
   if(active.some(a=>String(a.driver_id)===String(newId)))throw new Error("New driver is already assigned to another truck.");
  }
  const exitNotes=putNote(putNote(old[0].notes,"DRIVER_EXIT_REASON",reason),"DRIVER_EXIT_REMARK",encodeURIComponent(remark));
  const closed=await S.from(T.assignments).update({status:"Inactive",assigned_until:when.date,unassigned_at:when.iso,notes:exitNotes}).eq("id",old[0].id).eq("status","Active").select("id");
  if(closed.error)throw closed.error;
  if((closed.data||[]).length!==1)throw new Error("Assignment changed during save. Refresh before retrying.");
  if(next){
   const ins=await S.from(T.assignments).insert({truck_id:truckId,driver_id:newId,assigned_from:joinValue.slice(0,10),assigned_at:join.toISOString(),assigned_until:null,unassigned_at:null,status:"Active",notes:null}).select("id");
   if(ins.error){
    // Compensate if new assignment fails. Report any rollback failure explicitly.
    const rb=await S.from(T.assignments).update({status:"Active",assigned_until:old[0].assigned_until,unassigned_at:old[0].unassigned_at,notes:old[0].notes}).eq("id",old[0].id).eq("status","Inactive").select("id");
    if(rb.error||(rb.data||[]).length!==1)throw new Error("New assignment failed and old assignment could not be restored. Check Driver Master immediately: "+ins.error.message);
    throw new Error("New assignment failed; previous assignment restored: "+ins.error.message);
   }
  }
  closeModal("etDriverActionModal");await loadAll();
  alertUser(next?`Driver changed successfully to ${next.name}.`:`Driver removed from ${t.truck_number}. Driver Master remains Active.`);
 }catch(e){console.error("[Tracking driver action]",e);alertUser("Driver action not completed: "+(e.message||e))}
 finally{if(btn1)btn1.disabled=false;if(btn2)btn2.disabled=false;}
}

/* ========================= 21. PUBLIC API =================== */

/* Market workspace: navigation only; no data mutation until supplier schema is approved. */
function openMarketVehicles(){
 const page=$("etMarketPage");if(!page)return;
 page.classList.add("show");page.setAttribute("aria-hidden","false");marketTab("transporters");
}
function closeMarketVehicles(){
 const page=$("etMarketPage");if(!page)return;
 page.classList.remove("show");page.setAttribute("aria-hidden","true");
}
function marketTab(name){
 if(!["transporters","vehicles","trips"].includes(name))return;
 document.querySelectorAll("#etMarketPage [data-market-tab]").forEach(b=>{
  const active=b.dataset.marketTab===name;b.classList.toggle("primary",active);b.setAttribute("aria-selected",String(active));
 });
 document.querySelectorAll("#etMarketPage [data-market-panel]").forEach(p=>{p.hidden=p.dataset.marketPanel!==name});
}


/* Single-vehicle location preview. This popup never renders the fleet marker collections. */
let etSingleTruckMap=null,etSingleTruckMarker=null,etSingleTruckRequest=0;
let etSingleTruckShare=null;
function setSingleTruckShare(value){
 etSingleTruckShare=value;
 const actions=$("etSingleTruckLocationActions");if(actions)actions.hidden=!value;
}
function shareSingleTruckLocation(){
 if(!etSingleTruckShare)return;
 window.open("https://wa.me/?text="+encodeURIComponent(etSingleTruckShare.message),"_blank","noopener,noreferrer");
}
async function copySingleTruckLocation(){
 if(!etSingleTruckShare)return;
 const link=etSingleTruckShare.link;
 try{await navigator.clipboard.writeText(link);alertUser("Location link copied.");}
 catch(e){window.prompt("Copy Google Maps location link:",link);}
}
function closeSingleTruckLocation(){
 etSingleTruckRequest++;
 setSingleTruckShare(null);
 $("etSingleTruckLocationModal")?.classList.remove("show");
 if(etSingleTruckMarker){etSingleTruckMarker.setMap(null);etSingleTruckMarker=null;}
}
async function openSingleTruckLocation(truckId,source){
 const t=truck(truckId),mode=clean(source).toUpperCase()==="GPS"?"GPS":"FASTAG";
 if(!t)return alertUser("Truck not found.");
 const modal=$("etSingleTruckLocationModal"),canvas=$("etSingleTruckLocationCanvas"),detail=$("etSingleTruckLocationDetail"),title=$("etSingleTruckLocationTitle");
 if(!modal||!canvas||!detail)return;
 // The tracking module is a high-z-index stacking context. Keep this modal inside it.
 const host=$("trackingModule");
 if(host && modal.parentElement!==host)host.appendChild(modal);
 const request=++etSingleTruckRequest;
 setSingleTruckShare(null);
 title.textContent=`🚛 ${clean(t.truck_number)} — ${mode === "GPS" ? "GPS" : "FASTag"} Location`;
 detail.textContent="Loading this truck's last known location...";
 canvas.textContent="Loading map...";
 modal.classList.add("show");
 let point=null;
 try{
  if(mode==="GPS"){
   const vehicle=clean(t.truck_number).toUpperCase();
   const records=(gpsLocations||[]).filter(x=>clean(x.vehicle_number).toUpperCase()===vehicle&&validLiveGps(t.id,x))
    .sort((a,b)=>Date.parse(b.recorded_at||b.created_at||0)-Date.parse(a.recorded_at||a.created_at||0));
   const x=records.find(x=>validIndiaFastagPoint(Number(x.latitude),Number(x.longitude)));
   if(x)point={lat:Number(x.latitude),lng:Number(x.longitude),time:x.recorded_at||x.created_at,location:clean(x.location||x.address)};
   const latest=await fetchLatestGpsPointForTruck(t);
   if(latest&&validIndiaFastagPoint(latest.lat,latest.lng)&&(!point||Date.parse(latest.time)>Date.parse(point.time)))point={...latest,location:await reverseGeocodeGPS(latest.lat,latest.lng)};
  }else{
   const vehicle=clean(t.truck_number).toUpperCase();
   const cached=(etFastagRows||[]).find(r=>String(r.t?.id)===String(t.id)&&r.hasLocation&&validIndiaFastagPoint(Number(r.lat),Number(r.lng)));
   if(cached)point={lat:Number(cached.lat),lng:Number(cached.lng),time:cached.time,location:clean(cached.geo?.label||cached.geo?.place)};
   else{
    const x=await etFastagLatest(vehicle);
    if(x)point={lat:Number(x.latitude),lng:Number(x.longitude),time:x.effective_time,location:etFastagTimeLabel(x.time_source)};
   }
  }
  if(request!==etSingleTruckRequest)return;
  if(!point){canvas.textContent="Location Not Available";detail.textContent=`No valid ${mode} coordinates found for ${clean(t.truck_number)}.`;return;}
  const link=`https://www.google.com/maps?q=${point.lat},${point.lng}`;
  const message=["*EKTA TRANSPORT*",`Vehicle No: ${clean(t.truck_number)}`,`Last Location: ${point.location||`${point.lat}, ${point.lng}`}`,`${mode==="GPS"?"Last GPS Update":"Last FASTag Update"}: ${point.time?fmtDT(point.time):"Unavailable"}`,"Google Maps Location:",link,`Location Source: ${mode==="GPS"?"GPS (Last known location)":"FASTag (Not Live GPS)"}`].join("\n");
  setSingleTruckShare({link,message});
  await loadGoogleMapsAPI();
  if(request!==etSingleTruckRequest)return;
  canvas.textContent="";
  if(etSingleTruckMarker){etSingleTruckMarker.setMap(null);etSingleTruckMarker=null;}
  etSingleTruckMap=new google.maps.Map(canvas,{center:{lat:point.lat,lng:point.lng},zoom:13,mapTypeId:"roadmap",streetViewControl:false,mapTypeControl:false,fullscreenControl:false});
  etSingleTruckMarker=new google.maps.Marker({map:etSingleTruckMap,position:{lat:point.lat,lng:point.lng},title:clean(t.truck_number)});
  detail.textContent=`${point.location?point.location+" • ":""}${mode==="GPS"?"Last GPS update":"Last FASTag toll crossing"}: ${fmtDT(point.time)} • ${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}${mode==="FASTAG"?" • Not live GPS":""}`;
 }catch(e){
  if(request!==etSingleTruckRequest)return;
  console.error("[EKTA TRACKING] Single-truck map error:",e);
  canvas.textContent="Map unavailable";
  detail.textContent=e.message||"Could not load location.";
 }
}

function openTripTrackingHistory(){
 const host=$('trackingModule');let modal=$('etTripTrackingHistory');if(!modal){modal=document.createElement('div');modal.id='etTripTrackingHistory';modal.className='modal';host.appendChild(modal);}
 modal.innerHTML=`<section class="et-report-preview et-trip-history-panel" style="width:min(96vw,1250px);height:88vh;background:white;border-radius:14px;display:flex;flex-direction:column;overflow:hidden;color:#172b45"><header style="background:#123e70;color:white;padding:16px;display:flex;justify-content:space-between"><strong>TRIP TRACKING HISTORY</strong><button data-close>✕</button></header><div style="padding:12px;display:flex;gap:8px;flex-wrap:wrap"><button class="btn" data-source="fastag" style="background:#dbeafe;color:#174a91">FASTag History</button><button class="btn" data-source="gps" style="background:#dcfce7;color:#08794b">GPS History</button><input data-vehicle placeholder="Vehicle No. (e.g. 2160)"><input data-party placeholder="Party Name / Code"><input data-trip placeholder="Trip ID"><button class="btn" data-back style="display:none">← Trips</button><button class="btn" data-search>Search Trips</button><button class="btn green" data-export disabled>Export Excel</button></div><div data-info style="padding:8px 14px">Search by vehicle, party or trip ID.</div><div data-results style="overflow:auto;flex:1;padding:12px"></div></section>`;
 const q=s=>modal.querySelector(s),out=q('[data-results]'),info=q('[data-info]'),exp=q('[data-export]');let source='fastag',seq=0,chosen=null,report=null;
 const norm=x=>String(x??'').toUpperCase().replace(/[^A-Z0-9]/g,'');
 const stamp=x=>{const n=Date.parse(x||'');return Number.isFinite(n)?n:null};
 const ist=n=>new Date(n+19800000).toISOString().slice(0,19);
 const date=n=>ist(n).slice(0,10).split('-').reverse().join('-');
 const time=n=>new Date(n).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:true});
 const table=(headers,rows)=>`<table style="width:100%;border-collapse:collapse;text-align:left"><thead style="position:sticky;top:0;background:#e8eff8"><tr>${headers.map(x=>`<th style="padding:10px">${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr>${r.map(x=>`<td style="padding:9px;border-bottom:1px solid #e2e8f0">${esc(x)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
 function reset(){seq++;report=null;exp.disabled=true;}
 function search(){reset();chosen=null;q('[data-back]').style.display='none';const v=norm(q('[data-vehicle]').value),p=norm(q('[data-party]').value),id=norm(q('[data-trip]').value);if(!v&&!p&&!id){out.innerHTML='';info.textContent='Enter at least one search field.';return;}const list=trips.filter(t=>{const tr=truck(t.truck_id),pa=party(t.party_id);return (!v||norm(tr?.truck_number).includes(v))&&(!p||(pa&&partySearchMatch(pa,q('[data-party]').value)||norm([t.party_name,t.party_code].join(' ')).includes(p)))&&(!id||norm(t.trip_number).includes(id)||norm(t.id).includes(id));});info.textContent=`${list.length} trips — ${source.toUpperCase()}`;out.innerHTML=list.map((t,i)=>`<button data-pick="${i}" style="display:block;width:100%;text-align:left;padding:12px;margin-bottom:6px;border:1px solid #ccd8e5;border-radius:8px;background:#f5f8fc;color:#172b45"><b>${esc(truck(t.truck_id)?.truck_number||'—')} · ${esc(t.trip_number||t.id)}</b> | ${esc(party(t.party_id)?.party_code||'')} ${esc(party(t.party_id)?.name||t.party_name||'—')} | ${esc(t.from_location||'—')} → ${esc(t.to_location||t.destination||'—')} | ${esc(t.lr_date||t.program_date||'—')} | ${esc(t.trip_status||'—')}</button>`).join('');out.querySelectorAll('[data-pick]').forEach(b=>b.onclick=()=>{chosen=list[Number(b.dataset.pick)];load(chosen);});}
 async function load(t){reset();const token=seq,kind=source,vehicle=truck(t.truck_id)?.truck_number;out.innerHTML='';q('[data-back]').style.display='inline-block';info.textContent='Loading selected trip history…';try{
 if(!vehicle)throw Error('Vehicle number missing.');if(/cancelled/i.test(t.trip_status||''))throw Error('Cancelled trip.');
 let start=stamp(etStageStamp(t.notes,'RUNNING')),end=stamp(etStageStamp(t.notes,'EMPTY'));
 if(start===null||(end===null&&(/completed/i.test(t.trip_status||'')||t.unloading_date))){const r=await S.from(T.driverRequests).select('requested_status,requested_at,created_at').eq('trip_id',t.id).eq('request_status','APPROVED').order('requested_at',{ascending:false});if(r.error)throw r.error;for(const a of r.data||[]){const n=stamp(a.requested_at||a.created_at);if(a.requested_status==='RUNNING'&&start===null)start=n;if(a.requested_status==='EMPTY'&&end===null)end=n;}}
 if(start===null)throw Error('Exact RUNNING timestamp unavailable; history not guessed.');if(end===null){if(t.unloading_date||/completed/i.test(t.trip_status||''))throw Error('Exact EMPTY timestamp unavailable; history not guessed.');if(!/in transit|delivered/i.test(t.trip_status||'')&&!/RUNNING|REPORTING/i.test(t.tracking_status||''))throw Error('Trip is not RUNNING or REPORTING.');end=Date.now();}if(end<start)throw Error('Invalid trip timestamps.');
 let headers=['Sr. No.','Date','Time',kind==='fastag'?'Toll Plaza Name':'Location'],rows=[];
 if(kind==='fastag'){headers.push('Time Source');const records=await etFastagRangeRows(vehicle,start,end,false,true);if(token!==seq)return;for(const a of records){const n=Date.parse(a.effective_time);rows.push([rows.length+1,date(n),time(n),a.toll_plaza_name||'Not Available',etFastagTimeLabel(a.time_source)]);}}
 else{for(let day=Date.parse(ist(start).slice(0,10)+'T00:00:00+05:30');day<=end;day+=86400000){for(const h of [6,12,20]){const target=day+h*3600000;if(target<start||target>end)continue;const r=await S.from(T.gps).select('recorded_at,latitude,longitude').eq('vehicle_number',vehicle).gte('recorded_at',new Date(Math.max(day,start)).toISOString()).lte('recorded_at',new Date(target).toISOString()).order('recorded_at',{ascending:false}).order('id',{ascending:false}).limit(1);if(token!==seq)return;if(r.error)throw r.error;const a=r.data?.[0];let place='Not Available';if(a&&a.latitude!=null&&a.longitude!=null)place=await reverseGeocodeGPS(a.latitude,a.longitude)||'Location name unavailable';if(token!==seq)return;rows.push([rows.length+1,date(target),a?time(stamp(a.recorded_at)):time(target),place]);}}}
 if(token!==seq)return;
 const pa=party(t.party_id),d=driver(t.driver_id);const dt=n=>date(n)+' '+time(n);const stage=(key,fallback)=>{const n=stamp(etStageStamp(t.notes,key));return n!==null?dt(n):fallback?String(fallback).slice(0,10).split('-').reverse().join('-')+' (date only)':'Not Available';};
 const completed=!!t.unloading_date||/completed/i.test(t.trip_status||'');const mins=Math.floor((end-start)/60000);const duration=`${Math.floor(mins/1440)} Days ${Math.floor(mins%1440/60)}h ${mins%60}m`;
 const details=[['Vehicle No',vehicle],['Driver Name',d?.name||'Not Available'],['Driver Mobile',d?.phone||'Not Available'],['Party Name',pa?.name||t.party_name||'Not Available'],['Party Code',pa?.party_code||t.party_code||'Not Available'],['Trip ID',t.trip_number||t.id],['From',t.from_location||t.loading_point||'—'],['To',t.to_location||t.destination||'—'],['Program Date / Time',stage('PROGRAM',t.program_date)],['Loading Date / Time',stage('LOADING',t.loading_date)],['Running Date / Time',dt(start)],['Reporting Date / Time',stage('REPORTING',t.reporting_date)],['Unloading / Empty Date / Time',completed?dt(end):'Pending'],['Running to '+(completed?'Empty':'Now'),duration],['Total Records',rows.length]];
 report={headers,list:rows,details,sheetName:kind==='gps'?'GPS History':'FASTag History',filename:`${kind}_tracking_${vehicle}_${norm(t.trip_number||t.id)}`};info.textContent=`${kind.toUpperCase()} • ${rows.length} records • IST`;out.innerHTML=`<div class="et-th-heading">EKTA TRANSPORT — ${kind.toUpperCase()} TRACKING REPORT</div><div class="et-th-details">${details.map(([label,value])=>`<div><small>${esc(label)}</small><b>${esc(value)}</b></div>`).join('')}</div><h3>Movement History</h3>`+(rows.length?table(headers,rows):'No matching location records.');exp.disabled=false;
 }catch(e){if(token===seq)info.textContent=e.message||String(e);}}
 modal.querySelectorAll('[data-source]').forEach(b=>b.onclick=()=>{source=b.dataset.source;modal.querySelectorAll('[data-source]').forEach(x=>x.style.outline=x===b?'2px solid #475569':'none');if(chosen)load(chosen);else search();});q('[data-source="fastag"]').style.outline='2px solid #475569';q('[data-search]').onclick=search;q('[data-back]').onclick=search;let debounce;modal.querySelectorAll('input').forEach(i=>i.oninput=()=>{reset();chosen=null;clearTimeout(debounce);debounce=setTimeout(search,180);});modal.querySelectorAll('input').forEach(i=>i.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();clearTimeout(debounce);search();}});q('[data-close]').onclick=()=>{clearTimeout(debounce);reset();modal.classList.remove('show');};exp.onclick=()=>{if(!report)return;const r=report,top=[['EKTA TRANSPORT — '+r.sheetName],...r.details,[],r.headers],all=[...top,...r.list];if(window.XLSX?.utils?.aoa_to_sheet&&window.XLSX?.writeFile){const ws=XLSX.utils.aoa_to_sheet(all);ws['!cols']=[{wch:34},{wch:65},{wch:18},{wch:55}];ws['!merges']=[{s:{r:0,c:0},e:{r:0,c:3}}];ws['!autofilter']={ref:`A${top.length}:D${all.length}`};const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,r.sheetName);XLSX.writeFile(wb,r.filename+'.xlsx');}else csvDownload(all,r.filename+'.csv');};modal.classList.add('show');
}

// Independent LR workspace: no POD writes, no background polling.
let lrPanel, lrRows=[], lrBusy=false;
const lrFields=[['consignor','Consignor'],['consignor_address','Consignor address'],['consignor_gst','Consignor GSTIN'],['consignee','Consignee'],['consignee_address','Consignee address'],['consignee_gst','Consignee GSTIN'],['from','From'],['to','To'],['packages','Packages'],['description','Description'],['invoice','Consignor invoice numbers'],['actual_weight','Actual weight'],['charged_weight','Charged weight'],['value','Consignment value'],['seal','Seal number'],['freight','Amount to pay on delivery']];
function openLR(){
 if(lrPanel?.isConnected)return;
 lrPanel=document.createElement('div');lrPanel.style.cssText='position:fixed;inset:0;z-index:2147483000;background:#f1f5f9;color:#172554;overflow:auto;padding:20px;font:14px Arial';
 lrPanel.innerHTML=`<style>#etLRWorkspace button{padding:8px 12px;border:1px solid #cbd5e1;border-radius:6px;background:white;cursor:pointer}#etLRWorkspace input{padding:8px;border:1px solid #cbd5e1;border-radius:5px;background:white;color:#172554}#etLRWorkspace td,#etLRWorkspace th{padding:10px;border-bottom:1px solid #e2e8f0;text-align:left}#etLRWorkspace fieldset{border:1px solid #cbd5e1;padding:12px;margin:10px 0;background:white}</style><div id="etLRWorkspace"><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><h2 style="font-size:22px;font-weight:bold;margin-right:auto">LR Generation</h2><button id="lrNewProgram">New Program</button><button id="lrClose">Back to Tracking</button></div><div style="display:flex;gap:10px;flex-wrap:wrap;margin:15px 0"><label>From <input id="lrFrom" type="date" ></label><label>To <input id="lrTo" type="date"></label><input id="lrSearch" placeholder="Vehicle / Party / LR"><button id="lrRefresh">Refresh</button></div><div id="lrMessage"></div><div id="lrList" style="overflow:auto"></div><div id="lrEditor" style="display:none"></div></div>`;
 document.body.append(lrPanel); $('lrClose').onclick=()=>{if(!lrBusy)lrPanel.remove()};$('lrNewProgram').onclick=()=>{if(!lrBusy){lrPanel.remove();openProgram()}};$('lrRefresh').onclick=loadLR;$('lrSearch').oninput=drawLR;loadLR();
}
async function loadLR(){if(lrBusy)return;try{const a=$('lrFrom').value,b=$('lrTo').value;if(a&&b&&a>b)throw Error('Select valid dates');$('lrMessage').textContent='Loading…';let docs=[];for(let i=0;;i+=500){let query=S.from('ekta_lr_documents').select('*');if(a)query=query.gte('lr_date',a);if(b)query=query.lte('lr_date',b);const r=await query.order('id').range(i,i+499);if(r.error)throw r.error;docs.push(...r.data);if(r.data.length<500)break;}const r=await S.from(T.parties).select('id,name,city,address,gst_number,lr_required').eq('lr_required',true);if(r.error)throw r.error;const enabled=new Map(r.data.map(p=>[p.id,p]));let pending=S.from(T.trips).select('*').eq('trip_status','Planned').eq('tracking_status','LOADING').is('loading_date',null);if(a)pending=pending.gte('program_date',a);if(b)pending=pending.lte('program_date',b);const q=await pending;if(q.error)throw q.error;const grouped=new Map();for(const d of docs){if(!grouped.has(d.trip_id))grouped.set(d.trip_id,[]);grouped.get(d.trip_id).push(d)}lrRows=q.data.filter(t=>enabled.has(t.party_id)&&statusOf(t)==='PROGRAM'&&!grouped.has(t.id)).map(t=>({t,p:enabled.get(t.party_id),docs:[]}));const [mt,mv]=await Promise.all([etEwayFetchAll('market_trips','*'),etEwayFetchAll('market_vehicles','id,truck_number')]);const vm=new Map(mv.map(v=>[String(v.id),v]));for(const t of mt){const pid=marketLinkedPartyId(t.notes)||t.party_id;const p=enabled.get(pid)||[...enabled.values()].find(x=>String(x.id)===String(pid));if(!p||clean(t.trip_status).toUpperCase()!=='PROGRAM'||t.loading_date||t.lr_date||t.lr_number||(a&&dateOnly(t.program_date)<a)||(b&&dateOnly(t.program_date)>b))continue;lrRows.push({t:{...t,_market:true,_marketTruck:vm.get(String(t.vehicle_id))?.truck_number||'',issuing_firm:party(pid)?.issuing_firm||'EKTA'},p,docs:[]});}for(const [id,ds] of grouped){let t=trips.find(x=>x.id===id);if(!t)t={id,truck_id:ds[0].truck_id,party_id:ds[0].party_id};lrRows.push({t,p:enabled.get(t.party_id)||party(t.party_id),docs:ds})}const ar=await S.rpc('ekta_list_lr_allocations',{p_trip_ids:lrRows.filter(r=>!r.docs.length).map(r=>r.t.id)});if(ar.error)throw ar.error;for(const r of lrRows)r.allocations=(ar.data||[]).filter(x=>x.trip_id===r.t.id&&x.fleet_type===(r.t._market?'MARKET':'OWN'));drawLR();}catch(e){if($('lrMessage'))$('lrMessage').textContent=e.message}}
function drawLR(){if(!$('lrList'))return;const q=clean($('lrSearch').value).toLowerCase();$('lrMessage').textContent=`Pending: ${lrRows.filter(r=>!r.docs.length).length} | Generated trips: ${lrRows.filter(r=>r.docs.length).length}`;$('lrList').innerHTML='<table style="width:100%;background:white"><thead><tr><th>Vehicle</th><th>Party</th><th>Firm</th><th>Route</th><th>LR Number</th><th>Status</th><th>Action</th></tr></thead><tbody>'+lrRows.map((r,i)=>{const d=r.docs[0]?.document_data||{},v=r.t._marketTruck||truck(r.t.truck_id)?.truck_number||d.vehicle||'',p=r.p?.name||d.consignor||'',n=r.docs.length?r.docs.map(x=>x.lr_number).join(', '):(r.allocations||[]).map(x=>x.lr_number+' ('+x.status+')').join(', ');if(![v,p,n].join(' ').toLowerCase().includes(q))return '';return `<tr><td>${esc(v)}${r.t._market?' <b>MKT</b>':''}</td><td>${esc(p)}</td><td>${esc(r.docs[0]?.issuing_firm||r.t.issuing_firm||'EKTA')}</td><td>${esc(r.t.from_location||d.from||'')} → ${esc(r.t.to_location||d.to||'')}</td><td>${esc(n||'—')}</td><td>${esc(r.docs.length?(statusOf(r.t)==='PROGRAM'?'GENERATED':statusOf(r.t)):'PROGRAM')}</td><td><button data-lr-row="${i}">${r.docs.length?'View / Print':'LR Details'}</button>${r.docs.length?` <button data-lr-pdf="${i}">PDF</button> <button data-lr-share="${i}" style="background:#166534;color:white">Share LR</button>`:''}${!r.docs.length&&(r.allocations||[]).some(x=>x.status==='ALLOCATED')?` <button data-lr-copy="${i}">Copy LR Number</button>`:''}</td></tr>`}).join('')+'</tbody></table>'; $('lrList').querySelectorAll('[data-lr-row]').forEach(b=>b.onclick=()=>lrEdit(Number(b.dataset.lrRow)));$('lrList').querySelectorAll('[data-lr-pdf],[data-lr-share]').forEach(b=>b.onclick=()=>lrFileDialog(lrRows[Number(b.dataset.lrPdf??b.dataset.lrShare)].docs,b.hasAttribute('data-lr-share')));$('lrList').querySelectorAll('[data-lr-copy]').forEach(b=>b.onclick=async()=>{const n=lrRows[Number(b.dataset.lrCopy)].allocations.filter(x=>x.status==='ALLOCATED').map(x=>x.lr_number).join(', ');try{await navigator.clipboard.writeText(n);b.textContent='Copied';}catch(e){window.prompt('Copy allocated LR number',n);}});}
function lrMultiFields(f, data={}){
 for(const [key,label] of [['packages','No. of Packages'],['invoice','Invoice No.']]){
  const input=f.querySelector('input[name="'+key+'"]');if(!input)continue;
  const box=input.parentElement,host=document.createElement('div');input.remove();box.append(host);
  const add=(value='')=>{const row=document.createElement('div');row.style.cssText='display:flex;gap:5px;margin:4px 0';const x=document.createElement('input');x.value=value;x.dataset.lrMulti=key;x.style.cssText='width:100%;min-width:0';if(key==='packages'){x.type='number';x.min='1';x.step='1';}const b=document.createElement('button');b.type='button';b.textContent='×';b.onclick=()=>{if(host.children.length>1)row.remove();else x.value='';};row.append(x,b);host.append(row);};
  const values=key==='packages'?(data.package_entries||data.package_items||[data.packages||'']):(data.invoice_numbers||String(data.invoice||'').split(/\n/));for(const v of values.length?values:[''])add(v);
  const b=document.createElement('button');b.type='button';b.textContent='+ Add '+label;b.onclick=()=>add();box.append(b);
 }
}
function lrMultiData(f){const values=k=>[...f.querySelectorAll('[data-lr-multi="'+k+'"]')].map(x=>x.value.trim()).filter(Boolean);const p=values('packages');if(p.some(v=>!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v))||Number(v)<1))throw Error('Packages must be positive whole numbers');const total=p.reduce((a,b)=>a+Number(b),0);if(!Number.isSafeInteger(total))throw Error('Package total too large');return {packages:p.length?String(total):'',package_items:p,package_entries:p,invoice_numbers:values('invoice'),invoice:values('invoice').join('\n')};}
function lrAddEwayRow(host,data={}){
 const row=document.createElement('div');row.className='lr-eway-row';row.style.cssText='display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;margin:6px 0;align-items:end';
 row.innerHTML='<label>E-Way Bill Number<input class="lr-ew-no" inputmode="numeric" maxlength="12" style="display:block;width:100%"></label><label>E-Way Bill Date<input class="lr-ew-date" type="date" style="display:block;width:100%"></label><label>Valid Till<input class="lr-ew-valid" type="date" style="display:block;width:100%"></label><button type="button">Remove E-Way Bill</button>';
 row.querySelector('.lr-ew-no').value=data.number||'';row.querySelector('.lr-ew-date').value=data.date||'';row.querySelector('.lr-ew-valid').value=data.valid||'';row.dataset.time=data.time||'23:59';row.querySelector('button').onclick=()=>row.remove();host.append(row);
}
function lrCollectEways(f,validate){
 return [...f.querySelectorAll('.lr-eway-row')].map(row=>({number:clean(row.querySelector('.lr-ew-no').value),date:row.querySelector('.lr-ew-date').value,valid:row.querySelector('.lr-ew-valid').value,time:row.dataset.time||'23:59'})).filter(b=>b.number||b.date||b.valid).map(b=>{if(validate&&(!/^\d{12}$/.test(b.number)||!b.date||!b.valid||b.date>b.valid))throw Error('Enter a valid 12-digit E-Way Bill number, issue date and validity for each entered bill.');return b;});
}
async function lrCheckEways(documents,tripId){
 const all=documents.flatMap(d=>d.eway_bills),seen=new Map();if(!all.length)return;
 for(const b of all){const old=seen.get(b.number);if(old&&JSON.stringify(old)!==JSON.stringify(b))throw Error('Conflicting dates for E-Way Bill '+b.number);seen.set(b.number,b);}
 const [fleet,market]=await Promise.all([etEwayFetchAll(T.eway,'id,trip_id,eway_bill_number'),etEwayFetchAll('market_trips','id,notes')]);
 for(const b of seen.values()){if(fleet.some(x=>etEwayNumber(x.eway_bill_number)===b.number&&String(x.trip_id)!==String(tripId))||market.some(t=>marketEwayDecode(t.notes).some(x=>etEwayNumber(x.eway_bill_number)===b.number)))throw Error('E-Way Bill already belongs to another trip: '+b.number);}
}
// Read saved consignee details from existing LR history, without changing permissions.
function lrConsigneeSuggestions(r, f, historyPromise){
 const box=document.createElement('div');box.style.cssText='margin:8px 0 12px;padding:10px;background:#f1f5f9;border-radius:8px';
 const label=document.createElement('label');label.textContent='Previous Consignee (same party / route) ';const select=document.createElement('select');select.style.cssText='max-width:100%;width:100%;margin-top:5px';label.append(select);box.append(label);f.insertBefore(box,f.children[1]);
 const norm=v=>String(v??'').trim().replace(/\s+/g,' ').toUpperCase();
 const fields=['consignee','consignee_address','consignee_gst'];let choices=[];let history=[];
 const option=(value,text)=>{const o=document.createElement('option');o.value=value;o.textContent=text;select.append(o);};
 const refresh=()=>{select.replaceChildren();option('','Select saved consignee / enter manually');const seen=new Set();choices=[];for(const row of history){const d=row.document_data||{};if(norm(d.from)!==norm(f.querySelector('[name="from"]').value)||norm(d.to)!==norm(f.querySelector('[name="to"]').value)||!norm(d.consignee))continue;const key=JSON.stringify(fields.map(k=>norm(d[k])));if(seen.has(key))continue;seen.add(key);choices.push(d);option(String(choices.length),[d.consignee,d.consignee_address,d.consignee_gst,row.lr_number].filter(Boolean).join(' | '));}if(!choices.length)option('','No matching history — enter manually');};
 option('','Loading saved consignees…');historyPromise.then(rows=>{history=rows;refresh();}).catch(err=>{select.replaceChildren();option('','History unavailable — enter manually');console.warn('Consignee history',err);});
 for(const k of ['from','to'])f.querySelector('[name="'+k+'"]').addEventListener('input',refresh);
 select.onchange=()=>{if(!select.value)return;const d=choices[Number(select.value)-1];if(!d)return;for(const k of fields)f.querySelector('[name="'+k+'"]').value=String(d[k]??'');};
}
async function lrReadConsigneeHistory(r){
 if(!r.p?.id)return [];const rows=[];for(let i=0;;i+=500){const q=await S.from('ekta_lr_documents').select('id,lr_number,document_data').eq('party_id',r.p.id).order('created_at',{ascending:false}).order('id').range(i,i+499);if(q.error)throw q.error;rows.push(...(q.data||[]));if((q.data||[]).length<500)break;}return rows;
}
function lrCloseEditor(){if(lrBusy)return;const e=$('lrEditor');if(e){e.style.display='none';e.innerHTML='';}}
function lrEdit(i){if(lrBusy)return;const r=lrRows[i],overlay=$('lrEditor');if(!r||!overlay)return;
 overlay.style.cssText='position:fixed;inset:0;z-index:10;background:#10233b66;display:flex;align-items:center;justify-content:center;padding:16px';
 overlay.innerHTML=`<section role="dialog" aria-modal="true" aria-label="LR details" style="width:min(1180px,100%);max-height:92vh;background:white;border-radius:14px;box-shadow:0 20px 60px #10233b40;display:flex;flex-direction:column;overflow:hidden"><header style="display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid #e2e8f0"><b style="font-size:17px">${r.docs.length?'GENERATED LR':'GENERATE LR'}</b><button type="button" id="lrEditorCross" aria-label="Close LR form" style="border-radius:50%;font-size:20px;padding:3px 11px">×</button></header><div id="lrEditorBody" style="padding:14px 18px;overflow:auto;min-height:0"></div></section>`;
 $('lrEditorCross').onclick=lrCloseEditor;const e=$('lrEditorBody');if(r.docs.length){e.innerHTML='<h3>Generated LR</h3>'+r.docs.map((d,j)=>`<div style="margin:10px 0"><b>${esc(d.lr_number)}</b> <button data-print="${j}">Print</button> <button data-edit="${j}">Edit</button></div>`).join('')+' <button id="lrPrintAll">Print All</button>'+(!r.t._market&&r.t.tracking_status==='RUNNING'&&r.t.trip_status==='In Transit'?'<button id="lrRunningAdd">+ Add Another LR</button>':'');e.querySelectorAll('[data-print]').forEach(b=>b.onclick=()=>lrPrint([r.docs[Number(b.dataset.print)]]));e.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>lrSavedForm(i,r.docs[Number(b.dataset.edit)]));$('lrPrintAll').onclick=()=>lrPrint(r.docs);if($('lrRunningAdd'))$('lrRunningAdd').onclick=()=>lrSavedForm(i,null);return;}e.innerHTML=`<form id="lrForm"><h3 style="font-weight:bold;margin-top:18px">${esc(r.t._marketTruck||truck(r.t.truck_id)?.truck_number||'')} — LR Form · ${esc(r.t.issuing_firm||'EKTA')}</h3><label>LR / Loading Date <input id="lrDate" type="date" required min="${esc(r.t.program_date||'')}" max="${today()}" value="${today()}"></label><div id="lrDocuments"></div><button type="button" id="lrAdd">+ Add LR</button> <button type="button" id="lrCancel">Cancel</button> <button type="button" id="lrPreview">Print Preview</button> <button type="submit" id="lrSave" style="background:#166534;color:white">Generate &amp; Running</button></form>`;const historyPromise=lrReadConsigneeHistory(r);historyPromise.catch(()=>{});const add=(allocation)=>{const f=document.createElement('fieldset');f.dataset.lrNumber=allocation.lr_number;const defaults={consignor:r.p?.name,consignor_address:r.p?.address,consignor_gst:r.p?.gst_number,from:r.t.from_location,to:r.t.to_location};f.innerHTML='<legend>LR Details — '+esc(allocation.lr_number)+'</legend><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px">'+lrFields.map(([k,l])=>`<label>${l}<input style="display:block;width:100%" name="${k}" value="${esc(defaults[k]||'')}"  ${k==='packages'?'type="number" min="1" step="1"':''}></label>`).join('')+'</div><div style="margin-top:12px;border-top:1px solid #cbd5e1;padding-top:8px"><b>E-Way Bill Details (optional)</b><div class="lr-eway-host"></div><button type="button" class="lr-ew-add">+ Add E-Way Bill</button></div><button type="button" class="lr-remove" style="margin-top:8px">Cancel LR</button>';const host=f.querySelector('.lr-eway-host');lrAddEwayRow(host);f.querySelector('.lr-ew-add').onclick=()=>lrAddEwayRow(host);f.querySelector('.lr-remove').onclick=async()=>{const reason=prompt('Cancellation reason for '+allocation.lr_number);if(!reason?.trim())return;await mutate('CANCEL',allocation.lr_number,reason.trim(),()=>f.remove());};lrMultiFields(f);$('lrDocuments').append(f);lrConsigneeSuggestions(r,f,historyPromise)};const mutate=async(action,number,reason,done)=>{if(lrBusy)return;lrBusy=true;$('lrAdd').disabled=true;try{const result=await S.rpc('ekta_lr_action',{p_trip_id:r.t.id,p_fleet_type:r.t._market?'MARKET':'OWN',p_action:action,p_lr_number:number||null,p_reason:reason||null});if(result.error)throw result.error;const old=new Set((r.allocations||[]).map(a=>a.lr_number));r.allocations=result.data||[];if(action==='ADD')for(const a of r.allocations)if(a.status==='ALLOCATED'&&!old.has(a.lr_number))add(a);if(done)done();drawLR();}catch(err){alertUser(err.message+' — Refresh LR list before retrying.');}finally{lrBusy=false;$('lrAdd').disabled=false;}};for(const a of (r.allocations||[]))if(a.status==='ALLOCATED')add(a);$('lrCancel').onclick=lrCloseEditor;$('lrAdd').onclick=()=>mutate('ADD');const collect=(validate=false)=>[...$('lrDocuments').children].map(f=>Object.assign(Object.fromEntries([...f.querySelectorAll('input[name]')].map(x=>[x.name,x.value.trim()])),lrMultiData(f),{allocated_lr_number:f.dataset.lrNumber,eway_bills:lrCollectEways(f,validate),eway:lrCollectEways(f,validate).map(b=>b.number).filter(Boolean).join('\n'),vehicle:r.t._marketTruck||truck(r.t.truck_id)?.truck_number||'',vehicle_type:truck(r.t.truck_id)?.vehicle_type||'',booking_date:r.t.program_date}));$('lrPreview').onclick=()=>{try{lrPrint(collect().map(v=>({lr_number:v.allocated_lr_number+' (PREVIEW)',issuing_firm:r.t.issuing_firm,lr_date:$('lrDate').value,document_data:v})),true);}catch(err){alertUser(err.message);}};$('lrSave').disabled=!!r.t._market||r.t.issuing_firm!=='EKTA';if($('lrSave').disabled)$('lrSave').textContent='Final generation not enabled for this fleet / firm';$('lrForm').onsubmit=async ev=>{ev.preventDefault();if(lrBusy||r.t._market||r.t.issuing_firm!=='EKTA')return;if(!$('lrDocuments').children.length)return alertUser('Allocate at least one LR');if(!confirm('Generate LR and move vehicle to RUNNING?'))return;lrBusy=true;$('lrSave').disabled=true;try{const documents=collect(true);if(documents.some(d=>!d.consignee||!d.from||!d.to))throw Error('Consignee, From and To required');await lrCheckEways(documents,r.t.id);const result=await S.rpc('ekta_generate_lr_with_eway',{p_trip_id:r.t.id,p_lr_date:$('lrDate').value,p_documents:documents});if(result.error)throw result.error;if(!result.data?.length)throw Error('Save not confirmed; refresh before retry');r.docs=result.data;const d=$('lrDate').value;Object.assign(r.t,{trip_status:'In Transit',tracking_status:'RUNNING',loading_date:d,lr_date:d,start_date:d,notes:etStampStage(putNote(putNote(putNote(r.t.notes,'LR_DATE',d),'LOADING_DATE',d),'STAGE','RUNNING'),'RUNNING')});const local=trips.find(t=>t.id===r.t.id);if(local)Object.assign(local,r.t);const tr=truck(r.t.truck_id);if(tr)tr.status='On Trip';drawLR();lrBusy=false;lrEdit(i);render();try{await loadAll();}catch(refreshError){console.warn('LR saved; refresh tracking',refreshError);}}catch(err){alertUser(err.message);if($('lrSave'))$('lrSave').disabled=false;}finally{lrBusy=false}};e.scrollTop=0;}
function lrSavedForm(i,doc){
 const r=lrRows[i],e=$('lrEditorBody'),base=doc?.document_data||r.docs[0]?.document_data||{},adding=!doc;
 const data=adding?{...base,packages:'',package_entries:[],package_items:[],invoice:'',invoice_numbers:[],eway:'',eway_bills:[]}:base;
 const keys=adding?lrFields:lrFields.filter(([k])=>['packages','invoice'].includes(k));
 e.innerHTML=`<form id="lrSavedForm"><h3>${adding?'Additional LR':esc(doc.lr_number)+' — Edit'}</h3>${adding?`<label>LR Date <input id="lrSavedDate" type="date" required value="${today()}" max="${today()}"></label>`:''}<fieldset id="lrSavedFields"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px">${keys.map(([k,l])=>`<label>${esc(l)}<input name="${k}" style="display:block;width:100%" value="${esc(data[k]||'')}"></label>`).join('')}</div><h4>E-Way Bills</h4><div class="lr-eway-host"></div><button type="button" id="lrSavedEwayAdd">+ Add E-Way Bill</button></fieldset><p>Existing E-Way dates cannot be changed here. Removing an LR reference does not delete the E-Way register.</p><button type="button" id="lrSavedBack">Back</button> <button type="submit" id="lrSavedSubmit">${adding?'Generate LR':'Save Changes'}</button></form>`;
 const f=$('lrSavedFields'),host=f.querySelector('.lr-eway-host');lrMultiFields(f,data);for(const b of data.eway_bills||[])lrAddEwayRow(host,b);$('lrSavedEwayAdd').onclick=()=>lrAddEwayRow(host);$('lrSavedBack').onclick=()=>lrEdit(i);
 $('lrSavedForm').onsubmit=async ev=>{ev.preventDefault();if(lrBusy)return;lrBusy=true;$('lrSavedSubmit').disabled=true;let detailsSaved=false;try{const multi=lrMultiData(f),bills=lrCollectEways(f,true);if(!multi.package_entries.length||!multi.invoice_numbers.length)throw Error('Enter packages and invoice numbers');if(new Set(bills.map(b=>b.number)).size!==bills.length)throw Error('Duplicate E-Way Bill');await lrCheckEways([{eway_bills:bills}],r.t.id);const rpc=async(name,args)=>{const q=await S.rpc(name,args);if(q.error)throw q.error;if(!q.data?.length)throw Error('Save not confirmed');return q.data;};if(adding){const fields=Object.fromEntries([...f.querySelectorAll('input[name]')].map(x=>[x.name,x.value.trim()]));if(!fields.consignee||!fields.from||!fields.to)throw Error('Consignee, From and To required');const a=await rpc('ekta_allocate_running_lr',{p_trip_id:r.t.id});const payload={...data,...fields,...multi,allocated_lr_number:a[0].lr_number};delete payload.eway_bills;delete payload.eway;if(bills.length)payload.eway_bills=bills;const ds=await rpc('ekta_generate_running_lr',{p_trip_id:r.t.id,p_lr_date:$('lrSavedDate').value,p_document:payload});r.docs.push(...ds);}else{const changed=JSON.stringify(bills)!==JSON.stringify(data.eway_bills||[]);if(changed&&!bills.length)throw Error('Cannot remove all E-Way Bills');if(changed){const ds=await rpc('ekta_edit_lr_eway',{p_lr_id:doc.id,p_eway_bills:bills});Object.assign(doc,ds[0]);detailsSaved=true;}const ds=await rpc('ekta_edit_lr_details',{p_lr_id:doc.id,p_details:{package_entries:multi.package_entries,invoice_numbers:multi.invoice_numbers}});Object.assign(doc,ds[0]);}drawLR();lrBusy=false;lrEdit(i);alertUser('LR saved successfully');}catch(err){alertUser((detailsSaved?'E-Way saved; remaining edit failed: ':'LR save failed: ')+err.message);if($('lrSavedSubmit'))$('lrSavedSubmit').disabled=false;}finally{lrBusy=false;}};
}
function lrPrintMarkup(ds,preview=false){
 const pages=ds.map(d=>{const rudra=d.issuing_firm==='RUDRA',v=d.document_data||{},f=k=>esc(v[k]||''),dt=val=>esc(String(val||'').slice(0,10).split('-').reverse().join('-'));
 return `<article><header><div class="meta"><span>GSTIN : ${rudra?'09LHBPS6255E1ZW':'06DXFPS3140Q1ZY<br>FSSAI Lic. No. : 10823999000397'}</span><span>${rudra?'':'M.: +91-8308258100<br>7263020360'}</span></div><div lang="hi" style="font-family:'Nirmala UI',Mangal,'Noto Sans Devanagari',sans-serif;font-size:14px;font-weight:800;font-style:italic;text-align:center;line-height:1.4">॥ जय बाबा खेड़े वाले की ॥</div><h1>${rudra?'<img alt="" style="height:34px;vertical-align:middle;margin-right:8px" src="data:image/webp;base64,UklGRm4AAQBXRUJQVlA4WAoAAAAgAAAAPwYAYAIASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDgggP4AALDIA50BKkAGYQI+bTSXR6QjJSEmEWqIoA2JTd9/fg6Ry2qVa3tHsyXjoS+F5D+RKHnfyn3C62giK/wD/X/yv7x997Fvmf9J/f/9B/tf8L+7/z6cW9t3qP71/lf8v/gv2z+/3/B3l/G/93zhefv+J/m/89+2Py2/5P/q/4XvH/Uv/f/P/6Cv4p/VP+Z/o/8d+3/0i/837oe/3/H/9/1Qf2r/VfuH/2PiV/7/7a++z+x/7D9zf+x8kP9L/x//v/5Pv4+sx6Jv7r//X2e/+/+9H/w+aD9u/3c///vN////qa4/88/1n+k/v/rS+Vftf+M/u/+U/3X9/7ZHzV+5/53/Zf279qvxjxH/O/5nmb/Mfvr+w/u/+i/7v+U+iX9R/5f9V4u/Hn/a/xf+d9wX8b/mH+H/u/7hf3H58fvf+5+1vhAXE/an2C/eP65/vv7//oP2w+dj7L/x+kH8p/q/+57gf9r/s//P/wHvL39vrP7YfAN/Y/8//7/9L7xP+R/8/9v/wPa39Vf/H/S/Bf/Qf7p/zP8STOaOyenNACaGxkZHltv+A1GuaKttwyEBon0YS1A7CenOTeTdSAEBDQ8J6c5Nc0NjhQIqePngQdhPTmgIaHhPTmgBNDY4UA7CenfTNoPCenIq0T6g/5rHwsxn0yqzMdeZnoDlWPwN74PbcqfSum+TeHiRShjTnU+dv94PYT05oATZOuVYT05oATQ2OFAOwnpzQAmjsnpzQAmhscKAdhQZgs6QJobMbrlWE8cf5sa/6eRm1E7Py/cMUUmu9KmJYIp00Vo3TVPQa4tjJPqtg/YcQ76KC9eFB5cEFXo6mgBNDY4UA7CenNACaGzIjcqwnpzQAmhscKAdhPTmgBNDY4XPFAkJw0bc78hHipCu/qedZ17FR127ZyOeNBzEaxB09//OWws78IhuQ+wGZ7aENQDm0HhPTnJrmjsnpzQAmhytIkc0AJobHCgHYT05oATQ2OFAOwnpylrqTH5876h4wvWMS3VTUC4QPRZg9Y8elzlcaX7cZmkPjMZuaohhHHG4gmORIkDyUYQVfliAObS/loGxwoB2E9OcmuaGxwoB2FBzt8nKxeE9OZvigGZ5aBrecZ8CKm+qfE99o61nxiTL/eVZn08A+GK6MPtAE2WEh2nucEGAE0QTbtPQlNA85brPLdfzFB9kQoB2E9OaAEqkuEooQajqZ/OP0BAmhzAk/JvYgQEgKYvC/vMHhbO0xamMdfuqOSh/5mpjhQDsJcqi5t2HMePuvHGGWIRGroRpVQDeb3cvNlzDjjuCW4qTD8jgrjjFmQaRA5ediFVQd2Y0B7CeG7llsnSJg04ctbxw9H7aAkK+FCPKDp5BFeY8FFjdv3INjg16HS2x6jDqYe3CK2dKdy0vsLAfYVLfsF20jxTRm1OKi9OU7/3q3brfz1ssKN/3udkXkfBT25o15MM0feUjotWraK2cxkO+aU2VnLsYqxnNA6Y+Px60fzKg7qtGZs4kn30ytuqjyiuthOBA33vJhQr+Tq0FXCA1m+KAdhPTmfpm9m7AlMVWFUrIsDjXIycW57lxeD5YfOiHZ1sScbXmpjyk/gKrkDUhLxfb2kQ8nZso2cg4W2c5+Xh+Pb7HAY8DYbJLZiGIis8UPU3TxC17kiiHUIjzEgyPlieQ03WRTU0TyQsh2i8upkId22dnHsUsqskB8aUVwWAUEl6zCA0+FTpuJ/ogR2RVaGefz6/Y/GbYhTgyKpatAfUBjYTt8G6wUiKfpejrmZ9Rx+zivuHD/1G2CsdwJHMT2CvTwrOpU+jB0gl77LJ4sxKVlIPy2R0kchA8ymAtyobGOmocJIfekOwlfDSzj94sobQehwCtpfYt40egPOakNtd8l4IPJSNmIGx7qRREbQmePIc0NjhLk0yBb9lLzVmylsIZNeANYHWvjRS34ordUQ1m9j7nz5Ub/V9l3UNd9ejmgoQKEi8UVUNrjhuTt7Ut7Y07ejzVcx5MCUX4AXWf51D4Niar6GOJqN2j8XVicXGEgAWTQ2TUPvNgNPAQsKyZqvd71jyfW6XstfasyvS6dDClJu+SHAsRR5coVCLX8yzSbl6Be+je5y2dwIiRxMrXaCwCANwtW9lWbEYU0ZPsEtol/riKoBR+MwAK+j4PwtrhB2eA9Tyz/63BK7+h2e4I2Sf5Cyg+UY8XOhAMZWyhL20U7nq8Sy2BfgNJL957iKkr0nm+5GbYS56+JYZBxNqVaJSBNGXxjPZoGtMNDYAWsSRHGHQKTz9Pdi2dv7uO0NNjSvU2MGIjJcMVE36r/dkCshPgJhhEDvRq8JhEQ2nZW3pA2t3pA4D9n+RAde+tyhO1qWBCmktwfchS+ORsI8xcr5D1j79HA0cSSq6yrSshVR/+y4wK4JfozWbrir+58XNEfcpSiFQW3lZC4+2I0BCmf8NA4xwegyYsdQfGJvg0gcIcrsjhSyUnF0VeFyPvwwjILaKEDfTGanxPBfPGYtCI5MYeq5rI3LgEEWD5hf8ZFs3kSGsMQ7bArk29BXHF2mV9XCgIYGkik1Us+BdzBgRau7UlV/KcbbLM3T1GM5FNY7f/3DNDnjeO0xJjE/kbPHYSlb3MoupzUxwoB2E9MGNv+pnw/aN2Grjq5zNNiB5BP2Rk8s/puOjYKi3ss0QCdDhTv/vPPlhGXZoIDdy45Wzh01sNdv2NXbBXwxfvbAFHshxfy428KIILziUolHQeGmmaDf6PTI/GAtqxplgzcttStXgIRvWqfuRkf7j/5dZJvRoZhCKdM8noTmxhye3JBCzn8/y3O53B+1BJv8mVkEFXWCU+pFbOArRIJyNNkzs5SW5fnWIPVzaVgdYQ/MUtCItnZ4bUby0NC8GtjElU0nrT5jurCxC6+D1cdSX/PGaovhEP+0o/dLPSeUcLQ/CRoevp7KcOf9Oi2cQ/jgMmkm2THYMy7V16rN0NXypNDiy+VaBsYzjAST+3LQoxLcQ5/8GjKjTYgA1bXuJnU8rRkcKH2PHnRqHk/afZN3CFQ97+pe5F0VKALLhQ79wfQBt3Nxd7MhD6Ul4blu0M+d5APYjhZSEkLabP1d6nO/o5iR+I3MeDraBAq/rVJfilTYZCIlmm75jiC2ZDm7troGuTrWrOxUqipcTkohZaUwnQUmglCPbAf6uXtwpqickbk1HNf0VmxpPu/mFVfN16+wHCj0MGSBL8UVaqCAIfFfMZLzgN0hNUofgJcFjuFW601KigQW6yIUDedzD7anEZhwU0uCV7qq8MyAdixq3c0WybtQS0c+dOZ//tZgQtOQjMT2087Ovb7i+sFaYaPEX5XS/3dPdv4gG0s+I+QbFFnOWPI6Yyo3xuC/jkFgDAQ6DCFYdwkc8STnYxCFMZh6SKCoD2lObh3PMsm8+WkRiPd/68Er0zGKF3NP5+AuSTlCpDa8QUTQ7RFs+FGsbBUTwGOiUWbKUzbZBxtpgLXJIkB8b6tlTer7RU1DB7xU7Bxm/Gdwao8dguNf8FIadE53a6nosHqdNaJUXaGFKiAgR8SBWksqlHfDs2uG9EDKkGh4Ty894MHd0xHKPh1XPpjItIZ1gygkQXal6dgCmcLIjn4TXoqI00RYzcO3R5a5GbsGK684FftL9OMYe8DXWjcV4C4N7jk0GP7ooF7W0UzHpkJqOA0UzJ+YNUCp0P+EZND4dk9tVqP6n/xv5Ep08w7+7/RU/CLiUdFQeO3hJ4lOZg/ixw8297bQO/RdQWN/yr/f8C2eHTfETJ23HIcrnWlU6AYdpz/biiiU8xgU7tJbvjusK+wvj9/mleP27Y5DLl+jqVEMgxyAQhR827Mdc2g6lWfbNDN24biLmjU014W426MX2svV2w1QfUPGrFcnNAASKC9hohL/JMY3zMIgWgOuX/4sQUOt3lAkJ8ADQChkhCWU1mycg59lvgv56fLaSBvQfpJ7NyCHZwoXYj78tST1ofYLugG8fTF/ejfOx+CT7nylgE10R6atWABDtwlJDmPijxwlGBic4wEnVi0JEFMznFd5dHQNC48eSVl03Mk/51NARMXJj7TvR602SfEaYdWE9OaAChTL8ND09vM9eA05H+luGH1pO8VsEhAzYi3dlUVRqFyymTFDhccQSy/Rt8nv/zjJH4TVfeCbQMn8ziA+NtGOSGfMd92KT0HxwYtzUXPbQoSUUEwQp1oL4EAovsvXhD7tM5xAeEIfyAMln9ZpNbBojtIOEdUeRgAgI5k30+liCeUbpRXTrLcEBomv/H3ertzMulCjvOvxA0HsVxYaN+j48zfSDlaaQ0lw8tQKEr/b2UxhpkwVydYF3WdeTr2p1S6uzA/TNSBz5YyNKhAIoK6ni2AvLTtHwusDkTf+OS/t7rBW9PEXg0Hf4mlfyPUoKT2JkFv7vNe6JPB3EpyMv5DwxuTIbQr507Ab1P+Z0l+Gs1ccy0dPb9esqMjB7Fz70C/U877Y8/czCVDcEzjPdD9L2ISPRE0PKELhU1UTh1DVLxu2pj2VUgRbFpTTxL5jipCjONRfCP9pY/L1TxZTcJ/K/GsanAgqN8MzxR/3K7TkCxNZ7mpX2nN1MyM2w55tiFtx4wq+TQ5pHBFRmyqGKUH+Ys7GVKv3/lLQU57IOajbW2vJFpc9s28BfS0PT6HyvkKnV5Dr0BVDX2zFZyDXPY2UiuX5tNpp7EFTI8FYyNJ+uvDnDSjHdz8mi+Mt0B8kop/+JlPLWXfJDjSfnS7mcmo3df1Il1Z6+yrN2Woj6Y2lURD798W7SaPvrr2OyoJi0pj2YyQu3C4H8XUVcd7llRTrrkvqnm5ERnQVDn6NzG5/RwGWPoyEP2F8bkHA9/sCWqiNmrnLUkY9DMirNwro4TCXkQJYoYvI47bM0eumOWXWzdD9Qdr6tjozZJtSiw5NAefgcGRmNZtTLmpZuElPiaiwkd4JhzX3+NHkL6EN5ggjI6q9zCsBN0H/fbhIItHTjrdxWNjzJ1d9mLGS6iwW8a+GWi6Al+a2WbeRRaL9atu9I3HZYljLNlWrfdS+/q8wzCw38HBy+JInfP6ew4pniWfw9+v+/eqzvapDFPq6NIPnj992J0TFrJlTIfzC5rkWjXzh6rhB6uV41o1LEPh22UvCd0fN+dm5Jp6H6pMrF0zS+cKH9G3CjPhH9IYPxBCfuxOy1XY5NQKfqfqYSopSHPCumrk5Qhac7hV2p74faoxSd620oPu714yXG2m3FOCelfy4LGkuuktQA2MJS+GFdeFPOi7pOoMD/339/1Q0dp4ZGOMr5MFSKw/BjIIiuYZGH5DOXkR0yhDEzq85lGv5sfrCsr+mBP7GHsW3/39A1MwmL8g4z/zY23cQShP/ybIRp+5NxqR/uxhzlyW1Mk9xSjvB7SFxOrhiHVBxGSlrhk2IT8tbP/Y0ZVSeVHttXMRJdAziFaVOp6uB62FDvEMiWmpfE1RqEy/PXBZj1cDwVfDJA9hsWebHH9jeGbesH06pyUhryFehjsMLBtj4PKhUOGRba6OzmMa04uK1G+IBdjyjY3mRS4nLmkTwzYZh+BoKfj+wCm6EPLY/YbbwyRPP/j1SkBt90ISBpL3ctKisXpZC4AkzYlWQvdul6ELh8tzeRF6el5YR753+N2rady3jcgBhPYe201RnWNe11szw8BA6IzW4jKdBkamcGRcuqfzmcjddsuwshI/yJnBOH8TmcG/84FICQ4/YyzssMDupknWtZ85/+poSRs+uI6TrnQ8+vLJUMPqPUN+TTLPNGl+EL+S3LyOoUKXx1TQorNxWPg+yuo6ZJU1sXTGlezJmeWV1UKMQvrOx6otOT6VaoJkfx4gjDVcgJsXK8eMWnN3hoSVH/18oL48Vu4xPGm+06wbOL0l7E4+GkOnRI87RZvf0kUPqis40OjJz9Hch5VOyZOQ5uqb7V8cf9AVEWyoyRTgEYZk+NZn2s2tRznZXAjuaQMPSb5/wsihnzm8BEDoTzvjoU6YtwJuAW9MuWcPtHSeYk6cG1VH4l3OUzhYGPHzOCrjalqTZlXq2DnNehKwldik0Fu84G3HUlnP78UttZvlX4fS3hAAbLCt2D0FHL35BMPDATjkYBFFl142BFaJak/NIInL/P5nw06WCYkCkb4wfmE4+myMITmXScJdhXgiE4ABseCPIwFfk0k+1PdxcVQPUagYAL+z8dzPTv8yeKTkldAzdo1VOoaIxkTddnIF78woLvmwZgZzRmPYz8PnOz7RW7ooG3J5qhBqihyV4Fw3eD6pOz7HAXrPJAf73j9Px5tcN6Fapr9cmYDrFbPsKm7UJ1MPDRJg/BbMGiJarCdXvkZiPnNNEgEJ1J0CXTYtSiNtKzEBoqfAO7I8x+qKPItUsjf4z4tCZisRoN7nDYWd72kTgUItlZhFTFUygNoV0uuSAt6+UAjVHr//VHMgF9lbmm8uw1wV0KwSMDRsnFKBRGvCXOWbrYDjgOmdWPRzlp4GhMeaQo3yMtRso3wPA8lRdAh2VUOIM/RtCx8fxvH73lcRFuBG9DCXHDAY8p0HysBrIUPSGvyCjDyUwUQB5p2/q5XjS9023I5QZW1C3raMzn/LbCH6Dh582t66laNqxpf2WflbcPU0AOXZd1cIbbSG/ln0xJjbYJZtlzqF+tZYXtg0ix1VWEp45mrQPhzaEzIFqPnt3/e0O37hn2feyJsKRmK4u9zkCCZYR4uySXrktArEVKIbcddmnPaZo341zb0gXBV/6P2u6L24+EZ18c7+iIO5NFCucy4+6uqA556HoejamNkp8HtUNr3hBo1dkqqzhm8n/viYAFAOv27Z3FsGAqSe3To3zuAfiwlgno07eEuPiP3ZGun3RiEbQqZjG8agzm37KM+UccZgvP/zJ7JCuYX91vFhOvQ9At4KeJspyrQoldq5A8TEHASNMCtdC7c5vUnLKkki0roRDxA+Va3vd9GR6Ysr+OcIVuKO8IMnOsch+6ND0FzTf+ClSPZlF8AiZM10GSe0p9ZIC42dk3LYK89dIkuWQBbvFz4Flf2DEEU9Se9h9a7yr8djcDjwXUDx/Iuq/vI3JuCyPJf+FBYuh8nd+EA7o9ujerUez0+U78rUcJOY8xRLHIjCyb5h13m/adnloWnefETI/8ZIqeSZmTR9GcCptgXvp+9kObGLqxwk++NC9eOFaCM/2V/FVYs8UUTquIhmh3xQvjFme7q87tDigDxNnZTZ7+qQgI97S9Q0qPRjsDQQFtaGw/SfnXxy3tRHPWettRhKNZs0AdqDcen8M15PUhMHa2aLp291xb+xSn/r0QBuLfEgbgVCg0ozE5DbxXBMyYIsc2pYNvIIF8PhFx73imyweV3nBBakgLDRoB4zwDoM4zbBoEF76eqrTumE0MQuuubKHUzcpWuFYcWZZEzGyVAEfnxahFiv0v5+4wenCFJhs0oWAnuFLD7SnVZB59H4K+St/BO9j9hi0imhIHcwfhupnmIRVtKOzrDk/ZPsbqHf4skdi8pvNr5Pzm0Axt1+c/m6uPlqrDnlm55HKeMelmskwkrfDMz9Nw/+QLKtNyhkquZf00W59X/8Nudk9M4yQG1l/Gq5BaObV2LyFXUE/V/YnIwc/flbu3H01lN6ydxZD/s+AciqH2ed71HkA5UQ1BQf5dft04cwcuHXUYwYJof3HHvrij/N8fRr3dcbBcLUdKYTF3/j/aF/TZCrVeHEh0qqC4aFVdqLL070gHI3MgJeO0rNsA+xXU1imenoofG3eApgDAk1516x2tp9sj5WgQbOAUuJzugpnNyuLlMXytcAj5lYOSzzs+TQwcWpMuo/YBJ+FoIQFInMmrp6t43Cp6pDJ9O2ddXdvS5rLmeu+IbLtdXEzjGBFbZOnhWA2YVDzaK87WXYIxPoXAc/ot4STUJ2iLGZlvJGpAXib/0H8IT4GftSN3fPUmLKOBB9rjyCyqiew03RiTKSWD1N/w2Ftd5qcylySsKEyJDQ/7kQZQzOOcxt/eJQY73WW0vHZwQAa7PT5uuYHYm6PlJiRrSpIMIIs2ie5Lyj4nS/piqAMK7NTMmPzmrs6bmtygnriD4M5dDe+jKPNUf9uRexBt8qTtgQ9V/wPrInaYSLue+Ot56c0AJo1N9MJHaSNhuiQSz+YTmhvaEhUn1YL0WpsistruoSIJ6nFY6fNOqYcoY7YEDSJV/wkP3GbaTUN8TjA0kb3+/TF3Yrd+a5lYNzUMskapG5k22pP1uj1FrVykZaWPuJ3omSziMWT6mUiUKgu/LkMir7de+doASwc/os7jvdaz7/wlv/+imKt89r3DxqJGvDc0euxE1X8S90DZw1rPACJRmKyhtzQaC79FrH1Cy6OC+oq5o55hDKhAyufysjkSp3SYfhsFPjfXtHxN4T2tvj63ru5k7exUCBrh6iZSa0Ia+HbaYD8/PcjgP55RQ253fbTydHd27ydf5pP+/OvNf8zueFJKk0hVJjz89OZ/OQLsh8aMtfcU9i3zNtYyEBDtdYi8WC+deyJ/7H9TMCIf7+FMF3DW2lpD2oElzwJ/I7kf/N9kVrYOAAKJS2g0Vx1b/r+tRo4IH/+ImTKMf+/bqrzL0jRmPi/+8Eun1b7GsHkFaZKa/6C/LFkozLxNCyQfLeGcyqTfF7L1zcxaKtWoISxdlnQMTUzYFSPINfece++HU/CqqtHv9nr5lhmIaENZ5UbP+P9O3VtLsuMsvoFbyI8zhGbHPKMoNNK7O1lomrRZF4exEzg13aC740WPE1BJDNotieyjRekanRd4Vdp8YhW4DI0IxFn8+KFhqS/ZEI6NhrZ4XzheFRDVLXw9Wwqd/40jv0wBfQlXbPg6jYP3wBx+d2sq+Bo9XpArojMSIcwne1phoKJn3v/M9vzP//nVoH9qjYXi8eYa/wD2De4fpv/7MA0d2TPquzvQZvsoSsV8mJTU42rodRUfSGhB3j4dvQiEq4JVZwZOiTute/6nvERyN7EIxOQTUfi8CJpGF+ZpcYa14fIPM/oECmPz//ESUA/h/B2Kq+XKjH/3VyqrQS7aMt5zBFIkb9hQxNmnRmSHgVETzuoRDDMTP7s77toEHfGQy6wz6Drh9RB3yJ7vzrbdn+/oe5U6rZlhQ+aOmMCTe48gH5gzLz95vp3H2zRwYYPTP+JJT2dHb0VQ//pGmbs7Tz/+OG//4g7qfo1HDbHsJ6dFnok0M8WiopnOjpuOw+jP1dR8xKO9v5CNr7ccbWePqbafnip2RMOfZ/ArFAKeSPLUwz8mj/aD/hPzIxvmoIjHittqqoxZY+kAmd7nj4rM04FF6JX1WgSCByqX68NSYW4Zm7uuwT9pAmhshY7iGq89yE1YC4GSJ1L5ZN+MoePiT/6k8mh/Vfo92Tf/PjVeUFefQ3pv4VSOG2PYZaVf8ajhQU0kEbKO9agPE0t/XumlEo6eaqq1YxajeADBIjSoAd3AqNcJbgwzX2MYyGObt7wjKFqqg3vYDleab3lGgTDtfKTpKAdgIv1o/3UVA2OFAdctB2D4dbBG+qrw/ySr72XIvTyENF+WgbHCfjSseubGe+/soKzeM+aXZN9KjBGnZHtacB+dgY7/zWYr0DC5/a/ByrqD8f3YbJZVH0dTg8AlkmppZL6zCd3YM83J74SsPCmqtr77evyysj9RY3hibwH5YLWzjatkOQoiB8fjGsaZOdJqghxe51GxB6HjXmRBztGn+6tagTQ2OFAOwnpzk15HtPzqaIsaGzFfqfNZUpbDqrPJLkd88Xb+z7zMccXvWz4l56U+icj2HChOeHTmWrdrUgx6M5k5oPVnqquDwnpzP5yA7A9Kv30z1YxsLKhNSqBc8Cw7qVoUfVBnh7bW3XVLPlKCFZ20S8M+HxP+RvQwvV1X3G//Ycptw7P86zbWoHYT076aXg8J6cz+Woqhrz2+nXt0hppQ5GJ3GWptnKJV6386Czpsv7jofnEs6o3CYH/fhhTGkgf5hlIvYHois8el3tPtYAoYE21/kZlFQgDpR6IfNAQ0S8ijk5oATQ2OLwbatvYt3vBZDRydXvZonYVdGXV2RmeqkeO8C2ALBr9G+7kvyH+ef51mqG0k5aBsyI0HYT1ngMDXcH9RJxh+qh2jsg9ttpMv8bnTWZZSZi8vzXgc2gc8tA2OFGVYUCO0AJobHUUDsKfbiOrF1UDJL7kBCGHCenX4q8J6Zuzo6mgBNDY4UA7CgyG+NRwoB2E9OaAEzvVHCgH5FQmAc2g8J6c0AJobHCgHYT05oATQ2OFErYT05oATQ2OFAOwnpzQAmhscKAdhPTmgBNDY4UA7CenNACckwKFqBdOCvv4eB7aTlOVZ/nV/61Z+/h3/MwQ2XTgpefULUC6b4+egsrUud1AthCveZgpf+GwWNMiB/DwP0QAD+8mzsMABgwiSJtr/jd9Z6/o6bprqu2P9q51Jhc/YCueDEvJNEk1LmbxENnhkj9M9VN64yZd97QUFNn/5aeOWSwD56EUvP1SQXg4ugnRFHPEyC4BXJSti5GliU3hRlFVowDrr0Nl4EG4AjEAACa0GlFvp4CBwfza8A0V/Kh8dVFY9Sz+BaZpHMmXBXskpqvdB2l6peyeACUD2rkza3bcm2neAzoz/3MzPm6DbxQa1B6IKn7XM4czv+fQcfODEamtB6/CU9lW8jSbMtxDZqY/xNjDjqgtnLFe71+77AV141egBmWiKLkqLBmrd2Qzc7mtSQhBpt6gjaW8UwN/ZvDaaBij5pSBjbd09qkYBzcolHyB/HbuLBBWt/4Eeo7DF3Q0aQ6rkx79AUN6E/Sk9LEwkTxAyIwLQiX9gjtI7Yuh3egYo7HrCEqgbiiowuSdNVsQOdVCSR0FyG5jALMZ374mIYP/sgjsyGzU7XeeYMr+21H01RmG1oDJk+r7ogkcKeTQFL8ePc6e1bDJQPEhpAqRTNCUKiBu2KT1jqBh0PM06aduKmTEQjG7bPUDRSLzmoTQ6xzTROmuiQo5kTVFYruZ+7R5PbwuORc7OmXLZZxxUIbgyserOCeUUkNFllnPRDzbtXDEmPnr+TbEIuI9wsP9MOn1wrnMs+FX/GTm6qP6qQqNFuPywQ0BbQfwhuX52wECkMrOonmW3dumHij7kLfKW/0oy1OdD5o2Xl9gEoHQZ5hxYrQI5AeXVuGQ0izKshZbwc8/i+PB/YyknMYJ9EgydweKpVpbEJgl0bFf+vopVVckHJ4H9Vedol19lSpdxzRWgsioWpJcad6FXVJCRrYSekPTVD6+4tgb+Irfpt4lJ7X5vVLxQNqrw1YlvkkbaJs29UwyzpedSMFBHntOQOzUqHYydkalnsQVUutQBvEikpwfiSanx2BFHSIBnCvtfdy1FYQyehXt96a/zlny1n97v5RxxXvBptewAObz3Yv4QDI8CDLt5s6yuk3YU045sUWz62z6cxWmSNgUA6rATC2rZaIP3roEvEDMYrhKBSki5KqbSqR6gMGip/US0jj0nUrh3CBASLJSHLYVO+F+7lHjhxeToxdRBHrd/rRH9YKAN2HG8fPB07bbR0SgQNTloHSsZFPdvx0ZNWzg3sZk7dTbbF+gp0SxaW/AJd0D0ALSPlExJTSUX7zb48c/qgcoTZcdo++hGKO1UzadU/zRDj+MnzL5OjDCw38WzyM3WdzHeztVyPEEn+OaS6rnga4YYhlCqt4im4DU7ZZ0srw7aXerR7edRTu98chPYOxBGeGqaUC6ip5l4GDtEseDJgaoG9H9nH2Jz1H/SDoBbqPKEvWzzUnCGJZc/CEy5sYPOg9fcLeLr2HT1QmKQ+fc4Qdw0vp4eZ8fHP2A6/0tW/4j8hracDsLRh864wP+s9iHpbQoYQhAgRoDGuTz+U4Qpps/fGWaRx9Hp7R38vMHVurXXLZSUQPvpKFLYHFZuICXehRnoPHeRXE2ftuC+q5nx37jV4fO1Bz6F2vfHc+uYPevFGIuhyx/Wr4efMUL/NJoJH88nlWuOYgPBOFgVlXhoed+oYWExMCqQmMTqAboKOsPIYys7KXcbbnRXEA0i/VRDO+D8ljl9cDJubSQiqS5LX/nOkvQ3TpYoeG6wc6jVn6fNDYBJRG42Qf7CWJp5vpRNp9/A1HlBQ8tGpq44BF1hC3pvWpSv1KlCU8oIbwmrgAvYqvjRnd9W7VLPBqWxvMLNgQgzcGzAieWa7LoEYoTmXowmKwi1yIiHQBaI5lAIrAP1tSsT/VzAmmb1DQcb7ounyPSJKHMMv+ljfY/6uP2dqdHwutfkf5XJMDfqOtmqZpUy8ry+jqAZdDqKemG4fCIltrRllnCv7URs+z0rnTAlNEjsGqfoxA7r90FXyaOmtdZQX9coRiuVpXDeqzYnveQQaY2yJgWaBoxi7LQJBXl1ADT48hu/UGdMLRd/rQ0OAtLVBBW3I3bQp03JDIPZhGUV/gW8k4WV6wSFy/zVJPMlsXeN7B+NRz35WxvIbiVRHPvFdXfRRqHKkMdfR5hpgUOWBBVRcNBKcp2rfZ+0UM/bXo21ScjU0Qog1MMtyRBHsS9StWUp3HIzg24PyKWM6PLicJ061a4MKrc3BjOp8T7FDoAvg4wIwI3Ja48OxDpxRBt+p6AhiKvxJmwtTvHU8DmPQDvBUOe2TRICty3O3V5WDfN8YNtwiT54OaG3iP/vFoMxFrGqYRKb0k8t2nBKjsQBakJasRi0oUXzKy2jFclbR0PlGG0u7bfYt4U8+eq4TWqe9Y5MImKpjuBs8de2ABEqiAmRUGQSCgCFMfO8bnaVqOYlO8EAA3K+UEqcUPygS7Dg8LHBFJ+D7ZUFKtfPbNParXW5ZaD3MKO9lAdbOPScad3JuFbBej1W0niaWRkHezbcB5gSubTFP4Y59joHkLkAClfYGWdDvxExTg/X/YpmhUR5B+XxqN8IrmzP776BSgJ2RnTqhQc69N7PGDOxloQsBWAVfDKskf9gQc6wK4NQVPfI6CVmAKXI7blqumxPA8NjaGj9WiRzM62o7zRuxbGAXUTML/OOe6JgrsKQjfsRE4qTPUusogWXSUs7/UQ2GWgIi7vhVrOykOd1eAU2z4V5HdZZT4WAGvtaaR9XlTWoDqcNappM9smOSXsU6xyG4gJgdrGk/f8I18R3pQny4t7q6ZXPSAcL6ZIefWmMCR6C71qAfB6mHh0HVKNDfNe5QmqAkOETu5VKfWFOuOEbynvuCt0Q3IanBAAkFAhSANhZhPjTCUhvtFJ1lSC6Gox2cV7Oods7y5DkWbiB9aK8ZyjM36AvjcM5QeeutDGYc9QVQfaAKe+Z1nWZR2zv7Z2/0GNlP/g1tJLHrS9/+DGLvXkBFWQP0wA2/iAN+kHUIvsttn0TCuIZBbgF6uqD74YnHJ5QfiS28lZ6PnE6MrwDxobPQQGjO12xJTzLBZAAAFEUuexD3URlnIugu38yylBDG/5uRLmMezssvCmIFnbOXkfT6svac+/dYjq4YDEJPneCSY4C3iitrkh8/KsmkkwqSTI0/Fqs0BW8iLPCg5Sj3tTuYAjFsFUetL9jOx2xXZF24CQ5YZVxih6vmm9n/0NSid/JCMfFo6Q3k2n+bg2CjH9rvdGmak/cpr7sVrZCOnUUb0mnCWw50FJT4VAstPUljPRnKAxawQAj/gptS75/c/TqhJftuSRU8V6vVQY/Lg2n+oBAhBjYVPinQuqbZOStGf0zOmCMlQrVHG7ZhKF+gmQhm00moicRZpMJmrTD1GijKKnjIwEEv5JPUkUKfdcl2mH6kujJ+HD3n6nbr6U1IrhXQN0LzChQK3CQeRkMKWrka/ePTQxYYJ48epVNPgrU7JVqIeQ+/uC0qJJQJMVnSD8FOPG0ezSbriejBzHJBDonkOGTkbfV5jelES0E3Db6WMxeoD8w/CQWdZsM8pi9Lgl9jnrXDqn8eFHO5CIC7je5xOqj4ITK+b9ErBupDvF2wVIYEQ+iziYAy6HilH5k8dVnif3JnvFAaBvgwpzD8UPwmzBHnSw10jIBKzrjaAJtUXvo71T4ZKoHsbw14vYRf3TJZYz8k3LUM9/9LMJ2bCgg+OCLV/o7VvfKekjAF+sA7nVWE2Ze4g2bBxDO6JMLGneouLeXmFaZRdTOAuvtYwGG2xhN8JPvG0Gn889DFPsI0rBilDpiBv8V0mD1/CbmkynBmdj+M3PO8xnWYoQ0+kb+uqIt5yWZyRd8+6fjduFB2nM9ZiOgTUlkgbyV1ooRqhaxooSDXTs263bPo+2QQeAejTnYlWuJ2cU0jG6eP1IAhEYUGZI5dp1HQpdStw+OPJ8p4WaOO5oO6RWwn3JDOpux3gmEGfFo9YScwS3N3ns/tup47kislK8LLVdGSt7loQSuXyouDkATasvbAsGkt+R+kK5GU0/JCgkaiRCPUKWNP+s3OPCxcSMs3zlaIZDy5hGdNteuddxpCvi/84Vu+oArkx67VIa1MUu7EpGcOCrtlKMxZSv4vdPeTm0IVQjx8HS/+GH18VCqJI4MBQm85F7h6Z7tTHg3bL3lt9bxj2Fo2L2X+THocCyIOhIw2RrgvA245qzvTl6icK+L2WI4nnIVKhnBoQZyfe+uxV9bLL2RXR+OG7iQkLmEO4OUFB1fBo+kvDEtib3EE9DwJevJ73xa06E6I7ORr6maNYXXPQuPwYkRDf2RKNUilidQstoPP6buc4xNBeXMcMsTe2Xa1t/piPSRSQcxqJUJ5x29WVNWfzpZiqD5s56aubTtXps+Ahj6KuVnqOAAJNN0gLdsidmX4VGnTOdxL50wSGyfEa8shOFiyIvhScaXmEGmZqxGpmbfgfsFF0XPoUpfwA8MI2YUfwq9l0PvumcYoV39qjgyyIxvoOjQapei3KSaJFBXclJk8yDnNpUAYbQVwn4u0Gwi8pl0NZNLArPUi7WcpFsKbj84BPIZ4TRoqOROOYIWpuiswN3NoxJ9NPn1E7AAAxEaWCMeL1OZ6YOznPzjs0qWJqv8ipJwdt+YN5xF50aGfcW1zGlULESH5yEVTfAdshOb1x2Xwz3C+Ky62fvG/w7dHmGoGAzBCZTKXFwiZxHJ9ZE/Z3s30tW5emz9yTdB/h2WJI22ynUdtXhysjTGkqwkcQaebRnjKJ/9aF4ncFjpLTAPrGQCwuk4bHcRBSGK3quddE34DtFbYUvIZHQ7lPs5S9olMmJWXCMphtxWAxCEC9qAG2waJj9AQZHnZPwm87twufnZ8j+mpITSBU8p8FXbslRCGvAdfatmw9kDn4ewETC9ygTHj1F7x7lN6Ke3RtyYmmx5q1N/kvzntcQUxExxOQ2wsF4DXSp/2kHk1FYAr/9VeHvKnOZx5/zR4CxQasv0tJuWQjkGUJN1FQ4K8JEgEa1SnRd70cnzCugt7mMdTsTSSH5hXmMCKqySr8pVv5/InUByDwVMWCmcuEx5gvPCxL3KJ+mUX8jvil7ULW+a+2qFHgQ38iD4S+Lz3IBVih7tGEebPexA8ch96f4GS/RpKuwOxsSNKilZLulxJ8Yls0WUbesWZOiARFu84hY6tttGoFkOiPFsYQSW3zVA9k89XHPja1Mxav8VpXsub1nSSEjsFdLVLnAhiP+zQCwu1vodKkpdORi7wnv/pmoCAdcXKj5hH9eZsraI95RjCoNOVUrEKH/VZEf4u36tnNt2tWq6fOFr0M8dk6ycjCwH76osQC0B83W0L13JsBqyprjAqqlrAkTIV2xbjRBp0if+QYgY8cf/pjj2aj1Lr7ZCb+u9Os6cFUfT/bBT284qIIUSAbSLtTsp5aeMEG5nfnDS1LRZO2D2Rg6agKSoz8QoWAmdgcn+4frESHlMkGz5MwST7uRKG5+jt3Dbub59xXU3VcC46onA8pZSLe9t0bSPUECAtrYEsis4VKY1/W+ObNdAOWDjr35hB71scEkfAADPa0b1FLpUDNzty4nNk9TOGBVuz5PqIcFbd7m5RJ09jXcPtSL6JLuxvIVWBuzsP0ONhHR2ICg9Vmx+qR6Mhmm4EdlU6NXPWJFeBla2nQduHDIuoBYTq9qw41sZwuNwzw5JlfumL6p9/mplDKOWdkzUTavSMOuaSRzfPeB4X3fYGaYps6xm8RnWNDK3D/B5rTFEg6Oe9gSJSzJ53hoSVPFy/EPrsIianbqWpHs9AZH9hkOn5WhqdsJ93FJkgvN89lNhrzXOmijJKBDMqwp7w+smvpb0rUx3RxT8fgT9y/Ix6ENJgjzCw8eZcFvBuNFdP+NtPARkjqGacGnsrCzddpUu8wtR2XuCwzwnPC3+1tmTE97ad6J/wt1L2kyv/CIlu3RBiMkMNCAupVwvXMDFVzUsruMLpwD3Y+RmUADwLTvZK/jG344uJsdSw/5JuoDeOqg4glfAKyZDKW2EBFlGTb2o6Ms/UIJ9De8HYxuTDoI6+r1BsjJEqSV/KkF9pvoO2i3CBTWxW8iRkv/syw36AezGBLWSHCO6pWOZWUAXixFFIPRQ+qzlmOZ0V/D6yKPi4Fzw/fvy4ssLwYUsAyxn0zhI65//mxhCIA5EYBywhFhr78ffebLDSm7X4+pn+q08hLvhD28pVfVKStpth1QZaIV4P1dI8fKWYX9SQyGj7oaRZ+HjbaeMCX/X3LW7RFlCCkPWzsOo/ZVMAC5QF/bT77kGByZou7L/E1oaTODEoNfR/BfqzIQ8GdBIWuwE3zb9SmKYkIJkMPNbAON/jJt53MnvcSbOFyk2AJFyA7Ynh39G/qzphs9NKl3Xz8NHFWhEpM6FjJ5Kh71mM7F8lFgdDdSUajteCJU1WAwJaLlf4fTJfbg+2k+/pYirbqeGBN57HeeXZcZ3S9aF2eY1eNJot51vzcRfshh5wJZNpvxGDMvnO1hdd9L+Nr6Wsn66QAGNDwECune7WbszxIMRFfQECb4eyDPvoeHaWsQIEoFL3StOtV5mdjtDxhDGmPhrYcG0RyZxSTKKvbyEyoil18EhXthU2yHBRLzPLRbwx0SN56q+0KVIxuvheAL9gecwhbvHqEI7/mKdundF+SopLEMIfpMvhkESC714oCmI5Q/xAzPeT8TsOTynU8g8Uv2P17zBOXGSjsU1ZiSI9mCSp2LvXEn3rr7KJ30wotaj14pgJJQlfSULyWn+QVp9f7Y0Hh63cEaMjOFVGPAooEKtdeTsC5AP7JPdHVggSLS5V+T0p8MwYXN/bG/xQKOIn1QTz/DgZFVn5lAJZNeP1IUmRNjeiqi9UlsLiN9VhXsBA8cGuvbE98hMnfxUVBaywQHisjNlmEne5J4loMFq1S+lu4YRI8ZC5j5qftrl1YUontb3Dz9BasU4LVs//L2mwZpg0D7xY7NGDNhJTaO1nX/h4p2dyOvuNRMuOR/rDnWtNshxsTTBZH4JPMZFkqhHZG36+hTWOIi/5NJbCpsrZ2mga2QpFbE/iXb46W96uwnaeFDDi/34XabyaTL0Gtt2HRlQvW3XWtPKtvv2p8au7UuTFByYAjHyxX9L3Qis72sBb7SA/KgnSAkxZEsG9gScBfi6jzf7eAa2YifmMBh0noCvoJbalu7r6u4De2Dr/F9XBIJBN+pp/BWWYTN0IGGWbZwhATlcliQaxRhq4FWHpV2rQzZJKvx6TDAuKxK4sb/fgLfUbf11p2J8r1+MwJDCHGcaYK4U+x3ph4Tp61CA3PysQPaSylMFf/ZdgVv2M+Qdbf7rTgbkWBj8xqVn38Stqa3jBrj9zdrkKkMJ+NQuZm9gwe+GK9d0fR2HhjA6tP4ca9NWPzVXLFmM6+zMCjygCph52oQHX/UOttK0FAGsd6vw1m0TP3TN/yfqnHc0vppTvXkHq+lsLzgES3NmTr7AWTZqyyzuoFStGHQw7ITBbmebcfDhOQFSXRNVAb2/gK9b0eVuVJguGXRayxjlHn4fiFS4x9jiTirX5G3Co/qbZ0B9XEvzgICqGrlY4t3foXO6yGwgIBZ0xDd2O1PPYlxHHaNhABscz/W5nw+az0rdLkkU6t0+Hhb792RgPNAvnYp4xnkOptIOQFjn6v5XfHimN4TVx/AZguzvS1N+989ZbC2U4MjGTehCaD1uD2yjAxdN4hItkDvvMcHQRpeDQt93SAI8l0USIM82My36FZK+y8Iv6WmAkV/19y2iibyNe9IDu0aMrmh0ZKOJlDToifAM1xaU3yXDkBY1LlZWHVHdF5FASIuTcrkkn4Tsyt+eGvFtkVO/YgibZBQua947PBXPwiM4g2BpAkeINnxnUlLXTpqw+mZUHm1EatoHN93z6tiFG+2bskLWxGCa6Qw+MgDurMUoQSnLVw4i8J7rLKRNewcnz78iJ8hxDVHZPnUUZtkZ36MUdTgKKyBBUuQpHIzhwD/flXUkxGKYBlO+/WnaIwDFTBFwjR2S4Tz5DEHC84mA2nsu2VK8nPQs8HzMjE3DzKnTYRQa+fvrrfntYuxVia3GwoETDxRFzN+kxJrv6WUCpCrmRfKvBIc0DKExWBLdYLhrKPIx0RjS8a21c2OWVfnJ9cGFLe3EvZzDabAWuLCEIUUU2XHLigYDA6+PI2kisxpssRphlllZW1mjsQxfR1LXqraXVkKnpjD7gA2jjsbh0QEeTEEV0jEt3p7w8oCpjtxDZpyIAz8mM8thUCCjT7/plmvft7tm1PjyHRIZCHuXKyoiWpNT8YElDjAXTjE7WryFGRvgbpyD4Wj3raVIe/Sj0YMJrjNukfFM2BIzrX0iUJniswGmqnOGd75RHvxwhbfiTSwfwcoYYOHZ5HbJQRLCxhJ/vYpOSjlHzZLSWSpDUJ5nRuFHLy1tw8MEHTIycK266pMWVotkqLM7YCpuVy5MJAoChKQFJC5s3FXHBtk/ZbCkaojmK0X3WIx/Bf/SNh69mxqxaA6Kf0X/6INU22DkWzDiuSf7uEgZqt5E/LnQJNEBt+RXkM6ZLIu3EP58JMYCa1ElHR8IHtfTXwT5bcHwhmORft65n+LnppQuvmVjXFDc6MDzanwZa6fyRHdTFCR3Gja+3eFf50nYzX9tVrQf4Z3l6Fb+h8WoMXdqps9zbetbEDsU0HNc3d8dvaxbk2D5SdqmMxZiQepBwP3fP/LmOHUahyDtTU5LZ602341D3xp301NtIBeH11ujrkE1qsY48eRzZjM2A8p9LimdCT80HW3aWX5HM1DJYMpwTtkB2s0oeElp14eR+PqskIsqOj/OnY6oOMd0BGHrG9AYqYs8BrQeGqF3tr3A4PmiLtDlsnrq4PpWn9ei9HChnGZkdrykAdVekc+hOq6uKCaKi3fSuwtSrK61QHbyE70nJdsKvbD1U/ppacUxlacOBDsUyyPQLImVQVdGyWn+V7J7XHfJGq4qyqKPTl8+fopGrcJtNXWAUtPnSXFg/abN4IvsPmP2sh+USH3lyTkWrAZ7yg+VewgfrqOWk4PvBCXTsxiRLs1vPEPVuq60nUzgIrRahXbHAFU3XuFHKrkFaCWsYepZXt2Igc2IyJZL7XcjyNcgF6OEQRThKDteLWvgm4aWXEVIadAOBVKSIhMzufzMnGAvYJ/UycDCio8JLemCNsIZEZ8jiM68G19M6iIaTuhJC1yb79gJg/JPCm8VQ14mwjV3ns+A08ljUy7d7F1qsPtXtcO3zUhxdngob2dlamBkRhQcYZgTcb1mUMdG2dyHWnD+VI/HWPQW+jd4d2J7uuQUJPd+fhE4oO/j4JaeEowpwP08LRZFpdbEYjjlyKigjS4vuzJGbp+AYRuAOY5ad20WrpSbmpIIKn3aJ5z7tUKfRQNDzVLFTsJhu/S7aRLjJBlVStumaQNTt5LCSbv7bW9WHPxcpR56gBNKb8dGDpxZmjxIBwZDFbucnZWWF20s7fMyRN7QkwC1E6UH8u4GN5YhbFsO05lKTHbVx6cQ6zinviM5DA5pWVHMfteNfbEt1KtIkxy9OGW9GvCEwla6AX0ukDUQm1mnKRzQgi1XAXYGUdN2ukoDgsCBG2mR8CSYuECxsP0ZSSPWdyL0JVCgwwAI99F96USCO0UqeTtaCazMi8ctRKKeaPFnyWYpupAhMUY+PH4MzMXVbIaxkuQQ0mRaAQ7uCHGFfe06CXrpO5Y088bc2Xm8saOFnyJeyz+EU8Px2CqZ+MYY5lEL8iru63ZG4mTITz8NJMBrPxza6LhpYfOdFNL0pfoUvHffKnFaGKnz1uP2lrlGwYNodUSJZNVsI/kZq1kOxJWl1N9gTzR2Ovn3GsvUq8DvUBP9zoGHYiYlmZ7Aok0JrBCMaT359JIMQcRysBbtViMa34zVaK7RPq7ULZ4SSGsfgAQ9f+i2G1PNT/DDSZLNFEkEoBMrz+4gB2b4LcQTMpsypFCLgIflZHWcNGGfD1qWuoM+ldwesPWYC44cvxBUz9KATmlCT8CsdSVRZ0HncY4M92SHtd/0fhaShDGIKwx/Pt06k/2u+6Q6pSqqCi0Io44giZdvAWLnsycJdmj2O11a761UF6dGsLe9uTlJcaUpARearzH3fyQUq//fEicHUApPRQR1M6w0MNATwR6Nhqb0K+GMAeCSWsFObv71OtRWBnkwI5QyNCc6rvcsUemIEL7pUQJyneACztiQDVt9Kx5f21bMIYl67S5q4Ie+Yx/gMOkmyq7uyxNzdbP+TR9yXw5AivKB1CJ/yjKPqhtEqkxBCfEYA1Hj4pRIBzrT/jPhmCuOPJu3ftEBKRsJTXjtnYay65L5/REZRvmZH6D6hUWL4c1NX/x0WQEAzjXgJT+FAjlCYMX22KYuzPGqWtOIL0crrEX3P/PSFYml5ok3Oht3HRzpEnJ7jD/33CqF3lx/Vh/4rsjzjq/Z0Sbdy1y7iaCf0Fl/W2XOSTbWcLifqqNMH1E/1SUKYljNvbtVLZzH8T5xdFNkkGDfNkSSFbh31mJPdsjEyaEHfxf0dN8+km3l8XJAUIR4yE8tkKHVZXAyoZb4BA3N7Bu9C9NsLKWsacAf14yPjt3O80Yx2mhz8lvsg9QmVD/PNRKiuoJSddTLUmXBhNsRC7WA1sVEnZ4i0pd53u18e92OTSfKXP1+XwDSUgLDbhQe8kgYggLicYBZFc2H1sxhk4IIsR1fkkk5ep1uiiQLDJRJRk1wY4E2tcx3DiSqCxiwVrrkq0fGZxOJizervPO5Hipqn9vHW3ii1PAAnAdWR3tZX+P2vQDG4RxvsO1KWRDCnYgx3iXaIdLottI4kr2yvfa/K4g57HxjZkryydHZcM0w+25eT/pA9apNJE/s/FKsTYGniYOeiIxRu8hpq5N9tqVW4T4VmXAfXDy5AoKZzfVR+XLyjMl4Xsg+PPghRdAK6xTopQuE8bUuHxxPYtkPbn0MmOTYjqme11UAwqhW+2G/OXWoR9jsh2dQGoqShRJb6sNNc8ak6lD58CkgAS8S1Y+tN5aBgB7P+MWHyFvpWo9oiVVtCsp9rQAlc8rJz+/265BVV07jbx7PeTRCWQ8QbYTUfaiG9Xf1ANZgWq0g9/EBG8GL+A1KQlSXEQ5iHw6CrzXuWrpZTN+2Oqdw3HdzzTWcy35bs/SoKSTa9oUHU4qi+Dk5F5q8sZeracDYsTCTl5/5XFiU/IO2+qTfhpRdoeLjoFS3LG8jbq4FDciuad9b09aT3cKoYVniXMrTUs72fo4er+RMcSASwErgASOH0B7cusgjxef8CeQN92FdnE9qmuyOsyxzVntxeRX7M5fDZeYwV73m9k2wSRJ6uByhTrq2B5LPzTki7TrdXvnN9QM2TwKAV+xWoOkTIuak3hit+N2enmnBT6uK+12uadxJ0+XzbFBOnYgidrNSLZmZPJy4E7lNcMRVKmTGJMSPknTNAS7308Ew6Il5DEiKONk2NB90Njo3QeaE3rfkMPWkQppKHntnJmLGffHO/X/wUXmP/JS/UEPENkhsBrQyiD8H8+Tqo8GtWiXnln2Xb+eXRkEl7uBo8M6qhR27uWDoa27Utm/ZKi+9b3c7HObyMjXMhZBcsSdykyfC9nnPfpbsCLTF/tKhT4DAZrCaMsQetCeBA0SJ9Nm1545IaBAJ9jUlBgs/XOoWeMleFG5rAqbPHUBgKVNAOHVw7UzIII44p7O9BifGHkFk/v+4r6cpLXD9oqmFSMyzYcEP8zsJdghT3VFz9lGMrsmWgTn2OFAJ1TXS9okNvQJ0AF7xluIv8arJ2WYt/7YX3SsNTJEGbtmb2G4kV9LvcAjlpSdNguH+ywB7sy/Gx7k3UMKDruuxfS7scmK21vYqeGqmJV0lIfzQjzY0nYyLqftcPsIOhaaC0HVKJ0fSQuBNcjnT9qheBBQzt+UZufFQWusWh4YTMkWm4BVXq4yGjNL1FrLWC7A9SysHa0zx4xst8WanbDvsyC/lwkMvtV4dSXVwYjq/YRQ8T1pKXYZZQZgp5rMbwGjZ7/lYlMlnqx9gL3Lsp0NMly2ls2gl+UqP6MUzgeU+uzlOT6zdgzT3nOQqhBrEKrMDDIQAGZiGWkFESUOiqZ7w7JXRBz9g88ikgySugE3g6Omo+xDeIkQz2ShhmAEVr6/5UPnGW2ZfPP9f8Aq3kzLEL7NjIcqfdET5lD8S+NvXs0bPoy0BwGTrBRAFb2uAePiOE3sjyekbLFWkTzLooWf0r0zvFUdDHbDi3QHhIVyoEASXL7NBz7ertUwUAnXqm4bjZbhd3S+iZTCAEWxejS8uWP9saFGJ7jpyj1MtysuPrPd4QlA+6kypTWhvMzcQI1WafcEMC/c4B/ruvVkZLCSBxEneofjFDTVDhnHcnWYyB6/dGgUPH1vg3IQ34iXcmeWKlBHmXQ7EvVPB1Q7LDD2c6IU0fjWEFyfD0vXmei5KhhvDIx5UIOGMa84KMb3b17Qecr4krrV9YgAVhfxhGD2iOPwdK6PFN81taEHYJB3mH5JW+V3fmde2BOU0D51Jl1UbbU1Eyr2CPnOIpq2G468JtaiMfus8s3HzeyrPyCrTnishrmChXH+lWZJJp/H0ie3VGVZv9o1Bpr3FaL6a7M7cD8H0lTxHNCWQmJAbUC5worg8k3xribjnpOwv8QPjzY8NAzoz657cTFNTKc6AfbbQoMXsquuc+cU2D5yW5tnNYjnd76QjrIfhKCq37OsfnrBiuZY3oRS6t3oKJ9q0Z77IQN0ESpNsURSIyj098n5xtoMn5dwCoOc6QIC6DwtRQSUhDgp+yuezNg/suCOgbzQn9E7TXuDO1YyznfWSbgOO9nP6VWEtTlLTeVuG288tHynL3jHgwJn/JZzyqAAKaFa73RAR4/CQ23YEhPO30d7Q/T/8Bhilzak0hQEEytdK2kB+hcOCoK2F55tU24b0x1JRRqWb8ajubRbMBYhPJdRzWaZ1R+JUCYA0ZiYr1VrcqGyJUvkJOnotjvuD4jEEXcGq9euc0vQ5RWkNcRZRycqwF5+fEj0n1Y+5qo5uQOAgP4/ch0TgYVEeBqcHnysLRYk4MPA6fyCJqM6NEicTHT4JYzXmGbxpMQoPeKfecMjy6JR4VrOznfn2f8PfftBr4M/5gmLFLZWjwp+PYqhoEUpaws4pnnMB1uqCazybvDxMvcVKC0nJnjCy6kKN4w2umCwAlBcMwQyAA33MPkfBJZOZ8gCrJtP2G0laitZyQHlBy3mmr0s9XEqvnNja4drsdqY2jwdngsA62i60/RxTFBQv0crpJHgmbCH6mnT+iv+6C0SO3IsTqP3Jwtx2FTouPYKS2TdE2QS2KzZDDt/Zw6gFXKrFOoIUZit13khjh1vsSZxYVbrL3HhY2mE7xxItE2dU3O6oSCf4cuFWBMYO9VlwPzMOtySw5Vr3s/ATLQFNBYlKoNXxEFYfY4lOoGvPHAwEC3iuheA6/MsVMs4ium23u84DqbLaMZGQTVsiCTF6MC+yyNhJ0p4eAv0UYuYJABwZRdQTlsnu3ybcu2qBKAun02gdjNZDl2wpo0B47DR7A/QjyOHxkP2+ATE6NBZPLbNtMDpjIKm3PQeR4FKjb4oQKzVv3eV5S7Xsp7JeoZvc9Q8n+th/E8xI/EEyQgpPmJC5dH5lSVPTqpM7dA/gvNUUTXAlBaQM27IUwoauOArh3qdruwwnDMWO7Z8m1FO7QajsLLmS5DOm5Kqtif/TMD7QtUqgYbgiiqlqRjjpXf3YBSDHIAYqaBe4i1dp/ORhtkV9e/kdOYlG2H3ntuTfcqpY/a36cpLi/gGCNGOqbZIcXfQi+rwu9UB4u0CBYtAXNo9ufVdKYpH6BGvK5Po6AldTj3AiCN6iuO/a/VxIGAJKFjy693WdjNrqQ/ZfPP/CsNE8CDQk6jo1U5kPsGxFyhTDqijtbCK9snTAJX2mXQPCeled1EIFHOxRkxaIq2ypu1SRZiw54a0p4291u+Zd2s9k7IECFEaXdk4rGaCSl0BdObIR+k9BzrADKF6MeaI28ndFNoOji08li04489rj1R7LtbCz7CNO4ZMeTSTqux1IEoI6RP7khiNutEzEVkD3xIMFwvy5u5J2C1Lx+GMj1v1cg5DvrHOPIqDR9SKrCz1X8IyU/Xzj5JrKY4CExuDTRFM7J0m6rNh2DBq+bletdhbXojPtT1sRSLCpQdwGYvnTsM0LpXSakupT3XfzWHl7VHKNZAoFtZvVtpRqETWBqwiOpYxgqo82zyZNhvlLrxxNwNEjRHAIHTpBZ7OacbANV+S2fLRPfls9tjob1rc4YNvm5A0+DoLXBhTXo6WqvO9WuZwM5gaCJ7nMSpRLxAbUwfaH72WskoPjPLw/CP8JaRqmFqzD+lTe8v20q+vH1rYG/BJ3sALk04NIvh1OeV5JjX5OrLPpNvWzJZXh4+H36ZVq7Xqy09gJT9WwQMzEYdZgcL6hB/+6GufmEgCOPhvpEdGiKx6vDUAbsjhBGI0k1qDaKiRlY5HoHFLRusXO6vxFdg0nQgQ1piHC+ltHY5XAegKLhx1xnG2Y2Z94DgY3hp9/RNbagUyUIFxIIMPJjK+NUPe4c4wYsSauar6PSnOU2jYsFODtdHF/Qjru60o6oA1KArXeb/lS76GSI4sW2igkF/KUPc4xHNYB1puQheROyDeB5VbuyfIAsG1SGV0oswc5MaaA/9txZlr6P3cOLP45WVOQH2WT6ziJpWmRlRSFseE+I1qSu0rw8WchYK7qbEFLlQ2CuCzSSXpBG3f3Ve3VdwjLEwutazP3kKuKf2nT6tTXbUUc+sBaKW+WtV0XKSx39nXFvJp/WdxJuLym7A95bSiyYxsWc8XoXrDq6zwQCgJsEQQ21DMsu0Qg8k2u/hOKLS9SSGMTBY9SHNpRIMLiPoXZOe2zPk7tz99/b0yzR0h4WrB8zhl6tx9tDGu8rV1dwNrUh/Vegjjf8O4JkjqNgS2a6Z744+cUcL+e1Rllb1dwlmPlItiNkVI1iat0Semq84q6RI8pkDmpLf9gVyKtuZOHNC15M7bT4AB5va3ULq45tT6RtLfzfFh2O/TgbexXVnoY9hWq0XNPq7AOrxHSpggqh3jPEKEbb3JmvGn7Gsrr66qKBBZ7He6FNI2z5jkOgraaSQOdoEzAM9x9lgM6xE4GVb73LPsxBljLDERDZSJp1eAkWYYuZKLRWnqPVyV6bIMnbzuJnB3dKmJlFTf19NXUzObFU7GfVs0xJLs26BOLno92PIZx5333XP8PGiqPgvkQIrqS6vWxQoN/P0wWQ9lU0zO4g585Y0Vct1WrpFgPd9LTK6NV4jDeop13AJYm7RsOnvBTI3wtViJTDfiDNd2zS3vSTr8SDP/xoRC0COySkpTY7Skq2Bhdkx4aHZSvLSOdnOCL3cLE7pFUk1E9kYALH7mlwaroEqibFhu4oEEJnyiAlfVK6uxznKjDA9YvynR0c+cnbcVXiO3b2w1sdZNUJukzumbaaAd84HlMuEieoLl+PbxDfe8UHMpiUzwyLcEiiHlAUTRsCa93vI3X4VwDNKOQAuDXodDgBVQjkY3X033q4Tz6Xb2Ye1ToPhmQYX3GD+i2IkKeB4FL+tnVKitbgXlch7bwUolujfeIwycCDk/AJREJYBRtVds+aL96oTOBHPhjmR3CplMDXJpzhuVs1w97QgplR5BHqCN4a61cX/2JRjK3uiM4Blzg96jm1hylqBLrpALvRuuqUF6eItVBBz2MFJVGbtZSJsM6/O/q0as/2lTJ9FIePQv3xLmK7oAUG/KCNDJlLNfiwg56fozRx89ZKafUZiYQ/zdRWcT1NTuNRcyrdCWsxQv+J4Ui8+idht4d23k5DExrZXXnPR5aN+MgT5UejWAUtBNuTu3pKpYiKTsOEeAglmtLbAbl9CwFHcygZUlE0ebZuaHsjG/1kF0OQHawS9PSniNFdW/mn522HYzdwS7s2pi3beWEXOLpmLTIIvG0Hc4RXkRSYGCV89FOMmyisyca5nt7iUfaFT3JvzOZZ3yKhMSSNTLA9RJPJ1xOTZUedrdnXN9UpvkCGt71rnnqxV+jwhENAQ8AEt+BbjL212KrZ0LKQmsRbfy3IFTrFuNM/Es5veHl9D9curdIuP85wlf0z5dVpZEVVpBk30dP1Brkhd8stuPAWI7Uda9yT9UAvQ+eSPnNqGRaLVhj48/1AsJ7jhbu1rPUW0RTVYn3m7qUON1Mees0jKcZBc6NywKqHl1M35qGG3C/xeh/PbuuDqpQlFGu9DjV0z3J/ybIwcPjHX1qkYV1Dgs0fkOTdIcpFX9+jdX2/KzQQPe9fFZdZMEHiHvlanhIl7DEGRUV5u0+9N9utScXk3SP7WHUxHtLiT4tqn87dtQKMCiGZwjNRAO3ggW4OCiSbt56yVJAlGsQvRcSKfkqm/6P6tTD4rfSIuMJQkQ8xQ9XtFI0IgbfcLBLsUjdbbGX+7gd1KXUxIY0wxYQJFPTEyHXVOgbv2izw74a3G77ejlksvPcHPHSFwmiwqgMlCHY0HHrBPdJUFrCd7oCBSk+V64uLnSZ5FhWXFWH7Qtwae3+qzULUACDGSSPCZSAKbzsKCTh6Zq3GCijtYb6g8n45OK+BvRERrqla3VWmS2xDavCqvSBlxVVSVjomgJFVz92e3ShYFBPTunIxxOeWoRpwBNuDSfKYprlhChCtn0AOOetU7U6L2f9IW1FmA1Da0wz9eO0NNv8oWq2yZeWjgaNNa+Y7Z7+BeAkpzUvIo9W4pdnqPJBD6s16c3hsr2Qj2CCUtWw6VyTlRt4dikv9K43upY+PeynbaptxN57loc/GHtlHFpvk4KQHylVuRvp14QVvinvhQX9yFVoZ18P4uZrsaGVJ7UmKjalnrwERI4pWulV3YSfSggbCc9IsULMORdF64wVVVONayhsQSiiGyzONK3f3tTPIKRY9noM1TiwXJ1miT6GemOQrc41EiymGRCK1Q0V7b+FDCwsxCi4S/XV6fE26EuCPEs61P4LGRZhZ6TkkXfcVrbXIRzDIPLk8kq1+9GVKR/M7WWtBJbMa08nhtr902nDGhrbO2hsRFDvkJCPbCoCh6Ljbl3blbxtov0GqMGxiiaUnatJ34xuc8ooQDSWOuA0zTaWUphpNbo89rX+WWMy2Ux71L0ehueDAZZy0xErtgcj5Z9ewEKjMgeuq42iT4dYdos1Yv8nhJD9TI4vlRBXLOyx2v1ol4NSEdfzAM1FQxhKr9HHtV7gCp6bVQqEgC2UlSXhPwu2IwjTPBvQdc8FsZTWmct+USHJR+POiOKiqz7gqXXEAt7xdsG5B8n62QAA7Aw1GTw6pVDnlDECdgIFwkp1SmuldBXu6fKIHW7M9bZIknKt+I2zdmfCnRAkP7Iug0sZaRTK9vslT4GIMvTn6Z+XOSBue32mHz56eFVuz8jfpUals8Xz/0J5VYZHelQPYRc6AVHdcyvYbQdUpzi88W+aKAwIojsVm/YNT577yrvrmj3+hDgM/LiNzBdMhkNmawE5yk52+2NTD7UbtkCor9SIQoqutJjYnP8siEWRMcNW+ZO0In7zb6h1B4DljUXDfNjowf4RcqqxPLQsNeeeGeL9UZ5oy+v0jTBSuI5t3FR7osAvrjVy3Tnfvi1h7+1iUSN06pyhY/KByrx6XYF959KUNmgNhBV3cvg8CngZ+8F/lIztqhvSsIAFi9erFL5x6uhckU5e1yAySnIRSDPfKARUki/FmrHis7vaRss4Y0lTbvj9ixJzKQvFJHQvKr/efGe3M5pvU4lH0xRw4YlIQBs9SVS6Euh31YvmG4wP354ompFEo0tzisTD6wnClXgzIhmvrJ+VUPqpm4oGJfdneTEmOixBJYERWoDPM7wxB+gJvI0Iu6SDR88qc+OBNeujhjxhkOUZAVnI3Hu2o882xvCZbKzcKkJ5f5INj+5jqKV+GQU5jzcWCYIxp+ptnlGsEjdMeTjBNIuvgUmnCnuXbrVzoTTw04u8PyYWWQfEOr76B/xAFEHWdqR3U7hrT5QuzIGrpcVK9cBDpCkG1zdJmH0bAG2U7ul/gfHHKSQ0OqjoNE5+hW1fxl71pWld9lbfar8V5rWzakvh4bReQ/D9FQMGJt85JuTd7QLBm0O0O6qk/B+otpZTuF7B702anFhgT2D5tFrBimkUP70h2HHhSpE2BYYpFD8ocOPyf2U8yKGC49FSKM7i2r83nw/BYc5qH4G46gkViaEtxefIOl3xZODn7pJwmV84jMHJJ8RMU7x7FZHs02wTimirZ0AuMAxmACYPKy0bqxRAM1dx68uEM+jZoyDIizgbXNwCEU3cUnHNwfGBQmeYELYaKxbrZU9CztNvOyVh2LlWOQu98XU6MLJ0KYRh3TY0zdx6iFyagqga0pqIpvvGfkp+ezvU3zkJzNdWJ61r4y2YoK1jxRW8UPbUHy3xO2vfggvNjrwsRbCOqdhuRbyFllDpOLMTr4CykxQfBYP5kUzwYmk388twCS7h9ZtgVyAclp4Zmqs2a0D4Xal7kTZzSQrkb6PKVKUI3iEgczin2VWe5CBZoN+nsO9Gy/wC0nTXJn8rNU6SZTmqDzEzy9SuWL6MxKv8FjVKdiifY8K2LYPe/hzJ12ZYxW6gfuC6/RGF/rbx8wkzDigzVex+bUNcNDXYB5J7mcYAmOlGqHMERDp+yWMn4wwLIi/2pvC3GV8kPDLD7TQRIUeLo4K1fio3ijifFqSz9TcV2s2f7Eff/inF/cp4An/wEO7gNYFifQyURHBVl2rVFXLojPK/uxMrkRbcjyihC+QEkzvCts7QKtA8IH5ZDvZizfhXss4kKPqQ3X3pioHX3WHwkClO6BEiX5Ktu83oNlNeBxgPzYPplucAajn/OmmLcZzFtvB9tHEb3Ig6kXiRX8bGeKamYeHmbd4OudSboiStlwgF/+ydr6dT1otAh74CWNt/yVxvVZutDeSQuSyR++ccJ2emtZYkePZMtzgKDAwomh/3Ov70Vv2rEhiWTlu83nVxFa9ul6u3+QanbCEAhDoanvF32+g/ydO5AllaN8Gx63eWa/I3GtMBc4ArXMu+E0eMfhwpTERsjBQmC7Rh9h+Ci62h3uBIvVxAUqzLHzXIdx997iO2sJ+J2Fm1ZHaU4E4uK1rVPIviuVxyfabW2yeUAfra/G7d3XuqpNRLA27jTWQhU91XrqhujOAa1Q4Hxeo0i4wDvIEK+LIOWCj39QMe0Bpa1bKM9M3Hl39pyk7IekCV/Wt4VxuhWBu4I3CsSUxFHzr2VgcziA0BpwPfFiG+WafaIuI2fzy6v9Xd2573F0thDmOGvHSi54gNkKTVcLxgOeKG6ae8dRNJfvGZtc8/5qxbgkGwRqd31yLhU0jMye7fRKpBEfqogxgrGTq7a9ZUbhrwim9foIAwB0QkWwsKCXlRGGjlG0cRpn+MjiuGC+kUTQ6+xYfRtDC6qsKTu8AsjiRBtNC7W9BL6YWg6P9gU75cNm7xd6FquCVstUbXR7NTMfmBHK+Ks2e0ZI2JfzqlxnzykmhAiDn1sl7HU+ANLMarvo5JWedQMExWglyojkAHfbGVzDNKbV86pFBr5ZvFM2tbMLe9b+uvAYCAH8tjVxO5jdyyVSjtgTvVSFN3Lc1Zmc2H5XA/FjweDyaCsMUOSJmZrNdiSqnewPQnzFrKQkPpgKQwyvdX/XniulvwvYgib83W2jFNfLM4I+w80T66XA+sc7ejoL4yjGK66HdJGzE9Hi6M1SqJf1QuAzJY+qhHNoYDQcUXmxv7lUzJBaKYfwTISBIm/Al7XYBwBNcvlvLvJjQx5iPEdG+DPbUqCt4XIm9erJ94pIjhPZa9d7LF8xss+6PHuU3GmlvEJP+1FFm7e9Cul9J2G3obuur+P2locy+wQSuRuRKsJe/y03f6r/Wkz+ymklxw37CrUj/sTe+gTtOTlmeMTKNy/Zmnk1mytJemZi7+2diU831w40BpyY3AxTUqBprncwtQqq7PIvpUiDAKjd0qhG609u8Jaf9z4iEWTlYzHJmyK1qmKg4jEUbAgQ5UnG8uI5HMcl5KpTUFoZgxS7g26PaLreRnGy48mhUwjsVf3WLgr6pVgZML8RX9vcCp7/sQE4awX49M3fH8RLUT7BGGphO+oUm3dzC9zeOj8eHrDx6VBC+Jz2ry7glZkSeS3jkcdj3xLqU/9ntmUjT1UP6RBCPV/OyB/PzF/t4c5hgOlWiDEg7Fvtm3GdeymTgmOZ4riOc0KCLbImG6DI3/GrMgQlFdhnYr7DzYWUMDPVAV/yMQa8LwY8NFvWiptd71qnS9/bH+ayX/iyWcpCqpTjo5btR5G801WXNg0zZDegZikZKRACm7Kso8cmcNnz84Hol3wHs1xLrQZmmtG3sEgP/CCWwLaLMOO5kauAYNJM5TMgTtTAa0UNbBpHr49k63/ZAjtBe/2Qg9e1gruP0YrgWql3rYgsyzdGvxl4xnz3sw+WE1e2KydkyZZD331xUm9xwt0IagZQDn/a6OeaEo6E+wj5Bso3VWn8O3avAFA9cHVbmq9e6HwoURotIPAg/OtxuBq37FAiKOANbwRrIx2CRWslWos2CfVGRKqACuOtZTc5EMjz9Ai9wwypibi91sfnpbbNIk0eBVRdgfsKL2QDZgX8GNp7fc+3FJDtER/N3ERbzb4AU0NT9oqweHRP5iBALut5xG70Ep5jZjaFl5ZuIUdSsOOFZ0YIYeENpA9ydxgiVIjHe5HeLfoZBubKh7Czin48OsbMtdvGIvNPIiHxIC9ZkRk7Nyh+fubaTqdcO85CXcmeto+pr0BSG1zEzJaPlguG49167pE0fMlSHF9kYrn0I7l9Mfow28neycLGfRC87Iduu7v47FGjBHMZr/XUyDzVR3yhSmozX0xFbmPIXb886iHPaFyVyhi5blpwPvmiGsUT5C+HdFLDMMdV/3tncmkTC0c+K+H8bxzNyJJ4vIyH0D9SjX72raa9OFL/3h1xiRBZjScoyYDo+UO4C6fIYikR3vLWCehd5a9ILK1jKpYHaH4xaq/ebAJlQnj84ffuhUXdObyIhhcRzvzzh0Tcb/FyCzSZ2ZsSDsohMOK1nwlQf9xwULdzhMo5QAwN9FDKMGFOvtcZRZg1Au4v0vpENgX7zrix22wEnKKiEcLHx6QKWU1quBSxRaJaK8Zy2xAfZlzkThd2lPXVtmeNhwc4JkXTzJyPdt+1spBTUq/1+v9bEYrhiObCprSuCXKCUQfPDLS4SZYvD0xdi+EEtaYJ3ylo6oS4k1BkB7soPyT8bKvP+EKBhBYSgRM0mmep0iNlZ/tB1+cKFUwCtgoiZxFT0qeAaeX4wkrTsGXVd8YL3AIja8u1coRZPBvnHaVHZXiJ1WzMcbU2eNyYf0VfauaAkCmKmLTIOWhaVvwHVUUzdD039V9PeLU3vy9adOFQ6QHqQd0R82A4g0sdxSTw1mP7PernMa/V/chBhLxZ65Z1onl9Mm/4HUpb2UZjYN2TJZgpPTlDjekauNhqnDtqwdLb5PbZ6t5tbVFNkCtC09R6sHNNjMFb7oy2XjsZ6IgoUYv9JPHPKkDx/r4bpKtgM/hSpKrbdwTZRiHwKV53ojeBPe7gu3j8Jcnj6/q254OJbPAPbyYx96K6WFXJ5tid+Mnw6vpEEuJbS4lMWHxekKtYsEaEXLwwKaMchhR/cv916imnYVkn96Y3nRuVihQbz9sbnM1iifTxkByg8KqDQVKPTxC3AaAAAAB7xQZiYQXdsF4aJjyuXTog3T/wkkR4shggK8oJYVbnLQ0Vn2X0rDDYvjmmBgt1pL3hIHb8jim0vbaUImyUiADXAzMB6Arg2TyquFKvITV3yRImKK2Y6Pna1b+cKo2pV5J4MuM4JdVEKA7afLACQAE+IlxDsvj4e9hgB0oOxbD0yUhmFTS53RoqzW58B6xcnEuQkYj5f12ucGIHlhPSgo8GLxFT88+ftpHVCimh/6hcfRPAVjzQY2bcTVhx1achKSllM0QROclJBlLy3ouKpL+W3r7aRh1g7tMDZPLjr4ADuDzfq+FWuDVHUDjHH9sqbW+ZF2HTw81yvgv255J15dpam6ubpGas7V5krdy53AkFASQ+nREZFfuWNKjmKF61je4k0Kq5Yqr/VCfNVP4nYS2b0VvFneaBbEOjKAf+FXi5mzYUJVsDt9bLtcMzFsnnNUR8YhhpKDVplahKDvaWRsczmSjz9DZhNR4Nfy5xMWIg6B2dji/CGFF3UY5U+m6/kpxLdAhDSvnR+eQUJCEGnWfr2Ks0asibhox4fl1RE/3q/slgY2fDPMoWjL7jMir1AZISk37YcXza3Yntmzgg7dy3PEMKSUe8BFJ8TbOqC3hWUdDPh3bFGnfb9PHk/oPIRo68lRTjGrJga91f/jCqjGZYUcO0h04p97RJzCqqPMi+M9pValeYoWZxVqMuMYk4o+wwlGK3KtOFJgjZLUbtyAD8tT/OHRrbIETEippfqdCIHBinOq1kWrnlkCjmRF1qKs9474cmU9ROfVPTJCYb40N36qmyDN/fwQZ0sIUb/pUEKM3X55VdmXZRj65330KqIudBFSHWNbkpmV+Efsp21w/8IDcBslNl856REC8reujzXGwxu+lAQbMvAaeKR1AHgED9k3WC62RkXX0KwJclrz5QFfVzVHfvr3JdBU18T9r8qp1uGVIO3RaseaIZ+HqBHZftY8Wk2fdce4ywmqhpFV5kkoBv/vOJDLTahhbAD9zHKmOwCoDLeK4O1H0ljwAXfdBo8+1W8cc9wawf5VMpKOSmFAWgntNUQwlDJMgvpNqdSmL2va10xZEggSJQ7vVDAw9eixqFTUkMxwJ/eQ4w2vmjEU/N4fKuPDvVqfmyGvZ52jMKE2o6NWu2a3nz1/lL7Hm0WCj6G/SR4rb1/ff97iUpqvLgyOc32kkpKppwbFPbjRN8ef2BwU01MyhJb2BQEtlS9XGs832ns8E4kvP/9jfCNVoIXjnl+NDd6YdR3nWNfTmbIkkmSlCzmnbcOebzvb590sCn7DLoufFNbnqcd2sfMyMjTL6fC1TKpT+NDBsMn44NTlORZuYqO6kNw++02IE7drJvznPDxAVrPcVv9alP9Ky1jS40KXTMNyHYTVdR6PcndxttTQ+xmggfVCyk6DPt0xgsBTeQ2pGSX/Bo/dU7gJ+RcFpPLMTTR9NKBCtZrzYpfX4H40IZ9wk3A7HFOnCXE05eA1UFF9/cYCY9jtlPnxswT7xmFgJ6EYUggaAipjT+STeABmfW/BiY0w5FmGlLuVAfZg5ixHdND47E2iLHgGxHz7tTZ07qSsbwPQWRJtl0XI16AMPuZ83PgqPTGuCQFUNbvneXgRvVZgjfHjBzNUckkRJp2UUIWan/ISRjT+FB6aDzQXMeb0B+nedRbx7+8GTbbvwK73yERMORilZtAh5z6x9qPDqmkJbCX+h9Qs5gymuQ1V31JhF4eyTZ3oRHvYEFcJePiBITLwatQ5sYeZSMZUK6xe15daR5vvByjNTnu80hISlmell6EQLbj/BxHAA55IjgE9sAoOXinvcRGJkEl0i02h+ju3gwNQu+lQ4plOBr36Xv0evCI1MjxJF2c1kzKyxBKZe9PG3Azn6ekFaItJBOpoy/bAoYPaFOsOeOm3FnXOaj8fL/WY9vJ9FMSugyeFIfGOijKN1N6J/BVOCHpQ9hjVDbnnBBne49YkXaq95BBWvYQg38KxMWsHT073daDoWAiORi5CrKguexJiyl0RuvprVH1hiUKIW+or6cmxq7wLz9f+UicSPChmuI4Nx6gUAmuCuAK7pnsW6MkjRnMZsWGJ6sFQsZWg0844lUJyCjAK/Llp7Bps5FvacMFolntGMtsdo8x1gKKh/7emHfBuG6iRQSAJJGYaSp+w7uHgOddV5o9njTHbqSvxX7ZjFZu6UYHqAgONcXbNryGn7PgoLWToRqMRrkdFa2hqQ2BeVIE/ykBcHQyCJ57KUhzwsJEDXuQBUKC2MaTjtk4tkAAagk9XSojo7ecTKkHfcCdfJLv0QgNU4yejym9/gCCSwUALldwpC9ASvIupI9i0R5Ls2K8zTFWqXxEhP9x8s0m2TosmJQiHBeKGAn5q0TL1ZICOMAAAAECYAAXqmUS28pexBgfuMTWPmnFS0cloHNIuyYw7jPcrMbefN3Y6b7Kb5TDv8pdi5vAiGczaXriFewG7X7w09dKd1OyaLQe9XKIiAAq2zA/yc00Ea58teCcr0AGP6ntBwlP7D/9GygCY8DiIb58ExI7RdwtH6Znzaqg0u+9hn+oxyWIA29pkwnhQu2hQp8YdTmrs3F2X6FVr0/8AjD6Dlf5FNX4WBBt7K1hWClKMc8uwDQRU0dYDWAszHHohaz3HKx5Wv8ZIvVWZ5DEFSXxqP96ftQHmwoew8Cax996gAd4U+3GgHhbU4DJZXsB0oHpfrhYHHezhsWHk88iqrmKzdBZp9gDrem1Y4XwEtTl+DAMv8Dy66jUuj+kJJjugeF0ngblQ4MQOYjz8agsazsLlajpualLBw3WROtSuX0hwPEm/tRUnXUpRql0So/ZWS11KfGl/WYZE5uPTq+kbO6Dd/25v040GW3hFt9Bs1br46TZzMcQwSSVw6UPaF/Zla8T3tIinTa4WGEpQYmdHWmhOcMHpBDRpP3g0nC7ruVUdNM0VdP9mxYjFC68J1ebsRZnJZ9h/LQOaXffuZ9bewguC/brY+mryE+dCr/cjCyiU3AwxINOKqyUQhcCumW5fi80v3K6xzKhzz2xMvBSFB1HlOgtbCzY2gCwqQYjOfiY/JkJtRdvYmg2ouJ5PmqrpLU2Xg9TWI6yBOPFdp5RbbWcdgdcNdnDf+DfivMaiwtwl7WwhDfVNLYhxIfrT/ZHbZChrIGibedu9HOyAUwtWCpdL5Nw/L/LlyTyWjE/MWK8kpmzD+sCbDOHrMA2CkNfOoV86/PYo9Tepmws2osCu6B1LC15kGL5x+lrscNQNMAda0H7l0fxCuJrOFMq6DZYq1IRbCa63a9PGNuxPoKRd/hrUWZIKN9dbwWA63twiFTWQT2/oalL1ig2x2GC0Hi8IqkkX6tWoj/Yg+fOzYLVIglZwFZw097ljAqPsceBHf/xJpcdcazabC87mqXKXmvCJDCYl3GcudjrNu9Ea3nTyOGnkli3YEkSEfIWNudRdfpUwd/xLW/1dDvd+u+kIwwM+Wm9pgY+8UPMoMtJKdFUBdc2Bfn0HHZLQXZbyfCIHdrkElLnZ/GS89JcOSmDhGDsVQ0ZrVaCt2SVwl1RSfYg03VDATM2HDyX6e8hle7JsLOBm7GhztR1h3LOMSu6E63nv6ZxkQYKr2GueJFEDF8QCmTiVlpjYRZDz8R9s+a9rrAIOI5gEpDHjm6MZkU8FXc8Dm6vGtJwLORcHUXvPS02ovmgVSOgHa18D4IVkHqKvaAwWRxQgQbZ+psZ2JmYJBH94jpj5+/sO1VUn/MtjQska3MVWAgqDHmfzMAdhfoo9UZ1lKNne5CWbLs2po1ZdUgZJiivdgKTf4ChREIFExk1/WcJUThTroYJH58wGxf/wtLmwx1gKA6TVhch0hRekCesYXAUNcpx0i8g1DamOh3wVhwrbYOJIUe7JXGhAa3ZQpso55hD9MWO7YdR4IBkiUtQUlA0RaGTlPBeQVccGtYQf7615MUopnI7VzEp2+B0fQHhW5flrbygbAwkoPocQDxYmQXC9MNyCv9CikzzKheafJce481zqXO3AXYnzuzZRrZY1w0c6u6JUg59IvqpE7MfAIhLY3BL8QYW4VplK1PHVMQDCtTL9006LsS+fz2RXhCeBHwc6MfCWsBarfqA2t8lAya1xaAM33tlZJr6r9/hMKH2fUu23Is/R/mNJKiwZIK4kq1xtpGUp/2nU4CgwCWNif5sDuaaChwXkQlkOGqPbPHb6YYJBvGQlW7ypp1v54xlt1cyg2BcrJ/NJWadSBawaGqxtxHgOwI175WIVCm14yNdZzqkvda7Inotpitaxod9YDWIiS5SUcmoOrQ7eTAeQrCGyirgJ7cQ5H3uZJhoPZUYYSpv4+5oiXhptiu9c/8OUvoAKSJHGRXfy3XvCFIftGod1sqi///J8DppHittnuuVyY9wjbaLr7p3qJAq9FqALAZ0h/KB/26nhsXyHYz7dTGl4WbY7PFGhL/LpxIGb7+MXueOabzoMTCyDQzGB5M33eYKHqHHhFG1u6AfT8Y7/DrJQcPBcAcxUysUuPvZGKWPUxxxqPx8JOPpgX311ixIwUQx62bg2Eand/Y514WNyMbwQlvcZ/SO/KKHLHjoBvlCjo45NZUFHD3/CuJm+XT51ULnPZg0FLNzNUses4uoOYJuWZhHeFPu3kPD6He8B6sLYn1Qsz6gHuD/t/uTlUqsEIOX6dc0Yo8rVW/4u13fA+hXoW3DblWfAGh9DdyVA1nv/Bj+rJvJq5b3ARlvY189O4kUXMFJB4ymL6+tojGijiORp97Z7N6WxKnJ2LmFMwPcS4jQ8FSTRuvw6k+rx1I00g7dYN1hYvTpXMGEMzcHtiiWj79o5PK+KUOXLoJ5agHr0i+sclFhb+QFCvCnPMEghWyhv8jWJqBgMmvAU/A3A4FiAW0uQhV5UDcMmXFI7inHnFccOWs9GZfzrzRgW0Rok3/wrXNYxtRVpf1OiVfLmfx6EgCHvM1hlrulkkZO13q0orXqO+6Q41SkiAIFRW0KE3VhHPRiYEw4ZMS4C1qQBFlN22H72BDi1J+FTtvYJgBLKlutZX/h+y47eLpH7EZ7ZgF7BzaS32VvPwz3Bm2k1x75QHqKsgyL90JcKGrlMfA7PlE9DS5QfuqU9vsQDDKxiqeLkBfADvxmmmG111MN9NIa9z1cao8xcWGj48/0dbYf8GgV3cHkzHlHzfHevy0hVDEGaQVTcg5Gb6X+SQfglJLO3z/uKQZYt6gOQO3vy2O7diuYdBnpetwk7+fLBpx8H/Y3hyeTiq2h1RrBT5lLHbF3LLeyk7St7ZUXa1II4M67sfmFJbE674s9ypPRNofjYucpPNWkbqdv0wWZpUC7VR+gAgPj6nC/AS4fVd8o4xlxdLqy9QrsuPeF8WWJndjADTLx2xF9cWNYIneDLEGliiSMN4P1f2Ct4UMpW/AeBA/SQm+Y0DicxsQfAEJcJIGNpVSZXNkDrRHXvGwWzetxwsEb+g3//fXtHBch2DJ7O3Hp6LShsQ2vRAI66WfpR6MLayRVluPs+SzhsVP3FIJ/IMCXFPUyFxEIAWwMedukkod7IVlkSzgjFyoxGP6yG/6RvEb20beb2k1RaIwrSxLdExW+WDNeETkMPtMBAT8CsTHIFBlszum6knMBoIrnD2pAWNX0t2dYEhRcyPUGyHNvYHXYdIhv/VWcs4FsyOq1hmOJs41AXTtZKi3wRiRPr8KOPerv746ZrmDE3DsFxy63eFIAHwIK7Pm2dcw3DHgX0QrQrFljJP4SxWFWXtRL+5IcQUS50bfK2HvVb2jVVV26O14o1shhdyHnlG5FZsv4xhj36V0ivQukNlfoibgOdA/s29JxlhOR3iXx2McKBmUuMrm1q+VodSyleoNWfdIQ7tmUZSjTUBKLvtdSLkPON1sEblmfwTVzoKzxEIACv5NvTwb+suLk9dSdmebn62eKtoiBTx7Rt9qp2SNMKwVg4YQ7qxFVfxpbGVxnmhyb/UHe0za1jDDDrK0O2IE/KWE2SDuv6ajwEwIkN5FsUU2VYDLctZUW8q6VQ1rfXtlt+lQ4wEmM99jRWjMkZdY70QzhLCRY+pTGgtaAbjoTTW6vP1XclPr9hZWcprUdeOqSeFb5WPHuBwCbVgj6kZAgxIbDPrFMgy2HNNcJ74ehROMNrc28eF3wkUzsQPIPjbezo7iJZQMpC+1xcevZAsUmELeja9ZC1a/9Wz0RohNh3Tzak+RsnNLQ5Up18ZL9sFKCGD5Ak4IEGNT/ANMsobaRWSg7IBG7C9Yff4I7s7/AxkBsR7aD6vqQQtXJULU9dHHsJaoXL1uJxk+mRDruM5y7r0+t2cJss6o6/9s9dNTnCs5dHFMCDL/Ls5iDqbkDxh1Uj+kaWaQWsnglJlXps+d6PpyozW0vxFMHPhIEZAi5u8xBVf/a0HoUSTSbd6gOgiGa0P0Pket25gq1H+uxiyfWOYiVrfYKGVqb2WDehpyoApGvFpK0PzVOgNAU0S7RzdwApGkR2XmGvuz6lDcO9a5dXvpkCp/C8ir3uw0HvBlkGNcP7nZjsTeiWtXHUruwvZjBYosbPibHjOU8HnYiAihFNU6BeWs6g/6oi2OTw/r1ftb+z+iYcl+vIT9SSsIqjOB+NREHAOantgUGytFtAZ2+hX32KlvssZQ7Es53/AJImRRTUKn2SwLir1NUd17cwjg3KVZi/X8XjL4uiYxr/CKYHLSb3NKjRXA6cI5pPegd9Cu6jyTv+I6yQYUXAoL9mTKc9U5rVrhIumYsumPwznPXyuvbfNI7l8LroOlfwotNqcyZEvSn27xL8u/XalngjT5+1WBrjoLs9FyJYVThi7FwB63jsLpM+hICro/UfY8ammtk1OJydaWHLW2Mbk4PoZ7bEoPoeqsnebcw3XJOJ9ET2TGxrRtuqxpvHoObfPylwQdLVQS4T0KUgcqSyuPDO46GXNUYCJWKwuJMNp6p5TPKUwWtj5S3YYVzrpexO5vDkpJT57++jxCBnlraZCL9VRo8xCFR8CvFQKo41pkSuaQltnMB9d/Pqo7k6wRKdXGcL0ZBDCW5w1WiIlTuAlZwqIGpsrtmsG+1QCJjP/K7RL1PIiDleIIysgPLhMMYNSvvU/hFbV8XeBYAWglkGYU3pzoWv34LEPTtqpPEX8jQo48SzjVNlmCIDHoUx7T0Z5qISbyupxp21tsRRcOLrhXjHQ88AffmpyQV12qXeszK3xQz6lF6g2oMFvaTJH+gX0ndgIKc75Vm9HUTQTzbkKNdWqY78GyqIWa80+W0tkuGjjTI9YGAXV168/7/iIrBJYTPxOaSk8cooF0CALDkzXOHmIfHYxjnG7YoPLj9FDc8xEhZLQFibsAfLEluAjaG7WAGdz53SzTk7ic1jV6jZ3q/MbJOLyIax/TPOKkE3mg7XGPEoSt+IvJ0j6U2moKLe1br/IMHZtFRa0wi50SGfROBEBEb3A307N0YYqGuymcd/Qp1oagWM+FqzUHTMLV923osP1BTmyZdI9BjPjI+ZC38xsCVjZ2eTGmIuJkMgwhh3oWbARLvqkCE8/BURjaXkEsHQhDAPqjdbnTlGhYkD6HvhQkZXuIAM/Zt7x57njaSQZex5hnDtKMBTRZHIBTsSh/Z7tQaAHmTOX/M6hLUDzTTVlqCHajZjquGtBxnoLJgfZY26SJx2WxZM1EGi3/nm0uzZSp+h+yaC9bKEekzqvt6v1Be1p+6EReT8oAH9UfC+vFBG23Ki6+H19+bJDbX3pKvfqq8oA0m2/d8ItM6FSjV+EB0wkr4LxXIe2KVyEaI7b/eOvEODVw4wEQ86a0ghptqMXtJR183M3YoGsUFVl7j5rWmLonecw5KphdcawRGiwA66LhkLrdH+RS0IZeIRQ5o/2jrbeA7fkrx1Hoby5VxDotsLRakI7dIG6tos+FJaAIkjy3adm2wJnpUeQXkwZ7uPTmdvn2G2eD7OVZTl+4KOXoAh2pYHaWzymr6DTD5nCGtRWyrOukTGjNsLvQJCex2JnUntHFtHs3z5eYoTfhND5r7Go/4WJWGlfVObji1nZc6fPiD8EYLfirT7hs5EtzX7qutoXhZzDtcKttXg7n1LV2ttfdADq2FBkUiWJwzepKlHSElJYUBu69ahMXhumbENn8c39zrPjKMFjfSyoAEdWhWZ8oglRqG/63ozYFrd5mrqmo7ZPLSBoHNfg75bepk8E2Pd7iuqRtuZdsNgRlQ9THELBkQa0zMx8GpwCA4jFpUTDz4yD3Si9lNamwrJ8KsikIAdQI0HiUUY3muzUwwHgH8h2KXWTuklQoBeoKrwhS6Kt8zmcArTT8lzyinn6jDt0lIp6OzQJonOTGeb1Go+8/JpJMHPPSvK0bF6W0Xlt0vxBOaSWZOQQVSudqL0009udvx3HLPNt91WFjqdMmFfaFDMsSCJ+CMZB8V7irRU0WIT3x/yOx+0Mukh2I3qmjv6jTtWIuujdBajTnc6IgVbhOWc7FUiM1NVSBtbO9ThXuYcwwXHy21AKm84OF4hTOsntmKcmAIgMs9hBEkSwJuAWVtPtDbbX826+7a44iNsvQiRuxkoQzBvKjHsVQ8bYHE+6pMZREZjNB+oUvZ01DTu1eNlSWOM84lHrwxHnfywqlAd5WHqynVM4cvyOOwlKrHa4SGG3MwLxNVXs4s7hA9myd/5g4I4jPkZujw74PHtIKeqGFnYAYqJIW5ppNjLQMdP2NFSwyMszJZbGA2xAMP7vE4F3HguRwmFweQR4zZp+3aaYCQ5XrDg3ZawofrIl3xNBzDZ082RVkB7HlqDyMHW1pMH0phoORoq/INXRyd2wvHbd+hHVKcQYhOVwi6c9PLbii4oCuDpyyayBghtL9/GFer9vhoqBaARBiUurqeRugKfn3OQuS1EYx44uXbkjaZIpJinmu1D/JLRxfKpE0jQBl1KOQPklXKL3bMmrWz1dYVb25GHSSacxG2QHQBkTbewBOevWqL9hKEyIhmzaowXgbYKcL3NbuLKAjYUTBzm8d+InGUhAmRDN23kRZ6IsW9/JJ6o9RxxUzR6GsEHYiEjYeB+IAZGMPH9BBzZqfnwC9XtRJbtaoLFjI3IAwNmbPLiIHcUN0kqths7N8ebEKaDkVPSqGd8Qq0VU8xyvOr9dmr8p69n8eoryYrV8UAj1qdMNCZhCabZe8plv86HfkwHpRxhfpiymVd3wWu/2BHEW0eycVwtzGrq0GPY1uwRFMPyCMnMZUKNO5M7zlOQB2W1k4ncxxjEmFI9sbesOPjCHP39RqWaYvCfn5uf2ZiZl2DsDzp0Qc2u5A6gJBByEmOwa+rJVBDprrKhvJPcj86J8VuKbbgd24e5ZtXLVPX3PYYkONwAJJpY4iFefidWUmJHtTmS/FtVxGEf7Y4fYBote/5xqxzJaiyrdbNKyb/kNzc1vx9by3ArvnC4W1UnfRVxYgKU9LTjxEFOTGxUtVNoFg1SDugbpAnzOTzL0Aw9tz2Nl3yr1nXRxZGJogGeDGgxXbZbGlBdphMHWyJ0DsIMwexyoBegSTZ7U1ZEY5jp/ZEjW359j0EDOqoW9nDyxcwg88mdDkkGuS7pudnBPcuJNcRMb0LUhrAeYJTRf87/+2gjlsZcxRkIy9DBB1ETO7H6rVxs2WQfQquF2ESLYZNZSSK30YzDrVTzkw5ILw268GIRWphjpesgu4NNNyKdJ/DCZH8IrE+V+aEmCh10aQqBtv2P4cdd7X4BWAYs2StHQn7eR0+4lu2u2k9/culFUlGDvaZPkH1tDieLaVXD9SCDttPbzhAYKzSiuPm/iRndZepvyPWa/x7Izkg/pRBSDkSRXivJaunPp9jTMwUH+fMPY0xIIvdAFcowVeyTXLpbdpWvQd06qn0zg4wAblJsPmQDDvt4/DaoNV86FkKDDdmLVR/kJQS78oHtKagu/VSV/9xg+eJSdgnZBo0AFLNBe6tj7B7BvLnQpTSdIg0FNfn2ZpaM75aIPiE0F9iadY6QB/F5IEejv7m16+r/nWe20mXIFfY1AIKD0erFiXa40TaQrWeihA6Xd6C6uY3BvHCto2sqirXaLRklkyIbwOEj+VEr6ltsAq3jiP3s3ZYgQ2gN7pP1IckUVVTxNTUbxX6pYdvx8WKsayQtUtar/H1tm3FL2B3iMqbmKC4o79yV7ICgQ/AIKtLd7aSGbLLFg3lczC2Yy/auMdhj31POgf2ti0sV6a9/AS09NBoIUEKgzgDzlpA3RfL5KQjQJhS8m8aNPfrr8bxit0MLirr10bQ0zskdpHuwfJ/l4qDupaREdOGESeyrc++xhNUhqAWBXLIhvQCS66LX7Ei1kZafni4KDAzn9cyDetNle4HkpbkCbf7PwaTMg7lBBwO+teCfPAxB60P+tpcYSD3LkZEff1/dGr50SWFnGvvsvOdwNpTZkdcQEoEOZwVv03Ep3QeBQ/wFVLOwzyT1Ionwa9cIgHX9ffSDz9jsikWFsRwhhPP3DskIplyHsTSAwfLzaom7ILZf7e7SXcXZWh4/Wh/11aROUzMN0KKgNnSXHT/ZP0JYF+AhyH4ly9fAGN/3S2mc06YzYv7aTO3f5pgxNdsa0l94BCD7fINTvi8zS06zaxf2eZwQ91yJgMPdj+omMqDUoNYqTVFBvYhvYz4ZGPdlrhcXRPpnVbzWPDRlx7RuCs9/X7XoM68BjDkieowvs1U8VSi7dZ0+R+wnYnFfzr8Pgz6gMs1rJl794PRNgRNGyw2SDZO8Sz/PHRuoOvNfumfTgf1Sk1r/yOIodaLMo72Mieq+lLav7Z/A08oDSKu2sqqmIFkQDK7Y1lWC5XbexZYlq6DFWLMyMJq5XtJUKTtX/brwS8znma5itvqsLOU3Z5+F7M0ehAUETsR0kfyXBnTgRYpgATUMtSQ0kcgBs5VfXl+TJvhtVIhwGeLpCthfIPuCpf4Bv2PPXl6N6oc2efMCrdBTmuLZeT7ms6hV+EgdxE/C+G9Jrb2pdm1H89BokoSgRjcjtrZqU/TZoWkmHStkBITH0AlIygWPPIFz6DV89BEKkj6Nvu1q6WZliN0UIwYXAPORFFjD2hANMfc6qil7SezRPp6AT5pXPwCGSxQXAjoNp16bb9tziOPjBKEDlf3bwkPnE4fnGC+UdACc1vVIuTBkrFeV9n6ytb93tL5aEQ/0ALpFcnlvgz3JPESyng6/fy844zAf1p6WvJZOsrWE/GJZtiI4+ON90OrJtwrkW6BJzbqXsmKYn1dDkScjx4EKAaRZ/fpYPPZ3b+DIRBtrIAxlNKovp6OToEaKjiotwXj1IpRHRabKr47eJcnz1gxlQ6LiCiGjpXtCozJcuGS4/UA0GfH96RHiqhN7MKbOlAcScuATL2Cfk144CUmgIlAEhNkxfUDSKF75kE42q+JdHwW5xsV0msCwcoZ+NG6C5FLG/BFxH4Knmu36Dy2VZ4NzrumNPRasHvGn7Yv8bUSEQFjos9TCaGq8CEvOZ/XDeyRHfuMNOZwNHzgqzZqWF634IpNsgRWvjUJWJWVmW5ThL+ohPCFnsss9FnPw8fegiUIM5GHPc7jUUdWPEmGCVjolY8zwLSQ0A/uw+3Z5rylNIzEtbQJesKQ/V7PSjM9Q3Gg6mfIok5McduLFUF/O7K3LWggwqWOI0UYWhENeKxjrwfZeI9KCGvhhB6n3qf9/VoIxrh1tyxR74RZCLCIG5m/nG6+frDw/wcQnV54Sidg0BH9qubrIh7jU4Yf4zRSdYjaFsPYQ1vWe48lyyD5DgClmxFy5M+9xW3LkJI9um4pDGSlrcP46N5zFp8z+OVOf+jmk+8D+t7MD1Cp7qy8Ps6X3SBofC/l46FolJvsXTZ+XKgtSFlYsX8N8NrEiINoZuwEuE47pfo8HQs2pswEowKCC6pzAFz7qLjYlT+Wr62GJXwDOUgq655wEihDqk9y8w5DWeVF+mo4OQH/arbD3vq6s05ijNwMfAP+qSdIGVTRHZpkcLNHaT5V9o79Etv26stXBlGhHLa1fL6RFPlj6V12oqyMw765EzBJTtBlit30PE3Z4vp1flu0n6yJLNIs/Jt3CtIT/dfJ3qyy9LvRuZGCDyqrwr86U8UvckGRSaxkAriLhuW4kqh2PLnI3gYrH1gKl2YUob/emGMGMztLL1SiE7HO6vtYLon6Dpf24LgGXnayXjOatYDAR9GHzlZy7waMtiGRkIWFr9KHT+r1djuJa3fa8t2g+8TM7KB8e0BL3Y2v1vLuAlBOdySDMMdlvWWHpGslRQNiJGxgsq2YTXpUwU5YySVhdHY4U8NLUyPh1oLQwY3T7R/xgoDaUmxdIo2KG6EHkFsaIl1nLKRKf/u8Iy3lDkw93HqQMWuF23gmm4MoT8SbIPTKoe5oNARbTZHrKiNlhgnbdqIrV903m21U8t8qe9deaoRAmEP7iJgX4rFfnUR7v7X3gDToY+MbCIwTWgXMBCuk8nDThhKQorjbssqaTa5B0zgpo2tE7ZEguuJM6qQyAzHdtt/obEeOyyGILYOkQv6X5BBOtWgyQu6Nr7MaPjpR2x6ODW5Ajonv21QAWGJzyta7YR8Yb5hbz4AF1u+a1WqP2iSyT/IIFOTURNij7CK0RTPEdEqv01mZfkyzlAwVYDJv8gRKePVULVKtHWGLAuSpQsRXYTn6lcCJQsMQvsTXJGA7bfkaYr+/ZwnU/hx9RGDkP3FqTDa0XyfSPRMfLhsLsDMe/UjpwRR66tN0UEg6Z6PtwWR4Ehz/WKj6nfCTE18lfWLqmkm1rOHFHRw33K2qonKzK6/6F3tAMXS1lu6+dPCT8asbPStippwJrBEPQHNGk0SetuNGm2kdKYaVMC1b1TNqHo/BYB+MrxcYQNvD89e+FYgT7POhwjsr3JMSeo5vh2HX25YVBQQRcWGVbBMoc6CToTctuvZmwVWtZp2i7yoJ+i5iU3UyPZrl/H1KPWQtJ4enHbfMsdQ42uE8eLFHW3Gg4io8kwPHqJFEPdlNc9OKW0r7eQ9fSmxb3lMY1PgTHqXd9ajrfWrK9YH8g9BucO116m6/3KIMK0GrO5lcEt07e+ZAY3upj2l03ogr0RdsSWkfJL2bOmvSpBDz+W0/l3uF+SkPGV0oQnZiewrmJaBsmo7h37CSpmBLQME2V7+N8cBOarWf0cN9Rf1+op9DQRDlR4k2bLn+s/uBoLhXV7bjdzpXrXONHeTSRIk3tBPK7DgGciH+dEsoO31AIYme+ekTr4i96Yz0dkdE38iYu64AgXV2VR1XBEkBoCEIqxOkPO4bzALmvMghk6iVrwGybFUGKNrnzzTAnT/itz1+0ww7XtqBBxPvNlnanX4SlIgfI7jmKg8k9+MB2UTx5GIvuDnW9CnpNV3zJdDhY5B97JMCebh0oPA3h1dcB/CghLmy1fwLW3c58ERZ0WbWYHqMJFDOyxsWHpMCXKYUDU0fmvCfU8XWnyOOxpImanvolTt3WCCSegLyz5/nINb+gM5i8Ov5EFAc8OEqElEShUThEhMPDW7L7/kTRZrbQe6Sh2jX7bEQDA6yv/+cPj8YEjtQK8maiX0+BVMKwWW/qS5BKvh7tpIpYNGHBZ9wllrs5J0C4Nk9743UP8wK4fBFYv8I/2CyiLmhk1u1vhq4HylTXWJWR5Z5BJoX/zg4G0HaEvdOMVLkWxg2fKizjC3zLBdR8S6rDKvlQYIxwfWfdjNjRguoLW0nfLvlGdDDZR+wLpKgoGK2EC+9YTAoGYMXM/ZuCZT37MbEiYEb9+h4lN6jgsRbD/a02Uend/wzpd8859jNGZ2z5k7f5I3XSuHwvmb7Pzg/1BCQQe1wQC+lNIeBp4CTezlqklDtkZTbkpCpJltq8PWso8znQ46U2XMrqxt7I4sF4jXuB0TSkZy8MU35q9yXqYMOnMoR3DAFDCW4bkUdoXtl+0OgBCc86krSULullRruqMElZm57m6ugMNk6f9+IOuUZP2G5y3H1EwUrGuLT7gHVLRM2CAMQPBiX9EtC6dUI6jldEguZRKG1hshO5p9pvUOdjq4r3K7ZNv+d6RYozF/IuhI1Kwh9VEjI+KsmN8ETwa/jkbXMtADrViPWBWz3ZRyFQHlMhpyl5Kv+k+QzFAh2Ejz+tqtraiNlSCkaBiFZ28QmRpoNSl+MWvzcchQpNXyuTIfCfB94LY1X5SteAFfUSjGR6GB6rjABaJ03PEYlD5mssr9Ntz8sEAWjH+jJ5wXOHeTzFpIaRt0bcQoMZExKvShRFVTfGmhgOxJWe6UtZ2kpZ4mxNzib9IR1FG6+LaZ0I+GBPcRpqV2XWJMqVXTzCkWoIzsuDqTUVidKs+f4tZVz+ACPf8jpIOo7dQVpuVKD/+9rgVjy70yVxbEz1mO3PkL8tdrrixrC+2mL278tjtDb9P/dXr9XXgWtD1QZHLjM634WeNZKFSNXuG05rGpNSpKzXglWajFz/gDVFXMcqetHi4XHnnbig+dnpNy9LiurB7ScbbOYpcCrGz8qxwMVb85bUWupfrucjlme2zYc28srw+214YzS3L1Ehho07bXU+bJV1uTdj7BRspxlfNSnLLTYAv4DF8IJb8fO1/dXy6N7s9kQTAeWftdWPUhY7I107Wl/CDTUT9guCGFWsSSBNHQkFq+qBpIieXqj9VR8IVQtWGHI1ti5BHN1cM7aHfwWsOwlXZpOoKLlh280mPjFZeY5f2d6vd3ArGs4Q4A+ikleS+d2K0OsEPHx2KPEPO0rSYTmsmyB5HsGMXYxUgZ3j7UCeBeALsmeZfLbGr5Sy2BcsERcla9rVXmyjZUeDRKUzSKbflGBNU30dZMg9OLFV+BgyZskUNBPLn+an8Ne7vxN6Dc/ELbOOLbHWva2tLr9R3ckizbtYr0aasKsyn6rgOIO3OxZuow6g+gnKYFkZ36lM+q7TcKGUuC8f6cH01/iYP0shyuPQ7BQycMEW91Kwv3wSW538XARaTVcUAe+j8yZUMh4wmjqftLloOGLQTpTkpP5AGEBfguh1tRSb849yTatKOb16rRMIhrHCcUzjkxYlSsLqDuswPWCog2F8cUvKEtYbSwLIXALWKO9X4fKoweW0B3pBBiPbwVyRkOH4uOZgj1f8nj9GKHiJKvaMrYgVhPzwG3bkE9tnTcsrOW2cGau5LxfOnPN1mrgegldwB5bvoejNE3b6i3077pAmI0o5cRf/eHzF7RebXp3xUelvZqgKDpSpGeMWET04/qHDoat9XYhxFotQRvtNRGEpzQxLiOFV1QCUUqCtCgPVM8iY7ezsU8cnokuxpjdQrBrjedatc5q/q8+Vc613ElLcCCczNFmqpU6/GN1weJl1a26gZ8xJDIj/0NfE167ulYHPeXY9Jg4wqfNIZT0vX6XRwisAz8F/XDq4hxTsJZ0bZXevJpNUVF5qIjUxk9MovA28cgSGxgASiJ2L0Mr7XAfs5TiNJJmNJjKECbYc497FBJ/W0cDl9F6SQACxV0//zr4EZR8PwaO1DWFzkzBpCjx23G+wyB7KHlwtI0Ns7oWD31bA8CTzg9TujCRMHvfOrW4JBGRftxAGGtDeK5wKThyLL7axPDvPRxr8esuYD5XWURSF5AKXaagPg/VNuts21ijotsT+k5AW2wdvvgWzURRXEbzm9TxNGisxgvzj2FnC3fJKuUYNKT99+kiTJ2WySTDsrOgOdOkLecmVFspL3qQmq0GHOc01icQ5EVOIA9WrdgZOm3mOzC1j6Xw/ZEDfIAW/JDolaFAPKCys0/JCDiJu8Pn438Pwj+JeopNjAGjL5BNzPaBcKxdBMi4goQmWDKEpjjup4bfc+EbEAH/C2cWBZnvB9CNfoAXSVKwgY9sRseAMqIQg9UYgH4JW4cAsoZLfxVhrlQFrwuhICCQ4zXJyNr3ZMpfwevhWIuihGHHI7Q2zafLAxiMSUfoDMNprgOupwEuYC96CjnTgEt2MSgmyBh3WI1D7qI3NUU7By5ALAMhN7+lcN0y8Kc2RaQWa4l2fIWc0xmGKuoi5VCngk+k2Xx82HlyyFGXPmEG+XSEXHNal8Z0UCux1DeOstNQqCtFTYIdO3p3wFDfEZfTHM0bJPZZH9moWfaD09W7EC692u93dHjnJw2feaM0QQek/NXk2Tfk8klhfU30HhKolgI6KQtsXWvqgfGTyd6a76OJ5o4P4NcGYsd8T5ti/IAMs3zmimmw90oOyZo9wAD2rDdYvVkQdYiwRB7mlEa7ed7lHjRJ+I+Hg4MX6Bw24Pkdfyxb/qcss2t//yjNO5UgBy7/ba1M8XZRL0LJkx1ZMhV/eThSJ+gCOCQn4dT24uDzNDG9uGBcNJ23aWiA97idwl2vu1ViF+gLBDFk+d5DFj4j5/81nMXEzMf/86RDyme3UD4JHaDJ0UIqVJx2uSEMzcoRFwMwITW4IxkhM4iBksovGc88ppL1tWVcllkOICi9hUTcZWwVV2ab5YDBGiWI3MWz4rT64QcesMnvbzcL1lIaF4XDsMJTfWDJGC+8AXP5ZFY7CWF9FzkVr07Qz/8K2m0H3k0p6KrM7YKbF2XXJbO+4XOXptS04Rme8cSv+BgYKuYQ/HR3HGj+Dbw2hzf5tiUA2ZA9FWc0E47VxFsWlkQUWD8dAHBuY0WCYu2LE73R/NsBqL+meJ3yi5vwBfMHO3RAPbhxE3Ikyaub7fTQKGatXPjPX8FhkwMcrv1Jv7d/33HKzTYzQzpl4DdjdvRSTwmq2ubTtKK/CPdR3E6tq2CBolIgKbznv/YBLSl7OBIkzpSZW2XtyBxi8CXEdQrO0DIOzC8BicBZB8PrtqWqAkBmwjNupmbl7X5B1Z/nrcCeaHUh/zCrGXSqFfmGE6lZmN4CcKenqIgZBJgj08tA3kfkFATPEKqXYnbhhVJ9GjRjrmgLr88vfkp02g6PZDVgSUPabJ6Ds7vKL6XtzY7sq6o2DX2d/Ou2nsVI+x3tgZwnrqm2eewjgfcBt0PJ9CQD2Yita959t9/thWqsBHIsQK1pBXU82/iZ4Crm/Snpt2D35962Mm6ZhpD0e8MhZhJsHhJPbGChA7nffJc1IEo+0mKIg483buZncYs0MqzHKwHoap2B9IiHHQsIpC8duUdtraBVLONONGqEpsG8EyjvOomftPKPv9/H+ZG8LHl1hCnph1s16ANrCfhiWLEwOZdbsu9Lw3upK2gNa9swM9hC7cFUO0odHDKLI6Et5anAYIXRjcsRoMNhR9tekFnnw8XWqDsbDDYX3Av8Tu/nUlFAzLADIFYZPuqh2bBJrWCP4fh76qRWWfa9X7A1INbKoFksAfSUyyk3Cfg70K/IJgNocGzglChO/4l6ghCCbmddstl+Gums6TxxfIQ59tfR9ZiY8ThPERuZT+X7RwngFbv4CZdI69zRmm5JvE3Mrxh1mubTLWlYLrB5ZAaHHtzeAbffLNW2Anp0PRRhweYtnEDtGX0r2aL5cL1mTA8U4rAM6TZOGUCoqhYNyPDMh/8zzs78YAesRfRt4zZzz3GrDSi5+VKZ297kIFVMB1kBSSQpqQ/LT9HfT3zjJZOwv6yxdExfplicU5KF/1Tc+U5COfUXZvQXGNSapiYvZWt5lgAkUYjaWMtOTfFz2XbhKrQebSZaGdC09Cl5yMtMLHiaD4ZrG0R4jxQ4DQ8kkesHRTkvhwBeBs+N+SaBd2oZJM7NHtACrzmJcCxWKG7WF9nfCc86b22zxg/H1VOWl3XJoX+EYapckF0Y0Us9zB9pPV4uFKzYFCbfk/7n3H943w0OOb7XriFeFrY4CrigPoKL+IlLiKdPbafYuPsRA+JQWLD+cgIX1UnRYbxyTFPAGavyyEzlV5WbwoUnjZr9ox3QHeH9ECZ1WpKjfMdWEepv3XrMV4jGQRPQQrFKBWofnlP8PDbxwwgxKXnE2DFWXBGbnMtci332fJ6DLjeT+XAKnYKBUEnyxHnyoOF+zReBWMetKcRxL0O4Zbf0qalBCCnvzNcX3/YQ6/n32Asm5EbEIVBVfFJUnNTo4j/N4j87rZnMXgzdPZH2YjIbr7x1TWf7MG8z3/Xq/771zUY2ahEjJ7ZU3dlP+sGKdmjrTAKU2kkHzVBCsVc3llyKWWifVj/P2gb0WTJZx70Mk3Wuaq7cZO7+DJuCrboskCHMQkr/9FsbhavZjBpKHdaM+8gLE8vdsH8jsj89GvZ9sn2gkgczDpVahJIYYXwgXtdDvQkqiGXfRjf4uwub3b6XkUB3f/35C4r1KBF1vFsCBYqoiOcXIgfbVCfx2pdodoCFachKD486KtdhtHb1TIY8ygA/omgza62Atv4psImDHRVmhNmHorRMDVHdUD8r2TuOan3O5LdBzmct81wEm2nau2eWOd39NaZ+obVKXpy8oauwt14yijuBZn0BhGwQwgtMxhJtjQidr3goypWgzuySAW1zkDShbO/GH+gFt2j5PW7seEa7+crY16ARJfpBcnlCUiKUD3U2x6msjIz+S30vNwM2kquMLO4NKL8HjUuSkyTF9y3JAKcrwH7tzA5jsn/7qNeUYSHMujfjclJEiL/JH/P6bg5Jh3wXAL19fOxInIPn373lIYz7fgPbQsnOJXinXCC4d980Lt9O2sq8PWuW9nH5fKnByRv0aVCeNgZ/QOZXCdA5dgqxwdJ8W37jAuIwAs/m4zr1PuAdPR0EO/lFGhVl1e2+4UBOWTLSdNZLjg7YhdNtavLLZcGfNLgbCx0OPom9zfzSU/raRgFNtDXhmi8pG4gw+hT4G0Nml0h7BysJHnAQ8TYPd8cYBEsgyeqXei0MTt4ls2y+aYdpFTKMs/4XQoUeUG2vqsFE9BmOGuFijeIo2J2IGowuBTp1CvSP2IkPlAOnO+RP4HhabsiGLltP9LPo8QGlr+Qt1Rt+SSp6BW7ONz17/iwRtI0/0jeXPK3TFVeEdOgJeU8MfzT/BLQbTbRDkQ93SrxQ7k8RdI2eN4383oAH4Mo4E1hjJIMdlxjXQlIecbgvg/L19GQ198zkMI+WRwXyUSNRbeERUk0Fq7Xu870B5fCe8BjFesPExZgBGcAjLagLH9BtPzA7uFLksV4Knf09486hmbl6xSY8fyGMAmmIOA0ISKaB+/aoJ2nopfDWFSTl1m5dLroBUQFPU98FFUhKsr9LbcF+2e719MUgBHqaXALw9qTToc/JHaK9H9WT3XT3/xAnnvY75KiYaQ7L3bYBT94F+h7bfN28K9O8bN2WGVaw4g1YdzS48AZiwDrwtA8zrUI8UOng5H6dWZF5uGJm04vrKVWs3F2QIqPx+ybcEksP5K+ANWF0vGDqXJ1lhLNL6/QWXH/9Mpnn53nD5O2nKTy6xj0bAnHfc2UFrhKbZEmgyEanLlpPzAmRjn/4htIbpt7BeHC2IISgQmyVADAlb1G3NKdpa/AUwSGF25tX58p1lZ39z/OPOg/oKBRCSABcRl9Mb6VBwtup3JX7G09vCdG2/U4dpCih43nIZWXHxnbIg6SaLEOxYWKJ/nGKFhzil29iwSHIE0ESkfzMWCm1APg6TqwRycSkFRLxUUodD8zkKG8h4EegyxaL4xr/tbmJ7iIFxAeNeXu41dk3YeWrb1V+A1rqDcDrawTIc2Fb51M1X44hmWfA+v2lz8HXQR97tvuIzbiCPwgfI/CEZm3XJ8PV7axrq9t1rsWTB3mSW1wJkRX4ZgqpW7qS81+Qe8lmwhCzyQF7r/EAnP7xSDvX5Qhb6tm+UGJFv8mNLYBoMTzz0weQxzy5cIuSi5K8h23APlHLxdreAlLxaSbyMJdrhfIDScs1Qx40Ot8vYLhf+UKJNYGskUyoQslPN/NCRrJiETWN0jezUkb96SblhjWaGpuJqXiMkzmHhSC5fz10JX1Micjhsp+JRJ9ELNlrehKLKWZQ6Zkdf2NbDMplEf7asgW5YI22kL/UeqxRIza8n/iqyznXD8gUMxUjKz2J+7DX0R4lMEmWK5S0ZqkrFO6bkKm/r4gIcgvW2YVKP+ie9B19wBrkqqMEuvT2h5rY+SCO85qFI6chO6vfE7FlhmJzDEGCmB6t7Teh8cutHotsfHbz+9Kt1AC8grqzvGTNT4VlMomaiZTVSg+0RwUF+xo1LDh/LPqXf358DxwP42zeHY+kFPq+MeFb5wruPWMN8yw5vAScK6Kize8qfSVnfEfJr6hLzo+SHfbDpeXlAoAC8ZS1KFnbLJlh7yhklTivXxxT0cAowVycipATlkDTpngqtpak6zHzZm7A3xe7eZuadd1LTn4DFxe+08Ol1uBrPWfbgYGlrdKUSoOty+w0Nv6S5a79xiU0Uwwq/zzj7AU9aFAXBvFeHC3SnM1ALyLSxGitqLds5qUxhk3rYl3/KCEC1Lz3SDrySb6eRN8aTMN9TqiLxhgtm9R4xgomgwJSD3pDGLGn+O9onMfbwff3aWCQ/NILsZ0bi6c0nJCnvwgMPpg+wzunB0QLMGA5c1mDmAvn1a0FjTS7jJv6xN5egchtyD3EtHPY7EikbSc9bQr22OZNFUANANnQtA4cl/QcqVlEW/8RciBFNOTGSO1tv62ei6UXZ4895MhnS9VrgxBCEk7qGwvLudkmnwAm+Epbc7FEnszFcnrOm04EWufdDHAkDgaQGESn1s9OEAHzAEjyG4DQo7CcpMjrNHohg04ZzkKAlqGHgKad8W9QHs0jiXGuqqWAeVzTWX7A7Gxrv9A3OhjFyqSd4mZKlu7v+2aKU/1YifG3Pj4t0roi+MIpRcMMW5ZdC78Env9+tAPx1zsdemfI2GOOdRPy/N93byIXcxsGmZDDSApYoBDsmPnKtWpPVPjTLCWNf3hK+nmsc/VDux0HVX0xWOI9eZtgYBE4k52C6QwR5QRwCkE2nAT9Z1nZENzW+Ydafoxp/zRZ82JUGtVUW0cBkKmSazK8WvnhjxZyd+I5n4t/iuPGa6mW+og9MqGbGcgulFHIMAKup8BQ3EhoAcaQygh8ggee4AfEnPRfVsk5CDtigeIufvvZSpBNSpiRnWSgSpScEBxOBt3poxDj+VClCegVCULsWwUqjtgMK9Ln2oK2zwW5y2wbsoB9qPhtCxHMv0w+I/y1JDOGneXeJV1N3YsnYRYq0WwMtzSh6tbJWusF3uWoy/+qzn7i5VTIj/Sg1drsJ3H8vr/o7T+5w/Gw6+1z7wZ4b5AW/9nw5z8hJ00B+PG7aDjPcJSzIpwh3qj4pR8+IUVtdNvQ5DixYHwXxsQpMhCsBu5ltHMjuygUhcjXoCSHWkunUgGRW5mBrbvWODSARm+sE7K3rqF8OBLZyx4uqSnmHNdsf0jjWz4Dk733w60aRE/+IoGR3wX+zMAflUqYS+0vhujdpUXd+mTqiETO3uxfHjvc/UlaCM/Qo3M9Si0Z+dyom86MXJj2dM/K4eqpmfkf/Ao9g+oVbT8+fiPb23ZS4T98BeXPpajUnL7wshF6kBkVNhe9/bu0QKoGBI9JNTbqyjAGK/wamxAuQo4FBgnspXnXG92kDAa78OGirOOF7fhQlcWkiGUaSuhV8xxh2o7mv72BtxyA1KRWxPoKRC2XesckUKeVb3mvzFVk68UU7FuGtqTQ/1V16Z756fKyG44no/E3Bo09rpsHyNlJZhbwUJEFmUrLVIZHeAetrQdJJW88i5hN1j7hRF0CBuslxkNAdCgsjNT63FpELwSZ27i0/b2hjPqTspC+QWjvWM6HcyuqbxNNdxrY7XBT/ESmWO0las1OsBtVy1sMRLMfcubo4HtNm+U7UUeidYniVMM5bq8krnZGoU1f2U6uFaBUplIXRNeXrQYwrakCzI91nha2fCtTKNSQdIQEZ4uOeFk+ZtkJVkFYU+TC9giGuiqGW1eeG1VOeusVgLDxMVdh6i2U1mfeCnjhTrgPPhBiqI5pZkXaWjsrQGV4lW7wKt0mQR3wIZjKLvYqXl1MAuMqsarg23wabh5RqgalCs7wJe3v7A9US+OT557a78Yp09M5C6grICfTGwZ2QVfFa+tyJbkGbzItpDeD4iuanmBF8VdaefKvVYwuZlaLcI2n+S6fxwt349IK//1LB1IfBxp7i8rrQhVZRSNp+MyHaNNy3tXSlANIKik6r7iV4IIouLTDUHX1ExD0bzG1g/Q5m2/ehxu7AmvTu7tkMK6/oORavZvhcB8pyok2UuLWIUwCDZEpwahOIu1QJNTgweIXTfVxTvX7RB/tz7e4zIyXnoMG5ZpHkT0I/1yaCymMeONDOXgZdozHNsOE24PLAJK/ik0TAQgSlCAU23loqr+K9Hr+p7GNzlSNXS0E6XZJHcyiU6imVvZglVy7QEzE4ssU5WcuEOdXbPHmOTxlxQY/JPCi2xO7Hfj7HdpuGk2S+x+7Ma+mRZamv9TODwXNN3GgBUqyFb71d5cpbBZokO04R15kwijXaSThPO71dFaC0aQwN/xznD59VtqXYtNCY+IbIub57cTkE9ULox27Skn/+d+3VPuXFrDbO+uw+mvqG8+7NHfgna0Mw6tdgZWyWc7g9HEn2u0vWNN9c/cOyHnyDO/zL4xxSi0UaG1V7LFWQ1wM5/saJkYd9Qy79iHtTEOilVY6V0wvKMTIB+hA/vK03IShWc4XKzXY3yA9xqfN6MHjOI1wg2lljZSkKEvPzAvmMA3PA5ch8AkhBtME60Q996pCWM0sM4AmpFYXfhCTNL3G1pk9CgtOQR+hqfndfQXyDJXYnKRI/OQjeffbk1KuTjgqKCsiEoUpcRbyYjBI9brXfkKVNRRxplnHejDBlulhkOXwiAlewj2Zs3JJ6AWR3w8AXBI2bA0XNmTudPRFPjTV7B6KT82sD9I3+9nu2fB+R+ZSRuw+zZygMSegdOlYtRDCcouaD0TE7Wu6kG1gVlTzvGsyGuobXe80sFkFBHrEDFO8XROMkC7fwrfx5TxfCgMky3qvqlRV4RCGCoIsZKNHUMAhJiBddLSqoqLArwiT0oy1DWSVbwK+Qjz2m1l3kimgUx89oOf0C7hivFEbU7DD6kEB7bfHLNuEQzHSMAaiicLqGWsBHKrhBHVVhT3jnf6W4QAHm6VXYFBGPpbcALEPnQXcRxqKiPIgF7np0BfxPnBJQHFTrXwFnB1AjrifyKiCkwAIkcN8eScoRVNKQTep/+Hra2ruOwmMbriLcqDQ0u8Ilr5meJNIRq/07wPfsyZ+k7TJSkmLcnu/Ba7XGkxEv+3BNASn2ZsexHYPy1oB6okKOpK3NMEgDucxroA4984X2ASvzl4Y8Q8apy1nGtgtzdg9zLB8jGOD7NdFHY9+gwZs6R1JPhVUJQQTx3Iu3rKGorv/Q538A171Dp0YY8yHSYb8PH5KBMC13X1NaZiI0HrY7IHk5lcNmHWOCR3lrwhKetvkOb2bbbw7f0XHgfJc/aNuZtHpjD54azPAPzV+s1aWEEU8ec04WroQcVNrPKCvg8YULiXnEu5m0HW+POaPw5MotmBIof9n1PsB+DjZUCY1AtcYFA8DV3nLimExp+SIF6Q/QbxCVcGgitR7vklqXzBNfQOERRu6j9elA8XMhbLV8lh+xtXyGc17I86MqK1MZR3wrcamSamONH32No2wSdjrX8Q6ihcgsftseeicA8GMuRYh4EBuGyp38Aultr7qtmsYlXI3qRILnvzlRCwZhX2rP2hwqBs5Bv00uhbk2Tz7BrV1BZkduIEO60o6+iuXBQnc1vUs0ubuqpNGWi9k4sXbPuoPAvEXMtgcL8rLSV+YehVANOU6bmEtYeJdM5KFD8PPQ69MPRX6SPnd2mCA15RYBrTUDXaT5Z80sD0//tNgA/Gzycy4/DHcZVmCij546d8Az+SW7uMmZ6N0+bS457ZjxS2BbgkC1v/w0+kiDJFRECtNtLKCbZ27UHYzjxevnBZk4YQ06WdIqhicIrSg7D9RIiPQZe/hmzBaNyN2qXRHznJB+qMjlLVVxDgILxkO+HazXEGZiZy71EIXfSBoVRNVYGHmrHfuGPF8nQItxbW0w+MoamBN0Cd6fyKD+q2UcSmeXcHRztHNdqttm7Fqnr3DlXMOFtJTde+tCDsglSuGktuZawo0pm3cOxkZrk3dyonUqHgJvfQgpVYkz9M1+GaYRVqhIkR2ltrxbWcnEorDkYeTPojbYPNR3NAnAgWejHe8EBbYXtvm6Hy8qNcq4x3hdEAJnSiC7BdKbAFFFI7n2GKqDl7Wc+DiWEygM3aoziFgZ77WjrOMT3cG2bBl6f0ApcxQo/gI7ajh2xJEV5FDXAydq2kWIzFeKxXlZrHz5O/shERY1KmzVPwntqIaNh2juF/Q2dOctFn2vQiDjMTB6tvcGbZU1OOMZoMtdNz+MkgcNIQPd0NC7mEt9GobIY3wukJ78MnUR0sRURDSSYIVA9gekEHBNTWuJ9LncPtU8x+C27xEd3XDq2cHZQtre75PXUmZEOr8WhL6uqEgB0cUNWm7yWJ+eOQ09dvFUPvHEoIXmsRJ+8vlti8b3xHPgM+AmWMqL9ryIB2KjlMGoxv2DjPsmgg4jof71xqOCmxWxBGqNNitAl/fGZvt3l8yDGGQbXDM1rdUspl6q2Na0CN7/Ae33JWBN+mAUfAzBv7K60nMhpuZ5rxuWr0bOuJFSjbavmQqN8n7uu8kkQIgNKWWXy0ZWSioOTikI2cYbDsJGnn2sOyb72wtdpj1rA+yw/bl1d0MAnBq7dEsd3k1IYblb7rcfJnLE4/f3bajTxIIvw3lz+hcvWymBDQl13s2UrrTmY7z79A4NanDyK9NfG3ld34Nsz/bYlplsEq/SxhqCkYK4ummllxm+GjtVtFjRTHJnJPUuYinAdUSERRAHDDaEYRCBMFTpsnrh85WViKioD+niBfqW4GtkVoc0WKlYqDPL/viYtCAluQ4jE/QA44qE27bIEyP1OAO0lHIV8S3f3PEbadTgyguUFUbDg6W6qmoCfeoZZ5TjB/nfXrVeufcZkMZd29EslE6j3YcGZOHesIL/kCoReWzMsj+5BZy0KFvxrQvh6MMBh1iTYZbndT09s3wOH8oZcBfL8UfhktrRsykpdTPpk4EunUaPQAVuEy+d+9UWqabQRMdw/XI6BGq7lArc0SYgNDZPFdhyw5ofXXLTVxJyL6yuzy+qB6rF5N9N6YKHBE8f910AB+PB7rdCWvjsPGqD02nfdYZ3grIgHZzkbgWiC/VZTL0Hmt8ECaYp+UAG0muHszgQH2+On9iIbV/4WG5CAYXDuKyBNUOkONYKKYQ619TeIKdhhYbw8+BBEN/k/6g54r4pf6SeC96+AMxvJmONryskTPGqkg5qHOtKKC0wAqvUtsscxyxRVxRpwz0ds5fqgkaNa8vQtAoFpiUINAIfRGgfBPKgxYsAP+ZOizwSGf3aAbSvziJ/35WCD753TSebZCFs/DiW6Z0ofFCfM7R3DJjHKy67Gj+bx+359k/CJON6i36MCzARCg/s2VatbPZvREXUvVFgzaV7kayFw4f4yCoHintpfNinIyaGKflq666kGk6+sRZvMsxpkAK72+i41ARH8KJSP46qcErkrxgYdysRadL/fNIqxJH/Asn3NArXW7dXExDhUhEZguYvfrLP97OgXKiIWYTjfy+fpy4fHUmG0sT8cSwhkWrRjIh510/53JwDKUiRN4fcMRHx6e6qeOs9BL+HAXhOMSmsysF6D2Qt3nKGKPqHyR8UaCEz7LrUem99T2Hkab1AxCYJDUSEuJFT1LSr5bbnnL7AJB9D5m4RCSdBj7mmLyRj17fiSMlY6ujhA04p3RG+HzQKE6WRBaXDc7V5kxHrUP442JVQrHRz/qmi3D8a3XS0z6yMQryO+hf2yzQoCVAvPY3nVL0Tux2RqDWqwk5cW0C+h48zPgj7FxUtRn2Dqhb7Gk8C5dN+PIO3D2yf+lIXtQ+YhhE4LZr1jzo/DkVck6WvsGEbixsFwnDBu1/9xjI913tfzPkJatf1lAnw6YvBTnVrGbm1h6fsGmltXhg3GGlwLk2UPolOu8iyCQcIWAQI97UD1q5BrLQfcyt4Cb/ydjYK23bBOkDg2VkEW1hFZjFlvB0en+FICcdw/Mr1lwlvou4F2XHQEQ7bSt36Pt6HxWa67M84N3gYT1k41d37zXMFAXVEOBS19KJF5NqyPMGIU+5cAhvICsARj+K2ZIAX94NnI082qwRNUkFj1Y+ktKuwXNyo0cmpmB1tGUAl825tCeECFCoFZcuvz0UHsh7Tzvlzbur1NKB7TkH22zQ3DTIEmgR+7x6PV9Xmd3Jki/sxEdP2p8CmcMsU5Kf3mpq8EgjsxYhwE40JJpD6Tz8yRb6nzLkI8MgnSqJS1ZKclGPjq5UWIGydUK7fIBdcdNa056Np422wrQy9yoi5bkQ/hCj2KRjqS7RfJtail9kdzXr1knR71ynipZeifMUS1Es1zgBgbguezq6yUh9imcQWLNmPeUVqrkCx6+4CCvSL/Tb8vLV+39ntecrPI90tdGjRNAesesQtyGWqOtRD/Nq2RARKDXlQboMaTMpReTXzouiL6kpT/6ZdHWUAHItz4yt4zx4e4o50YA6d5u2OIwvPum7ygYjaWVOsuGyw5GYriXiAF2VfQn5i8BLFWseLKEQj/nYWd/y81WRRElS/Vy9c8hdp/0TZEHTRSDZwZYgLWZSNAmcdJulf+6e72guCnOpD9P+JNetK/7vJvscuqRf7dSdslKjsN3WZnexXHERh+12PMrFb/UnDmCjj+W1jYeUcrvlaNWFz+QLb24D7niePFFeJKPcol7neib3ikv4PSz6b0OPWVCnb+cu+lkR4w6UTDC01g4Ysn5Xi9QDSFkOfkaJDNyPEqd584cLuiFIHUE7b4wHMVa9qeJNAaIiCmp/UElY3qQ5w3Q0TMf7245D6qFbB4zA/VqRrJEolC4DXo56OJDgVYFJDAxYGsUG0wDlGslfgGfT52cuD1KreZNf26JRSDeKtaeafeJ5Xs9NNDvWdEUjZBTftVlpsB1qs4NoOie1sDFUfuw3sVY/NEuGB114FJyhtRwm2IcMKV9Yo8PIPxKTDO0DI0uVXJ8gPHcfEz/EyZYv5zBdQr95iZtNV+mNuBDwhLYHjKN1A8ARY6dus3ZmbdGEWORQKkz36jLwR0Ux9bMeQZj6d2CxQGigAls5deOs3lCcp52AUIaAGXdyVrb4vzaGtvE6/KiXw3nZ4hQLMA3PA+vQLWAXeRlX3VreJTuVEEUqla83FfENbGnHj2YbT7FDKoluso7NZJULgFHYovoZcLvDK3h4tVwnFe0YhU+LJhv38UXJxg0fMMwYWTdMvYoS1+wHhbjwUczuZW9jDaYC6A7+LPA3evk75u9VpqRCaC2vwFvs58vaxIAQyk+FXkr8OK4MF3t3PoNbXnH/fEoNWpn+TGDoLwWQIPSwcadKH8CAkhakabWZ3IxfI8pdH7iRuVV0UOy0OLWLdi8u0Im16cyAOrrapNyLdEnGlV4LYCBbq45OK/qdSHfMY6NbtEDJUprcAsGKgQTCJiZzDZ8lBoLBgYHc/PJ2OXExyECyddev2W1eSE7cY1GlcxwNaEJsciLTlR4LBK3MFPCyJntJM05KrC5CdDOhQeI/QDwh9tOnLNsF7d/NcTB5qwJzDdgeyOyfkpaJSBbWONzclRObVmC/15TWd0Uu/1kMj+SoeyiYsIHOVx+2TlWqAnR+DSzrbs3M3tNLj6KxRn3C/UgHk53cprRypXye56M1TqhC7R4nD1GrlDaCiKVK48HmZQw2+ddPt6zzdMyvMra9fUkZ3kWmCuCULJcbHr1KxrH1HjTWF2JGVFUfTdFXTo45yIUAFN8B0WTCREnL+VaULlk7gYjN7H2jpkfJ1ve41xFEy26ZNxjPh62Og0YM3ZDCY2raWWIJrEePJzojp00j17pSP22Y/h8zXtSWT7YQx3xANW+fWrF0lqMs5xh/IpBI0OTlXIDaerhL3L9E3dXU13XaxVH19V/zewjeG0q80PRH96G4QYu7wYqDbAgWDMWc19lRgzCFCFjQEE9c9crjcBwkFOXjzGy/V/Ic13gcvL02qwAeBmepc9p7e5dI50LdMnc0rPcsef3rw1Kjs5iLdRi+yDjoMJdtck8s+CEw9SBzy+y1w+fLrVyltGFgyWRgexHK7MqEArz5h0o3SPeu6wVZRKIcWNzzoWNAIhd7sFSAZu4pwDCEUKNwvJyX9L3lDmUPvuItRk3NCpICL8/yWtfvi2IecqepimSMc/28zKx0r2WaCamWy0besOzGS18GBPSK5o6o1rHxVtAiKQJPiMPcRonAIV3AMUxjJFIzYX/Bf70W3KmeR6VBXweAlcO5+qQYwDjcv3ym8qY0ULnq3FmGVpdFdGRyENQpSDG4Alj5wyjmaRlFu+SCCcW7udgGxecmltvMOAfVjUs1F/+wQMsYeFfoYBXkBIC9YpzUlNu2XFbo0ukG/UwLNOrYjeNiCpZOv6BiXeprbWoNixn+eez1YKbqPa5ugVoXbDlzdQLWTDeQTru7h9BKCoxXLjdvJm1TBXp1L1iHZyDhrgmOQ0365UupqZMdeGWvZwnYixWOM78Z+ykANFf9tkBW/UZxSEr4pf6d5gPl9u4d0i/p5Th2UpT0PGI7IqohoFx/dVnbJ+wOOYeerbHiaO1agtj50mnttgG11l12n/OP0h9GQQYimnvfG2nEc52PoWfBjk12utozI1xASVvpKQJkusn/a8tuqyELzGoG5DiJfHkUdP2v/708Ng/l/mizpaIMKQD3eRO+4EXakwQMLnAk3wESBBJ59FdWef/KTKvgGupjdtwULytDWBW7YmAafCry5Q1sdHO6T8Yookby/I+tFGaBGqjf8rkM1+wZrK4ASLHkL+FviwhRpwssicfQQp0CT++th/1vuHgawvB6/+4fs/dXXC3xCU+grUy6ZZuRi1UHukv2v8QLWGU8NnP74Wqj9aQjL0CIelGZUbg4wx9eyA/JL1uHhuBZpFP9gwnnS7Dd9n+LSy6SZDVe5NJ5ET7DMoTpfDDHn/+a36BlAKTffNtbeYMEBTlya5B6hD838cQMHSFqcIU2F8xgCHNsV6PcBxgC7sJojglXIdynV1VGdsoki8pL9tpC41pDZx1kkq6WA9xCyBJCF9EADwXFKxVn5I/jclpDThCC0Sik2BsdyDfqeXnlr/NFlPX/+k5zSyv+VmA7nIvd5pZPAbHb4XfpCIfyfc5oWddMvUkTaq2Qr9GwS8klOZDGo3CPxBtEBg38a7XwWo3P1nUkTEYeewbohjvXCpzW01BlbeJNSB1snkzTnko7ipxVc0FJ+QQ0BoUYwt72WNwxJjuaTpxWjLoRxnsUVPAiKutbqkm6dhruXHRlVgHlMmAnn93hbSCK3pTjOWHv+gtLuhxNn6y6EQ2JcJJWoc3ILiU9EJ/d9t9eZ6/vPT/BGESC+6kpuEXGe7WrRNCI2SJpV+/e6Y2DC4PYRI0Kg4BlI51PD8L+utla3/11n9Y4xg6XxUYKIW1Q6apma44tnGrSZGbQZyTh3fJYTqXTFVCoTCUYzTzz5PCqfIbk4LFAjzE2+AAAAAALcZO6R9wHKbyx8IITSlQGzpNFKLljwG+K0Z7xgUSOws7Y5HUl9oQuJJBk9ErfR3un83pEa7dI/tI90TdQBe35R+alY68LesyATvtB4s/rbHO+4B9efGWx5DkJyAV/oqZsgHBtEqooKpBkWQ0A7I1vgo+RZSqr1zLTsQguhCyPjtGto9AewNTz4UJhb/sqBaq+TAavwuH9JpDHj2vjgtc68/Fc19dUUegId2h91+OnWpPNfcRx0L3zYdbrlcXFA4ZO0k8ppWTBk4u68djWToa6Sk9Y7a++dNG17LRc4Fpj32r0AHFxlN8MHeh2JfZ7T+I8tfIG1iiY95Z3Ly8AW0wOYmDrGYBmtphsRgfo7Sg0im+zJG19+ktuq3sf6x1phEsw8dzY0OWu/78cReWqLWV7QNmvgmXnCvzk2SvedjSpTukTCP5801JdDATfKhXvyJGgiqKjoo1TEGpcZPxeSi84Ud7tq//rwr1zTYVZ+AXPfvT29kYW2oGi0LrpRYWxgMz1pDIFKXElTh0rtipA4kr7FvdPlcl8nzBaWrxAldaASnY77xkR4OurB7VggVLqD7TbBePf1Y1iMjljBpIkghhd1RmVAZ4MQObke3FMHZNlEMFC5gOrchy/bX58H3BDOhn1KZlFX3vOECsD16vNdrJoiNSceNEAAgSSW6nv7oJoSFP26afSA5+HSWQKjllGD7UFbx3jKdNZ2xrPK6y2Lfi9iOg4sja1YHbps8pxlgTnBVdLXeFUc0ajn6I7czrJOh0xbRoVPS2oMSz8tlParWW+1uXiGNacyVqcg4t5VT/Ut3YqhtuvbJoAsEBD8ucxFutySSN6hn2gj3o/nb5xsf+OQuk0HvI7Ttj4EI/OuLYr6LC133+kdX3rITY3HepMYLlis6sxfL0EHtHGZowFPGEKEMYdKbh0s/M5ihiKOUH42xyR4rZjd2CZiVCB7nr7tFQ+GlWKRZk+6Nz2z93VRwo5ZIsVyGn+RDHON4FpAFl0w0sVq8Zr28VaDhfJOAbfiFedswZDPn6T2egSm8yC2H4zcpusCAUZEQYyyhtcB9/ILI0NNA7IKhrwmJtDyNhE0Q6CEaD3eztPU++ff3eShAuu/LfU7kOYTUC5txLDxo8XCkreSChS1laVYaA1DJ6PSN5Vp3lTZac4kTiSF5n25vksLLBqcLKVoUHqus21kW/ZsQQQ8PNDRHbEl5bzcmtvXoGHoBzEPhnJRX6PyNjHHVst0aZu9e4xb6onjwxzLg05Tc3zn5F59zNW5OrpGuG1PCxSyblsYRVQy9RuzYm8TH8bOo7gmvjJCDdJPtbgUD4J5ydqJFxJI386jkH7d1jNX3Jb5xugdQJPQDKdyhn+JAsJ8LHNoMu64PHubUsfvQXRlFv9l/COBayw3O6NBfwiTKtwNyoV7PfwMspv26EYTovmV43BWpOBK8r4fiXU2xyZ5JyLUjtzBeSu0+sVg74c77MIhxJUXtM6k3PyLTILz4rFez+auP9hFD2QjGOdZ8Qx9I/xVgPJihACnOvz+ufBaBR8DKVzbHw6oj95p4qNmTsW38hCPLfwr709eYsHh/yQmCaeJz9ts1ap9SVu6ETCBPFPRZlT4+6txSP5voL5CAJj9rwkbXFdlOynhY/4IjpMJoIEQ7PkHCBBYKXFt8c4/xqGM+U4u2cmo8kL1+YOT7FI6/RUxDoAcjRCjbH/I27cvICXzcCJbZdX0G8x8DZknoBDtLKg/PCYOoZAz9qZnRqc0fLC/7Xd9vjENW7vWkdsqQuI+x59Ker14cO1sOClVrib6dChtiICddmhskloS7+uHRpVLq1sYjWcSLYbGE7koonTxeEmj6vvC9ycgVqdtDRFgWzBiT3pmHgJ9ss2CgwLIkmRreQW8NtT6sAWAx+nGhFZxlSPJJ9XYiG5eCJQhIns/VTxoMSvQpzGzpC7kNWe4tz8ccAuWbEQbg9+8VVmKswpmTp7bzziWtdoW76sLCTLb5ZelQYo2i04XI91ubxfKYsR8L8WYlNaJ7t7JHBaGS2qD1u+gpum9ClyEDii3u+5pPDI2vi/UJVJ6UoIWXk55KUmTTHcRXqbNs7WkNhgNfnWnXq+9Yz4mMj6QZdYgH5CqRYKSqCTF2BTpNM79hurjsZJQccI32crZI63IdMV6F6gE0xW5lsGN+m4golSMQ6t6mdWtdJpzbrj+yO0ZN6hTrSqP7dRZjY3hr4qcGFlo3VHQGLmBdybecUByKRqyNAvCrDV95mTE3sIekswq/aM5A8iebLaBWI2DrF88sYSbSAWFRYziIodqHkefu4Z7iSw6ETQW2JpCBW+l4jclG5ctbj/L3VHZbLeN0yvtApNdFNMUa+XPRQtniKD2b3NsPSejLqdSU24ox4Fq7qXpEF7ye0MIUC8l7csCoa3YJiN/rC6ESXwntxm25M3a+ukHR6AXG3r7jrIwdI3pcQTAap9JkGXONHFQamE2FbEJKec3vEWOqEdtztOjHUqSUxHjA/12Xi2i5m8UlsXHZrNdt24Ib60DLlizwA9mi1QSAgH2OCqY0/B0YXihbnRzO9A0X0GY+BygN6UWTfJO5kyF6W8RQvRtFy1bDbQElVG6x8usFRqkgbDZYKn78oU2bIfcE8uBvrNqG5tzt/7dMbkcoH3H314zK9GwRoSJE7jAjQb37+lSgd2VE9TSUG8BZ3OiHnO6Ta6fIR4qDQc4/1S/khFcw7f/oMRG5WbU6aHcKzPA/SMWIp4MROlfxF9Oqn56sOUWUV0/+Q/AAtvbxPaQ3WW/1YXprphxg77qpikMGMwJc25wEt0ypAIS3ft9cMiaaCrX5e+LRZQ3PlldY2zsY3DCVexoUtlbG6920QdNbYshyo19Sx5/WjXCrLH2CwDbQuvwGgDfuv9crBeq9Jt8moQNRqzbf5tCSU1o7iTIXQT3LSFrqWRrp/uipCv65aEpdRLK1jm8e4hzzSN0+BfFZZ0SHnMajMR4e3TavWfF8soJoijQAYBje48BfBz+S5vQJGHTRIjRFQKepCbJjjTC8Tcq/EBz5q+mCrIzerF956o6qHZp8tIUhjwdrJ/U4HaebdBQjpMv1VYGTn8/c1i7Cq4SoU/oivhLEKkDroja7bmCAdgIGWm1GMAyZvuWryklByu33EfvNQAWha9kfhgpnRHkv9kxR2Mjrje9vxV4tlgX5hAeGbTMq+KaNz99+D5dzHNmveybPGorFdohj9eOA4GGaokSk0Io/m5VIvf3BdG/FP27KKvpdSHMpi7iTwBRRTU+GEqa8cL1AomFDshA5tdTEKgR34WM3LTEltGa/2kHudBLa4Zd1R1SN6cRq4BWnxyoffRlCJsN+VX5v3o1t7OZzOPXaKR90vOjOIg6xUjqjTe6JzkVfiDQMIUzbOyOS7n/RA6qsSkaY10PlDL8i8ZIjipZ9fdaIyciEL0fU9F9lj5wg+WoKnKOtNcPW/IBUOmJj1w27txL7/tAR43pb4fFxrtwhNYmEMdsznYEU//flTFJ5aebgZrzmikRjhzbbatRURtXesq1cvYboj2hJIwZpEFyez344QyQyc+7vOT0OXFokfiPbBbAqio3FAuC3w2HixOrF8jBwDM8Ow5vVQZDMtwE0gxrpxUDNqTDaeQB88sk4PXvKClRy14AGOuT6XoCH1TFT7yYMNtsoFNctJpL6ZabNZNkKEEPDOahtTmVqSZXcBoiYZHL+qNURE38uqX7a/A+NQaJ1Ja9Cx6YoGL2zvlb1l5i/kYuuRyKmK6wT6cY+1KrT6n9OxCU93WYNtiRYc+LtbBuwIWMTAMadv/s3vvpfPzixLZIIRJhaEB1RDQNgjSXVsY8O1PgAASE4VaNWfbgtD7jD/fTAPTdNc7Jz7XHtRTtx3BxnI8x7Ih4SXSD+2LwHU4Y+fi7G3ZPGajItCNXAFqPXhMtzZe42YFveMOXpbSSP/pKos9wmIrO51RG3W7eRgYTiJA1yKuFGB2CHJx1+hhE57MWCJoM3ylaHGVqJpdbv7iR+3T7UCUcdL5hjWxQsfdcmbXxYFngcmh3uw4QCJkvq/XasKvRZk2XZo4a0P78XL3dW/JA0k0hgiqKngpg+AC29MUYeTekXUJBYHI6vPIx+zi5TKdnmOBTII3G9gv3gBnYzmWUAqJO+s8Lolp61bFE7sUA5mmYwBNUhPdnu+2z7xlYtwgXQ/MW7a6Hice18aJjHA6t7zM/fPhS0RMmGUDMuDFSYOytU/Eh/4xaVXzvi72TT+Rf51WOEpwxoMufJOJ2A70swaF26zk432jA171vH5xZ6PcB2h+lRr3PglnZxTlGW2PR/s6/ljhCd7fB6iIvdJpIVnX41SxWkgH9KM/MIotOfSfojI4xBB0l02rPbIHMkCFAvq7DTh18uLdzYmWcHJQpRrQRYSBhUvuWywc07htInJsll/qbC2lDJ8KoQPppiD0zycXofAE03C2NsqtmwzuK4MfzhQzKxvDBomRxoK+rkK33Rzz7dQ0023cLLvHtJGqdCcvz+80HAkQao34grhMGapH7ngJrUeKcTap28OGVR/ODJOW+IM2IeXoDzyKKF1XlgRY39g/hUXSSWyqWJEJnfVT+NmyGDMcZLYWKL/ue6sP1IPDpUs1VrbYBrfTAlEWpFUhGEZqMpCO0CoPgIOY0VO/5ZbtFxu2Tm8uS/P1nVMyGgiXcPXha2q08a7A2wwCJezbglwYmjwp8pez9n0v3Ogb8nkm9vesOi1iriF1swmZTVK1UyvjKTeP5ns6VdPwRUTOQ0dfFmzVJ1MosU2OI+/Ttj5sszKpyTfNzhMDZXKSfhDvRHr4Y0OEhOD49uUfwm5odaKOLdZ5DJbzM7nbvNHdiqGT5ff6MffAJiOKy58Z2JNfb4R7xfqp4dMosc6HA8ZMhPp3Zd48q6h8tKiX49HS8gl3OSghLquuWGi3ysWfAo95U6R0gIFHXD5vrwA+YBaq3GKrfcYI7/s13a7u+3lyzUngkoCehkDxbQOFUVQ9Mk/9m+q4owhQCbhchBxsTXF5lJJYActsEVBQi+f0wZ2ZIFetebSpp35iOer0uQcucwDl/T1y7iMBiK4FzPSoKwK+DbZwwgMWtZLbytI8dfJvRiuREecx/oq8y8WKkfMFDU8LYNCcYOkJrTNq+SY1qU0dha4V3LTKQfxCjKY9U65CHcF4UV8sgYV08+YvNjb0o/Gpe6j0DQR5KAFH/HjjwHP/hX09QFLQGacC8sMGI/2mcCJmTNPqaI9+iXQBEDBmo+RddYUyh9FbVsme8LxHiVcsGRwjCjI4UKhWelbyjo2ERdy3hpte7e3Mbg6bsmnVoNdcv8JqLk4Ka6Kqk4/mu5ZYIDtbozqKQ3JES+fi3iePZwkKvBkUI0rjd9YyHtTuXqEzUrK1pYd5xzsLYYb8PQUwnltZENyh4L+lBTElRqEIcnviI9VvJ5PT7spiR6f4h5KUpC029Cc24hGMIFVtVDCGGufujS/Licv18nGG8P2VRetf2QAnsNroHroIjV8QkTvyohKDqAvSPlKGQ+Ud4SeVdrQGREg4S51OKIRlX1yRRuONAvBESCN7jTA89mT9d1+LlyqbgXofsO+cAe56eRAO5F2oADsOQ0NsklWdkD+AyeKpFukBf5wQbiFONFRoS88vdlDyZE2ZG8fgGdAnkyuCjK5p88cnzsV0+26Wz/Mjcmt/jwGF6EO3f3y162j7ppMKSBPmhylFyqctsII4YnyMcO09OkBr90BTXm+tSCRbk9VISc0NugXNScjkw54t+jkL6+DQ4V3zVpESk3blh/hKVKyIGzOFCcrGg9F5lh170zoqz31+uVPZdoMc1mesV46NtJH1oZhQSaZ5rFooBCKDgyD755VxdwxrGncgv87ADtakfMdZIioBfA76d4nLBtj3PBO/fAonMPcVc6J3iljG0J+rW9gJJxuyzOtriRBU3AjH56T7n7PpchZJZaCBk+MgD//Fsy8HWFJ0ze/bKD/cEU/n8UGwiyBxeQYIDIT2umqO0LSZxLDyCO9nxdLQsgJGoCGa6ZEIqlZHvxeDcFMSePxRJzY16JRtaJM8fBPkun+9wmsMuGtOOej6kQyIFuJyIDvRdcqMmqMejIyS8t0KTF1JUhNm+GpoioHmu/om2uC1V4WQhvZWmYySFVY5284KMbf/Q/w2wkgW+KwbV0JQYE6sOaY7YnFp04bBWzoWU9rOFRnkoY4xR24cVMb8za6rAiHJlA4RSQ9jMPfEoiUxAFdJEmHYQwYYJR0xW1o/QikxOES8t8ahj4vhGxyKBLUGUg4bE/qmMe+OyG/EADkv0OlmRxNY809oZj6WihzYLhFiYADqRThDPcHKB/GlA8WDWN2cPApVMax+EQpqE1tWPyb8oZ5ebaxZyqZkhNTG5hYvGiACc05bTHK5j2VvmPfZKWnOqQiSTtRExGXhbjLbaQqoq2lzNPPZ3ezpgQf9BDyi4mdm8f9UogynLdY/8rYnVz0ye6FZqRlmuB9dCp92VkYJ1vFYu5FhtKUjF3TqIyz5k+6MCwiYxDph+YKMiyWGWlKiawas3isN4vGAiOv8zcJXFpCBhLV/l4HtRX0ajtXNXAGzudTxcIkpneZaKLZRfrGQibwgEPflBHOCtPGUJlsOtQi2Ed8vdTGaB3EFJismXwy40sB0PFlBtfe3uwpOmIQWCCih9dGfKhmVt+mPK5cKEHVeK6q+NYSzFmuTAJnQS5MAPlxzGqono3ZhEOoPtRZgf5xayPex8jHkyi1Oz1Y2pDcWkXCgRSaaPSY8WZTItCh30IW7HFb8KE5XO6aWkmCsX19TYYiKFLbZo9yaOCKpRRgWsM5WKWn39DRGTP8Mpww4lCo5yl9v8Rz6itH2zQTBA0EQJk63CnhQ8MhmS6ftXQDLU87lDI6OpqNKBmsLGMajappWLNDsoqopxHurfYY+ABciY903QW4cfRCt0+neOkSBJgJptasVhM71DzD8IUMt/nkGAtCj9rj5ZhZvsnt9CxUmvKakSsOtwMQgqSsMpluLTRREUThCjlT2RKj8Znn1ak1Mm7sUmwx+LarUoFfTxoKfNfkwr1sYoam27SL+jSXY09j7nVJ514HBuuPX7jfjFsms7JyRBWowVAYCi4L5CEb1+rn+dy/1CBMdQwXOWSvMjfH2gysrC+ac7V04UJ++ArpD0cqGkg+ZRGemyMUOG8Snqp+5PBKimbtrHRLqr6FLrgLovbR2VKj1DotXVxZK+6jqKydPE41x/owLfU5Xiq/En6xSevHwP8uVZOw6H2qmxray2Agn8CQmQYzZF8YqXfc89ru9CtbF6i6kU1sLVJ6xeBwc538A1oo0SzMsFBWL7NO+T9FHPDFWOhYh0UWUJghcFI/bhmsv5at8GvBXiMhAhsXm3SV/4qAZyj67TuJuWQtjh7jo9+2jf9O/TJEoDd5JtgvVxSy2uWnjh7G/4VNcH3qb5BfHIBoVFdPkrCIlYktr5h0eIOkP5qV5KABrsaifB9IKWpoQvUPSfqQFELwqdGb5BbvaA8QlhwsiO4cQ7LSO7W5mOtGNwW2iycg5sSiXhXctpOk1Yo3UEQZ9CRlZEooUNE91ZvbRN+jT30NR5w7ry7wXwTCiWVgpH6AocVNyC7Rw/voc6C+EEBQKq8PI9d9u5HnV7BdXpfGVxC3h8HqembI0+xYnTFyJGiqbQeG3MDTOpYt6OnpdCrzPwBU+LApWBtukPUbFBKyiVfSajSsUS2x2Y026AC1aR11ygdOW8pWGjutR1Ov5Fd4OLhU1sD4JpgglGaUWAIOttqDEWWEpWafCHgS+c7S13fg9pH7Pwjr7b+GbhK7UWwuBJD9hYOgZuhZO5r8pBx8HQ6SxZs5X3xvatpa0dLq9Qvyh3EWwneB2i3qSy6EBgPWfCanSxP/NGZrj3WWhUi1pz2jLpssvCK61GuPGe9PhngUGspmk6sdXMZnuBcTP2ertdPzWDwlXuJAsjsUUgggB/Ljpg39mx5PBshdeQ8u5g5fx9ZPV/+lVmMiJdJtN0bz8EeH9bwgv+BLGHp8eL4zpxwzqnisNMhmd8ObKwtjJwOPNAmxhDoIASTRJRq2VsUpp/KvWvXmpdc8W9F2OQ6GHmuDdvbbRkgUHKYtzWlpFpZCBoVW/2xTt0etFntPaEePXXSQFN/yZh7tTr+hZuPPBTRRO0+77CsqogNQUo1CD4fDzjgT9CQHWhxMvpwEdUVMb+OGmmgCDDSb5xwSIWujewcyXGBh3IYBJoBzw0h3t5p2P0XpOGUbTr6jm+MajJzd61pAPEF7DOcVCADNN/jvp/shIJWTAJWjd+kpDHe185vl96aWUKFNjF4la2QWMJ8KPo0+Je82nITfy59qH1G7hMcQjcnWhQDZ+Y4hf0iy9Ei9Z43cUsKtdbKOraI2oOrgan3ClCTMXIXpqJRjmChpJplBYo/WDzLhY9KIvl82yf+036ndNUZ8niTVXyFQnwRofudACEZKU+8G0fZ/l3yOkcYtUbX8zybNcktBMN8aC4OUJ2grJv9lh8d8UDv4UcYQjpZBvW94YMmbpAtmwfKG/5XmGGFgMd4NWXAtglE+6sV4b5CO879vyCbktSJdHYA53lcovXpRICE3QjwT/mmMfT3sZRigJ1p/FOlc3pkl9Vt8e0v1RiXoQAx4qDlguCB2j+7WEcck6MZbNOGv3oIuBGbT+9l5EufP5bD0FbO/W6tDQ3tdmp5LPLPefqjpjIxx357Ry0bw7V91mGEhjXYxJ8VZFBsHJp+LGtKBNZxuprPJC1D3kkq80DcT+SpSsFbdmRVGjCquBMMBQQZCwhibIvrARyuFNlYqvAFUeCG+YeTAGbKHu1xzAixJ1IwSDALfgLMPuEtLn+swDClmUbkwyp+R0BFl62iY4vvSKx0+jORlPLLO1gjXhSpWzpviCXDIVjb+CsbPIno/qSKtN1qMMbH/Cab1FHjvAysLuX5ZP1TafOqDD0zIahzU8reXSruul5Ri3tTy0kw1ubuPMgzj5kRlz26jnCh7TrLhhcMy4x3LlvKpRvscpgznx2z/0m27KlRbRGyiEo4No+lts7ls+95SB+LIfiPoEQgKGrH9BgsJZ1B1GLf0V/N1QGc0eq7FzJ+ZRrKZe5ZskNtxvOumSp2PTxFtQhVLQcfBAhCI6l1j+euSkdPcZV2eicI9N+FxulhZmjkvS3iWmnPOsAAIDXbWnP32gdQVV4nfwfHj3BJmKvWxi9F/LmfywJVPJ+O9C3J4o/vHPnQsRDk5UO7SsBruT4j3ZRtRv6v4i/AYaTS5+TL+vmmdLM55hmRi9YEw+vB0I8MntKrx5CwVxIhWQyw93XnjrHmcJiRRjwHviMWsLXxpxnQ48AFhMlCkObJqRX89o+D62qZnKfGOpWH6C0cMWxHv4dZHdYxMJcm+CSpYTH95TOlx+Tz5dUUx5Yy6YofwPlbYCeJ27m4zVnmJZYWxJc0hyzu+23Fp4oa7sRzKUhJT1FtqNdLaw5VYDxzvAr7sLubF4KhKv4YlNSts+QQaAONC3kKwtmsmJdbiobC5/N5airnTfLnVzciPPl0zwb0NHG7ZZA0yYYjUo4hCv81mX2YnF2L+JuPC9Q/tDp2YHmLiZYWM+Ab6XtfxHKLDydI8NifkyQ5oyBSWa5D6TgU3U5T/6ZcXjIAAywkWFn+d27x8zwoPLqbrdP9InmbPyXnbXyoXpJI0xlI8rTguCYfbodjA010sCEhCqVReaCN5mxnLzJ04LtpV2Lghw4tN/8hP5IsBeTuz6wiKHXtRLLtgIWX3EB1CBcoIOrQfgw5QWtabVEHp1hC9fvBTh0lxA3VPSLpty8agUyoxpaSgz1Sy1yugi3hu7GH5DDkHa0Iou4glI8zTtlUbr6O1moFOHWxoTzVk+zAYb9+SvQzsW6fO2q7YP9QPONKZJqdRbMHJaKpo6ioT+thJeGOEJntdUNPWALT0rsTPo6KIYCELP5QCLQZMgGCelhokI2XJ1UTGbHObF78xWoArJ2SqSWUT0oPHZr4+TYXOCRSSPbaAAoraEhEHN/dChhNz4eZ/mG2/A1OMyh8FT9Y+WUw2tnr84oAslVdzfi0//hir6Dtv74y19dKfqXIxFKOpkOkK2DD9Yxf6J9xlZB+Gc/LjKQe/5UhrLH/wRDTSQ6ZGCWhhmcZBWeDehXDUuh+5Srpe8xnMhLFV7nQaUjpbhkvfC71bi8dgE9vwcTsTFnvdvuWzQffvUAKENjZ5RjPDy2sz3Rvvfdgfoxvi73/YDPkpuXNaabddQpG61TW08nFd+iAQfWsGKldrl4nhSDlB49kbikzShJ0mOczNC6YtoRkSnW/vC6u0RDb9TNwHol5kfnqXx1axzfkv+6arxUXoi+Mysxf2yXXgzTWwOXIRtJ0xYbpK8bF2gpuQYNbrHxayDjhnoquzCDM2GLFK77eUU/qtfbJyZ2jKwy4UWgN1mVUJ0JBtepRGaMVC3zSRB+/qr5M44hA29s/YrOMgbm8skcEVXhYdYEoiIjEm3b/jR41aqH63co+mFHlPH09Qnz14CjuWWEtq3vC8SIctPX9sE6BDHU80PoCfOvMe4wLExbwXDMmI4bls561+B+Q8V64SZLqq/gpai1PAFfd9VcQxrNXMNwPHxG8/CKSLaaWoWBQxPJ3QCQERvJ71pBD7h3/pxskqc1reJrLFls02Bw6OcQ7QQbi4bMbbCU2efMTE4BWtZXN66ro0XOg44zK/PF+Xu4Fjljh1SE/22s4yndtok+tWKgvZWVWoN4/QR6/7+8uONiw0w23DE0jeUFwWeOcvMH4oH8XFGiW9GS2RuGF04d+XXl5COcw8vMI0ffmIx0dR/WtqR6CDK9s/JMkCLVlRmKiS6hvfDt/s/GRQsxMfN9YACJ7e+aM6PyxbNbAY5xayh33a3/dQMa7JRYKNJkZyvYoa+qyyXQ6RwHkI9Y8U5WnUGdLnQqmkoCNWLx45tjRhZEnRkDrBvwpiGNQ5P22UBlmbBQT2gEGkLK+QcMtNC7ZErD83UQEdGax3LDr3VoTfkpFa8MJwT3DxG3WVaaDyQgxc45D4Vv/X83AndIrYUaobykeZBjL2x3Y6hlQvg3L6C0YdnNL8nieV0tK0VthTqciAbhGxIc7aHInV3sBxSu/+3Be3dSG2p5vv7bOnMbDkLXzQP28rekXz0K5N2NDyuvEVLSMQ1IidpbY7zPR+NBs2wUlbQYCtJWtfTs5yNlJJR5awiv38x33CVQIQKuUCGk61/1SoAnGwl3j61O9+JqCX5ooQUOrNAlY1cO9B7EozWJBOlYPZYetc1aGO1cpCCAMqMDbsmGaYSaPYeVDnM1bbCbW51mkxNiLMwnpWforZAi27tCCYPlOVDr5SMfxVDli1XNGmnlmwowkqsaUky4nSw5tfIaDGlTeb0KQhYbO9vaLpxWEoUfpp1jujekXxAJTH4vbvfa9/0AqccUnCBJv/FvabKvLTNZKKdtPSajHLjK/XWE81UMJFo3xW/QaF6K40kNrCCO23bTe9RkNKKRQXfiuHuckKX8KbHUXVLQO7TKeQdZZtp0j6HI+ryzr3QujRDzXpQzQ+aip+MPnR0lb82ZqoKd1Ppx0U4jaaReggw66hOCabpEdGzOEuuyGIicIKYUWO03WhKfcNfjAFHYG+q1Ut9mcXf2i5k+vbkcRyUQzD33F2Bqcn4Xvvi1zrBjtz5XtL0TrQ4C3etBTzuQrB8yoS/OlNTTKGi+ZfgBkQE2UI5v2Cy/pyRJuK3WCe7MU8AdRPfOrdaYijXWUui+Ya7CkIoXj9KBC3m/Rdi91ga0+xBC6PjrkZGNGPmdb6EK4TFcrdZRxT2LonMoG6oacPRYBG5DihAQG4cqMdGJn8Gv6pW3u7qvyi7IjG3BwPUtt2tgD06sAMMGjCLb3KBEJPWF4jbMB95P883B9JHsLZMiB74NSuKphds6gwu9mpBjggVwWVBKYs+HcNBYQgycDoZFqhwBn5PAqMgWd3u5YvJICdYPNcjiqek7TNFh+XyENOZZMaKI1YUQdafBDQeBUpQaXqoxPGbS0/x6Bna6Tv+hOhvzIv34kw7xjx978b7IoagB1cgvYjRQr1gTq2HUM1JnrRLHDnJeYfJckVjRr3YhxzKmUIu9YGxy7dHFM3tGHDGN67luHwl5SGh+s3FsS3pfFhbx/Jd8hIDlm37fyv2YfztC/9miQAC//hNDbPn06vH+emPhFZrJ5x1s6eixpDt57GODg01U+u8c0ylC85QZiaTZYcq39kf4YO3B3de9O4m6Q2GkCJ2zXqClQk/IGLmk5ZOSpCC9StIxF82P0lv6ULskL3hGAy6fg9EgFt0gHJCw0xNib1x5wT7gUFjjLgsAg9+vUS8LKbmnKkp6jYNw/Cj4xfSahMj0CykrjRx/ovtIvSku4UVuI52umCsT/SY1CWoHugugD6F/LIhfItYLrUrSzRP7sBPL8YAAA5XhluZdDpdzGMOTDZWGmCDQjblPBaP3sNZTAXzCBJ9gNaF4Mw7jSnx4N7luCHL5qVDASbT+G6JCsChAN0RpOnzfnY3aV5rv1dLoDZ9+FdMG+48Nk1WNpiLzn0acBhkCJeVHLFDRK6sNraVDy+56Ymzl5xFcpfWDoDnX+pQkK9G29+i8/wQc8r2LvmZgrwWHYpgxveuBvRKwN/QZCmj4byIcnF7NfjsTdCCQct7EhnL6YOJfwmsaXhE7XktkGuwr+Gbe34c48pNKUMI5X+y1Y+fE0e0UTr8YzDJZ4MlYsh40ptYPYvP0jgPzGM0h9PbEKBa0/AwRNIaKpW7BSzsII8WfoSsdb9lTvu6t+tQPOPfyy0Xn1kZyBjveq1kqKRvtocNYsHVd6vCYJH+JYE4pKEbCAjQZ3x/B/owyo+XKhAyr2W+uC5EJsz5YBbps4DsJq5JbO0/HeQ7IzH1uQsKW4Bz6CiByOtLRxvoQiGBlOCjSWp4yWvDGPa8KHVwiyIdXaFL35zQHjJflrJ/8rJjXrC88MyiIgWXNl3W9cntm6ApGEv8k0c+gMEO5nsW0UvsnSR6xv/pKRcfOiDPgBD8xCr9zmXQg2AdJcETIgM2k3/V6WkCT4JfOFAWsLK6tKA4wWeuWeAPB46iWb3fTW82plLi2nt0mYdnPJHCjLCR/i6ac4afmtQ8DVmBN47+F+kPteVHAQqwj246WBO+ffBsn0aQBU0+RzhV6BRkiyhDiY/iX7dw7oLFY5IyXlYS31q1EVR+HrnjrOyIIp+xXEtO9/qmIk80OFvgUdeOdr6yVqOrxieiVvIMtMdx7lYPLF9IG4kATNn3ZNHzdNBYqrJRCD68xoMXn9Y+g3cX0JjQC0qzemwiep2IW+jcLdd22x/2Ejr2+Kx/Wp9CwY2Qxz+fumcSyrSvRU2+6RYgkeg/CYQo8qRoQTQ3ILm2EDj35iupBy4SqMPXWu1EvM4/q56KSo+v5hQDXXTPlK7gaW9yhJNRPvk7UwzjWr7wQYMNSaARg2LGy6OW6Kmt01ZODXFKuYQWnufX2bvEmkvOr2kASIrm5v+oMKJcVSgsiP56hxmY02cmhhe0kUXJWeLlwi1Cj4wJSLIsJErDSsXebkU9xYqm1ra1tYcECVfqq0WZ7JwLGUbNzbUysRk/aeBIwGD3hv9wNJZgn8+lUVorUWjQVflhhePmYkiGBDWzPWFOQ7UfayktDhhBG5Q/dW//5+pmigOGKB4fXSk5dUWJLZv5rg0ZAFvLzGGnrP84yhDoIB8a/JgXboim3T7Qh1LJAfaBxBIV2cbYbFhQUKmzg0vdiCDVrkPJi6j0NtBSLLKxL9O2UpLKRQC6N/rTtHfmQCGhr50iTrgIl0OO+ub5NjIevaOEILD5mwwfGwRQZggmnTz9kyxCevuKfH5jLGsUGG0TiGWE/XdqlFOVVQwT9pnsBRJupLDcJX25CjFqoQuzlcBlIHzlvE6xYxgiKiSkdYwoqDGGAQ/lugVmn9OpMCep2Iy7/s3OFZmpOcMBQuxKgQLy+zpnYRMLIRrzjBtWHYpKNFpWjKRVdt4CYJE0L8srfu4+6Kghe276hFdVVdRMjVAldvhJ8RzgcnMKf1InlROgh6vGirMi5GZTk2UxWLL4ogABmtAdFGClBuK8RcPyrBtICQE8ifuy3A81c700RE1wWUq75nznQ2oRNp6eYcDKCmMvoyKp45XoVbXZ60ENVirMnj3nXUpU6CA6W2fn1tpFpBS3a19sta0wdGc7Vsaz7PagQyzcvGzc7w5egqVzHZKDIKl4bybLQToE6JlYfbIRDQ2V93R7itltEaCbK7BSnodgXWkg3LastSmGkoe1EzFc7PJEz2A2cq+2yjq2OJ9Aw8t2yFtGY6RJk47fZInYcedK9v4QgtVhtpxKs1niYASZhzUuh3xoMe+dq1q81GORiy4KvNrWvjQgLlFCRL24e0c4dgRwrZyi0+/pWLr4EkdRxVLzFjMU82yApcwZ1VttPNMwMKaf9kM6zBXI1KPb64iKbm91jZwDcp6PGQ5lQiNU6hRma+eCc00J/V3QRAvusJ210xH7VNWAV5l4Up/a/qr1SvlA0/qMBicPSiLEIeXjccN9CRRrCCjMXnWeJIM7yTzN8LMyTUSRDV21eSj7xFrZow0itLyWd7e0DCSow9clCiPCH375uFUZV7kwypaH1go10gP3pe4IXEk9jTetRjQkuLhIGsDaBlBCua+re+j/e42ELXLJhR6Xn36VNKUhX+I5AMZU8CM6opdXM3d5P01zCfdkqr5D4EAOsggkgUlCORHoyob6GKko/c2hfbbBvH1D4uCu0NcVWIyiZroXEjhHOa5leUA21GrwlGyWhufJds8/2z5ruCXlKxIOc9YF6I+jqa5NJpcb0YxOUQcD2Fr4P/E/bCHlOvEnt2ju+JS7VyZFbw+WpeUyIMcVrSgQzjYGurf5eNw4XdiqXba8tEgWAewniGOR2emGlN3Pkp1/yyRMnGbkxDJ8eoWw5sx0lq8Xa/OMJ/0t9TBP51g9JAbXlaiox0R/NUOBRp7APAye10o7AqI5U/nS1Md86ALYqijonzqh92FYNVBb4fI2zxh68UDzO7+1QxBTSYtf3wiQ5yzGqmsBwtjYLcPLSfywJyVUbudF6xIKYwxvoxRY80VcZAr6nRN+35KDMVLe0ZBvLqeG2o3Hlp8SIhLNgs/3pwE8nePwdNTRM5Uqg5Zbh3Ie4+hVt9vbgeh+kwcCwrPdGsgNuoSDfNK86dNicjLz46LMpNqJHqIVGK1yLaUCJ/R2+e2AsB0gJ41GSjCfyG8H2FnaSSEVJZlKfBNTGJzeZVs75IyIIC+bJQsXyo9MbzQJqTpq1QJaezf7X1OBB46+RgyjYDnKR1i8uZbUJJMVRW25z14j5OfzgyAtSsiNBLiQn55+TSxcPh5SzRbit0FbHu5arLp+1g5BwJ0DT+yrdeQxPRTNM4Fq9mlpjx2gdbw3KVCGf1U98DERAsxNXFGSqf9LSn1yPWF+IdEJA2oL949PrwtJBSJw6Ri83rl72zyDu2DXdeN02/gh+H+pLLCkkvPhiIeQB0PKR96UUCd/ov7XCKxuXLZ2MzSN0EJj4U/YLqnHWACoXMBGRnZxi/GVf/QqqYw79plIPfd01B0XC2iJLI2fMP89spgT3EnQcMGJY+sqBzT3EQipidaA19Oxpii3+KRqb52OivEHxpyJ6ZA+gcpD0SJSHHbsyVdMS3o6arQs8+T59mrw/zq3I0PT7ihYkPKeVxRL3c8SYVO6+zjKIrZ3sZIImSn/EabYp0VUycyF9jHBjdApvktexNzlklxmT7+VOwq01l7yH/OfPA/vioxAyGwBw1Qsn01LIhIpgugkxv34gS8hVMmnobtWVYtgFxyMPzlZ3OaHMO08VpPLs744xcvWzsOr5kw/SrxZqgug7yFTrEQHkEDJcnFsXDwDzBOfxDwctTFV1e6ZFEylkFxP/xD+3GnynayhH5iwi/lBXInEFQFCfguBG85Ps1MTE3k4quMGOFKNlBsBBxgRbgwHJZ2oI+bJvcV6sFVJof+4nJ6wmMb+1aAFuCod06VIAJn8BiAUzNtLomMoAqHAtDISeHiUImL4+46lNCjWozPaWPV0h/jZ0q8WohmoIOiG7EuEMipMsSuXl9rfGJnnjuIxpUFspclSWIOgZvNgCuS6KC28PISHiQ8WCQnkVp260hHH19R7pQ221iMahSVD7HbY+9S5c7y1R3c0AimVvmSg278HpmB9hGhTwwaQGh2wATtuS0E9QyKix+nhJqDxiHkv6ENzbwH4BPlKU7ievxKZSzovUGOADMOAlwsd9uyYlWPtJS99sSsUAwV0gh5Bb8VrZAFxIA2K45tb9agf3sDcXzctbSstcihBZ6HiDWddO1jIqblNzFnD0SeDM9Zjm0/NVXXIj13s481rTI80gKFODP5VucXmzSM4OA4QUeW5wws0yOsYEcJ7oMXXap8TiJnF+XdmXlxTb3IfMUuP837DMer5B6+h4RtIAVHMy4Jj1uyxjRFvV+PhA+BkGAGdgCLyM2hufO6XWU6/XJTupFMYUzsXLc6AAPeAAAMXrEDg4bGJ4ztwt2jJ2mL7PId3Lpf7e9qVeemO0F59MO/ms9xjgJjU+1FoKyF0zn7poLcJCFjBLDHtdPNbrgZhNbxULg5PlJPhkxY07UVnE5/ZvtmkcH6JUzf7MRS9FXFt8JArOHc6MTLg7FNexXKJDeRsqPLoJPnEfoS2H7xVi4PWdvWqRqEyTVHw4F0CLffgS4ARpvstZzEnz2EKGTbo2u8uzWE1HX5D4pNdiLid6ZDEsflK3JvOPUeirQiWG6b5fEYjUJ7w/cb70SVcLST2nuibo47pPxwz4q88GHlgAmb2CMgJtGFAP+i8aF5s25hC6cd1d9g8j9kj6khDeLt8fh2bHaxas+JlKeyD6PvZS3sVRV5HCU2NmGER+LiSUjmeUcuPWV/PIsPqsXnb7Dv3jBf5NVYlS8dHuzwslD4w+8fCj82VQOszWOJWoJuj1CfVmjT9OcWf8Fd+OjIQojCt2RBH7Z0CTeTS7HUaD0g5B25jwNM2tDu65uTeh97voIrnbtZm/U0o3ZZCshIoE5zmkqfaAQ5HxqCEptn8y/NCS2FVBsMC53WCScPPEYodKkzEqv9IKITc2npt/RBzA7vnY/gWrjA6ltGssPu05rc2D5Wwp4SZtS5P+FR98zW99fAKwwpxoC1cLdF3FMeUecXgmXiF0OqEhSrSho05vPCSihVGYCa1tAOaIqUaURlMDrvgkxeBjQOHrG//HCGD6PJeKBVQflgrdImbJT0sm6XT+awhymAqwOsrGhFzbVOYyLaO3++0CwTVD/btvdDPuuFakd7PDzpgIgfqqehlyzwem0eY/L5YkbwyTN3WU+Uxw8+5HG/SqMebaZvHjHXRj75GQJ8k66zZs5eT29RSh5/tNtzS8u282Iw7TNGD8psjgH7k63colp1zkebXaedUdtVLTvRa/tjRdYilPJNMzFT2Iei8TFOQO8FVKpV3Okus0SdfVX261vOdRjwvp+kWNN9C33c8JdNI4wSBmtzKnVpmm2r9ZvSc1zr56PBJ3EC8cCYUPh7H2Rd9OQxpjIfDF4dVjg3I0+Q2JSCXxYi54kvmCQ6TKLanlAi/bKDhhtKWnjPoAiG7Gyg+MirE/8xvtongsPWPRsZWosqx1sBly51Crmz+AJC1SvcWgFia8VRQV2z+0ByxWIZnrPJ+M4CzGJvJyezTdxIFszYIkPShR1qSdOaWdrxC3iMnAU8E1+fZB6ZvE2lFZtCykuLCdTzSeyuURtjYCyTNe3yGGUADLYX087TUB7xXU6Pet0wXpOe1hbCQrKh5Ivfgj3dw51AH/566r1B7X21FAvGThhf9WEgLjaC4x0kqluqQrR40LKBrd73VEeIc4nl1bDZSvOguN/8CHQ173p59UVDE6PUOgoQPGW0Hqog7rflhLt0jBOg+tORxYga+94wxflQHEmLW6OhwK001pIpJ1ptjWaE6AO7WTZussb6PVcKivUfrrCdasK1dgGkH4w6b9GJ0upMwjis/bWqdDzYkV8IvbkqVpkRJeIwkp0HqUMuhOXTJejzn67B14Uxxa0s5ry46tE4zO4obSJMe6KElfFPRNux0HlUHLnFACM2BQEq5+MchPrCPvREIlFPFnr9LXEp23KAQmFHmYNMxzhQKkU5ZdaqI/g/SxSY8bwDhskrO/SR2FzSYD3YBprKzABz2Sac9g5UND2v6V1bjOduUn4SNR+czPPqhKmVfF0HdmTKGLdMQFOjA1ZmiUKW+S8ehKEF2HOWwKhkL1EXaK1MbOrbWU9AtvdH6ELOCaNx3GB2kv0dPLpozfb+jWG99hFTgYxEkwRVWXdJLLzx3Ul1ShyJ7XFPo2utRfhe/1fjjOkyHHK0XmLWQBVmyrfRupMx1vnZJcdp9ym9rfrFEcjl4xiUez4W1fmnziauoP+fGLaUk+HwYjSZAivOXzdIcgwFhEfEjZ4uTfwuK9bWxtlZksxacB8yI15BE/dNU2VjBhlz2j0hNUUgqOor1+fpxk+3Q1zfcL6Yzf85m6x/jDlaTELfE+LEE0CDSVBKDx6c96W8RnQauYjJjP00TxPgJ4Hr9Vx13I9+oriOgt94s5Jrj3mUYsZ1Ybzu3yl4gykUWwwLNxVHa7KgaICCJCdXBbUPemttwQG1SUQpzPeo6gVEk5ao+BfjxMKFkDJdMtaNZxheirNkQZmJJRtRCH/omsN7cgon8hA/q5ZVfs6fSCCafEfs5wVOTQVsHV0pH5ELkiR1qMrmpq/jC6HWVcPGC7vdSXatspP2MDbpa5RECdXqV8c/FJ3ycbfJ7WBBXaQUnw+U9lLeUkiSB3+EvAEMCnFD0P7G3wwZxvns+VJHUUkfduyEraDNZPKk1yCIlLH29bIKZXADuFFcm6p9yS2PagM7UPlTNBUhvj+bEN4yrgjIKTUoUvzV8WHlwqxWgJRSy38G4pvAiUalqeF3vBF1trvwuxHitLn2KKFGj5uYcXlLyqiwPuqH4O66aByJs4YzwIAjftZNSaZcwnEgCTjK6eU+yFfT/Qg2Kx1PSRN8sIeQmBxaZmW3CUemZtezZFOcjBuO2RVUWQQk9ULOOO3GkupOyWaf4oURRcPPMGKzAWyBpHAmmVwhUmg+DMgJCAAAAADfTLEy5QblSOdn1JH2ILllc9XkfwHPQWWNC0FMt9mJTJ2avimq018M8W8j/zTBmLVI6h+jlk5tFZedCCT/XgEOFdIOb8BpTVYj0UaJ+IyQKIykfcMl8fyKdDeh65gc9v3p0KCiiB3hNNZ5Y+BejUgXSMSMtcFDMX9453qaBpxAXgGyQzMgMI3fp489pQJyXRwvTU+Qwhqj7CSvXtF6ztVkuPHKHf2MypNyGrl7z33tcwTEwmzWeTeCAl2+fbZVP7IgAD4PrQCLWAAwtxU0+O7dHwpBudfHO4w4wcCdVXXtV9CsBIfj7tFjzmnoQsCMpDOKDRzzW4V4i8DyilVQF0wv+Jr++bbm1EiPWF46lelTacnrYOZKq6Jiz6aYKm5gK7kePyHgT1/5E3W5+NXINWAl4bvbvhKZcIi8JD+uJwMyb8cX9jmX1XM5Ms88AjwUv84qxhXgJruQwQaNZN12HeDaMM+AtCUKuPl4UIXp09li9MUT2+7O08oJd55FRf7qAcFbg94hSOoNTpT1YKdO3n7Kxnf6NDPE9t/WjFb0nnNOPeQef1jdspLNI60LNV0Iwp/U6gDQPJYDmA7pV65UycICuNzaUjlAxKkKTxITJy2+FrlF2er7Skh0K4riJGlS26IegRJjwzRfJWZWTfLeobw9XxjakV35+6cVGAg5fUbyChVkYxPgqUMSog3Gqc7F41swoFG2wCqWnxLw4wfBE8QKTRmlK8g0i/FiPB7IcHG3vIkhXXvpHDNAOaDJ9O0aM74DLE0KqbElcP/KGoM29Re+5Api5Q6bak+eeqP0d3Y8L+urgPoaB0mKBdRj8jPlLH31jaISI2eLHx2DFwru+rhyQWZAvashr5nK5tukyaIhWRzb9tc22JNB8tLDODEfROAnJYoSfMXiQo9IifNfNTHSwiBLcAs/9cJYAWVOXgv5NcRR6Jh71oTa5lLNSEjbiI+CarCQxJRdLg5tE4EMYtpDGW5JSdUYKkPuUjXdACkZRgxgn0gSc9A9Cpmif0eV10Jc5HsXZK5ZWCUoCmBvlWLnl38KhnCYSSWDzRWMQRgunkmfsORjrIo8BH31uYWsOB547kruk8EXZUihMZJ2Dm5HhC7XnclDrrSjkj+bcpVR51tc/krewWmTksi0EIXcS5DJdZwIyupqyY/STmPOqohGiJL7iJOmwph4jkYq+XgQVvDtuEY1m9D9vwXt3T/4FwhDpr6+p7LYJnbagP/0ju0+ZISFyMAV6I7IaB7FoRu57apSdCcf+zwjQ1ydTbOD6BrwPNfNlEctJt2r+nIRihq1GXQLFQoHbvOFwWRtW8PJQPxjFlPP413v8TjuQCr5uDmrnwYG4z88JRePXhIWI6H+yfX1N0qK0AIpZew0fA2FxO3yrXyx5Kb4BxeFG+UpD2uAQxZX50j0rBQV4qsx/wKKoQhsPZ3tIC9T+A/YQt8Dg9m49n+HlHT1k5rbWH54AQ1ZNR6MjE721f0eT+BIEk01UA8A4vYLCYDQHsQuog4KDo4qp8SOqR3PFwDtnBKYd6vd3roXRhpFmAhZWV0cUj8ZRqjWgyxn/akM0iUUOKyyFtvdr6AA7efEzc5rZA9ZR+n6B8eTpPckBSLIjGijoom4b0Ta6UAblpB4oENmoTKOCfIzWFEksK/MyRZz0bBS4qHPSEHMiTvNb5mYNdiPqaJpAeX/JB0Cw3f+TiznR8aWyi+oOmrNlpxR3ov3F2sPXn+n2YgvMhCj8S6xMkk3GMF9EFQAAAAAc98qDK3EOVRrnx9ziOKfPvZ/PfOWGIU9AIzr5nWYu61MzfXVEZqL4jznddOJKLXpoa7eyPqCuz2MUGrHxsK7ycDn7YJXlK7GvKMbeHPwj6YDSjBLkKcgS/rJZDnvz1/R7KwUaG2gneZF3l6sao+WfZQoVbHdyj+2IWSkqRIjayuV0G5CW05RfxNAIP13muejKmNj6A8INKGcJOh+XmoSusF1vvFR4tZ2iRTOAxZbIYbMBlFfe94sSQYotypGMHf7lLNMsSOl5JZ3RK77wKG6RRT4NfHA00F71ZF7LA73DEqzmLiMldqgK7gkzfQJo3UNayyYLmox8rrftWwyhTTI7tPhHylj0xqqiXKQoRHqmpP7i1YAtTWWLZhuglI2L7zNQXWKbJ+SSp7UHtlEKdC8H46LXoRBwRH5xcsDTrreIB/4CpPUJ6WMzg7hupJ40RTLRRlkL7gtSxCgVacMqOD496tYCd52+0evuVObzB66tH3Nxbw3//32iZaSVqYyI5YX3iPLdF55xbA38iTZOuPcA6aydUzT2DZMPMqk1bKB+MAZ45QvNh5W5GnoguvrvBkv8Shg3B64R6ulCJ/OAPeKD8uAj1AirevZq+MJ9uGv9NzigIUcHaaAN+22I/JcnPcRP5J1iB61l6sWFXOgsu10w//2IcfhTCKxJA5oN9s4bQZLjcVKbZp48cczIFzHaHu41og3BQJVoP/qzoo5XvfeKNmDAYGsKCzbfgvGVytK+Mi2/ltyUpphF9PmYM36yRtqGltrW1W2VyNpRk98kDYyfT5Aso3e/s0fOxZVTSvwlNCgKvu3Y5l4+K/i0E4Wwxz6kQHuAaX3sk3ajUJ5fOAgWzSTNMxrzmA/drUGPOcmW73KNcq+XpjNTjKI7LvkKwdzywhmG9ppSRpDg1HHO2QMxDF0QoN8ntm0Ue6UjbT/fCYJsD8/xthvg+cmPDua/Xt1ckt8NnsqQvFy3uR9vTUYhen+30uoU6+bYNcjR7ySNxjoEXJ+Jn2gOaq/w3zjx0ZJqySIP/0EHwlu3sqe1ppX8Xjk73GZL1ro8Ep5xvedvri6BuJkoTyVj11QXQ1L3DZFSwmZDPulUmMWMy+gxe9j+HVodkaFasCY7r6l3y8d82Bhv1qj5Tq0OH2PuXuCNK8pTZ5DnLEiM/y2ISW7+fBGV3GM+FeacFK28ICV39UzoVvGPpfyMSZHrQDz6CXD0OiD8cqb2IKiFuBv/GKll57fcR4x5uzPATTFW6I7PLg0bbgcF8yDlhjgbL8ep8zvs+IyuVpZqlZZm9Qs6JYDormVGYs1VdPDWOWCx9e5PJiIf0ix12ZMOOnb2+o+KJQGmg9rEGZE+OBRnJu99WxeKWXCus9necQqfvSu6TNwHbczz/WAzvoJe+OO64h03Y1t0/c6MCxCs+eO8QA9uc2BQzd1HAHu6yf0jryljwni/2NGGkMp+e9IP+8rB/YrfZqalN9prjaQYgAABKdtgTAAEDQkFCFMUTDW3BbiQHiTf0zEQDXFRASCYt63fdFYFiadgI06fA5mb7j4+xZE4tEYZDOxABOH5oAxaWL1ATnN5fBDNbN7lUVD0PAKGbbGras57uk/v+b/dUB4vaOtokjXCEESroEeE02toK4NfqhALCdRs/YXvSjOcX21i+tlJ8sex0wB3RCvpNVVc7sttWCmu64CHNcO3g4JJDFkBCVgMjq5JJljNbg37REylKUbgGGwj6A5PV5Lflbuf5t1xXXDj1+aqVAJFiDvjC/Ma2fPuvRrCbz74F5rfOR7LDyYaiY1ntakoEWmewRG9d48lmqe/j1KsTMIsN0rb21TA6oJvRAMqS+2NCNwMMtpNfOtYFZTnUr35MZdMvdEDmjU3ZklHZh8AcfGEiXof8298Bqn7bhqKfg32XtmAcDeROfsdY2fZPWyY5e9kG6tM719Ed9Y8v4wFKDlD2SIocJRoP4aSlv8Sz/OTRqGAumqmGs3UN1FxJQNnIjngOFB4H6yp1I3+8hEiQ1oo3Xg1RRgA4B4BMz8jma4+/W5Zv3NUJNhD0t1j+2Df1Uhmd/02jEiEWLz1kDN6i04oYBqLmOEmtSI+/8PidWw6ydS+M1+hLzmh9Mn0pqXJnw/SD8CgCxXT6stVFrIpUfRVsU3umJ+Kbddq3jOXD+OZWRushBciBmY09MltVmDmenEpKu0rZrysTF2GKN9wl1u9AAAAACZRvmgMWi4WqogLFiu+6K5Tg1AR4zMpIXq0n7IfK/9tQL2xwLACHCkS0qdFc+1P+Ec7G6WLWkl/hleINRdAsuQ6zmJnkqJLqj2aFR6l7uC5nu07zTgkgy4DN7ljNaXYzVg/TThoWs7ZCJ0zLfNMrrG2d0Y1nPzTlkoq2AlPuWw+Tma9kTifsZN5or0U886YSH4MyBcu+whOpEbJ4rAy1VrXGF2GcrYPy8YQ0y2EDKa0maQ8wzZWs5JrcLY7ujozcGMq/Yg/5Re4tZw7qS4WY1ykSdQRI34A49Wh8jo9rIS1T+FjkLcuTqVEpYqL+10sJgihrRbSJlTD4vZ8eMQkTAwoS3mdA1mbW5eSaPa6sRrKXTDCC+GlRgLluODsDn9i4kI/dvRZCs+84dVs+miEQau125R7Q/IQfC1q5FBu2Kv4w5GlBd45+kxSLTENEO1uYYCiB/wt1EBMyAAbyTsyDaQMSLb4h4rUAjopwlV/neOxFSvVtA4xEYV5G0PD/hQLdZ4A0H+vZEnBKFYUcZWlvUmBgO+OttZz3A8Gn2qD4DVOYlE1lUydGMeGZh9Hf1n13H/xJ04ghWfrlFWTk3L7sbSCsiGb/EZQ9xoEGYSazhTOq3gQvQASmKym/S+lWae+cp+DojFtuY7mH2t8+cJL5GY4RBVAhaJTK5pNOljqaXih7rM1cHDBJaLZWK88pFWHF6yNBrtorIAhiVsVDOKfb68WcMTVCaqQpqG1yGRDA79r9T/Nuu7wwCRfh4oT/x4UOGB3h8odgtniCne8SI44X9zJOPOTV+A8BCLT1stAl5vVca0LtA2f8ysbmU5tQ37QIBlU3XBFMQ1XS7Y1e0QC+PUzDuHxfcgtkSM+RB9fh3wjeQ3qilvNVfVNIQjOYP6VfWVDZgPsXVFds984zrnEMT7Hb1Z9WEx2H9vml+wIMLV5GmlEdIzbsPKOoXy3Jp4RmYpj5kBD3z3veFEf7BtauDBMOqT7JC2o14yGgNRoW6xwwR2lOlt528fA79QyhUh67FSDQlFdnFCgDxwEf4PK0WOBXVMqWr6bwOeXw53XP0qXtgXRx/CFDoZ+3OcuqxtYaf56reIcL9CVbARLQTwv1b5AWLb4e7zTDam+D/20W6k8BWyZ0XTH1SRrl4QdsDjo0aoDgkwoxFDNP0MIyZEZlKgpLxvqIyVweTUT3nxz84gSWpts9EnbpmCyVUbTXvl1bkDtTdvKsJ4JYaLu331GnWUz+/3/iy4YiuccbK2vFyfD6ejOibcV8rEDpfyDutQRgzvwKtG/lYPJSe12biiSUtw2TkU7Dm90Jy+JmjBH5kLMjDHSG3SMKtsqXfhV5eh3wvXfxig2azvuCGJv3xKv+bi/sLEnMn87fhpig4IJaDoUQFJy734JfnLWijosHy3qWdhBJSLGeII7qTisvMv9U9h5rYMky5jVF9r+0lSH363jLphcPWFQ/cAADjFZDIBtBraHg8gAAJ4y3cXcB+CJ4UWqu864vxeP4KyHocEu2JJ2lrrmPlg4lnyJI57jL72kcKvgbxmG0lfamGrJtNzv8ao0iumIunotGN31NR5jTP5gAWXoQXtuaeViO7+3Jy7NJpDyKuURy6XmQ2kuSjS3mdfZiEiZxaywhdSKLvAY0xnXwEBfyZwLkhNe2cqqAIlAJXAKdwX0I2Tq0QGSuJJ+he/PNxw2GttlzhLZcYmcQhCo0M1ovLI29s/0yoEPqA1eZLKpDLrNh2ygk0+AVxq++MdAhfQt9v46aYrg22fexF1wpOj2H4Uf9wqwLQ/3WOImLOOCxQY4bRtCGGkXK0Ao/zDH4W8WSvTEo/leTURGVOU3IYOSIB8MryVAoSpn2CD/dhGQDFo5K9+xEozCnZqbLnmoQYxXwjQvS6aUq+Zp7DcTkXJmKlCJ1O8KA3watXjN/7XxpiVMeuoEAwVSpB881CSgvVFVxXTLAhKzkwXNTjELy5qCHCa6tWRhlMyaV2z47qjCT0d0OghGQzzDCQlhi9WXmJSt3UcIaEInEeyd6CujOd3mGK6QehHX1NrQNcK6YErFssl8iDqDjUN5N0wGxz2AmNq8U4aiGDuAFVv6Cq9nQ+2VViFOJMAOjEMAAOkHfRNz8fFuUo+2FHId0QyZ88EJST9exber81BAemadJv56YlpE3ZYB/m4EVLL5u2XJgAAABHhu7+BuYAATp4CJ5uDv+g2jiHk0CCBmW8Y5MUCZo7LWLAACpgAbzSF0Ygs6r3bAHGIF7ZTwAAFITjFAb9AAACXcRDRE0+kC2B2hDUIArfn5MC1cMAT5rwnnGkRTmuw7uuG6uDgAAAAAA=">EXPRESS RUDRA LOGISTICS':'EKTA TRANSPORT COMPANY'}</h1><b>FLEET OWNERS &amp; TRANSPORT CONTRACTORS</b><div>${rudra?'HOUSE NO 411, BLOCK-C, SECTOR-XU3, Greater Noida, Uttar Pradesh 201308':'H. No.-137, Block-C, Sector-XU-III, Greater Noida, U.P.-201308'}</div>${rudra?'':'<div>E-mail : ektatransportcompany24@gmail.com</div>'}</header><div class="serial">L.R. No. <strong>${esc(d.lr_number)}</strong></div><div class="top"><section><h3>NOTICE</h3><small>The consignment covered by this set of Special Lorry Receipt Form shall be stored at destination under the control of the transport operator &amp; shall be delivered to or the order of the Consignee Bank whose name is mentioned in the Lorry Receipt. It will under no circumstances be delivered to any one without the written authority from the Consignee Bank or its order endorsed on the consignee copy or a separate Letter of Authority.</small></section><section><h3>AT OWNER'S RISK</h3><h3>INSURANCE</h3><small>The customer has stated that:<br>He has not insured the consignment or<br>He has insured the consignment<br>Company ........................................<br>Policy No. ................ Date ..............<br>Amount ................... Date ..............</small></section><section><div>Vehicle Type <b>${f('vehicle_type')}</b></div><div>SIZE ${f('size')}</div><div>□ Container</div><hr>VEHICLE NO.<strong class="vehicle">${f('vehicle')}</strong></section><section><h3>CAUTION</h3><small>This consignment will not be detained, re-routed or re-booked without Consignee's bank written permission and will be delivered at the destination.</small><p>CONSIGNMENT NOTE NO. ${esc(d.lr_number)}</p>Date ${dt(d.lr_date)}<p>SEAL No. ${f('seal')}</p></section></div><div class="address"><div><div>Consignor's Name &amp; Address: <b>${f('consignor')} ${f('consignor_address')}</b></div><div>G.S.T. No. ${f('consignor_gst')}</div><div>Consignee Name &amp; Address: <b>${f('consignee')} ${f('consignee_address')}</b></div><div>G.S.T. No. ${f('consignee_gst')}</div></div><div class="route"><div>From <b>${f('from')}</b></div><div>To <b>${f('to')}</b></div></div></div><table><colgroup><col style="width:7%"><col style="width:39%"><col style="width:34%"><col style="width:10%"><col style="width:10%"></colgroup><tr><th>No. of pkgs</th><th>Description (Said to Contain)</th><th>WAY BILL NO.</th><th>Weight<br><small>Actual / Charged</small></th><th>Amount<br><small>To pay on delivery</small></th></tr><tr><td rowspan="2">${(v.package_entries||v.package_items||[]).length?esc((v.package_entries||v.package_items).join('\n')):f('packages')}</td><td rowspan="2" class="description">${f('description')}<small>Carriers is not responsible for leakage &amp; breakage</small></td><td class="eway">${Array.isArray(v.eway_bills)&&v.eway_bills.length?esc(v.eway_bills.map(b=>b.number).join('\n')):f('eway')}</td><td rowspan="3">${f('actual_weight')}<br>${f('charged_weight')}</td><td rowspan="3">${f('freight')}</td></tr><tr><td class="invoice"><h3>CONSIGNOR'S INVOICE No.</h3>${Array.isArray(v.invoice_numbers)?esc(v.invoice_numbers.join('\n')):f('invoice')}</td></tr><tr><td>Total Pkgs<br>${f('packages')}</td><td><b>ENDORSEMENT</b><br><small>It is intended to use CONSIGNEE COPY of this set for the purpose of borrowing from the Consignee Bank</small></td><td></td></tr></table><footer><span>Value of Consignment in Rs. ${f('value')} ................................</span><b>for EKTA TRANSPORT COMPANY</b></footer></article>`});
 return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(ds[0].lr_number)}</title><style>@page{size:A4 landscape;margin:8mm}*{box-sizing:border-box}body{font:12px Arial;color:#222;margin:0;background:#eee}article{background:white;width:281mm;min-height:185mm;margin:12px auto;padding:4mm;break-after:page}article:last-child{break-after:auto}header{text-align:center;font-size:13px}h1{font-size:34px;margin:4px 0;font-weight:900;letter-spacing:.3px}.meta{display:flex;justify-content:space-between;text-align:left;font-weight:bold;font-size:11px}.meta span:last-child{text-align:right}.serial{font-size:14px;margin:5px 0}.top{display:grid;grid-template-columns:27% 27% 23% 23%;gap:0}.top section{border:1.5px solid;border-radius:10px;padding:7px;min-height:132px;margin-right:4px;overflow-wrap:anywhere}.top section:last-child{margin:0}h3{font-size:12px;text-align:center;margin:0 0 4px;border-bottom:1px solid}small{font-size:10px;line-height:1.25}p{margin:6px 0}.vehicle{display:block;font-size:20px}hr{border:0;border-top:1px solid;margin:5px 0}.address{display:grid;grid-template-columns:80% 20%;margin:6px 0}.address>div:first-child>div{border-bottom:1px dotted;min-height:20px;padding:3px;overflow-wrap:anywhere}.route{border:1px solid;text-align:center}.route div{min-height:38px;padding:3px;border-bottom:1px solid}.route div:last-child{border:0}.route b{display:block;font-size:15px}table{border-collapse:collapse;width:100%;table-layout:fixed}td,th{border:1.4px solid;padding:5px;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap}th{text-align:center;height:32px}.eway{height:40px}.invoice{height:105px}.description{position:relative;padding-bottom:24px}.description small{position:absolute;bottom:5px;left:5px}footer{display:flex;justify-content:space-between;margin-top:7px;min-height:35px}.toolbar{position:sticky;top:0;background:#e2e8f0;padding:10px;text-align:center}.toolbar button{padding:8px 20px;cursor:pointer}@media print{body{background:white}.toolbar{display:none}article{margin:0;width:100%;min-height:0;padding:0}}</style></head><body><div class="toolbar"><button onclick="window.print()">Print / Save as PDF</button> ${preview?'PREVIEW — not generated':''}</div>${pages.join('')}</body></html>`;
}
function lrPrint(ds,preview=false){const w=window.open('','_blank');if(!w)return alertUser('Allow popups to preview LR');w.document.write(lrPrintMarkup(ds,preview));w.document.close();w.focus();}

// PDF export uses the existing print markup, with a lazy browser-only renderer.
let lrPdfLibrary;
function lrLoadPdfLibrary(){
 const load=(url,ready)=>ready()?Promise.resolve():new Promise((resolve,reject)=>{
  const script=document.createElement('script');script.src=url;
  script.onload=()=>ready()?resolve():reject(Error('PDF library unavailable'));
  script.onerror=()=>{script.remove();reject(Error('PDF library could not load. Check internet or use View / Print.'));};document.head.append(script);
 });
 if(!lrPdfLibrary)lrPdfLibrary=Promise.all([
  load('https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js',()=>typeof window.html2canvas==='function'),
  load('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.2/jspdf.umd.min.js',()=>!!window.jspdf?.jsPDF)
 ]).catch(e=>{lrPdfLibrary=null;throw e;});return lrPdfLibrary;
}
async function lrMakePdf(ds){
 await lrLoadPdfLibrary();
 if(!ds?.length)throw Error('No LR selected');
 const pdf=new window.jspdf.jsPDF({unit:'mm',format:'a4',orientation:'landscape',compress:true});
 // Render each LR in its own document at the top of its viewport.
 for(let i=0;i<ds.length;i++){
  const frame=document.createElement('iframe');frame.style.cssText='position:fixed;left:-12000px;top:0;width:1062px;height:1100px;border:0';document.body.append(frame);
  try{
   const doc=frame.contentDocument;doc.open();doc.write(lrPrintMarkup([ds[i]]));doc.close();doc.querySelector('.toolbar')?.remove();
   const css=doc.createElement('style');css.textContent='body{background:white!important;margin:0!important}article{margin:0!important;padding:0!important;min-height:0!important;width:100%!important;break-after:auto!important} .meta span{white-space:nowrap!important;flex-shrink:0!important;max-width:none!important} h3{padding-bottom:3px;line-height:1.35} .address>div:first-child>div{padding-bottom:5px;line-height:1.35} .route div{padding:4px 3px 6px;line-height:1.25} th{padding-bottom:7px;line-height:1.25}';doc.head.append(css);
   await doc.fonts?.ready;await Promise.all([...doc.images].map(img=>img.decode?.().catch(()=>{})||Promise.resolve()));
   const page=doc.querySelector('article');if(!page)throw Error('LR markup missing');
   frame.style.height=Math.max(1100,Math.ceil(page.getBoundingClientRect().height)+20)+'px';
   frame.contentWindow.scrollTo(0,0);
   await new Promise(resolve=>setTimeout(resolve,80));
   const canvas=await window.html2canvas(page,{foreignObjectRendering:true,scale:2,backgroundColor:'#ffffff',useCORS:true,windowWidth:1062,windowHeight:frame.clientHeight,scrollX:0,scrollY:0,logging:false});
   if(!canvas.width||!canvas.height)throw Error('Empty LR rendering: '+ds[i].lr_number);
   const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
   let ink=0;for(let p=0;p<pixels.length;p+=4){if(pixels[p+3]>128&&pixels[p]<180&&pixels[p+1]<180&&pixels[p+2]<180)ink++;if(ink>500)break;}
   if(ink<=500)throw Error('Blank LR rendering: '+ds[i].lr_number+'. Retry or use View / Print.');
   const ratio=Math.min(281/canvas.width,194/canvas.height),w=canvas.width*ratio,h=canvas.height*ratio;
   if(i)pdf.addPage('a4','landscape');
   pdf.addImage(canvas.toDataURL('image/png'),'PNG',8+(281-w)/2,8,w,h,undefined,'FAST');
  }finally{frame.remove();}
 }
 if(pdf.getNumberOfPages()!==ds.length)throw Error('LR PDF page count mismatch');
 return pdf.output('blob');
}
function lrFileDialog(ds,share){
 if(!ds?.length)return;
 const panel=document.createElement('div');panel.style.cssText='position:fixed;inset:0;z-index:2147483647;background:#0007;display:grid;place-items:center';
 const box=document.createElement('div');box.style.cssText='background:white;color:#172554;padding:20px;border-radius:12px;max-width:90vw;width:440px;font:14px Arial';panel.append(box);document.body.append(panel);
 const heading=document.createElement('h3');heading.textContent=share?'Share LR PDF':'Download LR PDF';box.append(heading);
 const select=document.createElement('select');select.style.cssText='width:100%;padding:8px;margin:10px 0';ds.forEach((d,i)=>select.add(new Option(d.lr_number,String(i))));if(ds.length>1){select.add(new Option('All LR — Combined PDF','all'));select.value='all';}box.append(select);
 const msg=document.createElement('p');box.append(msg);const make=document.createElement('button'),download=document.createElement('button'),send=document.createElement('button'),close=document.createElement('button');make.textContent='Prepare PDF';download.textContent='Download PDF';send.textContent='Share PDF';close.textContent='Close';for(const b of [make,download,send,close]){b.style.cssText='padding:8px;margin:4px;border:1px solid #cbd5e1;border-radius:5px;cursor:pointer';box.append(b);}let file=null;download.disabled=send.disabled=true;
 close.onclick=()=>panel.remove();select.onchange=()=>{file=null;download.disabled=send.disabled=true;msg.textContent='Prepare selected LR.';};
 make.onclick=async()=>{make.disabled=select.disabled=true;download.disabled=send.disabled=true;file=null;msg.textContent='Preparing PDF…';try{const chosen=select.value==='all'?ds:[ds[Number(select.value)]];const blob=await lrMakePdf(chosen);const name=(chosen.map(d=>d.lr_number).join('_')+'_'+(chosen[0].document_data?.vehicle||'LR')).replace(/[^a-zA-Z0-9_-]/g,'_')+'.pdf';file=new File([blob],name,{type:'application/pdf'});download.disabled=false;send.disabled=!(navigator.share&&navigator.canShare?.({files:[file]}));msg.textContent=send.disabled?'PDF ready. File sharing is unavailable in this browser; download and attach in WhatsApp.':'PDF ready. Download or share.';}catch(e){msg.textContent=e.message||String(e);}finally{make.disabled=select.disabled=false;}};
 download.onclick=()=>{if(!file)return;const url=URL.createObjectURL(file),a=document.createElement('a');a.href=url;a.download=file.name;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);};
 send.onclick=async()=>{if(!file)return;try{await navigator.share({files:[file],title:'Lorry Receipt'});}catch(e){if(e.name!=='AbortError')msg.textContent='Sharing failed. Download PDF and attach in WhatsApp.';}};
 make.click();
}

window.EktaTracking={setDriverActionMode,openLR,openTripTrackingHistory,shareSingleTruckLocation,copySingleTruckLocation,openSingleTruckLocation,closeSingleTruckLocation,openFastagDriverAction,mapTripAction,openDriverRequestsForTruck,rejectDriverRequest,toggleSecondDestination,copyCurrentDriverDetails,programPartyKeydown,undoTripStage,saveEmptyFrom,marketFinalView,openMarketEwayEdit,openMarketVehicles,closeMarketVehicles,marketTab,sendStatusNotification,openDriverAction,saveDriverAction,previewNewDriver,toggleNewDriverForm,createDriverForChange,openAssignDriver,quickDriverPhoneChanged,saveQuickDriverAssignment,startTruckBreakdown,startBreakdown,resolveBreakdown,openPendingProgram,savePendingProgram,toggleAIProgramEdit,toggleAIProgramRow,editAIProgramRow,openTripBilling,suggestBillingParty,saveTripBilling,init:()=>{},render,refresh,toggleHeaderPanel,previewLocationImport,saveLocationImport,previewAIUpload,prepareProgramUpload,confirmAIPrograms,prepareEwayUpload,approveDriverRequest,openDriverProgramRequest,rejectDriverProgramRequest,setStatusFilter,resetFilters,shiftDate,setToday,viewAllTracking,openProgram,openProgramForTruck,editProgramStageDate,openQuickProgram,closeQuickProgram,continueQuickProgram,searchQuickProgramParty,saveProgram,openTripAction,quickNextStage,confirmLoading,confirmLR,confirmReporting,confirmUnloading,openTruck,cancelProgram,selectTruck,rowKey,openEwayRecords,clearEwayFilters,openEwaySmartEntry,readEwayPastedText,saveEwayRecord,openHistoryRecords,renderHistoryRecords,openFinalReport,closeFinal,renderFinal,finalAll,finalDateChanged,saveDetentionCharge,finalShift,finalToday,sendSelectedDateToPOD,exportTracking,exportFinal,closeModal,closeTracking,refreshMap,openSelectedInGoogleMaps,openFleetMap,closeFleetMap,refreshFleetMap,openFastagMap,closeFastagMap,refreshFastagMap,toggleFastagFullScreen,renderFastagVehicleList,setFastagListFilter,applyFastagMapFilter,selectFastagVehicle,closeFastagVehicleCard,showAllFastagVehicles,setFastagHistoryRange,applyFastagCustomHistory,focusFastagVisit,openSelectedMapFullScreen,closeSelectedMapFullScreen,setFleetFilter,renderFleetVehicleList,closeFleetVehicleCard,selectFleetVehicle,focusFleetRoute,setFleetHistoryRange,applyFleetCustomHistory,showAllFleetVehicles,fleetViewRoad,fleetViewStreet,fleetViewSatellite,closeEwayPage,refreshEwayPage,ewayToday,renderEwayPage,toggleEwayMenu,openEwayTripDetails,openEwayEdit,addEwayBillRow,removeEwayBillRow,toggleEwayBills,tryEwayAIRead,openEwayDocument,openManualLocation,showLocationSuggestions,chooseLocationSuggestion,saveManualLocation,openFinalView,openFinalEdit,saveInlineFinalEdit,cancelInlineFinalEdit,refreshInlineFinalDerived,openQuickParty,saveQuickParty,scrollActivePage,quickPartyAutoZone};


/* Fleet document expiry popup — read-only, isolated integration. */
const etFleetReminder=(()=>{
 const FOUR_HOURS=4*60*60*1000, KEY="ekta_fleet_expiry_reminder_until_v1";
 let busy=false, shown=false, lastChecked=0, lastRows=[], snapshotReady=false;
 let checkedAt="";
 const el=id=>document.getElementById(id);
 const safe=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
 const normalized=v=>String(v||"").toUpperCase().replace(/[^A-Z0-9]/g,"");
 const dayNumber=v=>{const m=String(v||"").match(/^(\d{4})-(\d{2})-(\d{2})/);return m?Date.UTC(+m[1],+m[2]-1,+m[3])/86400000:NaN};
 const remaining=v=>Math.round(dayNumber(v)-Date.UTC(new Date().getFullYear(),new Date().getMonth(),new Date().getDate())/86400000);
 function category(n){return n<=5?'critical':n<=10?'pink':n<=20?'yellow':'green'}
 function visible(){return el('trackingModule')?.style.display!=='none' && !!el('trackingModule') && !document.hidden}
 function postpone(){try{localStorage.setItem(KEY,String(Date.now()+FOUR_HOURS))}catch(e){}hide()}
 function hide(){el('etFleetExpiryReminder')?.classList.remove('et-visible');shown=false}
 function until(){try{return Number(localStorage.getItem(KEY))||0}catch(e){return 0}}
 async function readPages(table,columns){
  const result=[];for(let start=0;start<20000;start+=750){
   const r=await S.from(table).select(columns).range(start,start+749);
   if(r.error)throw r.error;
   const batch=r.data||[];result.push(...batch);if(batch.length<750)break;
  }return result;
 }
 async function check(force=false){
  if(busy||shown||!visible()||!dbOK()||Date.now()<until())return;
  if(!force && Date.now()-lastChecked<60000)return;
  busy=true;lastChecked=Date.now();
  try{
   const [docs,vehicles]=await Promise.all([
    readPages('truck_documents','id,truck_id,document_type,expiry_date,file_url,file_name,created_at'),
    readPages('trucks','id,truck_number')
   ]);
   const vehicleMap=new Map(vehicles.map(v=>[String(v.id),v.truck_number]));
   // Latest row for each vehicle/type; deleted or empty file entries must not hide an earlier valid file.
   const chosen=new Map();
   docs.sort((a,b)=>String(b.created_at||'').localeCompare(String(a.created_at||'')));
   for(const d of docs){
    if(!d.file_url&&!d.file_name)continue;
    const key=String(d.truck_id)+'|'+String(d.document_type||'').toLowerCase();
    if(!chosen.has(key))chosen.set(key,d);
   }
   const list=[];
   for(const d of chosen.values()){
    const days=remaining(d.expiry_date);
    if(!Number.isFinite(days))continue;
    const truckNo=vehicleMap.get(String(d.truck_id));if(!truckNo)continue;
    list.push({truckId:d.truck_id,truck:truckNo,type:d.document_type,expiry:d.expiry_date,days,level:category(days)});
   }
   list.sort((a,b)=>a.days-b.days||normalized(a.truck).localeCompare(normalized(b.truck)));
   lastRows=list;
   if(!list.some(x=>x.days<=30))return;
   checkedAt=new Date().toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'});
   setupFilters();draw();
   el('etFleetExpiryReminder').classList.add('et-visible');shown=true;
  }catch(e){console.warn('[EKTA TRACKING] Fleet expiry reminder unavailable:',e?.message||e)}
  finally{busy=false}
 }
 function vehicleState(x){
  if(!snapshotReady||!truck(x.truckId))return {stage:'UNKNOWN',noDriver:false};
  return {stage:statusOf(activeTrip(x.truckId)),noDriver:!activeDriver(x.truckId)};
 }
 const docKey=v=>String(v||'').trim().toUpperCase().replace(/[ _-]+/g,' ');
 function setupFilters(){
  const host=el('etFerCounts');if(!host)return;
  if(!el('etFerFilters')){
   const bar=document.createElement('div');bar.id='etFerFilters';bar.style.cssText='display:flex;flex-wrap:wrap;gap:8px;padding:0 22px 8px;align-items:end';
   bar.innerHTML=`<label style="flex:1;min-width:130px;font-size:11px;font-weight:800">Document Type<select id="etFerDocFilter" class="et-input"></select></label><label style="flex:1;min-width:130px;font-size:11px;font-weight:800">Vehicle Status<select id="etFerVehicleFilter" class="et-input"><option value="">All Vehicles</option><option value="NO_DRIVER">No Driver</option><option value="ON_TRIP">On Trip</option><option value="PROGRAM">Program</option><option value="LOADING">Loading</option><option value="RUNNING">Running</option><option value="REPORTING">Reporting</option><option value="EMPTY">Empty</option><option value="UNKNOWN">Status unavailable</option></select></label><label style="flex:1;min-width:130px;font-size:11px;font-weight:800">Expiry Status<select id="etFerDateFilter" class="et-input"><option value="">All Alerts</option><option value="expired">Expired</option><option value="7">Next 7 Days</option><option value="15">Next 15 Days</option><option value="30">Next 30 Days</option></select></label><button type="button" id="etFerReset" class="et-fer-btn">Reset</button>`;
   const head=el('etFerTitle').closest('.et-fer-head');
   const heading=document.createElement('div');heading.style.cssText='flex:1;min-width:220px';
   while(head.firstChild)heading.appendChild(head.firstChild);
   head.appendChild(heading);head.style.display='flex';head.style.flexWrap='wrap';head.style.alignItems='center';head.style.gap='12px 20px';
   head.insertAdjacentHTML('beforeend',`<div id="etFerCustomDates" style="display:flex;gap:8px;flex-wrap:wrap;align-items:end;color:white"><label style="flex:1;min-width:135px;font-size:11px;font-weight:800">From Date<input type="date" id="etFerFrom" class="et-input" style="background:white;color:#193550;width:100%;box-sizing:border-box"></label><label style="flex:1;min-width:135px;font-size:11px;font-weight:800">To Date<input type="date" id="etFerTo" class="et-input" style="background:white;color:#193550;width:100%;box-sizing:border-box"></label></div>`);
   el('etFerCustomDates').addEventListener('change',draw);
   host.after(bar);bar.addEventListener('change',draw);el('etFerReset').onclick=()=>{for(const id of ['etFerDocFilter','etFerVehicleFilter','etFerDateFilter','etFerFrom','etFerTo'])el(id).value='';draw();};
  }
  const select=el('etFerDocFilter'),old=select.value;select.replaceChildren(new Option('All Documents',''));
  for(const k of [...new Set(lastRows.map(x=>docKey(x.type)))].sort())if(k)select.add(new Option(k,k));
  if([...select.options].some(o=>o.value===old))select.value=old;
 }
 function draw(){
  if(!el('etFerList'))return;
  const doc=el('etFerDocFilter')?.value||'',vehicle=el('etFerVehicleFilter')?.value||'',expiry=el('etFerDateFilter')?.value||'';
  const from=el('etFerFrom')?.value||'',to=el('etFerTo')?.value||'',custom=!!(from||to);
  const validRange=!!from&&!!to&&from<=to;
  const dateMatch=x=>(custom?validRange&&dayNumber(x.expiry)>=dayNumber(from)&&dayNumber(x.expiry)<=dayNumber(to):expiry?true:x.days<=30)&&(!expiry|| (expiry==='expired'?x.days<0:x.days>=0&&x.days<=Number(expiry)));
  const rows=lastRows.map(x=>({...x,...vehicleState(x)})).filter(x=>(!doc||docKey(x.type)===doc)&&(!vehicle||(vehicle==='NO_DRIVER'?x.noDriver:vehicle==='ON_TRIP'?['RUNNING','REPORTING'].includes(x.stage):x.stage===vehicle))&&dateMatch(x));
  const counts={critical:0,pink:0,yellow:0,green:0};rows.forEach(x=>{if(x.days<=30)counts[x.level]++;});
  el('etFerCounts').innerHTML=[['critical','Critical'],['pink','10 Days'],['yellow','20 Days'],['green','30 Days']].map(([k,label])=>`<div class="et-fer-count ${k}"><strong>${counts[k]}</strong><span>${label}</span></div>`).join('');
  const chip=(label,bg,fg)=>`<span style="display:inline-block;margin-left:7px;padding:3px 7px;border-radius:5px;font-size:10px;font-weight:800;background:${bg};color:${fg}">${safe(label)}</span>`;
  el('etFerList').innerHTML=rows.map(x=>`<div class="et-fer-row ${x.level}"><div><div class="et-fer-truck">${safe(x.truck)}${chip(x.stage==='UNKNOWN'?'STATUS UNAVAILABLE':x.stage==='RUNNING'?'ON TRIP · RUNNING':x.stage==='REPORTING'?'ON TRIP · REPORTING':x.stage,'#e8eef5','#193550')}${x.noDriver?chip('NO DRIVER','#ffe3e7','#b71e35'):''}</div><div class="et-fer-doc">${safe(docKey(x.type))} · Expires ${safe(x.expiry)}</div></div><span class="et-fer-days">${x.days<0?`${Math.abs(x.days)} days overdue`:x.days===0?'Expires today':`${x.days} days left`}</span></div>`).join('')||'<div style="padding:20px;text-align:center;color:#56677d">'+(custom&&!validRange?'Select a valid From and To date':'No matching document alerts')+'</div>';
  el('etFerUpdated').textContent=`${rows.length} of ${custom?lastRows.length:lastRows.filter(x=>x.days<=30).length} documents · Checked ${checkedAt}${snapshotReady?'':' · Vehicle status loading'}`;
 }
 function refreshStatus(){snapshotReady=true;if(shown)draw();}
 function setup(){
  el('etFerRemind')?.addEventListener('click',postpone);
  el('etFerView')?.addEventListener('click',async()=>{
   const button=el('etFerView');
   if(button?.disabled)return;
   if(typeof window.loadModule!=="function"){
    window.alert("Fleet Management navigation is not available. Please open Fleet Management from the dashboard.");
    return;
   }
   if(button)button.disabled=true;
   try{
    await window.loadModule("fleet.html");
    hide();
    const tracking=el('trackingModule');
    if(tracking)tracking.style.display='none';
    document.body.style.overflow='';
   }catch(error){
    console.error('[EKTA TRACKING] Fleet navigation failed:',error);
    window.alert("Fleet Management could not be opened. Please try again.");
   }finally{if(button)button.disabled=false;}
  });
  setInterval(()=>{if(shown)draw();else check();},60000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)check(true)});
  check(true);
 }
 return {setup,check,refreshStatus};
})();


function freightDialog(title, content){if(!document.getElementById('etFreightModalStyle')){const s=document.createElement('style');s.id='etFreightModalStyle';s.textContent='dialog.et-freight-modal{box-sizing:border-box;width:min(560px,calc(100vw - 32px));max-width:none;max-height:85vh;overflow:auto;border:1px solid #e2e8f0;border-radius:20px;padding:26px;background:#fff;color:#172b45;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 24px 80px #0f172a40}dialog.et-freight-modal::backdrop{background:#0f172a66;backdrop-filter:blur(3px)}.et-freight-modal h3{font:700 23px/1.25 system-ui;margin:0 40px 6px 0}.et-freight-modal .ef-sub{color:#64748b;margin:0 0 22px}.et-freight-modal button{font:600 14px system-ui;cursor:pointer;border:0;border-radius:10px;padding:12px 18px}.et-freight-modal .ef-close{position:absolute;top:18px;right:18px;background:#f1f5f9;color:#475569;padding:8px 12px;font-size:20px}.et-freight-modal .ef-save{background:#2459cf;color:white;width:100%;min-height:46px}.et-freight-modal button:disabled{opacity:.55;cursor:wait}.et-freight-modal input,.et-freight-modal textarea{box-sizing:border-box;width:100%;font:500 15px system-ui;color:#172b45;background:#fff;border:1px solid #cbd5e1;border-radius:10px;padding:13px;outline:none}.et-freight-modal input:focus,.et-freight-modal textarea:focus{border-color:#2563eb;box-shadow:0 0 0 3px #2563eb20}.et-freight-modal textarea{min-height:100px;resize:vertical}.et-freight-modal label{font-weight:650;display:block;margin-top:4px}.et-freight-modal .ef-info{background:#f1f5f9;border-radius:12px;padding:16px;font-weight:600;overflow-wrap:anywhere}.et-freight-modal .ef-amount{font-size:25px;font-weight:750;display:block;margin-top:5px}.et-freight-modal .ef-diff{color:#475569;font-weight:600}.et-freight-modal .ef-history{border:1px solid #e2e8f0;border-radius:12px;padding:15px;margin:10px 0;white-space:pre-wrap;overflow-wrap:anywhere;background:#f8fafc}';document.head.append(s);}const d=document.createElement('dialog');d.className='et-freight-modal';d.setAttribute('aria-label',title);const heading=document.createElement('h3');heading.textContent=title;const sub=document.createElement('p');sub.className='ef-sub';sub.textContent=title==='Edit freight'?'Update trip freight with a recorded reason.':'Review recorded freight changes.';const close=document.createElement('button');close.className='ef-close';close.textContent='×';close.setAttribute('aria-label','Close');close.type='button';close.onclick=()=>d.close();d.append(heading,sub,close,content);d.addEventListener('close',()=>d.remove());document.body.append(d);d.showModal();return d;}
function freightHistoryContent(rows){const wrap=document.createElement('div');for(const r of rows){const item=document.createElement('div');item.className='ef-history';item.textContent=[r.party_name+' · '+r.vehicle_number,r.route_from+' → '+r.route_to,'₹'+r.old_freight+' → ₹'+r.new_freight,'Remark: '+r.reason,new Date(r.changed_at).toLocaleString('en-IN')].join('\n');wrap.append(item);}if(!rows.length)wrap.textContent='No freight edits found.';return wrap;}

let freightNoticeLast=null,freightNoticeBusy=false;
async function freightNoticeCheck(open=false){const anchor=$('etAppNotifyBtn');if(!anchor||!dbOK())return;let btn=$('etAccountsFreightBtn');if(!btn){btn=document.createElement('button');btn.id='etAccountsFreightBtn';btn.type='button';btn.className='btn';btn.textContent='Accounts Notifications';btn.onclick=()=>freightNoticeCheck(true);anchor.after(btn);}if(freightNoticeBusy)return;freightNoticeBusy=true;try{const r=await S.rpc('ekta_read_freight_edits',{p_trip_id:null});if(r.error)throw r.error;const rows=r.data||[],latest=rows[0]?.id||0;let seen=0;try{seen=Number(localStorage.getItem('ekta_accounts_freight_seen')||0);}catch(_){}btn.textContent='🔔 Accounts Notifications '+rows.filter(x=>Number(x.id)>seen).length;if(freightNoticeLast!==null&&latest!==freightNoticeLast)await loadAll();freightNoticeLast=latest;if(open){freightDialog('Accounts notifications · latest 100',freightHistoryContent(rows));try{localStorage.setItem('ekta_accounts_freight_seen',String(latest));}catch(_){}btn.textContent='🔔 Accounts Notifications 0';}}catch(e){btn.textContent='Accounts Notifications · unavailable';if(open)alert(e.message||String(e));}finally{freightNoticeBusy=false;}}

/* ========================= 22. INIT ========================= */
function init(){etFleetReminder.setup();$("trackingModule").style.display="block";document.body.style.overflow="hidden";/* Preserve the operator-selected card if host reinitializes Tracking. */if(trackingInitialized){render();loadAll();return;}trackingInitialized=true;filterStatus=restoreTrackingCard();selectedMap=null;if($("etSearch"))$("etSearch").value="";if($("etPartySearch"))$("etPartySearch").value="";if($("etFromSearch"))$("etFromSearch").value="";if($("etToSearch"))$("etToSearch").value="";if($("etStatusFilter"))$("etStatusFilter").value="";if($("etZoneFilter"))$("etZoneFilter").value="";if($("etDriverFilter"))$("etDriverFilter").value="";if($("etDate"))$("etDate").value=today();if($("etExcelDate")&&!$("etExcelDate").value)$("etExcelDate").value=today();setupTypeaheads();setupAutoRateInputs();setupEvents();setupOtherOfflinePlaceInputs();ektaLoadMasterLocations();loadAll();setTimeout(()=>etFleetReminder.check(true),300);
 let lastToday=today();setInterval(()=>{const now=today(),dayChanged=now!==lastToday;if(dayChanged){if($("etDate")?.value===lastToday)$("etDate").value=now;lastToday=now;}if($("trackingModule")&&$("trackingModule").style.display!=="none"){if(dayChanged)render();else{updateStatusTimers();updateBreakdownTimers();updateEwayCountdowns();}}},60000);
}
init();
freightNoticeCheck();setInterval(freightNoticeCheck,30000);
})();
