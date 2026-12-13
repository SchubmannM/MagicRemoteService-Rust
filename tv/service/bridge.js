"use strict";

// WebOS owns this service's idle lifetime. A control subscription owns all session resources.
module.exports = function createBridge(service, cfg, tls, monitor) {
    if (!/^[a-f0-9]{64}$/.test(cfg.capability) || !cfg.ca || !cfg.key || !cfg.cert ||
        !/^com\.webos\.app\.hdmi[1-4]$/.test(cfg.inputAppId)) throw new Error("Unpaired");
    let current = null;
    const allowed = m => m.payload && m.payload.capability === cfg.capability;
    const reject = m => m.respond({returnValue:false,errorCode:1,errorText:"Session unavailable"});
    function send(c,update) {
        try { c.sub.respond(Object.assign({returnValue:true},update)); }
        catch (_) { close(c); }
    }
    function close(c,reason) {
        if (current !== c) return;
        current = null;
        clearInterval(c.timer);
        if (c.socket) c.socket.destroy();
        if (c.cancel) { try { c.cancel(); } catch (_) {} }
        if (reason) send(c,{leave:true,reason});
    }
    function foreground(c,id) {
        if (current !== c || !c.verified) return;
        if (id===cfg.inputAppId) {
            if (!c.target) { c.target=true; send(c,{target:true}); }
        } else if (c.target) close(c,"Left PC input");
    }
    function tick(c) {
        if (current !== c) return;
        const now = Date.now();
        if (now-c.lastSeen>4000 || now-c.lastPong>6500 || (!c.target && now>c.deadline))
            return close(c,"Session timed out");
        if (c.verified) c.socket.write(Buffer.from([0]));
    }
    function open(c) {
        const s = c.socket = tls.connect({
            host:cfg.ip,port:cfg.port,ca:cfg.ca,key:cfg.key,cert:cfg.cert,
            minVersion:"TLSv1.2",rejectUnauthorized:true
        });
        s.setNoDelay(true);
        s.on("error",()=>close(c,"PC unavailable or certificate rejected"));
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
    const watch=service.register("control");
    watch.on("request",m=>{
        if (!allowed(m) || !m.isSubscription || current || !/^[a-f0-9]{32}$/.test(m.payload.session)) return reject(m);
        const now=Date.now();
        const c=current={sub:m,id:m.payload.session,lastSeen:now,lastPong:now,deadline:now+45000,next:1};
        c.timer=setInterval(()=>tick(c),1000);
        send(c,{subscribed:true});
        if (current===c) {
            try { open(c); } catch (_) { close(c,"PC connection failed"); }
        }
    });
    watch.on("cancel",m=>{
        if (current && current.sub.uniqueToken===m.uniqueToken) close(current);
    });
    service.register("stop").on("request",m=>{
        if (!allowed(m)) return reject(m);
        if (current && current.id===m.payload.session) close(current);
        m.respond({returnValue:true});
    });
    service.register("frames").on("request",m=>{
        const c=current, p=m.payload;
        if (!c || !allowed(m) || c.id!==p.session) return reject(m);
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
};
