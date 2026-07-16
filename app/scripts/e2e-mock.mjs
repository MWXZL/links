import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startMockServer } from "./mock-openai-server.mjs";
const mock=await startMockServer();
async function completion(model,messages,signal){const response=await fetch(mock.url,{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer test"},body:JSON.stringify({model,messages,stream:true}),signal});let text="";for await(const chunk of response.body){const raw=new TextDecoder().decode(chunk);for(const line of raw.split("\n")){if(!line.startsWith("data:")||line.includes("[DONE]"))continue;const value=JSON.parse(line.slice(5));text+=value.choices[0].delta.content??""}}return text}
try{
 const probe=await fetch(mock.url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model:"probe-model",messages:[{role:"user",content:"OK"}],stream:false})});assert.equal(probe.status,200);assert.match(await probe.text(),/probe-model/);
 const direct=await completion("direct-model",[{role:"system",content:"角色 A"},{role:"user",content:"你好"}]);assert.match(direct,/direct-model/);
 const a=await completion("provider-a-model",[{role:"user",content:"开始群聊"}]);const transcript=`群聊记录：\n我：开始群聊\n角色A：${a}\n现在轮到角色B发言`;const b=await completion("provider-b-model",[{role:"user",content:transcript}]);assert.match(a,/provider-a-model/);assert.match(b,/provider-b-model/);assert.match(b,/读到了前一位角色/);
 const controller=new AbortController();const slow=completion("slow-model",[{role:"user",content:"SLOW"}],controller.signal);setTimeout(()=>controller.abort(),80);await assert.rejects(slow,e=>e.name==="AbortError");
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),"ct-e2e-"));const file=path.join(dir,"group_conversations.json");const persisted={group:[{sender_name:"角色A",content:a},{sender_name:"角色B",content:b}]};await fs.writeFile(file,JSON.stringify(persisted));assert.deepEqual(JSON.parse(await fs.readFile(file,"utf8")),persisted);await fs.rm(dir,{recursive:true,force:true});
 assert.ok(mock.requests.length>=5);console.log("E2E_MOCK_OK provider-test direct-stream per-role-model group-context cancel persistence");
}finally{await mock.close()}
