"use strict";

// WebOS owns this service's idle lifetime. An automatic connection must be claimed by the overlay within a few seconds.
module.exports = function createBridge(service, cfg, tls, monitor) {
    if (!/^[a-f0-9]{64}$/.test(cfg.capability) || !cfg.ca || !cfg.key || !cfg.cert ||
        !/^com\.webos\.app\.hdmi[1-4]$/.test(cfg.inputAppId)) throw new Error("Unpaired");
    let current = null;
    let stopped=()=>{};
    // webOS may cancel the control subscription before delivering the Stop
    // request. Only the most recent claimed session on this input can pause it.
    let lastClaim=null;
    const networkErrors=new Set(["ENETUNREACH","EHOSTUNREACH","ECONNREFUSED","ETIMEDOUT","ECONNRESET","EPIPE","ENETDOWN","ENETRESET","ECONNABORTED"]);
    const allowed = m => m.payload && m.payload.capability === cfg.capability;
    const reject = m => m.respond({returnValue:false,errorCode:1,errorText:"Session unavailable"});
    function send(c,update) {
        if (!c.sub) return;
        try { c.sub.respond(Object.assign({returnValue:true},update)); }
        catch (_) { close(c,undefined,true); }
    }
    function close(c,reason,retry=false) {
        if (current !== c) return;
        current = null;
        clearInterval(c.timer);
        if (c.socket) c.socket.destroy();
        if (c.cancel) { try { c.cancel(); } catch (_) {} }
        if (reason) send(c,{leave:true,reason});
        // Keep this notification until the connection ends, including after
        // the overlay claims its ticket. Each new attempt gets its own socket.
        if (c.onEnd) c.onEnd({
            retry,launched:!!c.launched,controlled:c.activeSince!=null,
            stable:c.activeSince!=null && Date.now()-c.activeSince>=30000
        });
    }
    function foreground(c,id) {
        if (current !== c || !c.verified) return;
        if (id===cfg.inputAppId) {
            if (c.target) return;
            c.target=true;
            if (c.sub) return send(c,{target:true});
            // Only launch our overlay after the paired PC has answered over
            // mutual TLS and the live foreground subscription confirms HDMI.
            c.launched=true;
            c.ticket=require("crypto").randomBytes(16).toString("hex");
            c.deadline=Date.now()+8000;
            service.call("luna://com.webos.applicationManager/launch",
                {id:cfg.appId,params:{couchTicket:c.ticket}},m=>{
                    if (current===c && !m.payload.returnValue) close(c,"Overlay unavailable",true);
                });
        } else if (c.target || c.automatic) close(c,"Left PC input");
    }
    function tick(c) {
        if (current !== c) return;
        const now = Date.now();
        if ((c.sub && now-c.lastSeen>4000) || now-c.lastPong>6500 || ((!c.sub || !c.target) && now>c.deadline))
            return close(c,"Session timed out",true);
        if (c.verified) c.socket.write(Buffer.from([0]));
    }
    function open(c) {
        const s = c.socket = tls.connect({
            host:cfg.ip,port:cfg.port,ca:cfg.ca,key:cfg.key,cert:cfg.cert,
            minVersion:"TLSv1.2",rejectUnauthorized:true
        });
        s.setNoDelay(true);
        s.on("error",e=>close(c,"PC unavailable or certificate rejected",
            !!e && networkErrors.has(e.code)));
        s.on("close",()=>close(c,"PC session ended",true));
        s.on("secureConnect",()=>{
            if (current!==c || !s.authorized) return close(c,"Unverified PC");
            s.write(Buffer.from([0]));
        });
        s.on("data",function(data){
            for (const byte of data) {
                if (current!==c || !s.authorized) return;
                if (byte===0) {
                    c.lastPong=Date.now();
                    if (c.verified) continue;
                    c.verified=true;
                    send(c,{connected:true});
                    if (current!==c) return;
                    try {
                        const cancel=monitor(id=>foreground(c,id),reason=>close(c,reason));
                        if (current===c) c.cancel=cancel;
                        else cancel();
                    } catch (_) { close(c,"Cannot monitor PC input"); }
                } else if (c.verified && c.target && byte===2) send(c,{keyboard:true});
                else return close(c,"Unexpected PC response");
            }
        });
    }
    function start(sub,onEnd) {
        lastClaim=null;
        const now=Date.now();
        const c=current={sub,onEnd,automatic:!sub,id:sub && sub.payload.session,
            lastSeen:now,lastPong:now,deadline:now+(sub?45000:8000),next:1};
        c.timer=setInterval(()=>tick(c),1000);
        send(c,{subscribed:true});
        if (current===c) {
            try { open(c); } catch (_) { close(c,"PC connection failed"); }
        }
    }
    const watch=service.register("control");
    watch.on("request",m=>{
        if (!allowed(m) || !m.isSubscription || !/^[a-f0-9]{32}$/.test(m.payload.session)) return reject(m);
        if (!m.payload.ticket) {
            if (current) return reject(m);
            return start(m);
        }
        const c=current;
        if (!c || c.sub || !c.target || c.ticket!==m.payload.ticket || Date.now()>c.deadline) return reject(m);
        c.ticket=null;
        c.sub=m;
        c.id=m.payload.session;
        c.lastSeen=Date.now();
        lastClaim=c.id;
        send(c,{subscribed:true,connected:true,target:true});
    });
    watch.on("cancel",m=>{
        if (current && current.sub && current.sub.uniqueToken===m.uniqueToken) close(current,undefined,true);
    });
    service.register("stop").on("request",m=>{
        if (!allowed(m)) return reject(m);
        const intentional=m.payload.userInitiated===true;
        if (intentional && lastClaim && lastClaim===m.payload.session) {
            lastClaim=null;
            stopped();
        }
        if (current && current.sub && current.id===m.payload.session) close(current,undefined,!intentional);
        m.respond({returnValue:true});
    });
    service.register("frames").on("request",m=>{
        const c=current, p=m.payload;
        if (!c || !c.sub || !allowed(m) || c.id!==p.session) return reject(m);
        const frames=p.frames;
        function invalid() {close(c,"Lost input synchronization");reject(m);}
        if (p.seq!==c.next++ || !Array.isArray(frames) || frames.length>64) return invalid();
        c.lastSeen=Date.now();
        const active=!!(p.active && c.target && c.verified);
        if (frames.length && !active) return invalid();
        const bytes=[];
        if (!active && c.active) bytes.push(2,3,0); // Immediately release any held inputs.
        if (active && c.activeSince==null) c.activeSince=Date.now();
        c.active=active;
        for (const f of frames) {
            if (!Array.isArray(f) || !f.length || f.length>5 ||
                !f.every(n=>Number.isInteger(n) && n>=0 && n<=255)) return invalid();
            bytes.push(f.length,...f);
        }
        if (bytes.length && !c.socket.write(Buffer.from(bytes))) return invalid();
        m.respond({returnValue:true,seq:p.seq});
    });

    // Explicit, separate wake action. Never sent by discovery or HDMI changes.
    service.register("wake").on("request",m=>{
        if (!allowed(m) || current || !cfg.wakeMac) return reject(m);
        const mac=Buffer.from(cfg.wakeMac.replace(/:/g,""),"hex");
        if (mac.length!==6) return reject(m);
        const udp=require("dgram").createSocket("udp4");
        udp.once("error",()=>{udp.close();reject(m);});
        udp.bind(()=>{
            udp.setBroadcast(true);
            const packet=Buffer.concat([Buffer.alloc(6,255),Buffer.alloc(96,mac)]);
            udp.send(packet,9,"255.255.255.255",err=>{udp.close(); if(err)reject(m);else m.respond({returnValue:true});});
        });
    });
    return {
        onStop(callback) { stopped=callback; },
        entered(onEnd) {
            if (!current) start(null,onEnd);
        },
        left() {
            lastClaim=null;
            if (current && (current.automatic || current.target)) close(current,"Left PC input");
        },
        disable(reason="Automatic HDMI off") {
            lastClaim=null;
            if (current && current.automatic) close(current,reason);
        }
    };
};
