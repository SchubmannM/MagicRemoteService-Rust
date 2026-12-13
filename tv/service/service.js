"use strict";
var Service = require("webos-service");
var Fs = require("fs");
var cfg = JSON.parse(Fs.readFileSync("./config.json", "utf8"));
var strAppId = cfg.appId;
var serService = new Service(strAppId + ".service");
var bridge = require("./bridge")(serService, cfg, require("tls"));
setInterval(bridge.tick, 2000);
function LogIfDebug() {}
function ConsoleLog() {}
function ConsoleError(label) { console.warn(label); }
function reportError(label) { console.warn(label); }

// The only WebSocket is local to the TV for foreground app notifications.
	serService.activityManager.create("CouchRemoteKeepAlive");

	// Heartbeat: re-create keep-alive activity every 60s to prevent
	// webOS from killing the service due to inactivity (webOS 25 fix)
	setInterval(function() {
		serService.activityManager.create("CouchRemoteKeepAlive");
	}, 60000);
	var metLaunch = serService.register("launch");
	metLaunch.on("request", function(mMessage) {
		try {
			LogIfDebug("Auto launch callback");
			switch(mMessage.activity.completed) {
				case true:
					ConsoleLog("Auto launch create callback");
					CreateAutoLaunch();
					break;
				default:
					ConsoleLog("Auto launch adopt callback");
					break;
			}
			mMessage.respond({
				returnValue: true
			});
		} catch(eError) {
			mMessage.respond({
				errorCode: "1",
				errorText: eError.message,
				returnValue: false
			});
		}
	});

	function CreateAutoLaunch() {
		serService.call("luna://com.palm.activitymanager/create", {
			activity: {
				name: "CouchRemoteAutoLaunch",
				description: "Couch Remote auto launch",
				type: {
					foreground: true,
					persist: true,
					explicit: true
				}, schedule: {
					precise: true,
					interval: "00d00h00m05s"
				}, callback: {
					method: "luna://" + strAppId + ".service/launch"
				}
			},
			start: true,
			replace : true
		}, function(mMessage) {
			try {
				if(mMessage.payload.returnValue) {
					ConsoleLog("Create auto launch");
					AdoptAutoLaunch();
				} else {
					reportError("Create auto launch response error [", mMessage.payload.errorText, "]");
				}
			} catch(eError) {
				reportError("Create auto launch response error [", eError, "]");
			}
		});
	}
	var subAutoLaunch = null;
	function AdoptAutoLaunch(){
		subAutoLaunch = serService.subscribe("luna://com.palm.activitymanager/adopt", {
			activityName: "CouchRemoteAutoLaunch",
			wait: true,
			subscribe: true,
			detailedEvents: true //WebOS 3
		});
		subAutoLaunch.on("response", function(mMessage) {
			try {
				if(mMessage.payload.returnValue) {
					switch(mMessage.payload.event) {
						case undefined:
							ConsoleLog("Subscribe auto launch");
							break;
						case "start":
							ConsoleLog("Subscribe auto launch start");
							serService.call("luna://com.palm.activitymanager/complete", {
								activityId: mMessage.payload.activityId
							});
							break;
						case "complete":
							ConsoleLog("Subscribe auto launch complete");
							CreateAutoLaunch();
							break;
						default:
							ConsoleLog("Subscribe auto launch ", mMessage.payload.event);
							break;
					}
				} else {
					switch(mMessage.payload.errorCode) {
						case 2:
							CreateAutoLaunch();
							break;
						default:
							reportError("Subscribe auto launch response error [", mMessage.payload.errorText, "]");
							break;
					}
				}
			} catch(eError) {
				reportError("Subscribe auto launch response error [", eError, "]");
			}
		});
	}
	if(subAutoLaunch === null) {
		AdoptAutoLaunch();
	}

	var Http = require("http");
	var Crypto = require("crypto");


	var strSsapClientKey = null;
	var uiSsapId = 1;
	var iSsapReconnectTimeout = 0;
	Fs.readFile("./SsapClientKey", { encoding: "utf8" }, function(eError, strData){
		if(eError) {
			ConsoleError("readFile error [", eError, "]");
		} else {
			strSsapClientKey = strData;
		}
		SsapLaunch();
	});

	// Tries the SSAP connection again in 5 s. Used after every way it can fail: refused (the TV's
	// SSAP server isn't up yet around standby or power-on), answered without an upgrade, or closed.
	function SsapRetry() {
		if(iSsapReconnectTimeout) clearTimeout(iSsapReconnectTimeout);
		iSsapReconnectTimeout = setTimeout(function() {
			iSsapReconnectTimeout = 0;
			SsapLaunch();
		}, 5000);
	}

	function SsapLaunch() {
		var strSsapWebSocketClientKey = Crypto.randomBytes(16).toString("base64");
		var haSsapWebSocketShaSum = Crypto.createHash("sha1");
		haSsapWebSocketShaSum.update(strSsapWebSocketClientKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11");

		var hrSsap = Http.request({
			host: "127.0.0.1",
			port: 3000,
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				// Since firmware 43.21.94 (webOS 11.2, Oct 2026) the TV closes SSAP
				// sockets without an accepted Origin (1008 "invalid origin").
				Origin: "file://",
				"Sec-WebSocket-Version": 13,
				"Sec-WebSocket-Key": strSsapWebSocketClientKey
			}
		});
		hrSsap.end();
		// Without these, a refused connection is an unhandled 'error' that ends the service
		hrSsap.on("error", function(eError) {
			LogIfDebug("Ssap request error", eError.message);
			SsapRetry();
		});
		hrSsap.on("response", function(imSsap) {
			LogIfDebug("Ssap upgrade refused", imSsap.statusCode);
			imSsap.resume();
			SsapRetry();
		});
		hrSsap.on("upgrade", function(hsrSsap, socSsap, hSsap) {
			if(hsrSsap.headers["sec-websocket-accept"] !== haSsapWebSocketShaSum.digest("base64")) {
				SsapRetry();
				socSsap.end();
			} else {
				socSsap.setTimeout(0);
				socSsap.setNoDelay(true);
				socSsap.on("error", function(eError) {
					// 'close' follows and reconnects
					LogIfDebug("Ssap socket error", eError.message);
				});
				socSsap.on("close", function() {
					bridge.foreground(null);
					SsapRetry();
				});
				// A frame can arrive split across data events: keep its start until the rest comes
				var bufPending = Buffer.alloc(0);
				socSsap.on("data", function(bufStream) {
					try{
						bufPending = UnframeData(Buffer.concat([bufPending, bufStream]), function(bufFrame, bFin, bRsv1, bRsv2, bRsv3, ucOpcode, bufMask, bufData) {
							if(!bFin) {
								reportError("Ssap unable to process split frame", bufFrame);
							} else {
								switch(ucOpcode) {
									case 0x0: //Continuation
										reportError("Ssap unable to process split frame", bufFrame);
										break;
									case 0x1: //Text
										if(bufMask !== undefined) {
											Unmask(bufMask, bufData);
										}
										var mMessage = JSON.parse(bufData.toString("utf8"));
										LogIfDebug("Ssap data text", mMessage);
										switch(mMessage.type) {
											case "hello":
												socSsap.write(FrameData(JSON.stringify({
													type: "register",
													id: uiSsapId++,
													payload: strSsapClientKey === null ? {
														pairingType: "PROMPT",
														manifest: {
															permissions: [
																"READ_RUNNING_APPS"
															]
														}
													} : {
														pairingType: "PROMPT",
														manifest: {
															permissions: [
																"READ_RUNNING_APPS"
															]
														},
														"client-key": strSsapClientKey
													}
												}), true, false, false, false, 0x1), "binary");
												break;
											case "registered":
												strSsapClientKey = mMessage.payload["client-key"];
												Fs.writeFile("./SsapClientKey", strSsapClientKey, { encoding: "utf8" }, function(eError) {
													if(eError) {
														ConsoleError("writeFile error [", eError, "]");
													}
												});
												socSsap.write(FrameData(JSON.stringify({
													type: "subscribe",
													uri: "ssap://com.webos.applicationManager/getForegroundAppInfo",
													id: uiSsapId++,
													payload: {}
												}), true, false, false, false, 0x1), "binary");
												break;
											case "error":
												bridge.foreground(null);
												break;
											case "response":
												bridge.foreground(mMessage.payload.appId);
												break;
										}
										break;
									case 0x2: //Binary
										reportError("Ssap unable to process binary frame", bufFrame);
										break;
									case 0x8: //Close
										socSsap.destroy();
										break;
									case 0x9: //Ping
										LogIfDebug("Ssap data Ping", bufFrame);
										if(bufMask !== undefined) {
											Unmask(bufMask, bufData);
										}
										socSsap.write(FrameData(bufData, true, false, false, false, 0xA), "binary");
										break;
									case 0xA: //Pong
										reportError("Ssap unable to process pong frame", bufFrame);
										break;
									default:
										reportError("Ssap unprocessed message", bufFrame);
										break;
								}
							}
						});
					} catch(eError) {
						bufPending = Buffer.alloc(0);
						socSsap.destroy();
					}
				});
				try {
					socSsap.write(FrameData(JSON.stringify({
						type: "hello",
						id: uiSsapId++,
						payload: {
							deviceType: "tv",
							deviceOS: "webOS",
							appId: strAppId,
							appName: "Couch Remote"
						}
					}), true, false, false, false, 0x1), "binary");
				} catch(eError) {
					reportError("Ssap open error [", eError, "]");
				}
				LogIfDebug("Ssap open");
			}
		});
	}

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
