"use strict";

// Only the locally packaged overlay has the capability. No caller-supplied endpoint or TLS options.
module.exports = function createBridge(service, cfg, tls) {
    if (!/^[a-f0-9]{64}$/.test(cfg.capability) || !cfg.ca || !cfg.key || !cfg.cert ||
        !/^com\.webos\.app\.hdmi[1-4]$/.test(cfg.inputAppId)) throw new Error("Unpaired");
    var socket = null, connected = false, onInput = false, subscriber = null, active = false;
    var lastSeen = 0, lastPong = 0, wakePending = false;
    function wakeOnce() {
        if (!wakePending || !onInput || !cfg.wakeMac) return;
        wakePending = false;
        // Only the paired PC's optional magic packet on entry to this HDMI.
        var mac = Buffer.from(cfg.wakeMac.replace(/:/g,""),"hex");
        if (mac.length !== 6) return;
        var udp = require("dgram").createSocket("udp4");
        udp.on("error", function(){ udp.close(); });
        udp.bind(function(){
            udp.setBroadcast(true);
            var magic = Buffer.concat([Buffer.alloc(6,255),Buffer.alloc(96,mac)]);
            udp.send(magic,9,"255.255.255.255",function(){udp.close();});
        });
    }
    function notify(update) {
        if (subscriber) subscriber.respond(Object.assign({returnValue:true}, update));
    }
    function stop() {
        var old = socket;
        socket = null;
        if (old) old.destroy();
        if (connected) notify({connected:false});
        connected = false;
    }
    function permitted(m) {
        return m.payload && m.payload.capability === cfg.capability;
    }
    function reconcile() {
        if (!subscriber || !active || !onInput || Date.now() - lastSeen > 5500) return stop();
        if (socket) return;
        var s = tls.connect({
            host: cfg.ip, port: cfg.port, ca: cfg.ca, key: cfg.key, cert: cfg.cert,
            minVersion:"TLSv1.2", rejectUnauthorized:true
        });
        socket = s;
        s.setNoDelay(true);
        s.setTimeout(7000, function(){ s.destroy(); });
        s.on("error", function(){ s.destroy(); });
        s.on("close", function(){ if (socket === s) stop(); });
        s.on("secureConnect", function(){
            if (socket !== s || !s.authorized) return s.destroy();
            // TLS 1.3 may still reject our client certificate. Wait for a protected pong.
            lastPong = Date.now();
            s.write(Buffer.from([0]));
        });
        s.on("data", function(data){
            if (socket !== s || !s.authorized) return;
            for (var i = 0; i < data.length; i++) {
                if (data[i] === 0) {
                    lastPong = Date.now();
                    if (!connected) { connected = true; notify({connected:true}); }
                } else if (connected && data[i] === 2) notify({keyboard:true});
                else return stop();
            }
        });
    }
    var watch = service.register("control");
    watch.on("request", function(m){
        if (!permitted(m) || !m.isSubscription) return m.respond({returnValue:false});
        stop();
        subscriber = m;
        active = false;
        notify({subscribed:true,connected:false});
    });
    watch.on("cancel", function(m){
        if (subscriber && subscriber.uniqueToken === m.uniqueToken) {
            subscriber = null;
            active = false;
            stop();
        }
    });
    service.register("frames").on("request", function(m){
        if (!subscriber || !permitted(m)) return m.respond({returnValue:false});
        var list = m.payload.frames;
        if (!Array.isArray(list) || list.length > 64) return m.respond({returnValue:false});
        lastSeen = Date.now();
        active = m.payload.active === true;
        if (m.payload.noSignal === true) wakeOnce();
        if (active) wakePending = false;
        if (!active) stop();
        if (active && connected && onInput) {
            var bytes = [];
            for (var i=0; i<list.length; i++) {
                var f = list[i];
                if (!Array.isArray(f) || !f.length || f.length > 5 || !f.every(function(n){
                    return Number.isInteger(n) && n >= 0 && n <= 255;
                })) { stop(); return m.respond({returnValue:false}); }
                bytes.push(f.length);
                bytes.push.apply(bytes,f);
            }
            if (bytes.length && !socket.write(Buffer.from(bytes))) stop();
        }
        m.respond({returnValue:true});
    });
    return {
        tick:function(){
            reconcile();
            if (connected) {
                if (Date.now() - lastPong > 6500) return stop();
                socket.write(Buffer.from([0]));
            }
        },
        foreground:function(id){
            var before = onInput;
            onInput = id === cfg.inputAppId;
            if (!before && onInput) wakePending = true;
            if (!onInput) {
                stop();
                if (before) notify({leave:true});
            } else if (!before && !subscriber) {
                service.call("luna://com.webos.applicationManager/launch",{id:cfg.appId});
            }
        }
    };
};
