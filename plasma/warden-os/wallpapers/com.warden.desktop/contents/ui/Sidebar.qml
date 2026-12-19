import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

Item {
    id: side
    property string apiBase: ""
    property string panelKind: "chat"

    property var tel: ({})
    property var gen: ({})
    property var cal: []
    property var projects: []
    property var projProgress: ({})
    property string renderSig: ""
    property var mem: ({})
    property var uplink: ({})
    property var goalCfg: ({})
    property var opencodeStatus: ({})
    property var remote: ({})
    property var imagegen: ({})
    property var video: ({})
    property var rows: []
    property var sections: []
    property bool voiceListening: false

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    function hdr(t) { return { k: "h", t: t }; }
    function row(l, v, sel) { return { k: "r", l: l, v: String(v), sel: !!sel }; }
    function note(t) { return { k: "n", t: t }; }

    function fmtDate(s) {
        if (!s) return "—";
        var d = new Date(s);
        return isNaN(d.getTime()) ? s : Qt.formatDateTime(d, "dd MMM hh:mm");
    }

    // The remote's selectable list, windowed around the cursor so it always
    // fits without scrolling: the pages are the remote's, not the sidebar's.
    function listRows(max, showValue) {
        var out = [];
        var f = remote || {};
        var items = Array.isArray(f.items) ? f.items : [];
        var idx = typeof f.index === "number" ? f.index : 0;
        if (!items.length) {
            out.push(row("(empty)", "—", false));
            return out;
        }
        var half = Math.floor(max / 2);
        var from = Math.max(0, Math.min(idx - half, Math.max(0, items.length - max)));
        var to = Math.min(items.length, from + max);
        for (var i = from; i < to; i++) {
            var it = items[i] || {};
            var sub = showValue === false ? "" : String(it.sub || "");
            if (showValue !== false) {
                var pp = side.projProgress[String(it.id || "")];
                if (pp !== undefined) sub = sub.replace(/[0-9]+(?:\.[0-9]+)?%/, pp + "%");
            }
            out.push(row((i === idx ? "▸ " : "  ") + String(it.label || ""), sub, i === idx));
        }
        if (items.length > max) out.push(row("  " + (idx + 1) + " / " + items.length, "↑↓", false));
        return out;
    }

    function remoteRows() {
        var f = remote || {};
        var r = [];
        r.push(hdr("REMOTE"));
        r.push(row("mode", String(f.modeLabel || "—"), false));
        r.push(row("OK", String(f.action || "—"), false));
        if (f.notice) r.push(note(String(f.notice)));
        return r;
    }

    function rebuild() {
        var r = [];
        var t = tel || {};
        var bs = t.bots || [];
        var us = t.userServices || [];

        if (panelKind === "voice") {
            r.push(row("state", (voiceListening ? "listening" : "mic off")));
            r.push(row("OK", (voiceListening ? "STOP" : "LISTEN")));
        } else if (panelKind === "chat") {
            r = r.concat(remoteRows());
            r.push(hdr("TOKENS"));
            var last = gen && gen.last ? gen.last : null;
            var live = gen && gen.live ? gen.live : {};
            r.push(row("IN", last ? last.prompt_tokens : "—"));
            r.push(row("OUT", last ? last.output_tokens : "—"));
            r.push(row("THINK", last ? (last.drafts_accepted + "/" + last.drafts_offered) : "—"));
            r.push(row("STATE", live.state ? String(live.state).toUpperCase() : "—"));
            r.push(hdr("SYSTEM"));
            var liveBots = 0;
            for (var i = 0; i < bs.length; i++) if (!bs[i].revoked) liveBots++;
            r.push(row("bots", liveBots));
            var up = 0;
            for (var j = 0; j < us.length; j++) if (us[j].active === "active") up++;
            r.push(row("services", up + " / " + us.length));
            r.push(row("loop", hb.loop()));
            r.push(row("last", hb.last()));
            r.push(hdr("MESSAGES"));
            r = r.concat(listRows(12));
        } else if (panelKind === "system") {
            r = r.concat(remoteRows());
            r.push(hdr("POWER"));
            (t.host && t.host.gpus ? t.host.gpus : []).forEach(function (g) {
                r.push(row("GPU " + g.index, g.util + "%  " + Math.round(g.memUsed / 1024) + "/" + Math.round(g.memTotal / 1024) + "G  " + g.temp + "°C"));
            });
            r.push(hdr("MEMORY"));
            r.push(row("ram", t.host && t.host.mem ? Math.round(t.host.mem.used / 1073741824) + " / " + Math.round(t.host.mem.total / 1073741824) + " GB" : "—"));
            r.push(row("swap", t.host && t.host.swap ? (t.host.swap.used / 1073741824).toFixed(1) + " GB" : "—"));
            r.push(row("load", t.host && t.host.load ? t.host.load.map(function (v) { return v.toFixed(2); }).join("  ") : "—"));
            r.push(hdr("SERVICES"));
            r = r.concat(listRows(32));
        } else if (panelKind === "agents") {
            r = r.concat(remoteRows());
            r.push(hdr("BOTS"));
            r = r.concat(listRows(10));
            r.push(hdr("TUNNEL"));
            var ts = uplink && uplink.tailscale ? uplink.tailscale : {};
            r.push(row("backend", ts.backendState || "—"));
            r.push(row("serve", ts.serve ? "on" : "off"));
        } else if (panelKind === "memory") {
            r = r.concat(remoteRows());
            // ←→ already picks the node, so the sidebar is the action menu for
            // whatever is selected, not a second copy of the tree.
            var modes = (remote && Array.isArray(remote.modes)) ? remote.modes : [];
            var mi = (remote && typeof remote.mode === "number") ? remote.mode : 0;
            var cur = (remote && Array.isArray(remote.items) && remote.index >= 0 && remote.index < remote.items.length)
                ? remote.items[remote.index] : null;
            r.push(hdr("SELECTED"));
            if (cur) {
                r.push(row("node", String(cur.label || ""), true));
                r.push(row("has", String(cur.sub || "")));
            }
            r.push(hdr("ACTIONS"));
            for (var ma = 0; ma < modes.length; ma++) {
                r.push(row((ma === mi ? "▸ " : "  ") + String(modes[ma]), ma === mi ? "OK" : "", ma === mi));
            }
            r.push(hdr("RECENT"));
            var rf = (mem && Array.isArray(mem.facts)) ? mem.facts.slice(-8).reverse() : [];
            if (!rf.length) r.push(row("no facts yet", ""));
            for (var rm = 0; rm < rf.length; rm++) {
                var ft = String(rf[rm].fact || "");
                r.push(row(ft.length > 52 ? ft.slice(0, 51) + "…" : ft, String(rf[rm].ts || "").slice(5, 16)));
            }
        } else if (panelKind === "automations") {
            r = r.concat(remoteRows());
            var on = 0;
            var listA = (remote && Array.isArray(remote.items)) ? remote.items : [];
            for (var ai = 0; ai < listA.length; ai++) if (String(listA[ai].sub || "").indexOf("on") === 0) on++;
            r.push(hdr("STATE"));
            r.push(row("enabled", on + " / " + listA.length));
            r.push(hdr("AUTOMATIONS"));
            r = r.concat(listRows(16));
        } else if (panelKind === "calendar") {
            r = r.concat(remoteRows());
            var today = new Date();
            var todays = [];
            for (var k = 0; k < cal.length; k++) {
                var d = new Date(cal[k].start_time);
                if (isNaN(d.getTime())) continue;
                if (d.toDateString() === today.toDateString()) todays.push(cal[k]);
            }
            todays.sort(function (a, b) { return new Date(a.start_time) - new Date(b.start_time); });
            r.push(hdr("TODAY"));
            if (todays.length === 0) r.push(row("nothing today", "—"));
            todays.slice(0, 5).forEach(function (e) {
                r.push(row(e.title || "event", Qt.formatDateTime(new Date(e.start_time), "hh:mm")));
            });
            r.push(hdr("SCHEDULE"));
            r = r.concat(listRows(11));
        } else if (panelKind === "bots") {
            // The selected cloud bot — details and settings, not a second copy
            // of the list (that lives on the left).
            var listB = (remote && Array.isArray(remote.items)) ? remote.items : [];
            var idxB = (remote && typeof remote.index === "number") ? remote.index : 0;
            var selB = (listB.length && idxB >= 0 && idxB < listB.length) ? listB[idxB] : null;
            var infoB = null;
            if (selB) {
                for (var bi = 0; bi < bs.length; bi++) {
                    if (String(bs[bi].id) === String(selB.id)) infoB = bs[bi];
                }
            }
            r.push(hdr("BOT"));
            if (selB) {
                r.push(row("name", String(selB.label || "—"), true));
                r.push(row("model", String(selB.sub || "—")));
                if (infoB) {
                    r.push(row("seen", side.ago(infoB.lastSeen)));
                    r.push(row("msgs", String(infoB.messages || 0)));
                    r.push(row("last", String(infoB.lastEvent || "—")));
                    r.push(row("scopes", (infoB.scopes || []).join(",") || "—"));
                    r.push(row("state", infoB.revoked ? "revoked" : "active"));
                }
            } else {
                r.push(row("none", "scan to add"));
            }
            r.push(hdr("ACTION"));
            r.push(row("OK", String((remote && remote.modeLabel) || "—"), true));
            r.push(row("↔", String((remote && remote.action) || "—")));
            r.push(hdr("ACCESS"));
            r.push(row("host", "no exec"));
            r.push(row("shell", "none"));
            r.push(row("files", "none"));
        } else if (panelKind === "projects") {
            r = r.concat(remoteRows());
            var inTasks = (remote && (remote.depth || 0) >= 1);
            r.push(hdr("TASKS"));
            if (inTasks && remote.title) r.push(row("in", String(remote.title), false));
            r = r.concat(listRows(13));
        } else if (panelKind === "goal") {
            r = r.concat(remoteRows());
            var gc = goalCfg || {};
            r.push(hdr("HEARTBEAT"));
            r.push(row("state", gc.enabled ? "on" : "off"));
            r.push(row("interval", "every " + (Number(gc.intervalMinutes) || 5) + "m"));
            r.push(row("last", gc.lastInjectedAt ? side.ago(gc.lastInjectedAt) : "never"));
            r.push(hdr("GOAL"));
            var gt = String(gc.goal || "").trim();
            if (gt) r.push(note(gt.length > 160 ? gt.slice(0, 159) + "…" : gt));
            else r.push(row("not set", "—"));
        } else if (panelKind === "console") {
            r = r.concat(remoteRows());
            r.push(hdr("SESSION"));
            r.push(row("warden", "127.0.0.1:3200"));
            r.push(row("opencode", opencodeStatus && opencodeStatus.service ? opencodeStatus.service : "127.0.0.1:49374"));
            r.push(row("id", opencodeStatus && opencodeStatus.sessionId ? String(opencodeStatus.sessionId).slice(0, 16) + "…" : "—"));
            r.push(row("ctx", opencodeStatus && opencodeStatus.tokens ? String(opencodeStatus.tokens.input) + " tok" : "—"));
            r.push(row("cost", opencodeStatus && opencodeStatus.cost !== null && opencodeStatus.cost !== undefined ? "$" + Number(opencodeStatus.cost).toFixed(2) : "—"));
            r.push(hdr("MODELS"));
            r = r.concat(listRows(14));
        }
        var sig = JSON.stringify(r);
        if (sig === side.renderSig) return;
        side.renderSig = sig;
        side.rows = r;
        var secs = [];
        var curSec = null;
        for (var si = 0; si < r.length; si++) {
            var entry = r[si];
            if (entry.k === "h") {
                curSec = { title: String(entry.t || ""), items: [] };
                secs.push(curSec);
            } else {
                if (!curSec) { curSec = { title: "", items: [] }; secs.push(curSec); }
                curSec.items.push(entry);
            }
        }
        side.sections = secs;
    }

    // heartbeat data (fetched once, cheap)
    QtObject {
        id: hb
        property var data: ({})
        function loop() { return side.cronHuman(data.cron); }
        function last() {
            if (!data.lastRun) return "never";
            var d = new Date(data.lastRun);
            return isNaN(d.getTime()) ? String(data.lastRun) : Qt.formatDateTime(d, "dd MMM hh:mm");
        }
    }

    function ago(ts) {
        if (!ts) return "never";
        var d = (Date.now() - new Date(ts).getTime()) / 1000;
        if (isNaN(d)) return "—";
        if (d < 60) return "just now";
        if (d < 3600) return Math.round(d / 60) + "m ago";
        if (d < 86400) return Math.round(d / 3600) + "h ago";
        return Math.round(d / 86400) + "d ago";
    }

    function cronHuman(c) {
        if (!c) return "—";
        var p = String(c).trim().split(/\s+/);
        if (p.length < 5) return String(c);
        function pad(x) { return x.length === 1 ? "0" + x : x; }
        if (p[1] === "*" && p[2] === "*" && p[3] === "*" && p[4] === "*") {
            if (p[0] === "*") return "every minute";
            if (p[0].indexOf("*/") === 0) return "every " + p[0].slice(2) + " min";
            return "hourly at :" + pad(p[0]);
        }
        if (p[0] === "0" && p[1].indexOf("*/") === 0) return "every " + p[1].slice(2) + " h";
        if (p[0] !== "*" && p[1] !== "*" && p[2] === "*" && p[3] === "*" && p[4] === "*")
            return "daily at " + pad(p[1]) + ":" + pad(p[0]);
        return "custom";
    }

    function refresh() {
        if (!apiBase || !side.visible) return;
        if (panelKind === "voice") W.get(apiBase, "/api/voice/state", function (d) { if (d) { side.voiceListening = !!d.listening; rebuild(); } });
        W.get(apiBase, "/api/desktop/focus?tab=" + panelKind, function (d) { if (d) { side.remote = d; rebuild(); } });
        W.get(apiBase, "/api/telemetry", function (d) { if (d) { side.tel = d; rebuild(); } });
        W.get(apiBase, "/api/generation", function (d) { if (d) { side.gen = d; rebuild(); } });
        W.get(apiBase, "/api/heartbeat", function (d) { if (d) { hb.data = d; rebuild(); } });
        if (panelKind === "calendar") W.get(apiBase, "/api/calendar/events", function (d) { if (d) { side.cal = d.events || []; rebuild(); } });
        if (panelKind === "memory") W.get(apiBase, "/api/memory-tree", function (d) { if (d) { side.mem = d; rebuild(); } });
        if (panelKind === "goal") W.get(apiBase, "/api/goal-heartbeat", function (d) { if (d) { side.goalCfg = d; rebuild(); } });
        if (panelKind === "console") W.get(apiBase, "/api/opencode/status", function (d) { if (d) { side.opencodeStatus = d; rebuild(); } });
        if (panelKind === "agents" || panelKind === "console") W.get(apiBase, "/api/cloudbot/status", function (d) { if (d) { side.uplink = d; rebuild(); } });
        if (panelKind === "projects") {
            W.get(apiBase, "/api/projects", function (d) { if (d) { side.projects = d.projects || []; rebuild(); } });
            W.get(apiBase, "/api/work-tasks", function (d) {
                var tasks = (d && d.tasks) || [];
                var acc = {};
                for (var i = 0; i < tasks.length; i++) {
                    var t = tasks[i];
                    if (!t || !t.project_id) continue;
                    var a = acc[t.project_id] || (acc[t.project_id] = { done: 0, n: 0 });
                    a.n++;
                    var st = t.status;
                    if (st === "completed" || st === "review" || st === "cancelled") a.done++;
                }
                var out = {};
                for (var k in acc) out[k] = Math.round(acc[k].done * 1000 / acc[k].n) / 10;
                side.projProgress = out;
                rebuild();
            });
        }
    }

    onApiBaseChanged: refresh()
    onPanelKindChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: side.refresh() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 8
        clip: true

        Repeater {
            model: side.sections
            Rectangle {
                Layout.fillWidth: true
                radius: 10
                color: "#060506"
                gradient: Gradient {
                    GradientStop { position: 0.0; color: "#e6191718" }
                    GradientStop { position: 0.22; color: "#ed0f0d0e" }
                    GradientStop { position: 1.0; color: "#f5060506" }
                }
                border.width: 1
                border.color: side.border
                implicitHeight: secCol.implicitHeight + 16

                ColumnLayout {
                    id: secCol
                    anchors.left: parent.left
                    anchors.right: parent.right
                    anchors.top: parent.top
                    anchors.margins: 8
                    spacing: 3

                    Text {
                        Layout.fillWidth: true
                        visible: modelData.title.length > 0
                        text: modelData.title
                        color: side.red
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.bold: true
                        font.letterSpacing: 2
                        elide: Text.ElideRight
                    }

                    Repeater {
                        model: modelData.items
                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 2

                            RowLayout {
                                Layout.fillWidth: true
                                visible: modelData.k === "r"
                                spacing: 6
                                Text {
                                    Layout.fillWidth: true
                                    text: modelData.k === "r" ? modelData.l : ""
                                    color: modelData.sel ? side.red : side.dim
                                    font.family: "monospace"
                                    font.pixelSize: 12
                                    font.bold: !!modelData.sel
                                    elide: Text.ElideRight
                                }
                                Text {
                                    Layout.maximumWidth: 150
                                    text: modelData.k === "r" ? modelData.v : ""
                                    color: modelData.sel ? side.ember : side.text
                                    font.bold: !!modelData.sel
                                    font.family: "monospace"
                                    font.pixelSize: 12
                                    elide: Text.ElideRight
                                    horizontalAlignment: Text.AlignRight
                                }
                            }

                            Text {
                                Layout.fillWidth: true
                                visible: modelData.k === "n"
                                text: modelData.k === "n" ? modelData.t : ""
                                color: side.ember
                                font.family: "monospace"
                                font.pixelSize: 11
                                wrapMode: Text.Wrap
                                maximumLineCount: 2
                                elide: Text.ElideRight
                            }
                        }
                    }
                }
            }
        }

        Item { Layout.fillHeight: true }
    }
}
