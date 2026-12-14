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
assert(!signal([{id:"HDMI_2",activate:true,hdmiSignalExist:false}],cfg.inputId));
assert(signal([{id:"HDMI_2",activate:true}],cfg.inputId));
for (const key of [24,25,116,175,174,405,458,36,461]) assert(!captureKeys(key));
for (const key of [403,404,406,13,37]) assert(captureKeys(key));
const on = {visible:true,focused:true,signal:true,verified:true,foreground:true,mode:"pointer"};
assert(enabled(on));
for (const key of Object.keys(on)) assert(!enabled({...on,[key]:false}));

function testBridge(){
    const methods = {}, sent = [], replies = [];
    const service = {register(name){return methods[name] = new EventEmitter();}};
    const auth = {capability:cfg.capability,session:"1".repeat(32)};
    let socket,foreground,cancelled=false;
    bridge(service,cfg,{connect(options){
        assert.equal(options.host,cfg.ip);
        assert.equal(options.rejectUnauthorized,true);
        assert.equal(options.key,cfg.key);
        assert.equal(options.ca,cfg.ca);
        return socket = Object.assign(new EventEmitter(),{
            authorized:true,setNoDelay(){},
            destroy(){this.destroyed = true;},write(buf){sent.push([...buf]);return true;}
        });
    }},f=>{foreground=f;return ()=>{cancelled=true;};});
    function call(method,params={}) {
        methods[method].emit("request",{payload:{...auth,...params},isSubscription:true,
            uniqueToken:"mock",respond:r=>replies.push(r)});
        return replies.at(-1);
    }
    function start(){
        assert(call("control").subscribed);
        socket.emit("secureConnect");
        assert.deepEqual(sent.at(-1),[0]);
        socket.emit("data",Buffer.from([0]));
        assert(replies.at(-1).connected);
    }
    assert(!call("control",{capability:"wrong"}).returnValue);
    assert(!call("wake").returnValue);
    assert.equal(socket,undefined);
    assert.throws(()=>bridge(service,{...cfg,ca:""},{}));
    try {
        start();
        const active={seq:1,active:true,frames:[[4,13,0,1]]};
        assert(!call("frames",active).returnValue);
        assert(socket.destroyed && cancelled);
        start();
        foreground(cfg.inputAppId);
        assert(replies.at(-1).target);
        assert(!call("frames",{...active,session:"2".repeat(32)}).returnValue);
        assert.equal(call("frames",active).seq,1);
        assert.deepEqual(sent.at(-1),[4,4,13,0,1]);
        assert.equal(call("frames",{active:false,seq:2,frames:[]}).seq,2);
        assert.deepEqual(sent.at(-1),[2,3,0]);
        assert(!call("frames",{...active,seq:4}).returnValue);
        assert(socket.destroyed);
        start();
        foreground(cfg.inputAppId);
        foreground("youtube.leanback.v4");
        assert(socket.destroyed && replies.at(-1).leave);
        start();
        methods.control.emit("cancel",{uniqueToken:"mock"});
        assert(socket.destroyed);
        start();
        socket.emit("error");
        assert(socket.destroyed && replies.at(-1).leave);
    } finally {call("stop");}
}
testBridge();

function element(){
    const t=new EventEmitter();
    t.addEventListener=t.on;
    t.children=[];
    t.appendChild=child=>t.children.push(child);
    Object.defineProperty(t,"textContent",{set(value){this.text=value;this.children=[];}});
    t.focus=()=>{t.focused=true;};
    t.blur=()=>{if(t.focused){t.focused=false;t.emit("blur");}};
    return t;
}
function overlay(ticket,fault){
    let config;
    const els={}, requests={}, batches=[], timers=new Map();
    const get=id=>els[id]??=element();
    const document=Object.assign(element(),{createElement:element,getElementById:get,hidden:false,hasFocus:()=>true});
    const window=Object.assign(element(),{close(){this.closed=true;}});
    if (ticket) window.PalmSystem={launchParams:JSON.stringify({couchTicket:ticket})};
    function schedule(fn,ms){const id={fn,ms};timers.set(id,fn);return id;}
    const context=vm.createContext({
        document,window,console,crypto:require("node:crypto").webcrypto,
        setTimeout:schedule,setInterval:schedule,clearTimeout:id=>timers.delete(id),clearInterval:id=>timers.delete(id),
        XMLHttpRequest:class {
            open(method,path,async){assert(async);config=this;}
            send(){
                if (fault==="read") return this.onerror();
                if (fault==="throw") throw Error("Permission denied");
                this.responseText=fault==="invalid"?"{":fault==="unpaired"?"{}":JSON.stringify(cfg);
                if (fault!=="stall") this.onload();
            }
        },
        webOS:{fetchAppRootPath:()=>"",service:{request(uri,r){
            requests[r.method]=r;
            if (r.method==="frames") {
                batches.push(r.parameters);
                if (!context.block) r.onSuccess({seq:r.parameters.seq});
            }
            return {cancel(){r.cancelled=true;}};
        }}}
    });
    const html=fs.readFileSync("tv/app/index.html","utf8");
    const guard=html.match(/<script>([\s\S]*?)<\/script>/)[1];
    vm.runInContext(guard,context);
    if (fault==="script") window.emit("error",Error("missing script"));
    if (fault==="runtime") delete context.webOS;
    for (const file of ["controls","main"]) {
        if (fault===file) continue;
        vm.runInContext(fs.readFileSync("tv/app/"+file+".js","utf8"),context);
    }
    function press(keyCode){
        const e={keyCode,preventDefault(){}};
        document.emit("keydown",e);
        document.emit("keyup",e);
    }
    function status(ok){
        requests.getAllInputStatus.onSuccess({devices:[{id:cfg.inputId,activate:true,hdmiSignalExist:ok}]});
    }
    function start(wait=false){
        assert.deepEqual(Object.keys(requests),[]);
        assert(get("pad").hidden);
        assert.equal(get("choices").children.length,5);
        assert.equal(get("choices").children[0].text,"Connect on HDMI 2");
        assert.equal(get("choices").children[1].text,"Wait for HDMI 2 once");
        if(wait)press(40);
        press(13);
        assert(!requests.launch);
        requests.control.onSuccess({subscribed:true});
        assert(!requests.launch && !requests.getAllInputStatus);
        requests.control.onSuccess({connected:true});
        if(wait)assert(!requests.launch);
        else assert.equal(requests.launch.parameters.id,cfg.inputAppId);
        status(false);
        requests.control.onSuccess({target:true});
        assert(get("pad").hidden);
        assert(!requests["sensor2/getSensorInterval"]);
        status(true);
        assert(!get("pad").hidden);
    }
    return {start,status,press,context,requests,batches,timers,get,document,window,config};
}
// Exercise the inline guard before the runtime, external scripts and XHR.
for (const fault of ["read","invalid","unpaired","throw","runtime","controls","main","script","stall"]) {
    const {window,config,requests,timers,get}=overlay("a".repeat(32),fault);
    const fire=ms=>{
        const timer=[...timers.keys()].find(t=>t.ms===ms);
        assert(timer,fault+" timer "+ms);
        timers.delete(timer);timer.fn();
    };
    if (fault==="stall" || fault==="main") fire(5000);
    if (fault==="stall") config.onload(); // late response cannot resurrect the overlay
    assert(!get("panel").hidden && get("pad").hidden);
    assert.match(get("heading").text,/couldn.t start/);
    assert.equal(get("choices").children[0].text,"Close");
    fire(4000);
    assert(window.closed && !timers.size && !Object.keys(requests).length);
}
for (const key of [461,13]){
    const {press,window}=overlay(null,"invalid");
    press(key);
    assert(window.closed);
}
{
    const {get,config}=overlay(null,"stall");
    assert.equal(get("choices").children.length,0);
    config.responseText=JSON.stringify({...cfg,inputId:"HDMI_4",inputAppId:"com.webos.app.hdmi4"});
    config.onload();
    assert.equal(get("choices").children[0].text,"Connect on HDMI 4");
    assert.equal(get("choices").children[1].text,"Wait for HDMI 4 once");
}
{
    const {document,config,requests}=overlay(null,"stall");
    document.emit("webOSRelaunch",{detail:{couchTicket:"b".repeat(32)}});
    config.onload();
    assert.equal(requests.control.parameters.ticket,"b".repeat(32));
}
{
    const {start,press,context,requests:r,batches,get,window}=overlay();
    start();
    r["sensor2/getSensorInterval"].onSuccess({interval:1000,minInterval:10,maxInterval:1000});
    assert.equal(r["sensor2/setSensorInterval"].parameters.interval,16);
    r["sensor2/setSensorInterval"].onSuccess({});
    r["sensor2/getSensorEventData"].onSuccess({gyroscope:{x:1,z:0},interval:16});
    context.flush();
    assert.equal(batches.at(-1).frames[0][0],0);
    press(461);
    assert(!batches.at(-1).active && get("pad").hidden);
    press(40);press(13);
    const keyboard=get("keyboard");
    assert(keyboard.focused);
    keyboard.value="Ä";keyboard.emit("input");context.flush();
    assert(batches.at(-1).frames.some(f=>f[0]===5 && f[1]===196));
    press(461);press(461);press(13);
    assert(window.closed && r.stop && r.control.cancelled && r.getAllInputStatus.cancelled);
    assert.equal(r.stop.parameters.userInitiated,true);
    assert(r["sensor2/getSensorEventData"].cancelled);
    assert.equal(r["sensor2/setSensorInterval"].parameters.interval,1000);
}
{
    const {start,press,context,requests:r,batches,timers}=overlay();
    start(true);
    context.block=true;
    press(37);context.flush();
    const pending=r.frames;
    press(461);press(461);
    pending.onSuccess({seq:pending.parameters.seq});
    assert(!batches.at(-1).active); // A rapid resume must not skip the release.
    [...timers.keys()].find(t=>t.ms===1200).fn();
    assert(r.stop && r.control.cancelled);
}
{
    const {start,status,requests:r}=overlay();
    start();status(false);
    assert(r.stop && r.control.cancelled);
    assert.equal(r.stop.parameters.userInitiated,false);
}
{
    const {press,requests:r}=overlay();
    press(13);
    r.control.onSuccess({leave:true,reason:"PC unavailable"});
    assert(r.stop && r.control.cancelled && !r.launch);
}
{
    const {start,document,batches,timers,requests:r}=overlay();
    start();document.hidden=true;document.emit("visibilitychange");
    assert(!batches.at(-1).active);
    [...timers.keys()].find(t=>t.ms===1500).fn();
    assert(r.stop);
}
{
    const {start,requests:r,get,context,batches}=overlay();
    start();
    r["sensor2/getSensorInterval"].onFailure();
    r["sensor2/getSensorEventData"].onFailure();
    get("pad").emit("mousemove",{clientX:10,clientY:20});
    get("pad").emit("mousemove",{clientX:15,clientY:20});
    context.flush();
    assert.equal(batches.at(-1).frames[0][1],5);
    r.getAllInputStatus.onSuccess({subscribed:false});
    assert(r.stop);
}
{
    const ticket="7".repeat(32);
    const {requests:r,status,get}=overlay(ticket);
    assert.equal(r.control.parameters.ticket,ticket);
    r.control.onSuccess({subscribed:true,connected:true,target:true});
    assert(!r.launch && get("pad").hidden);
    status(true);
    assert(!get("pad").hidden);
    r.control.onSuccess({leave:true});
    assert(r.stop && r.control.cancelled);
}
// Only deliberate exit actions can pause automatic operation across restarts.
for (const cause of ["stop","yellow","heldBack","signal","focus","pagehide","timeout"]){
    const {requests:r,status,press,document,window,timers}=overlay("a".repeat(32));
    r.control.onSuccess({subscribed:true,connected:true,target:true});
    status(true);
    function fire(ms){[...timers.keys()].find(t=>t.ms===ms).fn();}
    switch (cause) {
        case "stop": press(461);press(13);break;
        case "yellow": press(405);break;
        case "heldBack": document.emit("keydown",{keyCode:461,preventDefault(){}});fire(900);break;
        case "signal": status(false);break;
        case "focus": document.hidden=true;document.emit("visibilitychange");fire(1500);break;
        case "pagehide": window.emit("pagehide");break;
        case "timeout": press(461);fire(45000);break;
    }
    assert.equal(r.stop.parameters.userInitiated,["stop","yellow","heldBack"].includes(cause),cause);
}
// Rapidly return to HDMI while a close notification and an unacknowledged
// batch from the previous session are still pending in the same web app.
{
    const first="1".repeat(32), second="2".repeat(32);
    const {requests:r,context,status,get,document,timers,window}=overlay(first);
    const old=r.control;
    old.onSuccess({subscribed:true,connected:true,target:true});
    status(true);
    const oldInput=r.getAllInputStatus;
    context.block=true;
    context.flush();
    const oldFrames=r.frames;
    old.onSuccess({leave:true,reason:"Left PC input"});
    const closing=[...timers.keys()].find(t=>t.ms===1500);
    const launch=couchTicket=>document.emit("webOSRelaunch",{detail:{couchTicket}});
    launch(first);launch("invalid");
    assert.equal(r.control,old);
    launch(second);
    assert.equal(r.control.parameters.ticket,second);
    assert.notEqual(r.control.parameters.session,old.parameters.session);
    assert(!timers.has(closing) && !window.closed);
    assert(get("pad").hidden);
    context.block=false;
    r.control.onSuccess({subscribed:true,connected:true,target:true});
    assert(get("pad").hidden,"do not reuse old HDMI status");
    status(true);
    assert.equal(r.frames.parameters.seq,1);
    oldInput.onSuccess({devices:[]});
    oldInput.onFailure();
    old.onSuccess({leave:true});
    old.onFailure();
    oldFrames.onFailure();
    oldFrames.onSuccess({seq:99});
    closing?.fn();
    assert(!window.closed && !r.control.cancelled && !get("pad").hidden);
}
// The next webOSRelaunch may arrive just before the old leave message.
{
    const first="3".repeat(32), second="4".repeat(32);
    const {requests:r,status,document,window}=overlay(first);
    const old=r.control;
    old.onSuccess({subscribed:true,connected:true,target:true});
    status(true);
    document.emit("webOSRelaunch",{detail:{couchTicket:second}});
    assert.equal(r.control,old);
    old.onSuccess({leave:true,reason:"Left PC input"});
    assert.equal(r.control.parameters.ticket,second);
    assert(!window.closed && old.cancelled);
}
for (const enable of [true,false]){
    const {requests:r,press}=overlay();
    press(40);press(40);if(!enable)press(40);press(13);
    assert.equal(r.automatic.parameters.enable,enable);
    assert.equal(r.automatic.parameters.subscribe,enable);
    press(461);
    assert(r.automatic.cancelled);
    assert(!r.launch && !r.control);
}
require("./automatic.test");
console.log("TV service, manual activation, LGMR1 menu, motion, release and shutdown checks passed.");
