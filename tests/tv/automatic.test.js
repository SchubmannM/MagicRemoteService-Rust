"use strict";
// Simulated webOS, TV loopback SSAP server, TLS peer, storage and clock.
// Run the packaged service files together, including the actual WebSocket parser.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const crypto=require("node:crypto");
const {EventEmitter}=require("node:events");
const vm=require("node:vm");
const cfg={inputId:"HDMI_2",appId:"org.mrsremote.couch",inputAppId:"com.webos.app.hdmi2",
    capability:"3".repeat(64),ca:"test",key:"test",cert:"test",ip:"10.1.1.1",port:41230};
const auth={capability:cfg.capability,session:"1".repeat(32)};
const storage=new Map([["./config.json",JSON.stringify(cfg)]]);
const activities=new Map();
let denied=false;
function boot(initialSignal=true,denyLaunch=false){
    const inputs=[];
    function signal(live,extra={}){
        const device={id:cfg.inputId,appId:cfg.inputAppId,activate:true,connected:true,hdmiSignalExist:live,...extra};
        inputs.at(-1).emit("response",{payload:{returnValue:true,devices:[device]}});
    }
    let now=0;
    const methods={},timers=new Set(),launches=[],sockets=[],requests=[],holds=new Set();
    function timer(fn,ms,repeat=false){const t={fn,ms,repeat};timers.add(t);return t;}
    function fire(ms,repeat=false){
        const t=[...timers].find(t=>t.ms===ms && t.repeat===repeat);
        assert(t,"missing timer "+ms);
        if (!repeat) timers.delete(t);
        t.fn();
    }
    class Service {
        constructor(){
            this.activityManager={
                create(name,fn){holds.add(name);fn({name});},
                complete(activity,fn){holds.delete(activity.name);fn();}
            };
        }
        register(name){return methods[name]=new EventEmitter();}
        subscribe(uri,p){
            assert.equal(uri,"luna://com.webos.service.eim/getAllInputStatus");
            assert.equal(p.subscribe,true);
            const sub=new EventEmitter();
            inputs.push(sub);
            sub.cancel=()=>{sub.cancelled=true;};
            sub.on=(name,fn)=>{
                EventEmitter.prototype.on.call(sub,name,fn);
                if (name==="response" && initialSignal!==null) signal(initialSignal);
                return sub;
            };
            return sub;
        }
        call(uri,p,cb){
            const reply=(data={})=>cb({payload:{returnValue:true,...data}});
            if (uri.endsWith("/create")){
                const a=p.activity;
                assert(a.type.persist && a.type.power===false);
                assert(!a.trigger && a.schedule.interval==="00d00h01m00s");
                assert(!JSON.stringify(a).includes(cfg.capability));
                if (denied) return reply({returnValue:false});
                activities.set(a.name,a);
            } else if (uri.endsWith("/cancel")){
                if (!activities.delete(p.activityName)) return reply({returnValue:false,errorCode:2});
            } else if (uri.endsWith("/launch")) {
                assert.equal(p.id,cfg.appId);
                launches.push(p.params.couchTicket);
                if (denyLaunch) return reply({returnValue:false});
            } else throw Error("Unexpected Luna call "+uri);
            reply();
        }
    }
    function socket(){
        return Object.assign(new EventEmitter(),{
            sent:[],authorized:true,setNoDelay(){},destroy(){this.destroyed=true;},
            write(data){this.sent.push(Buffer.from(data));return true;}
        });
    }
    const modules={
        "webos-service":Service,crypto,
        fs:{
            existsSync:path=>storage.has(path),
            readFileSync(path){if (!storage.has(path)) throw Error("missing");return storage.get(path);},
            writeFileSync(path,data,opts){assert.equal(opts.mode,0o600);storage.set(path,data);},
            unlinkSync(path){if (!storage.delete(path))throw Object.assign(Error(),{code:"ENOENT"});}
        },
        http:{request(options){
            assert.equal(options.host,"127.0.0.1");
            assert.equal(options.port,3000);
            const req=Object.assign(socket(),{options,end(){}});
            requests.push(req);
            return req;
        }},
        tls:{connect(options){
            assert(options.rejectUnauthorized && options.host===cfg.ip);
            const s=socket();sockets.push(s);return s;
        }}
    };
    function load(file){
        const context={
            module:{exports:{}},console,Buffer,Date:{now:()=>now},require:name=>modules[name],
            setTimeout:timer,setInterval:(fn,ms)=>timer(fn,ms,true),clearTimeout:t=>timers.delete(t),clearInterval:t=>timers.delete(t)
        };
        vm.runInNewContext(fs.readFileSync("tv/service/"+file+".js","utf8"),context,{filename:file+".js"});
        return context;
    }
    for (const name of ["bridge","automatic"]) modules["./"+name]=load(name).module.exports;
    const context=load("service");
    function send(name,payload){
        const responses=[];
        methods[name].emit("request",{payload,isSubscription:name==="control" || payload.subscribe===true,uniqueToken:"mock",respond:r=>responses.push(r)});
        return responses;
    }
    function register(){
        const req=requests.at(-1),s=socket();
        assert(req && !req.destroyed);
        const accept=crypto.createHash("sha1").update(req.options.headers["Sec-WebSocket-Key"]+
            "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        req.emit("upgrade",{headers:{"sec-websocket-accept":accept}},s,Buffer.alloc(0));
        s.message=value=>{
            const b=Buffer.from(JSON.stringify(value));
            assert(b.length<126);
            s.emit("data",Buffer.from([129,b.length]));
            s.emit("data",b);
        };
        const read=()=>{
            let msg;
            context.UnframeData(s.sent.shift(),(f,fin,r1,r2,r3,op,mask,data)=>{
                assert(mask);
                msg=JSON.parse(context.Unmask(mask,data).toString());
            });
            return msg;
        };
        assert.equal(read().type,"hello");
        s.message({type:"hello"});
        const reg=read();
        assert.equal(reg.type,"register");
        assert.deepEqual(reg.payload.manifest.permissions,["READ_RUNNING_APPS"]);
        s.saved=reg.payload["client-key"];
        s.authorize=()=>{
            s.message({type:"registered",payload:{"client-key":"local-key"}});
            const request=read();
            assert.equal(request.type,"subscribe");
            assert.equal(request.uri,"ssap://com.webos.applicationManager/getForegroundAppInfo");
        };
        s.change=appId=>s.message({type:"response",id:"3",payload:{appId}});
        return s;
    }
    function verified(){
        const s=sockets.at(-1);
        s.emit("secureConnect");
        s.emit("data",Buffer.from([0]));
        return s;
    }
    return {send,requests,sockets,register,fire,verified,holds,timers,launches,inputs,signal,
        advance:ms=>{now+=ms;},
        cancelControl:()=>methods.control.emit("cancel",{uniqueToken:"mock"}),
        cancel:()=>methods.automatic.emit("cancel",{uniqueToken:"mock"}),
        setup:enable=>send("automatic",{...auth,enable,subscribe:enable})};
}
const tv=boot();
assert(!tv.requests.length && !tv.holds.size);
assert(!tv.send("automatic",{enable:true})[0].returnValue);
assert(!tv.send("resumeHDMI",{})[0].returnValue);
const abandoned=boot();
abandoned.setup(true);
const pendingApproval=abandoned.register();
abandoned.cancel();
assert(pendingApproval.destroyed && !abandoned.timers.size && !abandoned.holds.size && !activities.size);
const refused=tv.setup(true);
tv.register().message({type:"error"});
assert(!refused[0].returnValue && !tv.holds.size && !tv.timers.size);
denied=true;
const unavailable=tv.setup(true);
let s=tv.register();
s.authorize();s.change("home");
assert(!unavailable[0].returnValue && !activities.size && !tv.holds.size);
denied=false;
const setup=tv.setup(true);
s=tv.register();s.authorize();
assert(!activities.size && !setup.length);
s.change("home");
assert(setup[0].returnValue && activities.size===1 && tv.holds.size===1);
const resume=[...activities.values()][0].callback.params;
tv.send("resumeHDMI",resume);
assert.equal(tv.requests.length,3);
s.change("other");
assert(!tv.sockets.length);
s.change(cfg.inputAppId);
tv.sockets.at(-1).emit("error",{code:"ECONNREFUSED"});
tv.fire(5000);
const pending=tv.sockets.at(-1);
s.change("youtube");
assert(pending.destroyed);
tv.verified();
assert(!tv.launches.length);
s.change(cfg.inputAppId);
s.change(cfg.inputAppId);
assert.equal(tv.sockets.length,3);
const active=tv.verified();
const ticket=tv.launches.at(-1);
assert(ticket && tv.launches.length===1 && tv.requests.length===3);
assert(!tv.send("control",{...auth,ticket:"fake"})[0].returnValue);
assert(!tv.send("frames",{...auth,active:true,frames:[],seq:1})[0].returnValue);
const client=tv.send("control",{...auth,ticket});
assert(client[0].connected && client[0].target);
assert(!tv.send("control",{...auth,ticket})[0].returnValue);
s.change("home");
assert(active.destroyed && client.at(-1).leave);
s.change(cfg.inputAppId);
const second=tv.verified();
s.emit("close");
assert(second.destroyed);
tv.fire(5000);
tv.requests.at(-1).emit("error");
tv.fire(10000);
s=tv.register();
assert.equal(s.saved,"local-key");
s.authorize();s.change(cfg.inputAppId);
tv.verified();
tv.send("control",{...auth,ticket:tv.launches.at(-1)});
tv.send("stop",{...auth,userInitiated:true});
const count=tv.sockets.length;
const paused=boot();
const pausedSocket=paused.register();
pausedSocket.authorize();pausedSocket.change(cfg.inputAppId);
assert(!paused.sockets.length);
s.emit("close");
tv.fire(5000);
s=tv.register();s.authorize();s.change(cfg.inputAppId);
assert.equal(tv.sockets.length,count);
s.change("home");s.change(cfg.inputAppId);
assert.equal(tv.sockets.length,count+1);

// Simulate a fresh service process after standby using only persisted state.
const resumed=boot();
resumed.send("resumeHDMI",resume);
assert.equal(resumed.requests.length,1);
s=resumed.register();s.authorize();s.change(cfg.inputAppId);
const last=resumed.verified();
assert(resumed.setup(false)[0].returnValue);
assert(last.destroyed && s.destroyed && !activities.size && !resumed.holds.size && !resumed.timers.size);
resumed.send("resumeHDMI",resume);
assert.equal(resumed.requests.length,1);
assert.equal(storage.size,1);
assert(!boot().requests.length);
// Disconnect while still on the same input. Exercise the watcher, actual
// bridge, the webOS callback and the wire-level SSAP parser in one process.
{
    const rig=boot();
    rig.setup(true);
    let watch=rig.register();
    watch.authorize();watch.change("home");watch.change(cfg.inputAppId);
    let seq=0;
    function claim(){
        const socket=rig.verified();
        const credentials={...auth,session:(++seq).toString(16).padStart(32,"0")};
        const client=rig.send("control",{...credentials,ticket:rig.launches.at(-1)});
        assert(client[0].target);
        assert.equal(rig.send("frames",{...credentials,active:true,seq:1,frames:[]})[0].seq,1);
        return {credentials,socket,client};
    }
    const first=claim();
    first.socket.emit("error",{code:"ECONNRESET"});
    first.socket.emit("close");
    assert(first.client.at(-1).leave && first.socket.destroyed);
    assert.equal([...rig.timers].filter(t=>t.ms===5000).length,1);
    rig.fire(5000);
    const second=claim();
    assert.notEqual(rig.launches[0],rig.launches[1]);
    rig.send("stop",{...first.credentials,userInitiated:true});
    assert(!second.socket.destroyed,"ignore old overlay stop");
    second.socket.emit("close");
    rig.fire(10000);
    const third=claim();
    rig.send("stop",{...third.credentials,userInitiated:false});
    assert(!storage.get("./AutomaticHDMI").endsWith("-paused"));
    rig.fire(20000);
    const fourth=claim();
    watch.message({type:"error",id:3,error:"503 service unavailable"});
    assert(fourth.socket.destroyed && activities.size===1 && storage.has("./AutomaticHDMI"));
    assert.equal(storage.get("./SsapClientKey"),"local-key");
    rig.fire(5000);
    watch=rig.register();
    watch.message({type:"error",id:2,payload:{returnValue:false,errorCode:503}});
    assert.equal(storage.get("./SsapClientKey"),"local-key");
    rig.fire(10000);
    watch=rig.register();
    assert.equal(watch.saved,"local-key");
    watch.authorize();watch.change(cfg.inputAppId);
    const recovered=claim();
    rig.advance(7000);
    rig.send("frames",{...recovered.credentials,active:true,seq:2,frames:[]});
    rig.fire(1000,true);
    assert(recovered.socket.destroyed,"PC stopped answering heartbeats");
    rig.fire(5000);
    const stable=claim();
    rig.advance(31000);
    stable.socket.emit("error",{code:"ETIMEDOUT"});
    assert([...rig.timers].some(t=>t.ms===5000),"stable control resets retry delay");
    watch.change("home");
    assert(![...rig.timers].some(t=>t.ms===5000),"input change cancels retry");
    watch.change(cfg.inputAppId);
    rig.sockets.at(-1).emit("error",{code:"CERT_HAS_EXPIRED"});
    assert(![...rig.timers].some(t=>t.ms===5000),"certificate failure is not a network drop");
    watch.change("home");watch.change(cfg.inputAppId);
    const deliberate=claim();
    rig.cancelControl();
    assert([...rig.timers].some(t=>t.ms===5000));
    rig.send("stop",{...deliberate.credentials,userInitiated:true});
    assert(![...rig.timers].some(t=>t.ms===5000),"delayed deliberate stop cancels pending retry");
    assert(storage.get("./AutomaticHDMI").endsWith("-paused"));
    watch.change("home");watch.change(cfg.inputAppId);
    claim();
    watch.message({type:"error",id:3,error:"403 forbidden"});
    assert(!activities.size && !storage.has("./AutomaticHDMI") && !rig.timers.size);
    rig.setup(false);
}
// EIM must report the paired port live before a PC connection or overlay.
{
    const rig=boot(false);
    rig.setup(true);
    const feed=rig.register();
    feed.authorize();feed.change("home");feed.change(cfg.inputAppId);
    rig.signal(true,{id:"HDMI_3"});
    rig.signal(true,{appId:"com.webos.app.hdmi1"});
    rig.signal(true,{activate:false});
    rig.signal(true,{connected:false});
    rig.signal(undefined);
    assert.equal(rig.sockets.length,0);
    rig.signal(true);
    const pending=rig.sockets.at(-1);
    rig.signal(false);
    rig.verified();
    assert(pending.destroyed && !rig.launches.length);
    rig.signal(true);
    const peer=rig.verified();
    rig.send("control",{...auth,ticket:rig.launches.at(-1)});
    rig.send("frames",{...auth,active:true,seq:1,frames:[]});
    rig.signal(false);
    assert(peer.destroyed);
    assert(![...rig.timers].some(t=>!t.repeat));
    rig.signal(true);
    // Two overlays fail before any active input report. No third pop-up.
    for (let i=0;i<2;i++){
        rig.verified();
        const claim=rig.send("control",{...auth,ticket:rig.launches.at(-1)});
        assert(claim[0].connected);
        rig.send("frames",{...auth,active:false,seq:1,frames:[]});
        rig.send("stop",{...auth,userInitiated:false});
        if (!i) rig.fire(5000);
    }
    const before=rig.sockets.length;
    rig.signal(true);
    feed.change(cfg.inputAppId);
    assert.equal(rig.launches.length,3);
    assert.equal(rig.sockets.length,before);
    assert(rig.inputs.at(-1).cancelled && ![...rig.timers].some(t=>!t.repeat));
    feed.change("home");feed.change(cfg.inputAppId);
    rig.signal(true);
    assert.equal(rig.sockets.length,before+1);
    rig.setup(false);
    assert(!rig.timers.size && rig.inputs.every(x=>x.cancelled));
}
{
    const rig=boot(null);
    rig.setup(true);
    const feed=rig.register();
    feed.authorize();feed.change("home");feed.change(cfg.inputAppId);
    const first=rig.inputs.at(-1);
    rig.fire(5000);
    assert(first.cancelled && !rig.sockets.length);
    rig.fire(5000);
    rig.inputs.at(-1).emit("response",{payload:{returnValue:false}});
    assert(!rig.launches.length && !rig.sockets.length);
    feed.change("home");
    rig.signal(true);
    assert(!rig.sockets.length && ![...rig.timers].some(t=>!t.repeat));
    rig.setup(false);
}
// Silent PC connection failures leave both visible attempts available.
// A webOS launch denial consumes one attempt even if no overlay can start.
{
    const rig=boot(true,true);
    rig.setup(true);
    const feed=rig.register();
    feed.authorize();feed.change("home");feed.change(cfg.inputAppId);
    for (const delay of [5000,10000,20000]) {
        rig.sockets.at(-1).emit("error",{code:"ECONNREFUSED"});
        rig.fire(delay);
    }
    assert.equal(rig.launches.length,0);
    assert(rig.verified().destroyed);
    rig.fire(40000);
    assert(rig.verified().destroyed);
    assert.equal(rig.launches.length,2);
    assert(rig.inputs.at(-1).cancelled && ![...rig.timers].some(t=>!t.repeat));
    rig.setup(false);
}
// A floating app may be reported as foreground by SSAP. Closing it must
// not trigger another launch when webOS exposes the same HDMI input again.
for (const claimed of [false,true]) {
    const rig=boot();
    const setup=rig.setup(true);
    let feed=rig.register();
    feed.authorize();feed.change(cfg.appId);
    assert(setup[0].returnValue,"setup can start in Couch Remote");
    feed.change(cfg.inputAppId);
    const peer=rig.verified();
    const client=claimed && rig.send("control",{...auth,ticket:rig.launches.at(-1)});
    if (claimed) rig.send("frames",{...auth,active:true,seq:1,frames:[]});
    for (let i=0;i<8;i++) {
        feed.change(cfg.appId);
        feed.change(cfg.inputAppId);
        if (!rig.sockets.at(-1).destroyed) rig.verified();
    }
    assert.equal(rig.launches.length,1,"own overlay must not rearm HDMI");
    assert(peer.destroyed && (!claimed || client.at(-1).leave));
    assert(![...rig.timers].some(t=>!t.repeat));
    assert(storage.get("./AutomaticHDMI").endsWith("-paused"));
    feed.emit("close");rig.fire(5000);
    feed=rig.register();feed.authorize();feed.change(cfg.appId);
    feed.change("");feed.change(cfg.inputAppId);
    assert.equal(rig.sockets.length,1,"reconnection and blank reports preserve pause");
    feed.change(cfg.appId);feed.change("home");feed.change(cfg.inputAppId);
    rig.verified();
    assert.equal(rig.launches.length,2,"a different app rearms automatic control");
    rig.setup(false);
}
// Loading the saved pause must not rearm the overlay during a service restart.
{
    const rig=boot();
    rig.setup(true);
    let feed=rig.register();
    feed.authorize();feed.change("home");feed.change(cfg.inputAppId);
    rig.verified();
    feed.change(cfg.appId);
    const restarted=boot();
    feed=restarted.register();
    feed.authorize();feed.change(cfg.appId);feed.change(cfg.inputAppId);
    assert(!restarted.sockets.length);
    feed.change("com.webos.app.hdmi3");feed.change(cfg.inputAppId);
    restarted.verified();
    assert.equal(restarted.launches.length,1);
    restarted.setup(false);
}
// A provider cancellation invalidates even the most recent positive report.
// Old callbacks and local cleanup must not start a second listener.
for (const phase of ["idle","pending","active","retry"]) {
    const rig=boot(null);
    rig.setup(true);
    const feed=rig.register();
    feed.authorize();feed.change("home");feed.change(cfg.inputAppId);
    rig.signal(phase!=="idle");
    const old=rig.inputs.at(-1),peer=rig.sockets.at(-1);
    let client;
    if (phase==="active") {
        rig.verified();
        client=rig.send("control",{...auth,ticket:rig.launches.at(-1)});
        rig.send("frames",{...auth,active:true,seq:1,frames:[]});
    }
    if (phase==="retry") peer.emit("error",{code:"ECONNREFUSED"});
    old.emit("cancel");
    assert(!peer || peer.destroyed);
    assert(!client || client.at(-1).leave);
    if (phase==="pending") rig.verified();
    assert.equal(rig.launches.length,phase==="active"?1:0);
    old.emit("cancel");
    assert.equal([...rig.timers].filter(t=>!t.repeat).length,1,"one resubscribe timer");
    rig.fire(5000);
    assert.equal(rig.inputs.length,2);
    old.emit("response",{payload:{devices:[{id:cfg.inputId,activate:true,hdmiSignalExist:true}]}});
    old.emit("cancel");
    assert.equal(rig.sockets.length,peer?1:0,"old signal cannot start control");
    rig.signal(true);
    assert.equal(rig.sockets.length,peer?2:1,"fresh signal permits control");
    const second=rig.inputs.at(-1);
    feed.change("home");
    second.emit("cancel");
    assert(second.cancelled && ![...rig.timers].some(t=>!t.repeat));
    rig.setup(false);
}
const renewal=resumed.setup(true);
s=resumed.register();s.authorize();s.change("home");
assert(renewal[0].returnValue);
s.emit("error");resumed.fire(5000);
s=resumed.register();
s.message({type:"response",id:2,payload:{pairingType:"PROMPT"}});
assert(!activities.size && !resumed.timers.size && !resumed.holds.size && !storage.has("./SsapClientKey"));
// Manual control uses the same public SSAP path but holds no background activity.
const manual=boot();
const messages=manual.send("control",auth);
assert(!manual.requests.length);
const peer=manual.verified();
const standalone=manual.register();
standalone.authorize();
standalone.change(cfg.inputAppId);
assert(messages.at(-1).target && !manual.holds.size && !activities.size);
manual.fire(20000,true);
assert.equal(standalone.sent.at(-1)[0],137);
standalone.emit("data",Buffer.from([138,0]));
manual.fire(20000,true);
assert(!peer.destroyed);
manual.fire(20000,true);
assert(peer.destroyed && standalone.destroyed && messages.at(-1).leave && !manual.timers.size);
console.log("TV-local SSAP pairing, HDMI, retry, standby recovery, explicit stop and cleanup checks passed.");
