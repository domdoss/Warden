import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

// At a glance — the right-hand rail on the VOICE panel. Fills the dead space
// beside the hologram with the things worth knowing without switching tabs:
// Warden's state + model, host vitals, the next calendar events, latest
// messages.
Item {
    id: rail
    property string apiBase: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"
    readonly property string cardColor: "#e60d0809"

    property var tel: ({})
    property var stat: ({})
    property var taskLoop: ({})
    property var events: []
    property var msgs: []
    property var summary: ({ tasks: 0, autom: 0, bots: 0, proj: 0, sched: 0, nextAuto: "" })
    property var mail: ({ count: 0, from: "", subject: "" })

    // ── host vitals ────────────────────────────────────────────────────────
    readonly property var host: tel.host || ({})
    readonly property real cpuPct: {
        var l = host.load && host.load.length ? Number(host.load[0]) : 0;
        var cores = Number(host.cpus) || 1;
        return Math.max(0, Math.min(100, l * 100 / cores));
    }
    readonly property real memPct: (host.mem && host.mem.total)
        ? host.mem.used / host.mem.total * 100 : 0
    readonly property string uptime: {
        var s = Number(host.uptime) || 0;
        var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
        return d > 0 ? (d + "d " + h + "h") : (h + "h " + m + "m");
    }
    readonly property var gpus: host.gpus || []

    // ── Warden state ───────────────────────────────────────────────────────
    readonly property var jobs: stat.jobs || []
    readonly property var fg: {
        var g = stat.groups || [];
        for (var i = 0; i < g.length; i++) if (g[i] && g[i].active && !g[i].idle) return g[i];
        return null;
    }
    // Fresh progress line (e.g. task-loop worker) counts as busy too.
    readonly property var liveProg: {
        var p = stat.progress || [];
        if (!p.length) return null;
        var last = p[p.length - 1];
        if (!last || !last.ts || (Date.now() - last.ts) > 120000) return null;
        return last;
    }
    // The task loop's own state is the source of truth for its worker: the
    // progress line goes quiet during long tool/test commands, so a stale
    // progress timestamp must not make an active loop look IDLE.
    readonly property bool loopBusy: {
        var l = rail.taskLoop || {};
        if (l.awaitingInput === true) return true;
        if (l.enabled !== true) return false;
        var ph = String(l.phase || "");
        if (ph === "planning" || ph === "executing" || ph === "testing") return true;
        return !!l.inProgress;
    }
    readonly property string loopDetail: {
        var l = rail.taskLoop || {};
        if (l.awaitingInput === true) return "task loop · needs input";
        var cur = l.inProgress || l.nextTask || null;
        if (cur && cur.title) return "task loop · " + String(cur.title).replace(/\s+/g, " ");
        var ph = String(l.phase || "");
        return ph ? ("task loop · " + ph) : "task loop";
    }
    readonly property bool busy: !!fg || jobs.length > 0 || liveProg !== null || loopBusy
    readonly property string wardenState: busy ? "WORKING" : "IDLE"
    readonly property string wardenDetail: {
        if (fg) return String(fg.liveLabel || fg.livePhase || "working").replace(/^[^A-Za-z0-9]+\s*/, "");
        if (jobs.length) {
            var j = jobs[0] || {};
            return ((j.agent ? j.agent + " · " : "") + (j.action || "working"));
        }
        if (liveProg) return String(liveProg.label || liveProg.phase || "working").replace(/^[^A-Za-z0-9]+\s*/, "");
        if (loopBusy) return loopDetail;
        return "waiting for something to do";
    }
    readonly property var eng: host.engine || ({})
    readonly property string model: String(eng.model || stat.ollamaChatModel || "—")

    // ── next events ────────────────────────────────────────────────────────
    function refreshEvents() {
        if (!apiBase) return;
        W.get(apiBase, "/api/calendar/events", function (d) {
            if (!d || !d.events) return;
            var nowMs = Date.now();
            var up = [];
            for (var i = 0; i < d.events.length; i++) {
                var e = d.events[i];
                var t = Date.parse(e.start_time);
                if (!isFinite(t)) continue;
                if (t >= nowMs - 3600000) up.push({ t: t, title: String(e.title || "") });
            }
            up.sort(function (a, b) { return a.t - b.t; });
            rail.events = up;
        });
    }
    function fmtEvent(ms) {
        var d = new Date(ms);
        var days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        return days[d.getDay()] + " " + d.getDate() + " " + months[d.getMonth()] + " · "
            + Qt.formatTime(d, "hh:mm");
    }

    // ── latest messages ────────────────────────────────────────────────────
    function refreshMsgs() {
        if (!apiBase) return;
        W.get(apiBase, "/api/messages", function (d) {
            if (!d || !d.messages) return;
            var out = [];
            for (var i = 0; i < d.messages.length && out.length < 2; i++) {
                var m = d.messages[i];
                if (!m || !m.content) continue;
                out.push({
                    who: String(m.sender_name || (m.is_from_me ? "you" : "Warden")),
                    text: String(m.content).replace(/\s+/g, " ").slice(0, 120)
                });
            }
            rail.msgs = out;
        });
    }

    // ── page roll-up: tasks, automations, bots, projects ───────────────────
    function refreshSummary() {
        if (!apiBase) return;
        W.get(apiBase, "/api/chamber/tasks", function (d) {
            if (!d) return;
            var open = Array.isArray(d.tasks) ? d.tasks : [];
            rail.summary = Object.assign({}, rail.summary, { tasks: open.length });
        });
        W.get(apiBase, "/api/tasks", function (d) {
            if (!d || !d.tasks) return;
            rail.summary = Object.assign({}, rail.summary, { sched: d.tasks.length });
        });
        W.get(apiBase, "/api/automations", function (d) {
            var a = (d && d.automations) || [];
            if (!a.length) return;
            var en = a.filter(function (x) { return x.enabled; });
            var next = null, nextT = Infinity;
            for (var i = 0; i < en.length; i++) {
                var t = Date.parse(en[i].nextRun);
                if (isFinite(t) && t > Date.now() && t < nextT) { nextT = t; next = en[i]; }
            }
            rail.summary = Object.assign({}, rail.summary, {
                autom: en.length,
                nextAuto: next ? (String(next.label || "") + " " + String(next.schedule || "")) : ""
            });
        });
        W.get(apiBase, "/api/cloudbot/bots", function (d) {
            var b = (d && d.bots) || [];
            rail.summary = Object.assign({}, rail.summary, { bots: b.filter(function (x) { return x.online && !x.revoked; }).length });
        });
        W.get(apiBase, "/api/projects", function (d) {
            var pr = (d && d.projects) || [];
            rail.summary = Object.assign({}, rail.summary, { proj: pr.filter(function (x) { return !x.archived; }).length });
        });
    }
    function refreshMail() {
        if (!apiBase) return;
        W.get(apiBase, "/api/email/accounts", function (d) {
            var acc = (d && d.accounts) || [];
            if (!acc.length || !acc[0].id) return;
            W.get(apiBase, "/api/email/inbox?accountId=" + encodeURIComponent(acc[0].id), function (m) {
                var list = (m && m.emails) || [];
                if (!list.length) return;
                var first = list[0] || {};
                var from = String(first.from || "").replace(/\s*<.*>$/, "").replace(/"/g, "");
                rail.mail = { count: list.length, from: from || "email", subject: String(first.subject || "") };
            });
        });
    }

    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: if (rail.apiBase) W.get(rail.apiBase, "/api/telemetry", function (d) { if (d) rail.tel = d; })
    }
    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: if (rail.apiBase) W.get(rail.apiBase, "/api/status", function (d) { if (d) rail.stat = d; })
    }
    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: if (rail.apiBase) W.get(rail.apiBase, "/api/task-loop", function (d) { if (d) rail.taskLoop = d; })
    }
    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: rail.refreshEvents()
    }
    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: rail.refreshSummary()
    }
    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: rail.refreshMail()
    }
    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: rail.refreshMsgs()
    }

    // thin bar used inside the HOST card
    component Meter: Item {
        id: m
        property real value: 0
        property color tint: rail.ember
        implicitHeight: 4
        Rectangle { anchors.fill: parent; radius: 2; color: "#1a0d10" }
        Rectangle {
            width: parent.width * Math.max(0, Math.min(1, m.value / 100))
            height: parent.height; radius: 2; color: m.tint
        }
    }

    implicitHeight: layout.implicitHeight
    clip: true

    ColumnLayout {
        id: layout
        anchors.fill: parent
        spacing: 10

        // ── WARDEN ─────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            radius: 10
            color: rail.cardColor
            border.width: 1
            border.color: rail.border
            implicitHeight: wardenCol.implicitHeight + 20
            ColumnLayout {
                id: wardenCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 5
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "WARDEN"
                        color: rail.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                    Rectangle {
                        width: 7; height: 7; radius: 4
                        color: rail.busy ? rail.ember : "#5a3d41"
                    }
                    Text {
                        text: rail.wardenState
                        color: rail.busy ? rail.ember : rail.dim
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 1
                    }
                }
                Text {
                    Layout.fillWidth: true
                    text: rail.model
                    color: rail.text
                    font.family: "monospace"; font.pixelSize: 13; font.bold: true
                    elide: Text.ElideRight
                }
                Text {
                    Layout.fillWidth: true
                    text: rail.wardenDetail
                    color: rail.busy ? rail.ember : rail.dim
                    font.family: "monospace"; font.pixelSize: 11
                    elide: Text.ElideRight
                }
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 12
                    Text {
                        text: rail.busy && rail.jobs.length ? (rail.jobs.length + (rail.jobs.length > 1 ? " jobs" : " job"))
                            : (rail.busy && (rail.liveProg || rail.loopBusy) ? "task loop" : "no jobs")
                        color: rail.busy ? rail.ember : rail.dim
                        font.family: "monospace"; font.pixelSize: 11
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: rail.eng.tok_s ? (Math.round(rail.eng.tok_s) + " tok/s") : (rail.eng.state || "")
                        color: rail.dim
                        font.family: "monospace"; font.pixelSize: 11
                    }
                }
            }
        }

        // ── PAGES ──────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            radius: 10
            color: rail.cardColor
            border.width: 1
            border.color: rail.border
            implicitHeight: pagesCol.implicitHeight + 20
            ColumnLayout {
                id: pagesCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 6
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "PAGES"
                        color: rail.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                }
                GridLayout {
                    Layout.fillWidth: true
                    columns: 3
                    columnSpacing: 8
                    rowSpacing: 6
                    Repeater {
                        model: [
                            { k: "TASKS", v: rail.summary.tasks },
                            { k: "AUTOM", v: rail.summary.autom },
                            { k: "EMAILS", v: rail.mail.count },
                            { k: "EVENTS", v: rail.events.length },
                            { k: "BOTS", v: rail.summary.bots },
                            { k: "PROJ", v: rail.summary.proj }
                        ]
                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.alignment: Qt.AlignVCenter
                            spacing: -2
                            Text {
                                text: modelData.v
                                color: modelData.v > 0 ? rail.ember : rail.dim
                                font.family: "monospace"; font.pixelSize: 15; font.bold: true
                            }
                            Text {
                                text: modelData.k
                                color: rail.dim
                                font.family: "monospace"; font.pixelSize: 9; font.letterSpacing: 1
                            }
                        }
                    }
                }
            }
        }

        // ── HOST ───────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            radius: 10
            color: rail.cardColor
            border.width: 1
            border.color: rail.border
            implicitHeight: hostCol.implicitHeight + 20
            ColumnLayout {
                id: hostCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 5
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "HOST"
                        color: rail.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: rail.uptime
                        color: rail.dim
                        font.family: "monospace"; font.pixelSize: 11
                    }
                }
                RowLayout {
                    Layout.fillWidth: true
                    Text { text: "CPU"; color: rail.dim; font.family: "monospace"; font.pixelSize: 11; Layout.preferredWidth: 34 }
                    Meter { Layout.fillWidth: true; value: rail.cpuPct; tint: rail.ember }
                    Text { text: Math.round(rail.cpuPct) + "%"; color: rail.text; font.family: "monospace"; font.pixelSize: 11; Layout.preferredWidth: 38; horizontalAlignment: Text.AlignRight }
                }
                RowLayout {
                    Layout.fillWidth: true
                    Text { text: "MEM"; color: rail.dim; font.family: "monospace"; font.pixelSize: 11; Layout.preferredWidth: 34 }
                    Meter { Layout.fillWidth: true; value: rail.memPct; tint: rail.ember }
                    Text { text: Math.round(rail.memPct) + "%"; color: rail.text; font.family: "monospace"; font.pixelSize: 11; Layout.preferredWidth: 38; horizontalAlignment: Text.AlignRight }
                }
                Repeater {
                    model: rail.gpus
                    RowLayout {
                        Layout.fillWidth: true
                        Text {
                            Layout.preferredWidth: 34
                            text: index === 0 ? "GPU" : ("#" + index)
                            color: rail.dim
                            font.family: "monospace"; font.pixelSize: 11
                        }
                        Meter { Layout.fillWidth: true; value: Number(modelData.util) || 0; tint: rail.red }
                        Text {
                            Layout.preferredWidth: 112
                            horizontalAlignment: Text.AlignRight
                            text: (Math.round(Number(modelData.util) || 0) + "% · ")
                                + (modelData.temp !== undefined ? (Math.round(modelData.temp) + "° · ") : "")
                                + (modelData.power ? (Math.round(Number(modelData.power)) + "W") : "")
                            color: rail.text
                            font.family: "monospace"; font.pixelSize: 11
                            elide: Text.ElideRight
                        }
                    }
                }
            }
        }

        // ── UP NEXT ────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            radius: 10
            color: rail.cardColor
            border.width: 1
            border.color: rail.border
            implicitHeight: nextCol.implicitHeight + 20
            ColumnLayout {
                id: nextCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 5
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "UP NEXT"
                        color: rail.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: rail.events.length ? (rail.events.length + " soon") : ""
                        color: rail.dim
                        font.family: "monospace"; font.pixelSize: 11
                    }
                }
                Repeater {
                    model: rail.events.slice(0, 2)
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 0
                        Text {
                            text: rail.fmtEvent(modelData.t)
                            color: rail.ember
                            font.family: "monospace"; font.pixelSize: 10
                            font.letterSpacing: 1
                        }
                        Text {
                            Layout.fillWidth: true
                            text: modelData.title
                            color: rail.text
                            font.family: "monospace"; font.pixelSize: 12
                            elide: Text.ElideRight
                        }
                    }
                }
                Text {
                    Layout.fillWidth: true
                    visible: rail.events.length === 0 && !rail.summary.nextAuto
                    text: "nothing scheduled"
                    color: rail.dim
                    font.family: "monospace"; font.pixelSize: 11
                }
                Text {
                    Layout.fillWidth: true
                    visible: rail.summary.nextAuto.length > 0
                    text: "AUTO · " + rail.summary.nextAuto
                    color: rail.dim
                    font.family: "monospace"; font.pixelSize: 10
                    elide: Text.ElideRight
                }
            }
        }

        // ── LATEST ─────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            radius: 10
            color: rail.cardColor
            border.width: 1
            border.color: rail.border
            implicitHeight: lastCol.implicitHeight + 20
            ColumnLayout {
                id: lastCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 5
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "LATEST"
                        color: rail.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                }
                ColumnLayout {
                    Layout.fillWidth: true
                    visible: rail.mail.count > 0
                    spacing: 0
                    Text {
                        text: "EMAIL · " + rail.mail.from
                        color: rail.ember
                        font.family: "monospace"; font.pixelSize: 10; font.letterSpacing: 1
                        elide: Text.ElideRight
                        Layout.fillWidth: true
                    }
                    Text {
                        Layout.fillWidth: true
                        text: rail.mail.subject
                        color: rail.text
                        font.family: "monospace"; font.pixelSize: 11
                        wrapMode: Text.WrapAtWordBoundaryOrAnywhere
                        maximumLineCount: 2
                        elide: Text.ElideRight
                    }
                }
                Repeater {
                    model: rail.msgs
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 0
                        Text {
                            text: modelData.who
                            color: rail.ember
                            font.family: "monospace"; font.pixelSize: 10; font.letterSpacing: 1
                        }
                        Text {
                            Layout.fillWidth: true
                            text: modelData.text
                            color: rail.dim
                            font.family: "monospace"; font.pixelSize: 11
                            wrapMode: Text.WrapAtWordBoundaryOrAnywhere
                            maximumLineCount: 2
                            elide: Text.ElideRight
                        }
                    }
                }
                Text {
                    Layout.fillWidth: true
                    visible: rail.msgs.length === 0 && rail.mail.count === 0
                    text: "no messages yet"
                    color: rail.dim
                    font.family: "monospace"; font.pixelSize: 11
                }
            }
        }
    }
}
