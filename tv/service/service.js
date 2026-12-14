"use strict";

const Service = require("webos-service");
const fs = require("fs");
const http = require("http");
const Crypto = require("crypto");
const cfg = JSON.parse(fs.readFileSync("./config.json", "utf8"));
const service = new Service(cfg.appId + ".service");

// One TV-local SSAP subscription serves both the automatic watcher and the
// current overlay. Never infer foreground from the presence of an HDMI signal.
const listeners=new Set();
let connection=null;
function monitor(onApp,onFailure,interactive=true) {
    const listener={onApp,onFailure};
    listeners.add(listener);
    if (!connection) {
        const c=connection={};
        const fail=(reason,retry)=>{
            if (connection!==c) return;
            connection=null;
            const prev=Array.from(listeners);
            listeners.clear();
            if (c.cancel) c.cancel();
            for (const l of prev) l.onFailure(reason,retry);
        };
        try {
            c.cancel=ssap(id=>{
                if (connection!==c) return;
                c.id=id;
                for (const l of Array.from(listeners)) {
                    if (listeners.has(l)) l.onApp(id);
                }
            },fail,interactive);
            if (connection!==c) c.cancel();
        } catch (_) { fail("TV connection unavailable",true); }
    } else if (connection.id!==undefined) onApp(connection.id);
    return ()=>{
        if (!listeners.delete(listener) || listeners.size || !connection) return;
        const old=connection;
        connection=null;
        if (old.cancel) old.cancel();
    };
}

const keyPath="./SsapClientKey";
function ssap(onApp,fail,interactive) {
    let saved="";
    if (fs.existsSync(keyPath)) saved=fs.readFileSync(keyPath,"utf8").trim();
    if (!interactive && !saved) {
        fail("Enable automatic HDMI again to authorize this TV",false);
        return ()=>{};
    }
    const key=Crypto.randomBytes(16).toString("base64");
    const accept=Crypto.createHash("sha1").update(key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    let socket, closed=false, pending=Buffer.alloc(0), phase="hello", heartbeat, awaiting=false;
    const req=http.request({
        host:"127.0.0.1",port:3000,agent:false,
        headers:{Connection:"Upgrade",Upgrade:"websocket",Origin:"file://",
            "Sec-WebSocket-Version":13,"Sec-WebSocket-Key":key}
    });
    function offline(){if (!closed) fail("TV connection lost",true);}
    const timeout=setTimeout(offline,interactive?35000:12000);
    function cancel(){
        if (closed) return;
        closed=true;
        clearTimeout(timeout);
        clearInterval(heartbeat);
        req.destroy();
        if (socket) socket.destroy();
    }
    // Only confirmed permission failures invalidate pairing. SSAP can return
    // an error frame or a failed response while services are still starting.
    function authorizationError(msg,p){
        const code=Number(p.errorCode ?? msg.errorCode);
        if (code===401 || code===403) return true;
        const text=[msg.error,msg.errorText,p.error,p.errorText].filter(v=>typeof v==="string").join(" ");
        return /\b(?:401|403|unauthori[sz]ed|forbidden|(?:permission|access) denied|insufficient permissions?|invalid client[- ]key|pairing (?:denied|rejected|cancelled))\b/i.test(text);
    }
    function denied(){
        if (closed) return;
        if (phase==="register" && saved) {
            try { fs.unlinkSync(keyPath); } catch (_) {}
        }
        fail("TV authorization unavailable. Enable again to pair.",false);
    }
    req.on("error",offline);
    req.on("response",r=>{ r.resume(); offline(); });
    req.on("upgrade",function(res,s,head){
        if (closed) return s.destroy();
        socket=s;
        s.on("error",offline);
        s.on("close",offline);
        if (res.headers["sec-websocket-accept"]!==accept) return offline();
        function send(value){
            s.write(FrameData(JSON.stringify(value),true,false,false,false,1));
        }
        function message(msg){
            const p=msg.payload || {};
            if (msg.type==="error" || p.returnValue===false) {
                return authorizationError(msg,p)?denied():offline();
            }
            if (phase==="hello" && msg.type==="hello") {
                phase="register";
                const payload={pairingType:"PROMPT",manifest:{permissions:["READ_RUNNING_APPS"]}};
                if (saved) payload["client-key"]=saved;
                send({type:"register",id:2,payload});
            } else if (phase==="register" && msg.type==="response" && !interactive && p.pairingType==="PROMPT") {
                // A revoked key must never cause a loop of approval prompts.
                denied();
            } else if (phase==="register" && msg.type==="registered") {
                const next=p["client-key"];
                if (typeof next==="string" && next && next!==saved) {
                    try { fs.writeFileSync(keyPath,next,{mode:0o600}); }
                    catch (_) { return fail("Unable to save TV permission",false); }
                } else if (!saved) return offline();
                phase="watch";
                send({type:"subscribe",id:3,uri:"ssap://com.webos.applicationManager/getForegroundAppInfo",payload:{}});
            } else if (phase==="watch" && msg.type==="response" && String(msg.id)==="3") {
                if (p.subscribed===true && p.appId===undefined) return; // subscription acknowledgement
                if (p.subscribed===false || typeof p.appId!=="string") return offline();
                clearTimeout(timeout);
                if (!heartbeat) heartbeat=setInterval(()=>{
                    if (awaiting) return offline();
                    awaiting=true;
                    s.write(FrameData(Buffer.alloc(0),true,false,false,false,9));
                },20000);
                onApp(p.appId);
            }
        }
        function receive(chunk){
            if (closed) return;
            if (pending.length+chunk.length>65536) return offline();
            try {
                pending=UnframeData(Buffer.concat([pending,chunk]),function(frame,fin,r1,r2,r3,op,mask,data){
                    if (closed) return;
                    if (!fin || mask || r1 || r2 || r3 || op===8) return offline();
                    if (op===9) return s.write(FrameData(data,true,false,false,false,10));
                    if (op===10) { awaiting=false; return; }
                    if (op===1) message(JSON.parse(data.toString("utf8")));
                });
            } catch (_) { offline(); }
        }
        s.on("data",receive);
        send({type:"hello",id:1,payload:{deviceType:"tv",deviceOS:"webOS",appId:cfg.appId,appName:"Couch Remote"}});
        if (head.length) receive(head);
    });
    req.end();
    return cancel;
}

const bridge=require("./bridge")(service,cfg,require("tls"),monitor);
require("./automatic")(service,cfg,bridge,monitor);

	// Decodes the complete frames at the start of bufStream and returns what is left: the start of
	// a frame whose rest comes with the next 'data' event.
	function UnframeData(bufStream, fCallback) {
		var ulOffsetFrame = 0;
		while(bufStream.length - ulOffsetFrame >= 2) {
			var ucHead = bufStream[ulOffsetFrame];
			var ucLen = bufStream[ulOffsetFrame + 1];
			var ulLenData = ucLen & 0x7F;
			var ulOffsetMask = ulOffsetFrame + 2;
			if(ulLenData == 0x7E) {
				if(bufStream.length < ulOffsetFrame + 4) break;
				ulLenData = bufStream.readUInt16BE(ulOffsetFrame + 2);
				ulOffsetMask = ulOffsetFrame + 4;
			} else if(ulLenData == 0x7F) {
				if(bufStream.length < ulOffsetFrame + 10) break;
				if(bufStream.readUInt32BE(ulOffsetFrame + 2) > 0) {
					// Over 4 GB: never a real SSAP frame, so drop the stream
					return Buffer.alloc(0);
				}
				ulLenData = bufStream.readUInt32BE(ulOffsetFrame + 6);
				ulOffsetMask = ulOffsetFrame + 10;
			}
			var bMask = (ucLen & 0x80) == 0x80;
			var ulOffsetData = ulOffsetMask + (bMask ? 4 : 0);
			if(bufStream.length < ulOffsetData + ulLenData) break;
			var bufMask = bMask ? bufStream.slice(ulOffsetMask, ulOffsetMask + 4) : undefined;
			var bufData = bufStream.slice(ulOffsetData, ulOffsetData + ulLenData);
			var bufFrame = bufStream.slice(ulOffsetFrame, ulOffsetData + ulLenData);
			fCallback(bufFrame, (ucHead & 0x80) == 0x80, (ucHead & 0x40) == 0x40, (ucHead & 0x20) == 0x20, (ucHead & 0x10) == 0x10, ucHead & 0x0F, bufMask, bufData);
			ulOffsetFrame = ulOffsetData + ulLenData;
		}
		return bufStream.slice(ulOffsetFrame);
	}

	// One frame from this client: masked with a fresh random key, as RFC 6455 requires of clients.
	// The payload is a string (UTF-8) or a Buffer.
	function FrameData(data, bFin, bRsv1, bRsv2, bRsv3, ucOpcode) {
		var bufPayload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
		var ulLenData = bufPayload.length;
		var ulOffsetMask;
		if(ulLenData > 0xFFFF) {
			ulOffsetMask = 10;
		} else if(ulLenData > 0x7D) {
			ulOffsetMask = 4;
		} else {
			ulOffsetMask = 2;
		}
		var ulOffsetData = ulOffsetMask + 4;
		var bufData = Buffer.alloc(ulOffsetData + ulLenData);
		bufData[0] = (bFin ? 0x80 : 0x00);
		bufData[0] |= (bRsv1 ? 0x40 : 0x00);
		bufData[0] |= (bRsv2 ? 0x20 : 0x00);
		bufData[0] |= (bRsv3 ? 0x10 : 0x00);
		bufData[0] |= (ucOpcode & 0x0F);

		bufData[1] = 0x80;
		if(ulLenData > 0xFFFF) {
			bufData[1] |= 0x7F;
			bufData.writeUInt32BE(0, 2);
			bufData.writeUInt32BE(ulLenData, 6);
		} else if(ulLenData > 0x7D) {
			bufData[1] |= 0x7E;
			bufData.writeUInt16BE(ulLenData, 2);
		} else {
			bufData[1] |= ulLenData;
		}
		var bufMask = Crypto.randomBytes(4);
		bufMask.copy(bufData, ulOffsetMask);
		for(var ul = 0; ul < ulLenData; ul++) {
			bufData[ulOffsetData + ul] = bufPayload[ul] ^ bufMask[ul % 4];
		}
		return bufData;
	}

	function Unmask(bufMask, bufData) {
		for(var ul = 0; ul < bufData.length; ul++) {
			bufData[ul] ^= bufMask[ul % 4];
		}
		return bufData;
	}
