"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {EventEmitter} = require("node:events");
const {enabled, signal, captureKeys} = require("../../tv/app/controls");
const bridge = require("../../tv/service/bridge");
const cfg = {appId:"org.mrsremote.couch",inputId:"HDMI_2",inputAppId:"com.webos.app.hdmi2",
    capability:"b".repeat(64),ip:"10.1.1.1",port:41230,ca:"ca",cert:"client",key:"dummy"};

assert(!signal([{id:"HDMI_3",activate:true}],cfg.inputId));
assert(signal([{id:"HDMI_2",activate:true}],cfg.inputId));
for (const key of [24,25,116,175,174,405,458,36]) assert(!captureKeys(key));
for (const key of [403,404,406,461,13,37]) assert(captureKeys(key));
const on = {visible:true,focused:true,signal:true,paused:false};
for (const key of Object.keys(on)) assert(!enabled({...on,[key]:!on[key]}));

const methods = {}, launched = [], sent = [], replies = [];
const service = {
    register(name){return methods[name] = new EventEmitter();},
    call(uri,params){launched.push(params.id);}
};
let socket;
const remote = bridge(service,cfg,{connect(options){
    assert.equal(options.host,cfg.ip);
    assert.equal(options.rejectUnauthorized,true);
    assert.equal(options.key,cfg.key);
    assert.equal(options.ca,cfg.ca);
    return socket = Object.assign(new EventEmitter(),{
        authorized:true,setNoDelay(){},setTimeout(){},
        destroy(){this.destroyed = true;},write(buf){sent.push([...buf]);return true;}
    });
}});
function frames(active,frames=[],capability=cfg.capability) {
    methods.frames.emit("request",{payload:{active,frames,capability},respond:r=>replies.push(r)});
}
remote.foreground("com.webos.app.hdmi3");
assert.deepEqual(launched,[]);
remote.foreground(cfg.inputAppId);
assert.deepEqual(launched,[cfg.appId]);
methods.control.emit("request",{payload:cfg,isSubscription:true,uniqueToken:"mock",respond:r=>replies.push(r)});
frames(true,[],"wrong");
remote.tick();
assert.equal(socket,undefined);
frames(true);
remote.tick();
socket.emit("secureConnect");
frames(true,[[4,13,0,1]]);
assert.deepEqual(sent,[[0]]);
socket.emit("data",Buffer.from([0]));
frames(true,[[4,13,0,1],[4,13,0,0]]);
assert.deepEqual(sent[1],[4,4,13,0,1,4,4,13,0,0]);
frames(false);
assert(socket.destroyed);
frames(true);
remote.tick();
remote.foreground("youtube.leanback.v4");
assert(socket.destroyed);
assert(replies.at(-1).leave);
assert.throws(()=>bridge(service,{...cfg,ca:""},{}));

// Execute the real overlay against a simulated TV. No LAN, TV, Steam, or Windows input.
function target(){
    const t = new EventEmitter();
    t.addEventListener = t.on;
    return t;
}
const el=()=>({...target(),style:{},appendChild(){},blur(){},focus(){}});
const document=Object.assign(target(),{body:el(),createElement:el,getElementById:el,hidden:false,hasFocus:()=>true});
const requests={};
const batches=[];
const context=vm.createContext({
    document,window:target(),console,clearTimeout(){},setInterval(){},setTimeout(){return 1;},
    XMLHttpRequest:class {open(){} send(){this.responseText=JSON.stringify(cfg);}},
    webOS:{fetchAppRootPath:()=>"",service:{request(uri,r){
        requests[r.method]=r;
        if(r.method==="frames") batches.push(r.parameters);
    }}}
});
for (const name of ["controls","main"]) vm.runInContext(fs.readFileSync("tv/app/"+name+".js","utf8"),context);
assert.equal(requests.launch.parameters.id,cfg.inputAppId);
requests.control.onSuccess({subscribed:true});
requests.getAllInputStatus.onSuccess({devices:[{id:"HDMI_2",activate:true}]});
requests.control.onSuccess({connected:true});
function tap(keyCode){
    document.emit("keydown",{keyCode});
    document.emit("keyup",{keyCode});
    context.flush();
}
tap(403);
assert.equal(batches.at(-1).frames.length,2);
tap(405);
tap(403);
assert.equal(batches.at(-1).active,false);
assert.equal(batches.at(-1).frames.length,0);
tap(405);
assert.equal(batches.at(-1).active,true);
tap(175);
assert.equal(batches.at(-1).frames.length,0);
document.hidden=true;
document.emit("visibilitychange");
tap(403);
assert(!batches.at(-1).active);
assert.equal(batches.at(-1).frames.length,0);
console.log("Overlay, TV keys, HDMI isolation, TLS policy and pause checks passed");
