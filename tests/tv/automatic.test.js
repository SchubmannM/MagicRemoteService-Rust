"use strict";
// Simulate input changes and the OS launching a fresh overlay. No live
// Activity Manager, network connections, PC input or saved configuration.
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const cfg={appId:"org.mrsremote.couch",inputAppId:"com.webos.app.hdmi2",
    capability:"3".repeat(64),ca:"test",key:"test",cert:"test"};
const methods={},activities=new Map(),launches=[],sockets=[];
let foreground="home", denied=false, observer;
const service={
    register(name){return methods[name]=new EventEmitter();},
    call(uri,p,cb){
        function reply(data={}){cb({payload:{returnValue:true,...data}});}
        if (uri.endsWith("/getForegroundAppInfo")) return reply({returnValue:!denied,appId:foreground});
        if (uri.endsWith("/create")){
            const a=p.activity;
            assert(!a.schedule && !a.type.power && !a.type.explicit && a.type.persist);
            assert.equal(a.trigger.where.val,cfg.inputAppId);
            assert(!JSON.stringify(a).includes(cfg.capability));
            activities.set(a.name,a);
            return reply();
        }
        if (uri.endsWith("/cancel")) {
            return reply(activities.delete(p.activityName)?{}:{returnValue:false,errorCode:2});
        }
        if (uri.endsWith("/launch")){
            launches.push(p);
            return reply();
        }
        throw Error("Unexpected call "+uri);
    }
};
const bridge=require("../../tv/service/bridge")(service,cfg,{
    connect(){
        const s=Object.assign(new EventEmitter(),{
            authorized:true,setNoDelay(){},write(){return true;},destroy(){this.destroyed=true;}
        });
        sockets.push(s);
        return s;
    }
},onApp=>{observer=onApp;onApp(foreground);return ()=>{};});
require("../../tv/service/automatic")(service,cfg,bridge);
const send=(name,payload)=>{
    const responses=[];
    methods[name].emit("request",{payload,isSubscription:true,uniqueToken:"mock",respond:r=>responses.push(r)});
    return responses;
};
const setup=enable=>send("automatic",{capability:cfg.capability,enable})[0].returnValue;
function change(id,trigger={returnValue:true,appId:id}){
    foreground=id;
    assert.equal(activities.size,1);
    const [activity]=activities.values();
    assert.equal(activity.trigger.where.op,id===cfg.inputAppId?"=":"!=");
    activities.delete(activity.name);
    return send("hdmiChanged",{...activity.callback.params,$activity:{trigger}});
}
const connect=()=>{
    const s=sockets.at(-1);
    s.emit("secureConnect");
    s.emit("data",Buffer.from([0]));
    return s;
};
try {
    assert(!activities.size && !sockets.length);
    assert(!send("automatic",{enable:true})[0].returnValue);
    assert(!send("hdmiChanged",{enter:true})[0].returnValue);
    denied=true;
    assert(!setup(true));
    assert(!activities.size);
    denied=false;
    assert(setup(true));
    assert(!sockets.length);
    change(cfg.inputAppId);
    sockets.at(-1).emit("error");
    assert(!launches.length);
    change("home");
    change(cfg.inputAppId);
    const pending=sockets.at(-1);
    change("other");
    assert(pending.destroyed);
    pending.emit("data",Buffer.from([0]));
    assert(!launches.length);
    const event=change(cfg.inputAppId);
    assert(!launches.length);
    const active=connect();
    assert.equal(launches.length,1);
    assert.equal(launches[0].id,cfg.appId);
    const ticket=launches[0].params.couchTicket;
    const auth={capability:cfg.capability,session:"1".repeat(32)};
    assert(!send("control",{...auth,ticket:"fake"})[0].returnValue);
    assert(!send("frames",{...auth,active:true,frames:[],seq:1})[0].returnValue);
    const client=send("control",{...auth,ticket});
    assert(client[0].connected && client[0].target && event[0].returnValue);
    assert(!send("control",{...auth,ticket})[0].returnValue);
    change("youtube");
    assert(active.destroyed && client.at(-1).leave);
    change(cfg.inputAppId);
    const second=connect();
    observer("home");
    assert(second.destroyed);
    assert(setup(false));
    assert(!activities.size);
    foreground="home";
    assert(setup(true));
    change(cfg.inputAppId,{returnValue:false,errorCode:2});
    assert(!activities.size); // A rejected trigger must not loop.
    foreground="home";
    assert(setup(true));
    change(cfg.inputAppId);
    const third=connect();
    assert(setup(false));
    assert(third.destroyed && !activities.size);
    assert(!send("control",{...auth,ticket})[0].returnValue);
} finally {bridge.disable();}
console.log("Automatic HDMI activation, authorization, disconnection and removal checks passed.");
