"use strict";
const tls = require("node:tls");
const EventEmitter = require("node:events");
const cfg = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const methods = {};
const service = {register(name){return methods[name] = new EventEmitter();}, call(){}};
const bridge = require("../../tv/service/bridge")(service,cfg,{
    // Preserve certificate verification against the packaged IP. Change only the TCP destination.
    connect(options){
        const socket = require("node:net").connect(Number(process.argv[2]),"127.0.0.1");
        return tls.connect({...options,socket});
    }
});
setTimeout(()=>process.exit(1),8000);
function frames(frames){
    methods.frames.emit("request",{payload:{capability:cfg.capability,active:true,frames},respond(){}});
}
methods.control.emit("request",{isSubscription:true,payload:cfg,respond(update){
    if (update.connected) frames([[4,13,0,1]]);
    if (update.keyboard) process.exit(0);
}});
bridge.foreground(cfg.inputAppId);
frames([]);
bridge.tick();
