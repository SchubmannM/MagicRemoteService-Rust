"use strict";

// WebOS owns this service's idle lifetime. An automatic connection must be claimed by the overlay within a few seconds.
module.exports = function createBridge(service, cfg, tls, monitor) {
    if (!/^[a-f0-9]{64}$/.test(cfg.capability) || !cfg.ca || !cfg.key || !cfg.cert ||
        !/^com\.webos\.app\.hdmi[1-4]$/.test(cfg.inputAppId)) throw new Error("Unpaired");
    let current = null;
    let stopped=()=>{};
    const allowed = m => m.payload && m.payload.capability === cfg.capability;
    const reject = m => m.respond({returnValue:false,errorCode:1,errorText:"Session unavailable"});
    function send(c,update) {
        if (!c.sub) return;
        try { c.sub.respond(Object.assign({returnValue:true},update)); }
        catch (_) { close(c); }
    }
    function close(c,reason,retry=false) {
        if (current !== c) return;
        current = null;
        clearInterval(c.timer);
        if (c.socket) c.socket.destroy();
        if (c.cancel) { try { c.cancel(); } catch (_) {} }
        if (reason) send(c,{leave:true,reason});
        if (c.done) c.done(retry);
    }
    function foreground(c,id) {
        if (current !== c || !c.verified) return;
        if (id===cfg.inputAppId) {
            if (c.target) return;
            c.target=true;
            if (c.sub) return send(c,{target:true});
            // Only launch our overlay after the paired PC has answered over
            // mutual TLS and the live foreground subscription confirms HDMI.
            c.ticket=require("crypto").randomBytes(16).toString("hex");
            c.deadline=Date.now()+8000;
            service.call("luna://com.webos.applicationManager/launch",
                {id:cfg.appId,params:{couchTicket:c.ticket}},m=>{
                    if (current===c && !m.payload.returnValue) close(c,"Overlay unavailable");
                });
        } else if (c.target || c.automatic) close(c,"Left PC input");
    }
    function tick(c) {
        if (current !== c) return;
        const now = Date.now();
        if ((c.sub && now-c.lastSeen>4000) || now-c.lastPong>6500 || ((!c.sub || !c.target) && now>c.deadline))
            return close(c,"Session timed out",!c.verified);
        if (c.verified) c.socket.write(Buffer.from([0]));
    }
    function open(c) {
        const s = c.socket = tls.connect({
            host:cfg.ip,port:cfg.port,ca:cfg.ca,key:cfg.key,cert:cfg.cert,
            minVersion:"TLSv1.2",rejectUnauthorized:true
        });
        s.setNoDelay(true);
        s.on("error",e=>close(c,"PC unavailable or certificate rejected",
            !c.verified && !!e && ["ENETUNREACH","EHOSTUNREACH","ECONNREFUSED","ETIMEDOUT","ECONNRESET"].includes(e.code)));
        s.on("close",()=>close(c,"PC session ended"));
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
    function start(sub,done) {
        const now=Date.now();
        const c=current={sub,done,automatic:!sub,id:sub && sub.payload.session,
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
        const done=c.done;
        c.done=null;
        send(c,{subscribed:true,connected:true,target:true});
        done();
    });
    watch.on("cancel",m=>{
        if (current && current.sub && current.sub.uniqueToken===m.uniqueToken) close(current);
    });
    service.register("stop").on("request",m=>{
        if (!allowed(m)) return reject(m);
        if (current && current.sub && current.id===m.payload.session) {
            if (current.automatic) stopped();
            close(current);
        }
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
        entered(done) {
            if (current) return done();
            start(null,done);
        },
        left() {
            if (current && (current.automatic || current.target)) close(current,"Left PC input");
        },
        disable() {
            if (current && current.automatic) close(current,"Automatic HDMI off");
        }
    };
};
