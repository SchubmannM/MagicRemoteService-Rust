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

// Exercise the real service startup and observer with no real TV or network.
{
    let monitor,local,attempts=0,stopped=false,failed=false,app;
    const modules={
        "webos-service":class {
            subscribe(uri){assert(uri.endsWith("/getForegroundAppInfo"));
                return local=Object.assign(new EventEmitter(),{cancel(){stopped=true;}});
            }
        },
        fs:{readFileSync:()=>JSON.stringify(cfg)},tls:{},crypto:require("node:crypto"),
        http:{request(o){
            attempts++;
            assert.equal(o.host,"127.0.0.1");
            assert.equal(o.port,3000);
            return Object.assign(new EventEmitter(),{end(){this.emit("error");},destroy(){}});
        }},
        "./bridge":(_service,_cfg,_tls,observe)=>{monitor=observe;},
        "./automatic":()=>{}
    };
    vm.runInNewContext(fs.readFileSync("tv/service/service.js","utf8"),
        {require:name=>modules[name],Buffer,setTimeout,clearTimeout});
    assert(!local && !attempts);
    const observe=()=>monitor(id=>{app=id;},()=>{failed=true;});
    let cancel=observe();
    local.emit("response",{payload:{returnValue:true,appId:cfg.inputAppId}});
    assert.equal(app,cfg.inputAppId);
    cancel();
    assert(stopped && !attempts);
    cancel=observe();
    local.emit("response",{payload:{returnValue:true,appId:cfg.inputAppId}});
    local.emit("response",{payload:{returnValue:false}});
    assert(failed && !attempts);
    cancel();
    failed=false;
    cancel=observe();
    local.emit("response",{payload:{returnValue:false}});
    assert.equal(attempts,1);
    assert(failed);
    cancel();
}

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
function overlay(ticket){
    const els={}, requests={}, batches=[], timers=new Map();
    const get=id=>els[id]??=element();
    const document=Object.assign(element(),{createElement:element,getElementById:get,hidden:false,hasFocus:()=>true});
    const window=Object.assign(element(),{close(){this.closed=true;}});
    if (ticket) window.PalmSystem={launchParams:JSON.stringify({couchTicket:ticket})};
    function schedule(fn,ms){const id={fn,ms};timers.set(id,fn);return id;}
    const context=vm.createContext({
        document,window,console,crypto:require("node:crypto").webcrypto,
        setTimeout:schedule,setInterval:schedule,clearTimeout:id=>timers.delete(id),clearInterval:id=>timers.delete(id),
        XMLHttpRequest:class {open(){} send(){this.responseText=JSON.stringify(cfg);}},
        webOS:{fetchAppRootPath:()=>"",service:{request(uri,r){
            requests[r.method]=r;
            if (r.method==="frames") {
                batches.push(r.parameters);
                if (!context.block) r.onSuccess({seq:r.parameters.seq});
            }
            return {cancel(){r.cancelled=true;}};
        }}}
    });
    for (const file of ["controls","main"]) vm.runInContext(fs.readFileSync("tv/app/"+file+".js","utf8"),context);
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
    return {start,status,press,context,requests,batches,timers,get,document,window};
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
for (const enable of [true,false]){
    const {requests:r,press}=overlay();
    press(40);press(40);if(!enable)press(40);press(13);
    assert.equal(r.automatic.parameters.enable,enable);
    assert(!r.launch && !r.control);
}
require("./automatic.test");
console.log("TV service, manual activation, LGMR1 menu, motion, release and shutdown checks passed.");
