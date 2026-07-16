import { describe,expect,it } from "vitest";
import { groupModeName,normalizeMemberOrder,sourceType } from "./domain";
describe("frontend domain helpers",()=>{
 it("preserves selected member speaking order",()=>expect(normalizeMemberOrder(["b","a"],["a","b","c"])).toEqual(["b","a","c"]));
 it("removes deselected members",()=>expect(normalizeMemberOrder(["b","a"],["a"])).toEqual(["a"]));
 it("adds newly selected members at the end",()=>expect(normalizeMemberOrder(["b"],["b","a","c"])).toEqual(["b","a","c"]));
 it("returns empty when nothing selected",()=>expect(normalizeMemberOrder(["a","b"],[])).toEqual([]));
 it("labels all group modes",()=>expect(["sequential","random","user_selected","role_selected","moderator"].map(x=>groupModeName(x as never))).toEqual(["顺序","随机","指定","角色点名","主持"]));
 it("recognizes supported knowledge files",()=>{expect(sourceType("a.JSON")).toBe("json");expect(sourceType("a.md")).toBe("markdown");expect(sourceType("a.txt")).toBe("txt")});
 it("treats .markdown as markdown",()=>expect(sourceType("notes.markdown")).toBe("markdown"));
 it("defaults unknown extensions to txt",()=>{expect(sourceType("data.csv")).toBe("txt");expect(sourceType("noext")).toBe("txt")});
 it("is case-insensitive for extensions",()=>{expect(sourceType("A.Md")).toBe("markdown");expect(sourceType("B.Json")).toBe("json")});
});
