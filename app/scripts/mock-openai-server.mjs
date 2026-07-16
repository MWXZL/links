import http from "node:http";
import { pathToFileURL } from "node:url";
export async function startMockServer(port=0){
 const requests=[];
 const server=http.createServer(async(req,res)=>{let raw="";for await(const chunk of req)raw+=chunk;let body={};try{body=JSON.parse(raw)}catch{}requests.push(body);if(req.url!=="/v1/chat/completions"){res.writeHead(404);res.end();return}const messages=Array.isArray(body.messages)?body.messages:[];const transcript=messages.map(m=>String(m.content??"")).join("\n");const model=String(body.model??"unknown");const content=transcript.includes("群聊记录")?`[${model}] 我读到了前一位角色和人类的群聊记录。`:`[${model}] OK`;
 if(body.stream===false){res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({choices:[{message:{role:"assistant",content}}]}));return}
 res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache","connection":"keep-alive"});const parts=transcript.includes("SLOW")?["慢","速","回","复"]:[content.slice(0,Math.ceil(content.length/2)),content.slice(Math.ceil(content.length/2))];for(const part of parts){await new Promise(r=>setTimeout(r,transcript.includes("SLOW")?250:10));res.write(`data: ${JSON.stringify({choices:[{delta:{content:part}}]})}\n\n`)}res.end("data: [DONE]\n\n")});
 await new Promise(resolve=>server.listen(port,"127.0.0.1",resolve));const address=server.address();return{server,requests,url:`http://127.0.0.1:${address.port}/v1/chat/completions`,close:()=>new Promise(resolve=>server.close(resolve))};
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){const instance=await startMockServer(Number(process.argv[2]??40123));console.log(`Mock OpenAI server: ${instance.url}`)}
