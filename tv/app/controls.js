"use strict";

function captureKeys(code) {
    return (code>=48 && code<=57) || (code>=37 && code<=40) ||
        [8,13,19,33,34,403,404,406,412,413,417,415].includes(code);
}
function signal(devices,id) {
    return Array.isArray(devices) && devices.some(d=>d.id===id && d.activate===true &&
        d.connected!==false && (d.hdmiSignalExist===undefined || d.hdmiSignalExist===true));
}
function enabled(state) {
    return state.verified && state.foreground && state.signal && state.focused && state.visible &&
        (state.mode==="pointer" || state.mode==="keyboard");
}

// Never use sensor/getSensorData or reset the TV's quaternion. DOM pointer events
// are available as a fallback if the sensor2 subscription is refused or goes quiet.
function startMotion(request,move) {
    let closed=false, sub, previous, changing=false, last=0;
    const uri="luna://com.webos.service.mrcu";
    function receive(r) {
        if (closed || !r.gyroscope) return;
        const {x,z}=r.gyroscope;
        if (!Number.isFinite(x) || !Number.isFinite(z)) return;
        last=Date.now();
        const roll=r.gameRotationVector?.euler?.roll;
        const theta=Number.isFinite(roll)?roll*Math.PI/180:0;
        const dt=Math.max(1,Math.min(50,r.interval||16));
        const rate=Math.hypot(x,z);
        if (rate<0.04) return;
        const gain=dt*1.6*rate/(0.45+rate);
        move((-z*Math.cos(theta)+x*Math.sin(theta))*gain,
             (-x*Math.cos(theta)-z*Math.sin(theta))*gain);
    }
    function subscribe(){
        if (closed) return;
        sub=request(uri,{method:"sensor2/getSensorEventData",
            parameters:{subscribe:true,sensorType:"gyroscope,gameRotationVector"},
            onSuccess:receive,onFailure:()=>{last=0;}});
    }
    function restore(){
        if (previous!==undefined) {
            request(uri,{method:"sensor2/setSensorInterval",parameters:{interval:previous}});
            previous=undefined;
        }
    }
    request(uri,{method:"sensor2/getSensorInterval",parameters:{},
        onSuccess:r=>{
            if (closed) return;
            if (![r.interval,r.minInterval,r.maxInterval].every(Number.isInteger)) return;
            const interval=Math.min(r.maxInterval,Math.max(16,r.minInterval));
            if (r.interval<=interval) return subscribe();
            previous=r.interval;
            changing=true;
            request(uri,{method:"sensor2/setSensorInterval",parameters:{interval},
                onSuccess:()=>{changing=false;if(closed) restore(); else subscribe();},
                onFailure:()=>{changing=false;previous=undefined;subscribe();}});
        },onFailure:subscribe});
    return {
        fresh:()=>Date.now()-last<250,
        stop(){closed=true;try { if(sub)sub.cancel(); } finally { if(!changing)restore(); }}
    };
}
if (typeof module!=="undefined") module.exports={captureKeys,signal,enabled,startMotion};
