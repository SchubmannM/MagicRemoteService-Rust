"use strict";
const tls = require("node:tls");
const EventEmitter = require("node:events");
const cfg = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const methods = {};
const service = {register(name){return methods[name] = new EventEmitter();}};
const auth = {capability:cfg.capability, session:"1".repeat(32)};
require("../../tv/service/bridge")(service,cfg,{
    // Preserve certificate verification against the packaged IP. Change only the TCP destination.
    connect(options){
        const socket = require("node:net").connect(Number(process.argv[2]),"127.0.0.1");
        return tls.connect({...options,socket});
    }
},onApp=>{onApp(cfg.inputAppId);return ()=>{};});
setTimeout(()=>process.exit(1),8000);
methods.control.emit("request",{isSubscription:true,payload:auth,respond(update){
    if (update.target) methods.frames.emit("request",{
        payload:{...auth,seq:1,active:true,frames:[[4,13,0,1]]},
        respond(r){if(r.seq!==1) process.exit(1);}
    });
    if (update.keyboard) process.exit(0);
}});
