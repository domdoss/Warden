.pragma library

function get(base, path, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", base + path);
    xhr.timeout = 8000;
    xhr.onreadystatechange = function () {
        if (xhr.readyState !== XMLHttpRequest.DONE) return;
        var data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
        try { cb(data, xhr.status); } catch (e) { /* ignore null/bad payloads */ }
    };
    xhr.send();
}

function post(base, path, obj, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open("POST", base + path);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.timeout = 30000;
    xhr.onreadystatechange = function () {
        if (xhr.readyState !== XMLHttpRequest.DONE) return;
        var data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
        try { cb(data, xhr.status); } catch (e) { /* ignore null/bad payloads */ }
    };
    xhr.send(JSON.stringify(obj));
}

function arr(d, key) {
    if (!d) return [];
    if (Array.isArray(d)) return d;
    if (d[key] !== undefined && Array.isArray(d[key])) return d[key];
    return [];
}

function text(v, fallback) {
    if (v === undefined || v === null || v === "") return fallback === undefined ? "–" : fallback;
    return String(v);
}
