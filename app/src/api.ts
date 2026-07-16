import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { StreamChunk, StreamDone } from "./types";

export { invoke };
export async function streamCommand(command:string,args:Record<string,unknown>,onText:(delta:string)=>void,onDone?:(cancelled:boolean)=>void):Promise<void>{
 const requestId=String(args.requestId); let unChunk:UnlistenFn|undefined; let unDone:UnlistenFn|undefined;
 try{
  unChunk=await listen<StreamChunk>("stream-chunk",e=>{if(e.payload.request_id===requestId)onText(e.payload.delta)});
  unDone=await listen<StreamDone>("stream-done",e=>{if(e.payload.request_id===requestId)onDone?.(e.payload.cancelled)});
  await invoke(command,args);
 }finally{unChunk?.();unDone?.();}
}
