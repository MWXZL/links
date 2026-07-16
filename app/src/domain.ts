import type { GroupChat } from "./types";
export function groupModeName(v:GroupChat["speaking_mode"]):string{return({sequential:"顺序",random:"随机",user_selected:"指定",role_selected:"角色点名",moderator:"主持"})[v]}
export function normalizeMemberOrder(current:string[],selected:string[]):string[]{return[...current.filter(x=>selected.includes(x)),...selected.filter(x=>!current.includes(x))]}
export function sourceType(name:string):"json"|"markdown"|"txt"{const n=name.toLowerCase();return n.endsWith(".json")?"json":/\.(md|markdown)$/.test(n)?"markdown":"txt"}
