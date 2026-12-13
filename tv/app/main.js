"use strict";
var strPath = webOS.fetchAppRootPath();
var config = new XMLHttpRequest();
config.open("GET", strPath + "/config.json", false);
config.send(null);
var cfg = JSON.parse(config.responseText);
if (!/^[a-f0-9]{64}$/.test(cfg.capability) || !/^HDMI_[1-4]$/.test(cfg.inputId) ||
    cfg.inputAppId !== "com.webos.app.hdmi" + cfg.inputId.slice(-1)) throw new Error("Missing pairing");

var deVideo = document.getElementById("video");
var deKeyboard = document.getElementById("keyboard");
var TOAST_DURATION = 2000, iToastTimer = 0, deScreenToast = null;
var SENSOR_DEAD_ZONE = 0.04, SCROLL_VELOCITY_MULTIPLIER = 0.07;
var SCROLL_FRICTION = 0.85, SCROLL_STOP_THRESHOLD = 0.3, SCROLL_FRAME_INTERVAL = 16;
var uiRemoteEvent = 200, uiLongClick = 1500, iLongClickThreshold = 3;
var dScrollSpeed = cfg.scrollSpeed || 1, dCursorSpeed = cfg.cursorSpeed || 1, arrVersion = [11];
uiLongClick = cfg.longClick || 1500;
var noSignal = false;
var state = {visible:!document.hidden,focused:document.hasFocus(),signal:false,paused:false};
var ready = false, queue = [], pending = false, backTimer = 0;
var service = "luna://" + cfg.appId + ".service";

function Toast(strTitle, strMessage) {
	if(iToastTimer) { clearTimeout(iToastTimer); iToastTimer = 0; }
	if(ScreenExist(deScreenToast)) {
		ScreenCancel(deScreenToast, false);
	}
	deScreenToast = document.createElement("div");
	deScreenToast.className = "screen flex justify-center align-flex-end";
	var deToast = document.createElement("div");
	deToast.className = "window toast";
	deToast.style.padding = "0.6rem 1.8rem";
	deToast.style.marginBottom = "1rem";
	deToast.style.minWidth = "auto";
	deToast.style.borderRadius = "1.5rem";
	deToast.style.opacity = "0.85";
	deToast.addEventListener("click", function() {
		ScreenCancel(deScreenToast, false);
	});
	var dePopupMessage = document.createElement("div");
	dePopupMessage.style.fontSize = "1.2rem";
	dePopupMessage.style.margin = "0.3rem";
	dePopupMessage.innerText = strMessage || strTitle;
	deToast.appendChild(dePopupMessage);
	deScreenToast.appendChild(deToast);
	document.body.appendChild(deScreenToast);
	iToastTimer = setTimeout(function() {
		iToastTimer = 0;
		if(ScreenExist(deScreenToast)) {
			ScreenCancel(deScreenToast, false);
		}
	}, TOAST_DURATION);
}

function ScreenExist(el) { return el && el.parentNode; }
function ScreenCancel(el) { el.parentNode.removeChild(el); }
function updateCursor() {
    if (!window.webOSSystem) return;
    if (ready && enabled(state) && document.activeElement !== deKeyboard) {
        webOSSystem.setCursor(strPath + "/cursor.png",0,0);
    } else webOSSystem.setCursor("default");
}

function resetInput() {
    queue = [];
    clearTimeout(backTimer);
    clearTimeout(iTimeoutLongClick);
    iTimeoutLongClick = backTimer = 0;
    bPositionDownSent = false;
    if (document.activeElement === deKeyboard) deKeyboard.blur();
}
function flush() {
    pending = false;
    var active = enabled(state);
    if (!active) { clearTimeout(iTimeoutLongClick); iTimeoutLongClick = 0; bPositionDownSent = false; }
    var frames = ready && active ? queue : [];
    queue = [];
    webOS.service.request(service, {
        method:"frames",
        parameters:{capability:cfg.capability,active:active,frames:frames,noSignal:noSignal && state.visible && !state.paused},
        onFailure:function(){ ready = false; resetInput(); updateCursor(); }
    });
}
function enqueue(bytes) {
    if (!ready || !enabled(state)) return;
    if (queue.length >= 64) flush();
    queue.push(bytes);
    if (!pending) { pending = true; setTimeout(flush, 8); }
}
function SendPositionRelative(p) { enqueue([0,p.sX & 255,(p.sX>>8)&255,p.sY & 255,(p.sY>>8)&255]); }
function SendPositionAbsolute(p) { enqueue([1,p.usX & 255,(p.usX>>8)&255,p.usY & 255,(p.usY>>8)&255]); }
function SendWheel(w) { enqueue([2,w.sY & 255,(w.sY>>8)&255]); }
function SendKey(k) { enqueue([4,k.usC & 255,(k.usC>>8)&255,k.bS ? 1:0]); }
function changed() {
    state.visible = !document.hidden;
    state.focused = document.hasFocus();
    if (!state.visible || !state.focused) resetInput();
    flush();
    updateCursor();
}
function exitOverlay() {
    state.paused = true;
    changed();
    if (window.webOSSystem && webOSSystem.close) webOSSystem.close();
    else window.close();
}
function subscribe() {
    webOS.service.request(service,{
        method:"control",parameters:{subscribe:true,capability:cfg.capability},
        onSuccess:function(r){
            if (r.leave) return exitOverlay();
            if (typeof r.connected === "boolean") {
                ready = r.connected;
                if (!ready) resetInput();
                updateCursor();
                if (ready) Toast("PC connected");
            }
            if (r.keyboard && ready && enabled(state)) {
                if (document.activeElement === deKeyboard) deKeyboard.blur();
                else deKeyboard.focus();
            }
            if (r.subscribed) changed();
        },
        onFailure:function(){
            ready = false; resetInput(); updateCursor();
            setTimeout(subscribe,3000);
        }
    });
}
document.addEventListener("visibilitychange",changed);
window.addEventListener("focus",changed);
window.addEventListener("blur",changed);
deKeyboard.addEventListener("focus",updateCursor);
deKeyboard.addEventListener("blur",updateCursor);
deKeyboard.addEventListener("input",function(){
    for(var i=0;i<deKeyboard.value.length;i++){
        var c=deKeyboard.value.charCodeAt(i);
        enqueue([5,c & 255,c>>8]);
    }
    deKeyboard.value="";
});

var pCurrent = {
	dRhoAccelerationTotal: 0,
	dRhoAccelerationNextReset: 0,
	dRawX: 960,
	dRawY: 540,
	dX: 960,
	dY: 540,
	sRoundX: 960,
	sRoundY: 540,
	sLastRoundX: 960,
	sLastRoundY: 540
};

function ResetQuaternion() {
    webOS.service.request("luna://com.webos.service.mrcu",{method:"sensor/resetQuaternion"});
}
function Smooth2(dX, dFactor, dSpeed, dSize) {
	var dDegree = Math.pow(dX, dSpeed);
	return  (dFactor * dX * dDegree) / (dDegree + dSize);
}

function SubscriptionGetSensorData() {
	webOS.service.request("luna://com.webos.service.mrcu", {
		method: "sensor/getSensorData",
		parameters: arrVersion[0] > 1 ? {
			callbackInterval: 1,
			subscribe: true
		} : {
			callbackInterval: 1,
			subscribe: true,
			sleep: true,
			autoAlign: false
		},
		onSuccess: function(inResponse) {
			switch(inResponse.subscribed) {
				case undefined:
					if(enabled(state) && ready) {
						if(document.activeElement !== deKeyboard) {




							var dRho = Math.sqrt(Math.pow(inResponse.gyroscope.z, 2) + Math.pow(inResponse.gyroscope.x, 2));
							if(dRho > SENSOR_DEAD_ZONE) {
								var dTheta = Math.atan2(inResponse.gyroscope.z, inResponse.gyroscope.x) - Math.atan2(2 * (inResponse.quaternion.q3 * inResponse.quaternion.q1 - inResponse.quaternion.q0 * inResponse.quaternion.q2), 1 - 2 * (inResponse.quaternion.q1 * inResponse.quaternion.q1 - inResponse.quaternion.q0 * inResponse.quaternion.q0));
								var dRhoAcceleration = Smooth2(dRho, 75, 1, 0.5);
								pCurrent.dRhoAccelerationTotal += dRhoAcceleration;
								if(!TestRemoteEvent()) {
									pCurrent.dX += dRhoAcceleration * dCursorSpeed * -Math.sin(dTheta);
									pCurrent.dY += dRhoAcceleration * dCursorSpeed * -Math.cos(dTheta);
									TestLongClick();
									pCurrent.sRoundX = Math.round(pCurrent.dX);
									pCurrent.sRoundY = Math.round(pCurrent.dY);
									if(pCurrent.sLastRoundX != pCurrent.sRoundX || pCurrent.sLastRoundY != pCurrent.sRoundY) {
										SendPositionRelative({
											sX: pCurrent.sRoundX - pCurrent.sLastRoundX,
											sY: pCurrent.sRoundY - pCurrent.sLastRoundY
										});
										pCurrent.sLastRoundX = pCurrent.sRoundX;
										pCurrent.sLastRoundY = pCurrent.sRoundY;
									}
								}
							} else {
								if(pCurrent.dRhoAccelerationTotal > pCurrent.dRhoAccelerationNextReset) {
									ResetQuaternion();
									pCurrent.dRhoAccelerationNextReset += 1000;
								}
							}
						} else {
							pCurrent.dX = inResponse.coordinate.x;
							pCurrent.dY = inResponse.coordinate.y;
							TestLongClick();
							pCurrent.sRoundX = pCurrent.dX;
							pCurrent.sRoundY = pCurrent.dY;
							if(pCurrent.sLastRoundX != pCurrent.sRoundX || pCurrent.sLastRoundY != pCurrent.sRoundY) {
								SendPositionAbsolute({
									usX: pCurrent.sRoundX,
									usY: pCurrent.sRoundY
								});
								pCurrent.sLastRoundX = pCurrent.sRoundX;
								pCurrent.sLastRoundY = pCurrent.sRoundY;
							}
						}
					}
					break;
				case true:

					break;
				default:
					console.warn("Sensor unavailable");
					break;
				}
		},
		onFailure: function(inError) {
			switch(String(inError.errorCode)) {
				case "1301":
				case "1003":

					setTimeout(function() {
						SubscriptionGetSensorData();
					}, 3000);
					break;
				default:
					console.warn("Sensor unavailable");
					break;
			}
		}
	});
}


var iTimeoutLongClick = 0;
var pLongClick = {
	dX: 0,
	dY: 0
};
var bPositionDownSent = false;
function SetLongClick() {
	if(iTimeoutLongClick) {
		clearTimeout(iTimeoutLongClick);
	}
	iTimeoutLongClick = setTimeout(function() {
		iTimeoutLongClick = 0;
		SendKey({
			usC: 0x02,
			bS: true
		});
		SendKey({
			usC: 0x02,
			bS: false
		});
	}, uiLongClick);
	pLongClick.dX = pCurrent.dX;
	pLongClick.dY = pCurrent.dY;
}

function TestLongClick() {
	if(!iTimeoutLongClick) {
		return false;
	} else if (Math.sqrt(Math.pow(pCurrent.dX - pLongClick.dX, 2) + Math.pow(pCurrent.dY - pLongClick.dY, 2)) > iLongClickThreshold) {
		ResetLongClick();
		return false;
	} else {
		return true;
	}
}

function ResetLongClick() {
	clearTimeout(iTimeoutLongClick);
	iTimeoutLongClick = 0;
	SendKey({
		usC: 0x01,
		bS: true
	});
	bPositionDownSent = true;
}

var iTimeoutRemoteEvent = 0;
var dRhoAccelerationRemoteEvent = 0;
function SetRemoteEvent() {
	if(iTimeoutRemoteEvent) {
		clearTimeout(iTimeoutRemoteEvent);
	}
	iTimeoutRemoteEvent = setTimeout(function() {
		iTimeoutRemoteEvent = 0;
		dRhoAccelerationRemoteEvent = 0;
	}, uiRemoteEvent);
	dRhoAccelerationRemoteEvent = pCurrent.dRhoAccelerationTotal + 50;
}

function TestRemoteEvent() {
	if(!iTimeoutRemoteEvent) {
		return false;
	} else if(pCurrent.dRhoAccelerationTotal > dRhoAccelerationRemoteEvent) {
		ResetRemoteEvent();
		return false;
	} else {
		return true;
	}
}

function ResetRemoteEvent() {
	clearTimeout(iTimeoutRemoteEvent);
	iTimeoutRemoteEvent = 0;
	dRhoAccelerationRemoteEvent = 0;
}

function SubscriptionDomEvent() {
	deVideo.addEventListener("mousedown", function(inEvent) {
		if (!ready || !enabled(state)) return;
		SetLongClick();
		SetRemoteEvent();
	});

	deVideo.addEventListener("mouseup", function(inEvent) {
		if(iTimeoutLongClick) {
			ResetLongClick();
		}
		if(bPositionDownSent) {
			SendKey({
				usC: 0x01,
				bS: false
			});
			bPositionDownSent = false;
		}
		SetRemoteEvent();
	});

	var dScrollVelocity = 0;
	var iScrollInterval = 0;
	function SmoothScroll() {
		if(!ready || !enabled(state) || Math.abs(dScrollVelocity) < SCROLL_STOP_THRESHOLD) {
			dScrollVelocity = 0;
			clearInterval(iScrollInterval);
			iScrollInterval = 0;
			return;
		}
		var sStep = Math.sign(dScrollVelocity) * Math.max(1, Math.round(Math.abs(dScrollVelocity)));
		SendWheel({ sY: sStep });
		dScrollVelocity *= SCROLL_FRICTION;
	}
	if(arrVersion[0] > 1) {
		deVideo.addEventListener("wheel", function(inEvent) {
			dScrollVelocity += inEvent.deltaY * SCROLL_VELOCITY_MULTIPLIER * dScrollSpeed;
			if(!iScrollInterval) {
				iScrollInterval = setInterval(SmoothScroll, SCROLL_FRAME_INTERVAL);
			}
			SetRemoteEvent();
		});
	} else {
		deVideo.addEventListener("mousewheel", function(inEvent) {
			dScrollVelocity += inEvent.wheelDeltaY * SCROLL_VELOCITY_MULTIPLIER * dScrollSpeed;
			if(!iScrollInterval) {
				iScrollInterval = setInterval(SmoothScroll, SCROLL_FRAME_INTERVAL);
			}
			SetRemoteEvent();
		});
	}

}
document.addEventListener("keydown",function(e){
    if (e.keyCode === 405) {
        if (!e.repeat) {
            state.paused = !state.paused;
            changed();
            Toast(state.paused ? "PC paused · Yellow to resume" : "PC control enabled");
        }
        return;
    }
    if (e.keyCode === 461) {
        if (state.paused) return exitOverlay();
        if (!backTimer && !e.repeat) backTimer = setTimeout(exitOverlay,1000);
        return;
    }
    if (captureKeys(e.keyCode)) SendKey({usC:e.keyCode,bS:true});
});
document.addEventListener("keyup",function(e){
    if (e.keyCode === 461) {
        if (!backTimer) return;
        clearTimeout(backTimer);
        backTimer=0;
        SendKey({usC:461,bS:true});
    }
    if (captureKeys(e.keyCode)) SendKey({usC:e.keyCode,bS:false});
});

SubscriptionDomEvent();
SubscriptionGetSensorData();
subscribe();
setInterval(flush,1500);
webOS.service.request("luna://com.webos.service.eim",{
    method:"getAllInputStatus",parameters:{subscribe:true},
    onSuccess:function(r){
        if (!r.devices && r.subscribed) return;
        state.signal = signal(r.devices,cfg.inputId);
        noSignal = Array.isArray(r.devices) && r.devices.some(function(d){return d.id === cfg.inputId && d.activate === false;});
        changed();
    },
    onFailure:function(){ noSignal = false; state.signal = false; changed(); Toast("HDMI status unavailable"); }
});
webOS.service.request("luna://com.webos.applicationManager",{method:"launch",parameters:{id:cfg.inputAppId}});
