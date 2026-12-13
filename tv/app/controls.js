"use strict";
// Yellow toggles capture without a global remote hook. Back held for one second exits.
function captureKeys(code) {
    return (code >= 48 && code <= 57) || (code >= 37 && code <= 40) ||
        [8,13,19,33,34,403,404,406,412,413,417,415,461].indexOf(code) !== -1;
}
function enabled(state) {
    return state.visible && state.focused && state.signal && !state.paused;
}
function signal(devices,id) {
    return Array.isArray(devices) && devices.some(function(device){
        return device.id === id && device.activate === true;
    });
}
if (typeof module !== "undefined") module.exports = {captureKeys:captureKeys, enabled:enabled, signal:signal};
