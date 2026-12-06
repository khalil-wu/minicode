"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { fileURLToPath } = require("node:url");
const repoRoot = "/Volumes/D/MiniCode";
const localPath = path.join(repoRoot, "desktop/artifact-template-picker-mcp.mjs");
const originalPath = "/Applications/ChatGPT.app/Contents/Resources/artifact-template-picker/server.mjs";
const skillName = "artifact-template-demo";
const root = "/memory/skills";
const directory = path.join(root, skillName);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const files = new Map([
 [path.join(directory, "SKILL.md"), Buffer.from("---\nname: artifact-template-demo\ndescription: Create a document using the demo template.\n---\nUse this template.")],
 [path.join(directory, "artifact-template.json"), Buffer.from(JSON.stringify({schemaVersion:1,kind:"document",reference:"assets/reference.docx",preview:"assets/preview.png"}))],
 [path.join(directory, "agents/openai.yaml"), Buffer.from('interface:\n  display_name: "Demo template"\n  icon_large: "assets/preview.png"\n')],
 [path.join(directory, "assets/reference.docx"), Buffer.from("fixture")],
 [path.join(directory, "assets/preview.png"), png]
]);
const dirs = new Set([root, directory, path.join(directory,"assets"), path.join(directory,"agents")]);
const missing = p => Object.assign(new Error("fixture path absent: " + p), {code:"ENOENT"});
const memfs = {
 existsSync:p=>files.has(p)||dirs.has(p),
 realpathSync:p=>{if (!files.has(p)&&!dirs.has(p))throw missing(p);return p;},
 statSync:p=>{if (!files.has(p)&&!dirs.has(p))throw missing(p);return {isFile:()=>files.has(p),isDirectory:()=>dirs.has(p),size:files.get(p)?.length??0};},
 readdirSync:p=>{if(!dirs.has(p))throw missing(p);const names=new Set([...files.keys(),...dirs].filter(q=>q!==p&&path.dirname(q)===p).map(q=>path.basename(q)));return [...names].map(name=>({name,isFile:()=>files.has(path.join(p,name)),isDirectory:()=>dirs.has(path.join(p,name))}));},
 readFileSync:(p,encoding)=>{if(!files.has(p))throw missing(p);return encoding?files.get(p).toString(encoding):Buffer.from(files.get(p));}
};
const asyncFs = Object.fromEntries(["realpath","stat","readFile","readdir"].map(k=>[k,async(...a)=>memfs[k+"Sync"](...a)]));
function source(pathname) { return fs.readFileSync(pathname,"utf8"); }
function makeContext(isOriginal) {
 const output=[];
 let lineHandler;
 const fakeProcess={argv:["node","/not-direct"],env:isOriginal?{CODEX_ARTIFACT_TEMPLATE_SKILLS:JSON.stringify([{skillName,skillPath:path.join(directory,"SKILL.md"),description:"Create a document using the demo template."}])}:{},stdin:{on:()=>{}},stdout:{write:text=>output.push(JSON.parse(text))}};
 const imports = {fs:isOriginal?asyncFs:memfs,os:{homedir:()=>"/unused"},path,process:fakeProcess,fileURLToPath,readline:{createInterface:()=>({on:(event,handler)=>{lineHandler=handler;}})}};
 const context=vm.createContext({Buffer,URL,process:fakeProcess,imports});
 let text=source(isOriginal?originalPath:localPath)
  .replace(/^#![^\n]*\n/, "")
  .replace(/^import .+ from .+;\r?$/mg, "")
  .replace(/^export /mg, "")
  .replaceAll("import.meta.url", JSON.stringify("file:///memory/picker.mjs"));
 const prefix=Object.keys(imports).filter(k=>k!=="process").map(k=>"const "+k+"=imports."+k+";").join("\n");
 text+="\n globalThis.audit = "+(isOriginal?"{handleRequest}":"{createTemplatePickerHandlers}")+";";
 new vm.Script(prefix+"\n"+text,{filename:isOriginal?originalPath:localPath}).runInContext(context);
 return {api:context.audit,output,respond:message=>lineHandler(JSON.stringify(message))};
}
(async()=>{
 const original=makeContext(true);
 await original.api.handleRequest("initialize",{protocolVersion:"2025-06-18",capabilities:{extensions:{"openai/elicitation":{form:{}}}}});
 const pending=original.api.handleRequest("tools/call",{name:"choose_artifact_template",arguments:{artifactKind:"document",templates:[{skillName}]}});
 for(let i=0;i<80&&original.output.length===0;i++)await Promise.resolve();
 assert.equal(original.output.length,1);
 const prompt=original.output[0];
 assert.equal(prompt.method,"openai/elicitation/create");
 const selection=prompt.params.requestedSchema.properties.selection;
 assert.equal(selection["x-openai-input"].options.length,1);
 assert.deepEqual(JSON.parse(JSON.stringify(selection["x-openai-input"].userOptions.accept)),[".docx"]);
 await original.respond({jsonrpc:"2.0",id:prompt.id,result:{action:"cancel"}});
 const originalResult=await pending;
 assert.equal(originalResult.structuredContent.status,"cancelled");
 const chooseArgs={name:"choose_artifact_template",arguments:{artifactKind:"document",templates:[{skillName}]}};
 const selectedPending=original.api.handleRequest("tools/call",chooseArgs);
 for(let i=0;i<80&&original.output.length<2;i++)await Promise.resolve();
 const selectionPrompt=original.output[1];
 await original.respond({jsonrpc:"2.0",id:selectionPrompt.id,result:{action:"accept",content:{selection:selectionPrompt.params.requestedSchema.properties.selection["x-openai-input"].options[0].uri}}});
 const selectedResult=await selectedPending;
 assert.equal(selectedResult.structuredContent.status,"selected");
 assert.equal(selectedResult.structuredContent.skillName,skillName);
 const uploadPending=original.api.handleRequest("tools/call",chooseArgs);
 for(let i=0;i<80&&original.output.length<3;i++)await Promise.resolve();
 await original.respond({jsonrpc:"2.0",id:original.output[2].id,result:{action:"accept",content:{selection:"file:///memory/annual-report.docx"}}});
 for(let i=0;i<80&&original.output.length<4;i++)await Promise.resolve();
 const savePrompt=original.output[3];
 assert.equal(savePrompt.params.requestedSchema.properties.displayName.default,"Annual Report");
 await original.respond({jsonrpc:"2.0",id:savePrompt.id,result:{action:"decline"}});
 const uploadResult=await uploadPending;
 assert.equal(uploadResult.structuredContent.status,"uploaded");
 assert.equal(uploadResult.structuredContent.saveForFutureUse,false);
 const local=makeContext(false);
 const handler=local.api.createTemplatePickerHandlers({roots:[root]});
 const localResult=handler.handleRequest({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"choose_artifact_template",arguments:{templateId:skillName}}});
 assert.equal(localResult.result.structuredContent.selected.id,skillName);
 assert.equal(local.output.length,0);
 const canonicalResult=handler.handleRequest({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"choose_artifact_template",arguments:{artifactKind:"document",templates:[{skillName}]}}});
 assert.equal(canonicalResult.result.isError,true);
 const result={
  scope:"Complete real picker modules executed in VM; only ES-module imports/exports/import.meta loading adapted. All template files, stdio, process, and filesystem are in memory. No real user files, windows, or servers are touched. Original non-Work stateful stdio openai/elicitation branch is tested, not a rendered UI or MCP2026 input_required continuation.",
  hashes:{local:crypto.createHash("sha256").update(source(localPath)).digest("hex"),original:crypto.createHash("sha256").update(source(originalPath)).digest("hex")},
  original:{requestMethod:prompt.method,optionCount:selection["x-openai-input"].options.length,accept:selection["x-openai-input"].userOptions.accept,cancelResult:originalResult.structuredContent,selectedResult:selectedResult.structuredContent,uploadSavePrompt:savePrompt.params.message,uploadResult:uploadResult.structuredContent},
  local:{clientRequestCount:local.output.length,selectedTemplate:localResult.result.structuredContent.selected.id,canonicalArgumentsError:canonicalResult.result.content[0].text}
 };
 console.log(JSON.stringify(result,null,2));
})().catch(error=>{console.error(error);process.exitCode=1;});
