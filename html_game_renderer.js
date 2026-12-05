import { chromium } from "playwright";
import sharp from "sharp";
import { appendFile, readFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
const WIDTH=854,HEIGHT=480,OUT=process.stdout;
const OUTPUT_FPS=15, OVERLAY_FPS=5, DUPLICATE_FRAMES=OUTPUT_FPS/OVERLAY_FPS;
const QUEUE="word_messages.jsonl";
const GAME_COMMAND="game_command.txt";
let browser,page,interactionPage,communityPage,queueBusy=false,scoreSyncQueue=Promise.resolve(),currentGameMode="anagram";
const ANALYTICS_BASE_URL=(process.env.ANALYTICS_URL||process.env.ANAGRAM_API_URL||"").replace(/\/+$/,"").replace(/\/api\/(anagram|games)$/i,"");
const INGEST_TOKEN=process.env.ANALYTICS_INGEST_TOKEN||process.env.INGEST_TOKEN||"";
let scoreApiWarningShown=false;
const LEADERBOARD_URL=(process.env.ANALYTICS_URL||"https://kaxmok-analytics.kaxxmok.workers.dev").replace(/\/+$/,"")+"/api/leaderboard";
let communityTimers=[];
async function postAnagramScore(event, result){
 if(!ANALYTICS_BASE_URL||!INGEST_TOKEN){if(!scoreApiWarningShown){console.error("GAME SCORE SYNC DISABLED: set ANALYTICS_URL and GitHub secret ANALYTICS_INGEST_TOKEN.");scoreApiWarningShown=true;}return;}
 const score={author_id:event.id,author:String(event.name||event.id).slice(0,80),points:result.total_points,ms:result.ms,word:result.word,event_id:`round${result.round}-${event.id}-${result.word}`};
 const payload={game:"anagram",mode:"set",scores:[score]};
 for(let attempt=1;attempt<=3;attempt++){
  try{
   const response=await fetch(ANALYTICS_BASE_URL+"/api/games",{method:"POST",headers:{"Authorization":`Bearer ${INGEST_TOKEN}`,"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(8000)});
   if(!response.ok){const detail=(await response.text()).slice(0,300);throw new Error(`HTTP ${response.status}: ${detail}`);}
   console.error(`ANAGRAM SCORE SYNCED ${score.author} ${score.word} total=${score.points}`);return;
  }catch(error){if(attempt===3){console.error("ANAGRAM SCORE SYNC FAILED",score.event_id,error.message);return;}await new Promise(resolve=>setTimeout(resolve,attempt*1000));}
 }
}
async function consume(){
 if(queueBusy||!existsSync(QUEUE))return;queueBusy=true;
 try{
  const tmp=QUEUE+".processing";await rename(QUEUE,tmp).catch(()=>{});
  let lines=[];try{lines=(await readFile(tmp,"utf8")).split(/\r?\n/).filter(Boolean)}catch{}
  for(const line of lines){try{const e=JSON.parse(line);const r=await page.evaluate(({event,mode})=>mode==="emoji"?window.submitEmojiGuess(event.id,event.name,event.word):mode==="anagram"?window.submitChatWord(event.id,event.name,event.word):({ok:false,reason:"inactive"}),{event:e,mode:currentGameMode});if(r?.ok){console.error("WORD_ACCEPTED "+e.name+" "+r.word+" +"+r.points);scoreSyncQueue=scoreSyncQueue.then(()=>postAnagramScore(e,r)).catch(err=>console.error("Score sync queue error",err.message));}else if(r?.reason==="duplicate")console.error("WORD_DUPLICATE "+e.word)}catch(err){console.error("Word event error",err.message)}}
  await import("node:fs/promises").then(m=>m.unlink(tmp).catch(()=>{}));
 }finally{queueBusy=false}
}
async function consumeSnakeActions(){
 const file="snake_actions.jsonl";if(!existsSync(file))return;
 const tmp=file+".processing";await rename(file,tmp).catch(()=>{});
 let lines=[];try{lines=(await readFile(tmp,"utf8")).split(/\\r?\\n/).filter(Boolean)}catch{}
 for(const line of lines){try{const action=JSON.parse(line);const result=await page.evaluate(a=>window.applySnakeAction(a),action);if(result?.ok)console.error("SNAKE_ACTION "+action.name+" "+action.command);else if(result?.reason!=="inactive")console.error("SNAKE_ACTION_REJECTED "+action.name+" "+result?.reason);}catch(err){console.error("Snake action error",err.message)}}
 await import("node:fs/promises").then(m=>m.unlink(tmp).catch(()=>{}));
}
async function consumeDetectiveActions(){
 if(currentGameMode!=="detective")return;
 const file="detective_actions.jsonl";if(!existsSync(file))return;
 const tmp=file+".processing";await rename(file,tmp).catch(()=>{});
 let lines=[];try{lines=(await readFile(tmp,"utf8")).split(/\\r?\\n/).filter(Boolean)}catch{}
 for(const line of lines){try{const action=JSON.parse(line);const result=await page.evaluate(a=>window.applyDetectiveAction(a),action);if(result?.ok)console.error("DETECTIVE_ACTION "+action.name+" "+action.command+(result.points?" +"+result.points+" PTS":""));else if(result?.reason!=="inactive")console.error("DETECTIVE_ACTION_REJECTED "+action.name+" "+result?.reason);}catch(err){console.error("Detective action error",err.message)}}
 await import("node:fs/promises").then(m=>m.unlink(tmp).catch(()=>{}));
}
async function consumeGameCommand(){
 if(!existsSync(GAME_COMMAND))return;
 const tmp=GAME_COMMAND+".processing";
 await rename(GAME_COMMAND,tmp).catch(()=>{});
 let command="";
 try{command=(await readFile(tmp,"utf8")).trim().toLowerCase()}catch{}
 await import("node:fs/promises").then(m=>m.unlink(tmp).catch(()=>{}));
 if(["off","anagram","snake","detective"].includes(command)){
  currentGameMode=command;
  const result=await page.evaluate(mode=>window.setGameMode(mode),command);
  console.error("GAME_MODE "+command.toUpperCase()+" "+JSON.stringify(result));
 }
}

async function consumeVinylMe(){
 const file="vinyl_me.jsonl";if(!existsSync(file))return;
 const tmp=file+".processing";await rename(file,tmp).catch(()=>{});
 let lines=[];try{lines=(await readFile(tmp,"utf8")).split(/\r?\n/).filter(Boolean)}catch{}
 for(const line of lines){
  try{
   const user=JSON.parse(line);
   const result=await communityPage.evaluate(payload=>window.handleChatMessage(payload),user);
   if(result?.ok)console.error("VINYL_ME_DISPLAY "+String(user.name||"Viewer")+(result.queued?" queued":""));
   else if(result?.reason==="cooldown")console.error("VINYL_ME_COOLDOWN "+String(user.name||"Viewer"));
  }catch(error){console.error("Vinyl !me overlay error",error.message)}
 }
 await import("node:fs/promises").then(m=>m.unlink(tmp).catch(()=>{}));
}
async function consumeViewerActions(){
 const file="viewer_actions.jsonl";if(!existsSync(file))return;
 const tmp=file+".processing";await rename(file,tmp).catch(()=>{});
 let lines=[];try{lines=(await readFile(tmp,"utf8")).split(/\r?\n/).filter(Boolean)}catch{}
 for(const line of lines){try{const action=JSON.parse(line);const result=await interactionPage.evaluate(a=>window.showViewerInteraction(a),action);if(!result?.ok)throw new Error("interaction overlay rejected action");console.error("VIEWER_INTERACTION "+action.command+" "+action.from.name+" -> "+action.to.name);}catch(err){console.error("Viewer interaction error",err.message)}}
 await import("node:fs/promises").then(m=>m.unlink(tmp).catch(()=>{}));
}
let lastPinnedSignature="__initial__";
async function refreshPinnedMessage(){
 try{
  const raw=await readFile("pinned_message.json","utf8");
  const pin=JSON.parse(raw);
  const signature=pin&&pin.text?String(pin.at||"")+":"+String(pin.text)+":"+String(pin.author||""):"";
  if(signature!==lastPinnedSignature){
   lastPinnedSignature=signature;
   await communityPage.evaluate(value=>window.updatePinnedMessage(value),pin);
   if(pin?.text)console.error("PINNED MESSAGE DISPLAYED by "+String(pin.author||"Viewer"));
   else console.error("PINNED MESSAGE CLEARED");
  }
 }catch(error){
  if(error?.code==="ENOENT"){
   if(lastPinnedSignature!==""){lastPinnedSignature="";await communityPage.evaluate(()=>window.updatePinnedMessage(null));}
  }else if(!refreshPinnedMessage.warned){console.error("PINNED MESSAGE READ ERROR:",error.message);refreshPinnedMessage.warned=true;}
 }
}
async function refreshCommunityLeaderboard(){
 try{
  const response=await fetch(LEADERBOARD_URL,{headers:{Accept:"application/json"},signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error("HTTP "+response.status);
  const data=await response.json();
  await communityPage.evaluate(payload=>window.updateAnalyticsOverlay(payload),data);
  if(!refreshCommunityLeaderboard.logged){console.error("COMMUNITY ANALYTICS CONNECTED: "+LEADERBOARD_URL);refreshCommunityLeaderboard.logged=true;}
 }catch(error){if(!refreshCommunityLeaderboard.warned){console.error("COMMUNITY ANALYTICS TEMPORARILY UNAVAILABLE:",error.message);refreshCommunityLeaderboard.warned=true;}}
}
async function main(){
 browser=await chromium.launch({headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
 page=await browser.newPage({viewport:{width:WIDTH,height:HEIGHT},deviceScaleFactor:1});
 await page.goto("file://"+process.cwd()+"/overlay/anagram-game.html");
 interactionPage=await browser.newPage({viewport:{width:WIDTH,height:HEIGHT},deviceScaleFactor:1});
 await interactionPage.goto("file://"+process.cwd()+"/overlay/viewer-interaction.html");
 communityPage=await browser.newPage({viewport:{width:WIDTH,height:HEIGHT},deviceScaleFactor:1});
 await communityPage.goto("file://"+process.cwd()+"/overlay/community-analytics.html");
 await refreshCommunityLeaderboard();
 console.error("COMMUNITY ANALYTICS OVERLAY READY");
 await refreshPinnedMessage();
 communityTimers.push(setInterval(refreshPinnedMessage,1500));
 communityTimers.push(setInterval(refreshCommunityLeaderboard,30000));
 communityTimers.push(setInterval(()=>communityPage.evaluate(()=>window.showCommunityLeaderboard()),180000));
 communityTimers.push(setInterval(()=>communityPage.evaluate(()=>window.showCommunitySpotlight()),65000));
 communityTimers.push(setInterval(()=>communityPage.evaluate(()=>window.showMysteryDrop()),150000));
 console.error("VIEWER INTERACTION OVERLAY READY");
 console.error("HTML ANAGRAM RENDERER READY");
 let nextCapture=Date.now();
 while(true){
  await consumeGameCommand();
  await consumeSnakeActions();
  await consumeDetectiveActions();
  await consumeViewerActions();
  await consumeVinylMe();
  await consume();
  // Capture on a fixed 200ms cadence (5 overlay FPS). Repeat each image
  // six times to feed the 30 FPS compositor without bursty frame batches.
  const [gamePng,interactionPng,communityPng]=await Promise.all([page.screenshot({type:"png",omitBackground:true}),interactionPage.screenshot({type:"png",omitBackground:true}),communityPage.screenshot({type:"png",omitBackground:true})]);
  const png=await sharp(gamePng).composite([{input:interactionPng,left:0,top:0},{input:communityPng,left:0,top:0}]).png().toBuffer();
  const raw=await sharp(png).ensureAlpha().raw().toBuffer();
  for(let i=0;i<DUPLICATE_FRAMES;i++){
   if(!OUT.write(raw))await new Promise(resolve=>OUT.once("drain",resolve));
  }
  nextCapture+=1000/OVERLAY_FPS;
  const delay=Math.max(0,nextCapture-Date.now());
  if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
  else nextCapture=Date.now();
 }
}
main().catch(e=>{if(e?.code!=="EPIPE")console.error("HTML GAME RENDERER ERROR",e);process.exit(e?.code==="EPIPE"?0:1)});
OUT.on("error",e=>{if(e?.code==="EPIPE")process.exit(0);console.error("Renderer output error",e);process.exit(1)});
process.on("SIGTERM",async()=>{for(const timer of communityTimers)clearInterval(timer);await browser?.close();process.exit(0)});
