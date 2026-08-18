import http from "node:http";
import { pathToFileURL } from "node:url";
export async function startMockServer(port=0){
 const requests=[];let groupReplies=0;const groupLines=[
  "我读到了前一位角色和人类的群聊记录。",
  "我先把关键事实列成两点，再继续。",
  "这个话题可以从反方向看，我来试试。",
  "我想到一个完全不同的例子。",
  "这一轮我更关心实际结果，而不是结论。",
  "我同意一半，另一半需要再确认。",
  "这里有个容易忽略的细节。",
  "如果换成我的做法，我会先暂停一下。",
  "我来把刚才的线索接起来。",
  "这让我想起另一个场景。",
  "先给一个简短答案：可以。",
  "我暂时保留意见，听听其他人。",
  "这个方向值得继续深入。",
  "我补充一个反例。",
  "到这里我已经有新的判断。",
  "我们可以把问题拆小一点。",
  "我先回应最直接的部分。",
  "这个建议比刚才更稳妥。",
  "我来换一种表达方式。",
  "这次我只说一个重点。",
 ];
 const server=http.createServer(async(req,res)=>{let raw="";for await(const chunk of req)raw+=chunk;let body={};try{body=JSON.parse(raw)}catch{}requests.push(body);if(req.url!=="/v1/chat/completions"){res.writeHead(404);res.end();return}const messages=Array.isArray(body.messages)?body.messages:[];const transcript=messages.map(m=>String(m.content??"")).join("\n");const model=String(body.model??"unknown");const isGroup=transcript.includes("群聊记录");const groupNo=isGroup?++groupReplies:0;const content=isGroup?`[${model}] ${groupLines[(groupNo-1)%groupLines.length]}`:`[${model}] OK`;
 if(body.stream===false){res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({choices:[{message:{role:"assistant",content}}]}));return}
 res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache","connection":"keep-alive"});const parts=transcript.includes("SLOW")?["慢","速","回","复"]:[content.slice(0,Math.ceil(content.length/2)),content.slice(Math.ceil(content.length/2))];for(const part of parts){await new Promise(r=>setTimeout(r,transcript.includes("SLOW")?250:10));res.write(`data: ${JSON.stringify({choices:[{delta:{content:part}}]})}\n\n`)}res.end("data: [DONE]\n\n")});
 await new Promise(resolve=>server.listen(port,"127.0.0.1",resolve));const address=server.address();return{server,requests,url:`http://127.0.0.1:${address.port}/v1/chat/completions`,close:()=>new Promise(resolve=>server.close(resolve))};
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){const instance=await startMockServer(Number(process.argv[2]??40123));console.log(`Mock OpenAI server: ${instance.url}`)}
