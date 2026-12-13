"use strict";

const Service = require("webos-service");
const fs = require("fs");
const http = require("http");
const Crypto = require("crypto");
const cfg = JSON.parse(fs.readFileSync("./config.json", "utf8"));
const service = new Service(cfg.appId + ".service");

// Prefer the OS subscription if allowed. Some TVs allow only the local SSAP API.
// The fallback never leaves loopback, and its socket is owned by this one session.
function monitor(onApp, onFailure) {
    let closed = false, fallback = false, local, cancelSocket;
    let timer = setTimeout(useSSAP, 2000);
    function useSSAP() {
        if (closed || fallback) return;
        fallback = true;
        clearTimeout(timer);
        try {
            if (local) local.cancel();
            cancelSocket = ssap(onApp, onFailure);
        } catch (_) { onFailure("TV foreground permission unavailable"); }
    }
    try {
        local = service.subscribe("luna://com.webos.applicationManager/getForegroundAppInfo", {subscribe:true});
        local.on("response", function(m) {
            if (closed || fallback) return;
            const p = m.payload || {};
            if (!p.returnValue || p.subscribed===false) {
                if (!timer) return onFailure("TV foreground subscription lost");
                return useSSAP();
            }
            if (typeof p.appId === "string") {
                clearTimeout(timer);
                timer=null;
                onApp(p.appId);
            }
        });
    } catch (_) { useSSAP(); }
    return function() {
        closed = true;
        clearTimeout(timer);
        if (local && !fallback) local.cancel();
        if (cancelSocket) cancelSocket();
    };
}

function ssap(onApp, fail) {
    const key = Crypto.randomBytes(16).toString("base64");
    const accept = Crypto.createHash("sha1").update(key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    let socket, closed = false, pending = Buffer.alloc(0);
    const req = http.request({
        host:"127.0.0.1", port:3000, agent:false,
        headers:{Connection:"Upgrade",Upgrade:"websocket",Origin:"file://",
            "Sec-WebSocket-Version":13,"Sec-WebSocket-Key":key}
    });
    function failed() { if (!closed) fail("TV foreground permission unavailable"); }
    req.on("error",failed);
    req.on("response",r=>{ r.resume(); failed(); });
    req.on("upgrade",function(res,s,head){
        if (closed) return s.destroy();
        socket = s;
        s.on("error",failed);
        s.on("close",failed);
        if (res.headers["sec-websocket-accept"] !== accept) return failed();
        function send(value) {
            s.write(FrameData(JSON.stringify(value),true,false,false,false,1));
        }
        function receive(chunk){
            if (closed) return;
            if (pending.length + chunk.length > 65536) return failed();
            try {
                pending = UnframeData(Buffer.concat([pending,chunk]), function(frame,fin,r1,r2,r3,op,mask,data){
                    if (closed) return;
                    if (!fin || mask || r1 || r2 || r3 || op===8) return failed();
                    if (op===9) return s.write(FrameData(data,true,false,false,false,10));
                    if (op!==1) return;
                    const msg=JSON.parse(data.toString("utf8"));
                    if (msg.type==="hello") {
                        const payload={pairingType:"PROMPT",manifest:{permissions:["READ_RUNNING_APPS"]}};
                        if (fs.existsSync("./SsapClientKey")) payload["client-key"]=fs.readFileSync("./SsapClientKey","utf8");
                        send({type:"register",id:2,payload});
                    } else if (msg.type==="registered") {
                        const saved=msg.payload["client-key"];
                        if (saved) {
                            try { fs.writeFileSync("./SsapClientKey",saved,{mode:0o600}); }
                            catch (_) { console.warn("Local TV permission may need renewal next session"); }
                        }
                        send({type:"subscribe",id:3,uri:"ssap://com.webos.applicationManager/getForegroundAppInfo",payload:{}});
                    } else if (msg.type==="response" && String(msg.id)==="3") {
                        if (msg.payload.subscribed===false || typeof msg.payload.appId!=="string") return failed();
                        onApp(msg.payload.appId);
                    } else if (msg.type==="error") failed();
                });
            } catch (_) { failed(); }
        }
        s.on("data",receive);
        send({type:"hello",id:1,payload:{deviceType:"tv",deviceOS:"webOS",appId:cfg.appId,appName:"Couch Remote"}});
        if (head.length) receive(head);
    });
    req.end();
    return function(){closed=true;req.destroy();if(socket)socket.destroy();};
}

// Register handlers only. Enabling the HDMI trigger requires a TV menu action.
const bridge=require("./bridge")(service, cfg, require("tls"), monitor);
require("./automatic")(service,cfg,bridge);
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
