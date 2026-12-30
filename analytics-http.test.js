import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:net";
import {setTimeout as delay} from "node:timers/promises";
test("analytics endpoint: anonymous allowlist, privacy signals, local dashboard not served", {timeout:15000}, async t => {
  const socket=createServer();
  socket.listen(0,"127.0.0.1");await once(socket,"listening");
  const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));
  const base="http://127.0.0.1:"+port;
  // Force all payment/synthesis test paths to closed state. Only local requests.
  const child=spawn(process.execPath,["server.js"],{env:{...process.env,HOST:"127.0.0.1",PORT:String(port),NODE_ENV:"test",MP3_EXPORT_MODE:"preview",MP3_ORDER_MODE:"preview",RENDER:"1"},stdio:["ignore","pipe","pipe"]});
  let logs="";
  child.stdout.on("data",d=>logs+=d.toString());
  child.stderr.resume();
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,"exit");}});
  let ready=false;
  for(let i=0;i<80;i++){try{if((await fetch(base)).ok){ready=true;break}}catch{}await delay(50);}
  assert.ok(ready,"server started");
  const post=(body,headers={})=>fetch(base+"/api/analytics",{method:"POST",headers:{"Content-Type":"application/json",...headers},body:JSON.stringify(body)});
  for(const event of ["page_view","activity_view","read_page","speech_ready_page","download_page"]) assert.equal((await post({event})).status,204);
  assert.equal((await post({event:"download_page",text:"SHOULD_NOT_LOG"})).status,400);
  assert.equal((await post({event:"unknown"})).status,400);
  assert.equal((await post({event:"download_page"},{DNT:"1"})).status,204);
  assert.equal((await post({event:"read_page"},{"Sec-GPC":"1"})).status,204);
  assert.equal((await fetch(base+"/analytics-dashboard.html")).status,404);
  assert.equal((await fetch(base+"/analytics-dashboard.js")).status,404);
  assert.equal((await (await fetch(base+"/api/mp3/config")).json()).enabled,false);
  await delay(50);
  const events=logs.split("\n").filter(l=>l.startsWith("ANALYTICS ")).map(l=>JSON.parse(l.slice(10)));
  assert.equal(events.length,5);
  assert.deepEqual(events.map(e=>e.event),["page_view","activity_view","read_page","speech_ready_page","download_page"]);
  const last=events.at(-1).totalsSinceRestart;
  assert.equal(last.pageViews,1);assert.equal(last.activityViews,1);assert.equal(last.readPages,1);
  assert.equal(last.speechReadyPages,1);assert.equal(last.downloadPages,1);
  assert.ok(!logs.includes("SHOULD_NOT_LOG"));
});
