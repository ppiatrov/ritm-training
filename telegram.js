/* «РИТМ» внутри Telegram: общий дневник для телефона и компьютера и обмен с ботом.
   В обычном браузере модуль ничего не загружает и не отправляет.

   Дневник лежит в облачном хранилище Telegram, по записи на день: {t: когда изменён, d: день, s: тренировки}.
   Бот подтверждает полученное числом ack в адресе страницы: дни с t больше ack ему ещё не отправлены.
   Отметки, сделанные в боте, приходят в том же адресе: #b=<ack>~<день><зарядка><тренировка><причина>_<показатели>~… */
const QUEUE='ritm-cloud-queue', PART=4000, LIMIT=4096, WAIT=15000, BATCH=100, KEEP=60;
const METRICS={h:'hrv',g:'hrvStatus',r:'rhr',s:'sleep',b:'battery',t:'stress'};
const OTHER={bike:1,snow:1,walk:1,other:1}, SAME=5;      // виды активности кроме силовых; разница в минутах, при которой это та же поездка
const WEB='https://web.telegram.org';
const inTelegram=()=>/[#&?]tgWebApp/.test(location.hash);

/** null — страница открыта не из Telegram. */
export async function connect(){
 if(!inTelegram())return null;
 const [major,minor]=(/tgWebAppVersion=([\d.]+)/.exec(location.hash)?.[1]??'6.0').split('.').map(Number);
 const tg=new App();
 tg.post('web_app_ready');tg.post('web_app_expand');
 if(major<6||major===6&&minor<9)throw Error('Обновите Telegram: эта версия не умеет хранить записи');
 const link=new Link(tg);await link.load();return link;
}

/** Разговор с приложением Telegram: из telegram-web-app.js здесь только нужное. Сам скрипт лежит на telegram.org, а страница ходит в сеть
    в обход прокси Telegram: где сайт закрыт, дневник бы не открылся. Протокол: https://core.telegram.org/api/web-events */
class App{
 constructor(){
  this.waiting=new Map();this.last=0;
  const receive=(type,data)=>this.receive(type,data);
  window.Telegram={WebView:{receiveEvent:receive}};window.TelegramGameProxy={receiveEvent:receive};window.TelegramGameProxy_receiveEvent=receive;      // телефоны и компьютер зовут по-разному
  if(window.parent!==window)window.addEventListener('message',e=>{                // Telegram в браузере: страница внутри рамки
   if(e.source!==window.parent||e.origin!==WEB)return;
   let event;try{event=JSON.parse(e.data)}catch{return}
   if(event?.eventType==='reload_iframe'){this.post('iframe_will_reload');location.reload()}
   else if(event?.eventType)receive(event.eventType,event.eventData);
  });
  if(window.parent!==window)this.post('iframe_ready',{reload_supported:true});
 }
 post(eventType,eventData=''){
  if(window.TelegramWebviewProxy)window.TelegramWebviewProxy.postEvent(eventType,JSON.stringify(eventData));
  else if(window.external&&'notify' in window.external)window.external.notify(JSON.stringify({eventType,eventData}));
  else window.parent.postMessage(JSON.stringify({eventType,eventData}),WEB);
 }
 receive(type,data){
  const id=type==='popup_closed'?'popup':type==='custom_method_invoked'?data?.req_id:null, done=this.waiting.get(id);
  if(done){this.waiting.delete(id);done(data??{})}
 }
 /** Облако Telegram: saveStorageValue, getStorageValues, getStorageKeys, deleteStorageValues. */
 cloud(method,params){return new Promise((ok,fail)=>{
  const req_id=`ritm${++this.last}`, timer=setTimeout(()=>{this.waiting.delete(req_id);fail(Error('Облако Telegram не отвечает'))},WAIT);
  this.waiting.set(req_id,({result,error})=>{clearTimeout(timer);error?fail(Error('Облако Telegram: '+error)):ok(result)});
  this.post('web_app_invoke_custom_method',{req_id,method,params});
 })}
 confirm(message){return new Promise(ok=>{
  this.waiting.set('popup',data=>ok(data.button_id==='ok'));
  this.post('web_app_open_popup',{message,buttons:[{type:'ok',id:'ok'},{type:'cancel',id:''}]});
 })}
}

export class Link{
 constructor(tg){this.tg=tg;this.rows=new Map();this.bot={ack:0,full:0,applied:{}};this.queue=readQueue();this.onchange=()=>{}}

 // --- облако Telegram

 async load(){
  const keys=await this.tg.cloud('getStorageKeys',{}), cloud={};
  for(let i=0;i<keys.length;i+=BATCH)Object.assign(cloud,await this.tg.cloud('getStorageValues',{keys:keys.slice(i,i+BATCH)}));
  Object.assign(cloud,this.queue);                  // не дошедшее до облака в прошлый раз новее облака
  for(const key of Object.keys(cloud)){
   if(!cloud[key]||/__\d+$/.test(key))continue;
   const value=join(cloud,key);
   if(key==='bot')Object.assign(this.bot,value);
   else this.rows.set(key,{t:value.t,text:JSON.stringify(key==='base'?value.v:{d:value.d,s:value.s})});
  }
  const [ack,...marks]=(/[#&?]b=([\w.~-]+)/.exec(location.hash)?.[1]??'').split('~');
  this.bot.ack=Math.max(this.bot.ack,Number(ack)||0);
  this.marks=marks;this.flush();
 }

 /** Длинное значение делится на части: предел Telegram — 4096 знаков. */
 put(key,value){
  const text=JSON.stringify(value).replace(/[\ud800-\udfff]/g,c=>'\\u'+c.charCodeAt(0).toString(16)), parts=[];      // эмодзи нельзя разрезать пополам
  for(let i=0;i<text.length;i+=PART)parts.push(text.slice(i,i+PART));
  parts.slice(1).forEach((p,i)=>{this.queue[`${key}__${i+1}`]=p});
  delete this.queue[key];this.queue[key]=`${parts.length}|${parts[0]}`;      // начало пишется последним: без него части не читаются
 }

 async flush(){
  localStorage.setItem(QUEUE,JSON.stringify(this.queue));
  if(this.busy)return;
  this.busy=true;
  try{for(let key;(key=Object.keys(this.queue)[0]);){
    const value=this.queue[key];
    await (value===null?this.tg.cloud('deleteStorageValues',{keys:[key]}):this.tg.cloud('saveStorageValue',{key,value}));
    if(this.queue[key]===value)delete this.queue[key];
    localStorage.setItem(QUEUE,JSON.stringify(this.queue));
   }this.failed=false}
  catch(error){console.error(error);this.failed=true;setTimeout(()=>this.flush(),5000)}
  finally{this.busy=false;this.onchange()}
 }

 // --- дневник

 /** null — в Telegram дневник ещё не заводили. */
 state(){
  if(!this.rows.has('base'))return null;
  const state={version:1,...JSON.parse(this.rows.get('base').text),days:{},sessions:[]};
  for(const [key,row] of [...this.rows].sort(([a],[b])=>a.localeCompare(b))){
   if(key==='base')continue;
   const {d,s}=JSON.parse(row.text);if(d)state.days[key.slice(4)]=d;state.sessions.push(...s);
  }
  return state;
 }

 /** Сохранить то, что изменилось. full — дневник начат заново или загружен из копии; exported — время этой копии:
     если бот уже получил ту же выгрузку, отправлять её второй раз не нужно. */
 save(state,{full=false,exported=0}={}){
  const now=split(state), changed=[...new Set([...now.keys(),...this.rows.keys()])].filter(k=>full||now.get(k)!==this.rows.get(k)?.text);
  if(!changed.length)return;
  const last=Math.max(this.bot.ack,...[...this.rows.values()].map(r=>r.t));
  let t=exported&&exported>=this.bot.ack?exported-changed.length:Math.max(Date.now(),last);
  if(full)this.bot.full=t;
  for(const key of changed){
   if(full&&!now.has(key)){this.rows.delete(key);this.queue[key]=null;continue}
   const text=now.get(key)??'{"d":null,"s":[]}';  // день опустел: боту тоже надо об этом узнать
   if(text===this.rows.get(key)?.text&&!full)continue;
   this.rows.set(key,{t:++t,text});
   this.put(key,key==='base'?{t,v:JSON.parse(text)}:{t,...JSON.parse(text)});
  }
  this.put('bot',this.bot);this.flush();
 }

 /** Отметки из бота → дневник. Заполненное в «РИТМ» не меняется, одна и та же отметка второй раз не ставится. */
 receive(state){
  for(const token of this.marks){
   const mark=parse(token);if(!mark)continue;
   apply(state,mark,parse(this.bot.applied[mark.day]??'')??{metrics:{},activities:[]});
   this.bot.applied[mark.day]=token;
  }
  const old=new Date(Date.now()-KEEP*864e5).toISOString().slice(0,10);
  for(const day of Object.keys(this.bot.applied))if(day<old)delete this.bot.applied[day];
  this.marks=[];
 }

 // --- отправка боту

 waiting(){return [...this.rows].filter(([,r])=>r.t>this.bot.ack).sort(([,a],[,b])=>a.t-b.t)}

 /** После отправки Telegram закрывает окно. Возвращает, сколько записей не поместилось. */
 async send(){
  const all=this.waiting();
  for(let n=all.length;n;n=Math.floor(n/2)){
   const part=all.slice(0,n), packet={v:1,n:part.at(-1)[1].t,full:this.bot.full>=this.bot.ack&&this.bot.full>0,days:{},seen:{}};
   for(const [key,row] of part){
    if(key==='base'){packet.base=JSON.parse(row.text);continue}
    const day=key.slice(4);packet.days[day]=JSON.parse(row.text);if(this.bot.applied[day])packet.seen[day]=this.bot.applied[day];
   }
   const text=await pack(packet);
   if(new TextEncoder().encode(text).length>LIMIT)continue;
   for(let i=0;i<20&&Object.keys(this.queue).length;i++)await new Promise(ok=>setTimeout(ok,250));      // сначала облако: окно сейчас закроется
   this.tg.post('web_app_data_send',{data:text});return all.length-n;
  }
  throw Error('Запись за один день слишком длинная, сократите заметку');
 }

 /** Окно «да или нет»: обычный confirm внутри Telegram открывается не везде. */
 ask(message){return this.tg.confirm(message.slice(0,256))}
}

function readQueue(){try{return JSON.parse(localStorage.getItem(QUEUE))??{}}catch{return {}}}

function join(cloud,key){
 const [,count,head]=/^(\d+)\|([^]*)$/.exec(cloud[key]);let text=head;
 for(let i=1;i<count;i++)text+=cloud[`${key}__${i}`]??'';
 try{return JSON.parse(text)}catch{throw Error('Записи ещё сохраняются на другом устройстве, подождите минуту')}
}

function split(state){
 const rows=new Map([['base',JSON.stringify({start:state.start,baseline:state.baseline,created:state.created})]]);
 for(const day of new Set([...Object.keys(state.days),...state.sessions.map(s=>s.date)]))
  rows.set('day_'+day,JSON.stringify({d:state.days[day]??null,s:state.sessions.filter(s=>s.date===day)}));
 return rows;
}

/** «261228ynsleep_s7.5_h65_abike.92.352.138» → день, зарядка y/n/-, тренировка y/n/-, причина пропуска, показатели Garmin, активности: минуты, сотни метров, пульс. */
function parse(token){
 const m=/^(\d\d)(\d\d)(\d\d)([yn-])([yn-])([a-z]*)((?:_[a-z][\w.]*)*)$/.exec(token);if(!m)return null;
 const metrics={},activities=[];
 for(const part of m[7].split('_').slice(1)){
  if(METRICS[part[0]])metrics[METRICS[part[0]]]=part.slice(1);
  else if(part[0]==='a'){const [type,...n]=part.slice(1).split('.'),[minutes,km,pulse]=n.map(Number);activities.push({type,minutes,km:km/10,pulse})}
 }
 return {day:`20${m[1]}-${m[2]}-${m[3]}`,exercise:m[4],workout:m[5],reason:m[6],metrics,activities};
}

/** То же правило, что в боте: workouts/ritm.py, merge(). */
function apply(state,mark,was){
 const {day}=mark, record=()=>state.days[day]??={routine:false,metrics:{},note:''};
 if(mark.exercise==='y'&&was.exercise!=='y')record().routine=true;
 for(const [key,value] of Object.entries(mark.metrics)){const m=record().metrics??={};if(!m[key]&&was.metrics[key]!==value)m[key]=value}
 for(const {type,minutes,km,pulse} of mark.activities){
  const id=`garmin-${day}-${type}-${minutes}`;
  if(!(type in OTHER)||was.activities.some(a=>a.type===type&&a.minutes===minutes)||state.sessions.some(s=>s.id===id))continue;
  if(state.sessions.some(s=>s.date===day&&s.type===type&&s.status==='done'&&Math.abs((Number(s.minutes)||0)-minutes)<=SAME))continue;      // эту поездку уже записали здесь
  const note=[km?`${String(km).replace('.',',')} км`:'',pulse?`пульс ${pulse}`:''].filter(Boolean).join(', ');
  state.sessions.push({id,date:day,type,status:'done',minutes,exerciseDone:{},setLogs:{},note:note?`Garmin: ${note}`:'Garmin',source:'personal'});
 }
 if(mark.workout==='-'||mark.workout===was.workout)return;
 const plan=state.sessions.filter(s=>s.date===day&&(s.type==='A'||s.type==='B')&&s.status!=='moved'), open=plan.find(s=>s.status==='planned');
 if(open)Object.assign(open,mark.workout==='y'?{status:'done',skipReason:''}:{status:'skipped',skipReason:mark.reason});
 else if(!plan.length&&mark.workout==='y'&&!state.sessions.some(s=>s.id==='bot-'+day))
  state.sessions.push({id:'bot-'+day,date:day,type:'other',status:'done',minutes:0,exerciseDone:{},setLogs:{},note:'Тренировка, отмечена в боте',source:'personal'});
}

/** Сжатие нужно, чтобы в 4096 байт поместилось больше дней. */
async function pack(packet){
 const text=JSON.stringify(packet);
 if(!('CompressionStream' in window))return 'j'+text;
 const bytes=new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
 return 'z'+btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
