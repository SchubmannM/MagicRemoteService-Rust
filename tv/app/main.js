"use strict";

const startup=window.couchStartup;
const $=id=>document.getElementById(id);
const pad=$("pad"), panel=$("panel"), keyboard=$("keyboard");
let root,cfg,hdmi,service,initialTicket;
function rawRequest(uri,options) {
    try { return webOS.service.request(uri,options); }
    catch (_) { if (options.onFailure) options.onFailure(); }
}
// A relaunch may reuse this document. Never let a late callback from the
// previous session acknowledge a new batch, restore its signal or close it.
let generation=0, closeTimer, lastTicket, pendingLaunch;
function request(uri,options) {
    const owner=generation;
    const scoped={...options};
    for (const key of ["onSuccess","onFailure"]) {
        if (options[key]) scoped[key]=value=>{
            if (owner===generation && mode()!=="closed") options[key](value);
        };
    }
    return rawRequest(uri,scoped);
}
const state={mode:"loading",verified:false,foreground:false,signal:false,visible:!document.hidden,focused:document.hasFocus()};
let control, setup, input, motion, session, heartbeat, timeout, ackTimer, tipTimer, scheduled, blurTimer;
const menuKeys=new Set();
let items=[], selection=0, queue=[], seq=0, waiting=0, dirty=false, releasePending=false, pressed, backTimer;
let residualX=0,residualY=0, lastPoint=null, scrolling=0, scrollTimer;
const mode=()=>state.mode;
function tip(text) {
    clearTimeout(tipTimer);
    $("tip").textContent=text;
    $("tip").hidden=false;
    tipTimer=setTimeout(()=>{$("tip").hidden=true;},2800);
}
function cursor(hide) {
    if (window.webOSSystem) webOSSystem.setCursor(hide ? root+"/cursor.png":"default",0,0);
}
function channel(method,extra,callbacks={}) {
    return request(service,{method,parameters:{capability:cfg.capability,session,...extra},...callbacks});
}
function deadline(ms) {
    clearTimeout(timeout);
    timeout=setTimeout(()=>end("Session timed out"),ms);
}
function reset() {
    clearTimeout(pressed?.timer);
    clearInterval(scrollTimer);
    clearTimeout(backTimer);
    backTimer=pressed=scrollTimer=lastPoint=null;
    scrolling=residualX=residualY=0;
    queue=[];
}
function userStop(){end(undefined,true);}
function end(reason,userInitiated=false) {
    if (mode()==="closed") return;
    state.mode="closed";
    const owner=++generation;
    pad.hidden=panel.hidden=true;
    reset();
    clearInterval(heartbeat);
    for (const t of [timeout,ackTimer,tipTimer,scheduled,blurTimer]) clearTimeout(t);
    // A failed Luna request must not prevent the overlay from closing.
    for (const cleanup of [
        ()=>session && channel("stop",{userInitiated}), ()=>control?.cancel(), ()=>setup?.cancel(), ()=>input?.cancel(),
        ()=>motion?.stop(), ()=>keyboard.blur(), ()=>cursor(false)
    ]) { try { cleanup(); } catch (_) {} }
    // The next launch can reach the same document before its leave event.
    const queued=pendingLaunch;
    pendingLaunch=null;
    if (!userInitiated && queued && queued.until>Date.now()) return relaunch(queued.ticket);
    function close(){
        if (generation!==owner || mode()!=="closed") return;
        if(window.webOSSystem && webOSSystem.close) webOSSystem.close();
        else window.close();
    }
    if (typeof reason==="string" && reason) {tip(reason);closeTimer=setTimeout(close,1500);}
    else close();
}

// Exactly one outstanding batch. On a missing acknowledgement, never replay a
// click or keep the session alive after a lost release.
function flush(){
    if (!session || mode()==="closed") return;
    if (!enabled(state)) releasePending=true;
    if (waiting) {dirty=true;return;}
    clearTimeout(scheduled);
    scheduled=null;
    // Serialize a release even if the user resumes while a batch is in flight.
    const active=enabled(state) && !releasePending;
    releasePending=false;
    const frames=active?queue:[];
    if (active || !enabled(state)) queue=[];
    dirty=false;
    waiting=++seq;
    ackTimer=setTimeout(()=>end("Input acknowledgement lost"),1200);
    channel("frames",{active,frames,seq},{
        onSuccess:r=>{
            if (mode()==="closed") return;
            if (r.seq!==waiting) return end("Input out of sequence");
            clearTimeout(ackTimer);
            waiting=0;
            if (dirty || queue.length) flush();
        },
        onFailure:()=>end("TV input service interrupted")
    });
}
function push(f){
    if (!enabled(state)) return;
    if (queue.length>=64) return end("Input queue full");
    queue.push(f);
    if (!scheduled) scheduled=setTimeout(flush,8);
}
function key(code,down){push([4,code&255,code>>8,down?1:0]);}
function tap(code){key(code,true);key(code,false);}
function move(x,y) {
    if (mode()!=="pointer" || !enabled(state)) return;
    residualX+=x*(cfg.cursorSpeed||1);
    residualY+=y*(cfg.cursorSpeed||1);
    const dx=Math.trunc(residualX),dy=Math.trunc(residualY);
    residualX-=dx;residualY-=dy;
    if (!(dx||dy)) return;
    if (pressed && !pressed.sent && (pressed.travel+=Math.hypot(dx,dy))>5) {
        clearTimeout(pressed.timer);pressed.sent=true;key(1,true);
    }
    push([0,dx&255,(dx>>8)&255,dy&255,(dy>>8)&255]);
}

function select(index) {
    selection=(index+items.length)%items.length;
    Array.from($("choices").children).forEach((el,i)=>el.className=i===selection?"selected":"");
}
function menu(title,description,options) {
    reset();
    pad.hidden=true;
    cursor(false);
    panel.hidden=false;
    $("heading").textContent=title;
    $("description").textContent=description;
    $("choices").textContent="";
    items=options;
    options.forEach(([label,action])=>{
        const button=document.createElement("button");
        button.textContent=label;
        button.onclick=()=>action();
        $("choices").appendChild(button);
    });
    select(0);
}
function pointer() {
    if (mode()==="closed") return;
    state.mode="pointer";
    clearTimeout(timeout);
    panel.hidden=true;
    pad.hidden=false;
    cursor(true);
    if (!motion) motion=startMotion(rawRequest,move);
    flush();
}
function typing() {
    clearTimeout(timeout);
    state.mode="keyboard";
    panel.hidden=true;
    pad.hidden=true;
    cursor(false);
    keyboard.focus();
    flush();
}
function actions(){
    state.mode="menu";
    keyboard.blur();
    menu("PC controls","PC input paused. Use the arrows and OK. Back resumes.",[
        ["Stop and return to TV",userStop],
        ["On-screen keyboard",typing],
        ["Steam Big Picture",()=>{pointer();tap(404);}],
        ["Send Escape",()=>{pointer();tap(461);}],
        ["Close PC window",()=>{pointer();tap(403);}],
        ["Resume pointer",pointer]
    ]);
    flush();
    deadline(45000);
}
function beginIfReady(){
    if (mode()!=="connecting" || !state.verified || !state.foreground || !state.signal ||
        !state.visible || !state.focused) return;
    pointer();
    tip("PC control on · Back for controls");
}
function connect(waitForInput,ticket) {
    if (mode()!=="home") return;
    state.mode="connecting";
    lastTicket=ticket;
    if (!ticket) menu("Checking PC","Waiting for the paired receiver.",[["Cancel",()=>end()]]);
    else panel.hidden=true;
    deadline(8000);
    const bytes=crypto.getRandomValues(new Uint8Array(16));
    session=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
    control=channel("control",{subscribe:true,ticket},{
        onSuccess:r=>{
            if (mode()==="closed") return;
            if (r.leave) return end(r.reason);
            if (r.subscribed && !heartbeat) heartbeat=setInterval(flush,1000);
            if (r.connected && !state.verified) {
                state.verified=true;
                deadline(ticket?8000:waitForInput?45000:25000);
                $("heading").textContent="Waiting for "+hdmi;
                $("description").textContent=waitForInput?"Select this input within 45 seconds.":"Allow local TV access if prompted.";
                input=request("luna://com.webos.service.eim",{
                    method:"getAllInputStatus",parameters:{subscribe:true},
                    onSuccess:status=>{
                        if (status.subscribed===false) return end("HDMI subscription unavailable");
                        if (!status.devices && status.subscribed) return;
                        state.signal=signal(status.devices,cfg.inputId);
                        if (!state.signal && mode()!=="connecting") return end("HDMI signal lost");
                        beginIfReady();
                    },
                    onFailure:()=>end("HDMI status unavailable")
                });
                if (!ticket && !waitForInput && mode()!=="closed") request("luna://com.webos.applicationManager",{
                    method:"launch",parameters:{id:cfg.inputAppId},onFailure:()=>end("HDMI launch failed")
                });
            }
            if (r.target) {state.foreground=true;beginIfReady();}
            if (r.keyboard && enabled(state)) {
                if (mode()==="keyboard") {keyboard.blur();if(mode()==="keyboard")pointer();} else typing();
            }
        },
        onFailure:()=>end("Cannot start TV service")
    });
}

function visibility(){
    if (mode()==="loading") return;
    state.visible=!document.hidden;
    state.focused=document.hasFocus();
    clearTimeout(blurTimer);
    if (!state.visible || !state.focused) {
        reset();
        if (mode()==="home") blurTimer=setTimeout(()=>end(),1500);
        if (mode()!=="connecting" && mode()!=="home" && mode()!=="closed" && mode()!=="configuring"){
            pad.hidden=true;cursor(false);flush();
            blurTimer=setTimeout(()=>end(),1500);
        }
    } else {
        if (mode()==="pointer") {pad.hidden=false;cursor(true);}
        beginIfReady();
    }
}
document.addEventListener("visibilitychange",visibility);
window.addEventListener("blur",visibility);
window.addEventListener("focus",visibility);
window.addEventListener("pagehide",()=>{if(mode()!=="loading")end();});
keyboard.addEventListener("input",()=>{
    if (mode()==="keyboard") for(let i=0;i<keyboard.value.length;i++){
        const c=keyboard.value.charCodeAt(i);
        push([5,c&255,c>>8]);
    }
    keyboard.value="";
});
keyboard.addEventListener("blur",()=>{if(mode()==="keyboard")pointer();});

document.addEventListener("keydown",e=>{
    if (mode()==="loading" || mode()==="closed") return;
    const code=e.keyCode;
    if (code===405) return userStop();
    if (code===461) {
        e.preventDefault();
        if (e.repeat || backTimer) return;
        if (mode()==="home" || mode()==="connecting" || mode()==="configuring") return userStop();
        backTimer=setTimeout(userStop,900);
        return;
    }
    if (!panel.hidden) {
        menuKeys.add(code);
        if (code>=37 && code<=40) {e.preventDefault();select(selection+(code<=38?-1:1));}
        if (code===13 && !e.repeat) {e.preventDefault();items[selection][1]();}
        return;
    }
    if (!e.repeat) menuKeys.delete(code);
    if (menuKeys.has(code) || (mode()==="keyboard" && code!==8)) return;
    if (captureKeys(code)) {
        e.preventDefault();
        key(code,true);
    }
});
document.addEventListener("keyup",e=>{
    if (e.keyCode===461) {
        if (!backTimer) return;
        clearTimeout(backTimer);backTimer=null;
        if (mode()==="menu") pointer();
        else if (mode()==="keyboard") {keyboard.blur();if(mode()==="keyboard")pointer();}
        else actions();
        return;
    }
    if (menuKeys.delete(e.keyCode)) return;
    if (enabled(state) && captureKeys(e.keyCode)) key(e.keyCode,false);
});
pad.addEventListener("mousemove",e=>{
    if (!enabled(state) || motion?.fresh()) {lastPoint=null;return;}
    if (lastPoint) move(e.clientX-lastPoint.x,e.clientY-lastPoint.y);
    lastPoint={x:e.clientX,y:e.clientY};
});
pad.addEventListener("mousedown",()=>{
    if (!enabled(state) || pressed) return;
    pressed={travel:0,sent:false,timer:setTimeout(()=>{pressed=null;tap(2);},cfg.longClick||1500)};
});
document.addEventListener("mouseup",()=>{
    if (!pressed) return;
    clearTimeout(pressed.timer);
    if (pressed.sent) key(1,false);else tap(1);
    pressed=null;
});
pad.addEventListener("wheel",e=>{
    if (!enabled(state)) return;
    scrolling+=e.deltaY*0.07*(cfg.scrollSpeed||1);
    if (!scrollTimer) scrollTimer=setInterval(()=>{
        if (!enabled(state) || Math.abs(scrolling)<0.3) {
            clearInterval(scrollTimer);scrollTimer=null;scrolling=0;return;
        }
        const dy=Math.sign(scrolling)*Math.max(1,Math.round(Math.abs(scrolling)));
        push([2,dy&255,(dy>>8)&255]);
        scrolling*=0.85;
    },16);
});

function configureAutomatic(enable) {
    if (mode()!=="home") return;
    state.mode="configuring";
    menu("Automatic HDMI",enable?"Approve Couch Remote on this TV if prompted.":"Stopping the HDMI listener…",[["Close",()=>end()]]);
    deadline(45000);
    setup=channel("automatic",{enable,subscribe:enable},{
        onSuccess:()=>end(enable?"Ready. Switch to "+hdmi+" to start.":"Automatic HDMI disabled"),
        onFailure:e=>end(e?.errorText || (enable?"Automatic HDMI unavailable. Try manual control.":"Could not confirm removal"))
    });
}
function relaunch(ticket) {
    ++generation;
    clearTimeout(closeTimer);
    clearTimeout(tipTimer);
    $("tip").hidden=true;
    control=setup=input=motion=session=heartbeat=scheduled=null;
    waiting=seq=0;
    dirty=releasePending=false;
    menuKeys.clear();
    Object.assign(state,{mode:"home",verified:false,foreground:false,signal:false,
        visible:!document.hidden,focused:document.hasFocus()});
    connect(true,ticket);
}
function claimLaunch(event) {
    let params=event && event.detail;
    if (!params || !params.couchTicket) {
        try {
            const system=window.webOSSystem || window.PalmSystem;
            params=JSON.parse(system?.launchParams || "{}");
        } catch (_) { return; }
    }
    const ticket=params?.couchTicket;
    if (!/^[a-f0-9]{32}$/.test(ticket) || ticket===lastTicket) return;
    if (mode()==="loading") {initialTicket=ticket;return;}
    if (mode()==="home") return connect(true,ticket);
    if (mode()==="closed") return relaunch(ticket);
    // Do not interrupt a running session. An early ticket can be claimed only
    // when it ends, and still has to pass the service's single-use check.
    if (session) pendingLaunch={ticket,until:Date.now()+1500};
}
document.addEventListener("webOSLaunch",claimLaunch);
document.addEventListener("webOSRelaunch",claimLaunch);
function loadPairing(){
    if (!startup.loading()) return;
    try {
        if (typeof signal!=="function" || typeof enabled!=="function" || typeof captureKeys!=="function" ||
            typeof startMotion!=="function" || typeof webOS.service.request!=="function" ||
            typeof crypto.getRandomValues!=="function") throw new Error("Missing runtime");
        root=webOS.fetchAppRootPath();
        const config=new XMLHttpRequest();
        config.open("GET",root+"/config.json",true);
        config.onerror=config.onabort=config.ontimeout=startup.fail;
        config.onload=()=>{
            if (!startup.loading()) return;
            try {
                const data=JSON.parse(config.responseText);
                if (config.status>=400 || data.appId!=="org.mrsremote.couch" ||
                    !/^[a-f0-9]{64}$/.test(data.capability) || !/^HDMI_[1-4]$/.test(data.inputId) ||
                    data.inputAppId!=="com.webos.app.hdmi"+data.inputId.slice(-1)) throw new Error("Missing pairing");
                cfg=data;
                hdmi=cfg.inputId.replace("_"," ");
                service="luna://"+cfg.appId+".service";
                const home=[
                    ["Connect on "+hdmi,()=>connect(false)],
                    ["Wait for "+hdmi+" once",()=>connect(true)],
                    ["Enable automatic HDMI",()=>configureAutomatic(true)],
                    ["Disable automatic HDMI",()=>configureAutomatic(false)]
                ];
                if (cfg.allowWake) home.push(["Wake PC",()=>channel("wake",{},{
                    onSuccess:()=>tip("Wake request sent"),onFailure:()=>tip("Wake unavailable")
                })]);
                home.push(["Exit",()=>end()]);
                menu("Couch Remote","Enable automatic HDMI once to connect when switching to "+hdmi+". Manual PC mode requires Ctrl + Alt + F9.",home);
                Object.assign(state,{mode:"home",focused:document.hasFocus(),visible:!document.hidden});
                deadline(60000);
                claimLaunch(initialTicket?{detail:{couchTicket:initialTicket}}:undefined);
                startup.ready();
            } catch (_) { startup.fail(); }
        };
        config.send(null);
    } catch (_) { startup.fail(); }
}
loadPairing();
