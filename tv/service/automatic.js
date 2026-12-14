"use strict";

// A TV-local subscription delivers input changes. The scheduled activity only
// restores the watcher if webOS has discarded the JS service (e.g. standby).
module.exports=function automatic(service,cfg,bridge,monitor) {
    const fs=require("fs");
    const manager="luna://com.palm.activitymanager/";
    const name="CouchRemoteHDMIWatch";
    const marker="./AutomaticHDMI";
    const token=require("crypto").createHmac("sha256",cfg.capability).update(name).digest("hex");
    const maxFailedLaunches=2;
    let watch=null, busy=false, configuring=null;
    const ok=m=>m.respond({returnValue:true});
    const fail=(m,reason)=>m.respond({returnValue:false,errorCode:1,errorText:reason||"Automatic HDMI unavailable"});
    function savedMode(){
        try {
            const value=fs.readFileSync(marker,"utf8");
            if (value===token) return "on";
            if (value===token+"-paused") return "paused";
        } catch (_) {}
        return "off";
    }
    function pause(w,paused){
        if (w.paused===paused) return;
        w.paused=paused;
        try { fs.writeFileSync(marker,paused?token+"-paused":token,{mode:0o600}); }
        catch (_) { console.warn("Could not save pause state"); }
    }
    function remove(path) {
        try { fs.unlinkSync(path); return true; }
        catch (e) { return e.code==="ENOENT"; }
    }
    function cleanup(done) {
        // Also remove the two input triggers from 4.2 on upgrade.
        const names=[name,"CouchRemoteHDMIEnter","CouchRemoteHDMILeave"];
        let success=true;
        function next(){
            if (!names.length) return done(success);
            service.call(manager+"cancel",{activityName:names.shift()},m=>{
                const p=m.payload || {};
                if (!p.returnValue && p.errorCode!==2) success=false;
                next();
            });
        }
        next();
    }
    function release(activity){
        if (activity) service.activityManager.complete(activity,()=>{});
    }
    function stop(){
        const w=watch;
        watch=null;
        if (!w) return;
        clearTimeout(w.retry);
        clearTimeout(w.pcRetry);
        unwatchSignal(w);
        if (w.unsubscribe) w.unsubscribe();
        bridge.disable();
        release(w.activity);
    }
    function unwatchSignal(w,providerCancelled=false){
        const sub=w.input;
        w.input=null;
        w.signal=false;
        clearTimeout(w.inputTimer);
        if (sub && !providerCancelled) { try { sub.cancel(); } catch (_) {} }
    }
    function watchSignal(w){
        if (watch!==w || w.foreground!==cfg.inputAppId || w.paused || w.input || w.failures>=maxFailedLaunches) return;
        // EIM is public on the C6. Wait for a positive signal on the actual
        // paired port. A foreground HDMI app can be showing "No signal".
        let sub;
        function unavailable(providerCancelled=false){
            if (watch!==w || w.input!==sub) return;
            unwatchSignal(w,providerCancelled);
            clearTimeout(w.pcRetry);
            w.pcRetry=null;
            bridge.disable("HDMI status unavailable");
            if (w.failures>=maxFailedLaunches) return;
            w.inputTimer=setTimeout(()=>watchSignal(w),w.inputDelay);
            w.inputDelay=Math.min(w.inputDelay*2,60000);
        }
        try {
            sub=w.input=service.subscribe("luna://com.webos.service.eim/getAllInputStatus",{subscribe:true});
            w.inputTimer=setTimeout(unavailable,5000);
            // webOS can end the subscription without a final status response.
            // Invalidate the signal before reconnecting or accepting another ticket.
            sub.on("cancel",()=>unavailable(true));
            sub.on("response",m=>{
                if (watch!==w || w.input!==sub) return;
                const p=m.payload || {};
                if (p.returnValue===false || p.subscribed===false) return unavailable();
                if (!Array.isArray(p.devices)) return;
                clearTimeout(w.inputTimer);
                w.inputDelay=5000;
                const live=p.devices.some(d=>d && d.id===cfg.inputId && d.activate===true &&
                    d.connected!==false && d.hdmiSignalExist===true && (!d.appId || d.appId===cfg.inputAppId));
                if (live===w.signal) return;
                w.signal=live;
                if (live) activate(w);
                else {
                    clearTimeout(w.pcRetry);
                    w.pcRetry=null;
                    bridge.disable("HDMI signal lost");
                }
            });
        } catch (_) {
            sub=w.input;
            unavailable();
        }
    }
    function activate(w){
        if (watch!==w || w.foreground!==cfg.inputAppId || !w.signal || w.paused || w.pending || w.failures>=maxFailedLaunches) return;
        bridge.entered(({retry,stable,launched,controlled})=>{
            if (watch!==w || w.foreground!==cfg.inputAppId) return;
            // Do not charge a sleeping PC or a failed TLS handshake against
            // the visible launch budget. A usable session resets the budget.
            if (controlled) w.failures=0;
            else if (launched && ++w.failures>=maxFailedLaunches) {
                unwatchSignal(w);
                return;
            }
            if (!retry || !w.signal || w.paused || w.pcRetry) return;
            if (stable) w.delay=5000;
            w.pcRetry=setTimeout(()=>{w.pcRetry=null;activate(w);},w.delay);
            w.delay=Math.min(w.delay*2,60000);
        });
    }
    function changed(w,id){
        if (watch!==w) return;
        w.backoff=5000;
        if (id===w.foreground) return;
        const wasSelected=w.foreground===cfg.inputAppId;
        w.foreground=id;
        const selected=id===cfg.inputAppId;
        clearTimeout(w.pcRetry);
        w.pcRetry=null;
        w.delay=w.inputDelay=5000;
        if (!selected) {
            unwatchSignal(w);
            // Some TVs may promote the floating overlay to foreground.
            // Closing it exposes the same HDMI input. Only a different
            // app or input can clear this pause and reset the retry limit.
            if (id===cfg.appId || !id.trim()) {
                if (wasSelected && !w.pending) pause(w,true);
            } else {
                w.failures=0;
                pause(w,false);
            }
            bridge.left();
        }
        if (w.pending) {
            if (w.creating) return;
            // Do not open the overlay on top of the setup screen.
            w.creating=true;
            const activity={
                name,description:"Restore Couch Remote HDMI monitoring",
                type:{background:true,persist:true,power:false},
                schedule:{precise:true,interval:"00d00h01m00s"},
                callback:{method:"luna://"+cfg.appId+".service/resumeHDMI",params:{token}}
            };
            service.call(manager+"create",{activity,start:true,replace:true},m=>{
                if (watch!==w) return;
                if (!m.payload.returnValue) return abort(w,"TV declined background monitoring");
                try { fs.writeFileSync(marker,token,{mode:0o600}); }
                catch (_) { return abort(w,"Cannot save automatic HDMI setting"); }
                const request=w.pending;
                w.pending=null;
                w.paused=w.foreground===cfg.inputAppId;
                busy=false;
                configuring=null;
                ok(request);
            });
        } else if (selected) watchSignal(w);
    }
    function abort(w,reason) {
        if (watch!==w) return;
        configuring=null;
        stop();
        remove(marker);
        busy=true;
        cleanup(()=>{
            busy=false;
            if (w.pending && !w.cancelled) fail(w.pending,reason);
        });
    }
    function listen(w) {
        if (watch!==w) return;
        const unsubscribe=monitor(id=>changed(w,id),(reason,retry)=>{
            if (watch!==w) return;
            w.foreground=undefined;
            unwatchSignal(w);
            clearTimeout(w.pcRetry);
            w.pcRetry=null;
            bridge.disable();
            if (w.pending || !retry) return abort(w,reason);
            w.retry=setTimeout(()=>listen(w),w.backoff);
            w.backoff=Math.min(w.backoff*2,60000);
        },!!w.pending);
        if (watch===w) w.unsubscribe=unsubscribe;
        else unsubscribe();
    }
    function start(pending){
        const w=watch={pending,backoff:5000,signal:false,failures:0,paused:!pending && savedMode()==="paused"};
        service.activityManager.create("CouchRemoteHDMIListener",activity=>{
            if (watch!==w) return release(activity);
            if (!activity) return abort(w,"TV declined the HDMI listener");
            w.activity=activity;
            listen(w);
        });
    }
    const setup=service.register("automatic");
    setup.on("cancel",m=>{
        if (!configuring || configuring.uniqueToken!==m.uniqueToken) return;
        configuring=null;
        if (watch && watch.pending) {
            watch.cancelled=true;
            abort(watch);
        }
    });
    setup.on("request",m=>{
        const p=m.payload;
        if (!p || p.capability!==cfg.capability || typeof p.enable!=="boolean" || busy) return fail(m);
        busy=true;
        configuring=p.enable?m:null;
        stop();
        const removed=remove(marker);
        cleanup(clean=>{
            if (p.enable && configuring!==m) { busy=false; return; }
            if (!removed || !clean) {
                busy=false;
                configuring=null;
                return fail(m,"Cannot remove previous HDMI activities");
            }
            if (p.enable) return start(m);
            busy=false;
            if (!remove("./SsapClientKey")) return fail(m,"HDMI off. Cannot delete saved TV permission.");
            ok(m);
        });
    });
    service.register("resumeHDMI").on("request",m=>{
        if (!m.payload || m.payload.token!==token) return fail(m);
        if (!busy && !watch && savedMode()!=="off") start(null);
        ok(m);
    });
    // Preserve the user's explicit stop across transient SSAP disconnects.
    bridge.onStop(()=>{
        if (!watch || watch.foreground!==cfg.inputAppId) return;
        clearTimeout(watch.pcRetry);
        watch.pcRetry=null;
        unwatchSignal(watch);
        pause(watch,true);
    });
    if (savedMode()!=="off") start(null);
};
