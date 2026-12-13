"use strict";

// Each trigger is consumed once. Install only the opposite edge before
// acknowledging a callback, so closing the overlay cannot launch it again.
module.exports=function automatic(service,cfg,bridge) {
    const manager="luna://com.palm.activitymanager/";
    const foreground="luna://com.webos.applicationManager/getForegroundAppInfo";
    const name=enter=>"CouchRemoteHDMI"+(enter?"Enter":"Leave");
    const cap=require("crypto").createHmac("sha256",cfg.capability).update("hdmi-activity").digest("hex");
    let generation=0, disabled=false;
    const ok=m=>m.respond({returnValue:true});
    const fail=m=>m.respond({returnValue:false,errorCode:1,errorText:"Automatic HDMI unavailable"});
    function cancel(enter,done) {
        service.call(manager+"cancel",{activityName:name(enter)},m=>{
            const p=m.payload || {};
            done(p.returnValue===true || p.errorCode===2);
        });
    }
    function arm(enter,epoch,done) {
        const activity={
            name:name(enter),description:"Couch Remote HDMI input change",
            type:{background:true,persist:true},
            trigger:{method:foreground,params:{subscribe:true},unique:true,
                where:{prop:"appId",op:enter?"=":"!=",val:cfg.inputAppId}},
            callback:{method:"luna://"+cfg.appId+".service/hdmiChanged",params:{enter,cap}}
        };
        service.call(manager+"create",{activity,start:true,replace:true},m=>{
            if (generation!==epoch || disabled) {
                if (disabled && m.payload.returnValue) cancel(enter,()=>{});
                return done(false);
            }
            done(m.payload.returnValue===true);
        });
    }
    function read(done) {
        service.call(foreground,{},m=>{
            const p=m.payload || {};
            done(p.returnValue===true && typeof p.appId==="string" && p.appId.length ? p.appId:null);
        });
    }
    service.register("automatic").on("request",m=>{
        const p=m.payload;
        if (!p || p.capability!==cfg.capability || typeof p.enable!=="boolean") return fail(m);
        const epoch=++generation;
        disabled=true;
        bridge.disable();
        cancel(true,first=>cancel(false,second=>{
            if (generation!==epoch || !first || !second) return fail(m);
            if (!p.enable) return ok(m);
            read(id=>{
                if (!id || generation!==epoch) return fail(m);
                disabled=false;
                arm(id!==cfg.inputAppId,epoch,created=>created?ok(m):fail(m));
            });
        }));
    });
    service.register("hdmiChanged").on("request",m=>{
        const p=m.payload;
        if (!p || p.cap!==cap || typeof p.enter!=="boolean" || disabled) return fail(m);
        const trigger=(p.$activity && p.$activity.trigger) || (m.activity && m.activity.trigger);
        // webOS also fires on trigger errors. Never restart a failed subscription in a loop.
        if (trigger && (trigger.returnValue===false || trigger.errorCode)) {
            bridge.left();
            return ok(m);
        }
        const epoch=generation;
        if (!p.enter) bridge.left();
        read(id=>{
            if (!id || epoch!==generation || disabled) return ok(m);
            const selected=id===cfg.inputAppId;
            if (!selected) bridge.left();
            if (selected!==p.enter) {
                // Stale edge after a fast input change. Only renew a proven
                // successful event, never an unsupported trigger.
                if (!trigger || trigger.returnValue!==true || typeof trigger.appId!=="string" ||
                    (trigger.appId===cfg.inputAppId)!==p.enter) return ok(m);
            }
            arm(!selected,epoch,created=>{
                if (!created || !selected || !p.enter || epoch!==generation) return ok(m);
                bridge.entered(()=>ok(m));
            });
        });
    });
};
