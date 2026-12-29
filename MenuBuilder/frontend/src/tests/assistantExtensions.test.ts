import { describe, expect, it } from "vitest";
import { extensionInput } from "../routes/assistant/extensions";

const sample = {id:"platerra_terminal",title:"PlaterraTerminal",version:1,description:"",functions:["config"],examples:[],denial:null};
const catalog = [sample];
describe("Device chat extension selection", () => {
  it("only accepts exact leading mentions", () => {
    expect(extensionInput("  @PLATERRATerminal   Меню\nна сегодня ", catalog)).toMatchObject({selected:sample,question:"Меню\nна сегодня"});
    expect(extensionInput("привет @PlaterraTerminal",catalog).mentioned).toBe(false);
    expect(extensionInput("«@PlaterraTerminal»",catalog).mentioned).toBe(false);
    expect(extensionInput("@PlaterraTerminal",catalog).question).toBe("");
  });
  it("suggests prefixes without silently selecting an extension", () => {
    expect(extensionInput("@",catalog).matches).toEqual(catalog);
    expect(extensionInput("@pla",catalog)).toMatchObject({matches:catalog, selected:undefined});
    expect(extensionInput("@other",catalog).matches).toEqual([]);
    expect(extensionInput("@PlaterraTerminal",[sample,sample]).selected).toBeUndefined();
  });
  it("preserves server access decisions and supports Cyrillic titles", () => {
    const other={...sample,id:"onec",title:"1С",denial:"Недоступно"};
    expect(extensionInput("@1с обмен",[sample,other]).selected).toEqual(other);
  });
});
