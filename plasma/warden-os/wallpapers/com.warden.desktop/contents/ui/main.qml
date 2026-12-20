import QtQuick
import QtQuick.Window
import QtQuick.Layouts
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import "components"
import "js/warden.js" as W

WallpaperItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string screenName: (Screen && Screen.name) ? Screen.name : "display"

    property bool planMode: false
    property string planPhase: ""
    // The actor label: Taskmaster while task mode is planning (its seat),
    // Atlas the rest of the time.
    readonly property string actor: (planMode && planPhase === "planning") ? "taskmaster" : "atlas"
    readonly property string yellow: "#ffcc33"
    readonly property string red: planMode ? yellow : "#ff2f3c"
    readonly property string deepRed: planMode ? "#8a6a10" : "#b3121a"
    readonly property string ember: planMode ? "#ffd766" : "#ff7a45"
    readonly property string ink: "#050304"
    readonly property string card: "#100b0c0e"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    property string panelId: (root.configuration && root.configuration.Panel) ? root.configuration.Panel : "chat"

    readonly property var order: [
        "voice", "projects", "chat", "system", "agents", "bots", "memory", "automations",
        "calendar", "console"
    ]
    readonly property var labels: ({
        voice: "VOICE", chat: "CHAT", system: "SYSTEM", agents: "AGENTS", bots: "CLOUD BOTS", memory: "MEMORY",
        automations: "AUTOMATIONS", calendar: "CALENDAR", projects: "TASKS", console: "OPENCODE"
    })

    property var sysData: ({})
    property var tel: ({})
    property var lastUser: ({})
    property var status: ({})
    // Reactive clock so the status pill's elapsed seconds tick every second
    // between API polls (and age out promptly when the API is stalled).
    property double nowMs: Date.now()

    // Sparkline history for the background-jobs status card.
    function zeroHist() {
        var a = [];
        for (var i = 0; i < 60; i++) a.push(0);
        return a;
    }
    property var jobHist: zeroHist()
    onStatusChanged: {
        var jobs = (root.status && root.status.jobs) ? root.status.jobs : [];
        var jh = root.jobHist.slice();
        jh.push(jobs.length);
        if (jh.length > 60) jh.shift();
        root.jobHist = jh;
    }

    function shortText(t, n) {
        var s = String(t || "").replace(/\s+/g, " ").trim();
        return s.length > n ? s.slice(0, n - 1) + "…" : s;
    }

    // the runner's current phase: what it is actually doing right now
    function currentPhase() {
        var p = (root.status && root.status.progress) ? root.status.progress : [];
        if (!p.length) return null;
        var last = p[p.length - 1];
        if (!last || !last.ts || (root.nowMs - last.ts) > 120000) return null;
        return last;
    }

    function phaseLabel() {
        var p = root.currentPhase();
        if (!p) return "";
        var ph = String(p.phase || "");
        var lbl = root.shortText(String(p.label || "").replace(/^[^A-Za-z0-9]+\s*/, ""), 46);
        if (!lbl) return ph;
        if (ph === "tool") return root.actor + " · " + lbl;
        if (ph === "status") return lbl;
        return ph + " · " + lbl;
    }

    // which Warden actor asked for the turn: you, an automation, telegram, …
    function turnSource() {
        var u = root.lastUser || {};
        var who = String(u.sender || "");
        if (who === "dashboard") return root.actor + " · you";
        if (who === "automation") return "automation · " + root.shortText(u.text, 40);
        if (who.indexOf("tg:") === 0) return root.actor + " · telegram";
        if (who === "Jarvis") return "jarvis";
        if (who === "scheduler") return "automation";
        return root.actor + " · thinking";
    }
    property var vitals: ({})
    property var taskLoop: ({})
    readonly property bool taskLoopBusy: {
        var tl = root.taskLoop || {};
        return !!tl.enabled && ["planning", "executing", "testing"].indexOf(String(tl.phase || "")) >= 0;
    }
    readonly property bool statusGroupActive: {
        var gs = (root.status && root.status.groups) ? root.status.groups : [];
        for (var i = 0; i < gs.length; i++) if (gs[i] && gs[i].active) return true;
        return false;
    }

    function cronHuman(c) {
        if (!c) return "—";
        var p = String(c).trim().split(/\s+/);
        if (p.length < 5) return String(c);
        var min = p[0], hr = p[1], dom = p[2], mon = p[3], dow = p[4];
        function pad(x) { return x.length === 1 ? "0" + x : x; }
        if (hr === "*" && dom === "*" && mon === "*" && dow === "*") {
            if (min === "*") return "every minute";
            if (min.indexOf("*/") === 0) return "every " + min.slice(2) + " min";
            return "hourly at :" + pad(min);
        }
        if (min === "0" && hr.indexOf("*/") === 0) return "every " + hr.slice(2) + " h";
        if (min !== "*" && hr !== "*" && dom === "*" && mon === "*" && dow === "*")
            return "daily at " + pad(hr) + ":" + pad(min);
        return "custom schedule";
    }
    function setPanel(id) {
        panelId = id;
        if (root.configuration) {
            root.configuration.Panel = id;
            root.configuration.writeConfig();
        }
        W.post(root.apiBase, "/api/desktop/panel", { screen: root.screenName, panel: id }, function () {});
    }
    function stepPanel(delta) {
        var i = order.indexOf(panelId);
        if (i < 0) i = 0;
        setPanel(order[(i + delta + order.length) % order.length]);
    }
    function panelSource(id) {
        if (id === "voice") return "VoicePanel.qml";
        if (id === "chat") return "ChatPanel.qml";
        if (id === "system") return "SystemPanel.qml";
        if (id === "agents") return "AgentsPanel.qml";
        if (id === "bots") return "CloudBotsPanel.qml";
        if (id === "memory") return "MemoryPanel.qml";
        if (id === "automations") return "AutomationsPanel.qml";
        if (id === "calendar") return "CalendarPanel.qml";
        if (id === "projects") return "ProjectPanel.qml";
        if (id === "console") return "ConsolePanel.qml";
        return "ListPanel.qml";
    }

    PlasmaCore.Action {
        id: nextPanel
        text: "Warden ▸ Next Panel"
        icon.name: "go-next"
        onTriggered: root.stepPanel(1)
    }
    PlasmaCore.Action {
        id: prevPanel
        text: "Warden ▸ Previous Panel"
        icon.name: "go-previous"
        onTriggered: root.stepPanel(-1)
    }
    contextualActions: [prevPanel, nextPanel]

    Shortcut { sequence: "Meta+Alt+Right"; onActivated: root.stepPanel(1) }
    Shortcut { sequence: "Meta+Alt+Left"; onActivated: root.stepPanel(-1) }

    // ── background: black with a red bloom ───────────────────────────────────
    Rectangle { anchors.fill: parent; color: "#050304" }
    Canvas {
        id: bloom
        anchors.fill: parent
        onWidthChanged: requestPaint()
        onHeightChanged: requestPaint()
        onPaint: {
            var ctx = getContext("2d");
            ctx.clearRect(0, 0, width, height);
            if (width < 2 || height < 2) return;
            var g = ctx.createRadialGradient(width * 0.72, height * 0.18, 40, width * 0.72, height * 0.18, Math.max(width, height) * 0.9);
            g.addColorStop(0, root.planMode ? "rgba(255,204,51,0.16)" : "rgba(179,32,45,0.13)");
            g.addColorStop(0.45, root.planMode ? "rgba(180,140,20,0.055)" : "rgba(120,25,36,0.045)");
            g.addColorStop(1, "rgba(0,0,0,0)");
            ctx.fillStyle = g;
            ctx.fillRect(0, 0, width, height);
            var g2 = ctx.createRadialGradient(width * 0.1, height * 0.9, 20, width * 0.1, height * 0.9, Math.max(width, height) * 0.7);
            g2.addColorStop(0, root.planMode ? "rgba(255,204,51,0.05)" : "rgba(255,122,69,0.04)");
            g2.addColorStop(1, "rgba(0,0,0,0)");
            ctx.fillStyle = g2;
            ctx.fillRect(0, 0, width, height);
        }
    }
    Repeater {
        model: Math.ceil(root.height / 22)
        Rectangle {
            width: parent.width
            height: 1
            y: index * 22
            color: "#1a0a0c"
            opacity: 0.13
        }
    }
    // faint lattice mark watermark
    Image {
        source: "assets/warden-mark.svg"
        width: parent.height * 0.82
        height: width
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.rightMargin: -width * 0.18
        anchors.bottomMargin: -height * 0.10
        opacity: 0.035
        fillMode: Image.PreserveAspectFit
    }

    Timer {
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: root.nowMs = Date.now()
    }
    Timer {
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: W.get(root.apiBase, "/api/telemetry", function (d) { if (d) root.tel = d; })
    }
    // Warden's own phase (thinking/responding/tool/…) — the source the status
    // pill reads via root.status.progress. Without this poll it was always idle.
    Timer {
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: {
            W.get(root.apiBase, "/api/status", function (d) { if (d) root.status = d; });
            W.get(root.apiBase, "/api/task-loop", function (d) { if (d) root.taskLoop = d; });
        }
    }
    Timer {
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: W.get(root.apiBase, "/api/heartbeat", function (d) { if (d) root.vitals = d; })
    }
    onPlanModeChanged: bloom.requestPaint()
    Timer {
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: W.get(root.apiBase, "/api/plan-mode", function (d) {
            if (d && d.enabled !== undefined) root.planMode = !!d.enabled;
            if (d && d.phase !== undefined) root.planPhase = String(d.phase || "");
        })
    }
    Timer {
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: W.get(root.apiBase, "/api/desktop/state", function (d) {
            if (!d || !d.panels) return;
            var p = d.panels[root.screenName];
            if (p && p !== root.panelId && root.order.indexOf(p) !== -1) root.panelId = p;
        })
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: 14
        spacing: 8

        // ── header ───────────────────────────────────────────────────────────
        Item {
            Layout.fillWidth: true
            Layout.preferredHeight: 80

            RowLayout {
                anchors.fill: parent
                spacing: 16

                Rectangle {
                    width: 62
                    height: 62
                    radius: 12
                    color: "#120a0b"
                    border.width: 1
                    border.color: root.deepRed
                    Image {
                        anchors.fill: parent
                        anchors.margins: 2
                        source: "assets/hero.png"
                        fillMode: Image.PreserveAspectCrop
                    }
                }

                RowLayout {
                    spacing: 12
                    Rectangle {
                        width: 3
                        Layout.preferredHeight: 56
                        radius: 2
                        color: root.red
                        opacity: 0.9
                    }
                    ColumnLayout {
                        spacing: 2
                        Text {
                            text: "WARDEN OS"
                            color: root.text
                            font.family: "monospace"
                            font.pixelSize: 34
                            font.bold: true
                            font.letterSpacing: 6
                        }
                        Text {
                            text: "AGENT CONTROL PLANE"
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                            font.letterSpacing: 3
                        }
                        Rectangle {
                            width: 150
                            height: 2
                            radius: 1
                            gradient: Gradient {
                                orientation: Gradient.Horizontal
                                GradientStop { position: 0.0; color: root.red }
                                GradientStop { position: 1.0; color: "transparent" }
                            }
                        }
                    }
                }

                Rectangle { Layout.preferredWidth: 1; Layout.fillHeight: true; color: root.border }

                RowLayout {
                    spacing: 5
                    Repeater {
                        model: [
                            { k: "CPU", v: (root.tel.host && root.tel.host.load ? root.tel.host.load[0].toFixed(2) : "–"), hot: false },
                            { k: "MEM", v: (root.tel.host && root.tel.host.mem ? Math.round((root.tel.host.mem.used / root.tel.host.mem.total) * 100) + "%" : "–"), hot: false },
                            { k: "BOTS", v: ((root.tel.bots ? root.tel.bots.length : 0) + ""), hot: false }
                        ]
                        Rectangle {
                            height: 54
                            width: chip.width + 20
                            radius: 5
                            color: "#990d0809"
                            border.width: 1
                            border.color: root.border
                            RowLayout {
                                id: chip
                                anchors.centerIn: parent
                                spacing: 6
                                Text { text: modelData.k; color: root.dim; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                                Text { text: modelData.v; color: modelData.hot ? root.red : root.ember; font.family: "monospace"; font.pixelSize: 18; font.bold: true }
                            }
                        }
                    }
                }

                // ── Warden status: one glanceable pill, not a log dump ──────
                Rectangle {
                    id: statusPill
                    height: 54
                    width: 280
                    radius: 9
                    color: "#990d0809"
                    border.width: 1
                    border.color: pillBusy ? root.red : root.border
                    Behavior on border.color { ColorAnimation { duration: 180; easing.type: Easing.OutCubic } }

                    readonly property var fgGroup: {
                        var gs = (root.status && root.status.groups) ? root.status.groups : [];
                        for (var i = 0; i < gs.length; i++) if (gs[i] && gs[i].active) return gs[i];
                        return null;
                    }
                    readonly property var prog: {
                        var g = statusPill.fgGroup;
                        if (g) return { phase: g.livePhase || "tool", label: g.liveLabel || "", ts: g.liveTs || 0 };
                        // No active foreground group: fall back to the newest
                        // recent progress entry (covers Taskmaster heartbeats
                        // that run outside the chat queue).
                        var p = (root.status && root.status.progress) ? root.status.progress : [];
                        if (!p.length) return null;
                        var last = p[p.length - 1];
                        if (!last || !last.ts || (Date.now() - last.ts) > 120000) return null;
                        // Task loop runs as its own background job (shown on the
                        // jobs card) — keep the Atlas seat pill idle for it.
                        if (String(last.phase || "") === "task-loop") return null;
                        return last;
                    }
                    readonly property bool pillBusy: prog !== null
                    readonly property var hist: (root.tel.host && root.tel.host.utilHist)
                        ? root.tel.host.utilHist : []
                    readonly property var busyObj: prog ? prog : ({})
                    readonly property var lastSpan: (root.tel.host && root.tel.host.gpuSpans && root.tel.host.gpuSpans.length)
                        ? root.tel.host.gpuSpans[0] : null

                    onHistChanged: spark.requestPaint()
                    onPillBusyChanged: spark.requestPaint()

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 12
                        anchors.rightMargin: 12
                        spacing: 10

                        Item {
                            Layout.preferredWidth: 16
                            Layout.preferredHeight: 16

                            Rectangle {
                                anchors.centerIn: parent
                                width: 16; height: 16; radius: 8
                                color: "#55ff3b45"
                                visible: statusPill.pillBusy
                                SequentialAnimation on opacity {
                                    running: statusPill.pillBusy
                                    loops: Animation.Infinite
                                    NumberAnimation { from: 0.9; to: 0.15; duration: 900; easing.type: Easing.InOutQuad }
                                    NumberAnimation { from: 0.15; to: 0.9; duration: 900; easing.type: Easing.InOutQuad }
                                }
                            }
                            Rectangle {
                                anchors.centerIn: parent
                                width: 8; height: 8; radius: 4
                                color: statusPill.pillBusy ? root.red : "#5a3d41"
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 0

                            Text {
                                Layout.fillWidth: true
                                text: {
                                    if (!statusPill.pillBusy) return "idle";
                                    var ph = String(statusPill.prog.phase || "");
                                    var lbl = root.shortText(String(statusPill.prog.label || "")
                                        .replace(/^[^A-Za-z0-9]+\s*/, ""), 46);
                                    if (["iris", "mercury", "vulkan", "sentry", "artemis", "council", "taskmaster"].indexOf(ph) >= 0)
                                        return ph + " · " + (lbl || "working");
                                    if (ph === "tool") return root.actor + " · " + (lbl || "running a tool");
                                    var u = root.lastUser || {};
                                    var who = String(u.sender || "");
                                    var actor = who === "dashboard" ? "you"
                                        : who === "automation" ? "automation"
                                        : who.indexOf("tg:") === 0 ? "telegram"
                                        : (who || root.actor);
                                    var task = root.shortText(u.text || "", 44);
                                    var stage = ph === "responding" ? "responding"
                                        : ph === "thinking" ? "thinking" : "";
                                    var bits = [actor];
                                    if (task) bits.push(task);
                                    if (stage) bits.push(stage);
                                    return bits.join(" · ");
                                }
                                color: root.text
                                font.pixelSize: 16
                                font.bold: statusPill.pillBusy
                                elide: Text.ElideRight
                            }

                            Text {
                                Layout.fillWidth: true
                                text: {
                                    if (statusPill.pillBusy) {
                                        var parts = [];
                                        var e = root.tel.host && root.tel.host.engine ? root.tel.host.engine : {};
                                        if (e.tok_s) parts.push(Math.round(e.tok_s) + " tok/s");
                                        if (statusPill.prog.ts)
                                            parts.push(Math.round((root.nowMs - statusPill.prog.ts) / 1000) + "s");
                                        return parts.join("   ·   ") || "working";
                                    }
                                    var s = statusPill.lastSpan;
                                    if (s) {
                                        var ago = Math.max(1, Math.round((root.nowMs - s.end) / 60000));
                                        return "last job " + Math.round((s.end - s.start) / 1000) + "s · "
                                            + Math.round(s.peak) + "% · " + ago + "m ago";
                                    }
                                    return "everything quiet";
                                }
                                color: root.dim
                                font.pixelSize: 11
                                elide: Text.ElideRight
                            }
                        }

                        Canvas {
                            id: spark
                            Layout.preferredWidth: 96
                            Layout.preferredHeight: 28

                            onPaint: {
                                var ctx = getContext("2d");
                                ctx.clearRect(0, 0, width, height);
                                var h = statusPill.hist;
                                if (!h || h.length < 2) return;
                                var n = h.length;
                                var step = width / 59;
                                var x0 = width - (n - 1) * step;
                                ctx.beginPath();
                                for (var i = 0; i < n; i++) {
                                    var v = Math.max(0, Math.min(100, h[i])) / 100;
                                    var x = x0 + i * step;
                                    var y = height - 2 - v * (height - 4);
                                    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
                                }
                                ctx.lineWidth = 1.6;
                                ctx.lineJoin = "round";
                                ctx.strokeStyle = statusPill.pillBusy ? "#ff3b45" : "#8a5a5f";
                                ctx.stroke();
                                ctx.lineTo(width, height);
                                ctx.lineTo(x0, height);
                                ctx.closePath();
                                ctx.fillStyle = statusPill.pillBusy ? "rgba(255,59,69,0.16)" : "rgba(138,90,95,0.12)";
                                ctx.fill();
                            }
                        }
                    }
                }

                // ── Background jobs status card (sibling of the atlas pill) ──
                Rectangle {
                    id: jobsCard
                    height: 54
                    width: 280
                    radius: 9
                    color: "#990d0809"
                    border.width: 1
                    border.color: jobsCard.cardBusy ? root.red : root.border
                    Behavior on border.color { ColorAnimation { duration: 180; easing.type: Easing.OutCubic } }

                    readonly property var jobs: {
                        var js = (root.status && root.status.jobs) ? root.status.jobs.slice() : [];
                        var tl = root.taskLoop || {};
                        if (root.taskLoopBusy && !js.some(function (j) { return j && j.id === "task-loop"; })) {
                            var cur = tl.inProgress || tl.nextTask || {};
                            js.unshift({
                                id: "task-loop",
                                agent: "task-loop",
                                task: String(cur.title || "task loop"),
                                calls: 0,
                                lastAction: String(tl.phase || "working"),
                                elapsed: 0,
                                idle: 0
                            });
                        }
                        return js;
                    }
                    readonly property bool cardBusy: jobs.length > 0
                    readonly property var topJob: cardBusy ? jobs[0] : ({})
                    readonly property var hist: root.jobHist

                    onHistChanged: jobsSpark.requestPaint()
                    onCardBusyChanged: jobsSpark.requestPaint()

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 12
                        anchors.rightMargin: 12
                        spacing: 10

                        Item {
                            Layout.preferredWidth: 16
                            Layout.preferredHeight: 16

                            Rectangle {
                                anchors.centerIn: parent
                                width: 16; height: 16; radius: 8
                                color: "#55ff3b45"
                                visible: jobsCard.cardBusy
                                SequentialAnimation on opacity {
                                    running: jobsCard.cardBusy
                                    loops: Animation.Infinite
                                    NumberAnimation { from: 0.9; to: 0.15; duration: 900; easing.type: Easing.InOutQuad }
                                    NumberAnimation { from: 0.15; to: 0.9; duration: 900; easing.type: Easing.InOutQuad }
                                }
                            }
                            Rectangle {
                                anchors.centerIn: parent
                                width: 8; height: 8; radius: 4
                                color: jobsCard.cardBusy ? root.red : "#5a3d41"
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 0

                            Text {
                                Layout.fillWidth: true
                                text: {
                                    if (!jobsCard.cardBusy) return "jobs";
                                    var j = jobsCard.topJob;
                                    var more = jobsCard.jobs.length > 1
                                        ? " +" + (jobsCard.jobs.length - 1) : "";
                                    return root.shortText(String(j.id || j.agent || "job"), 18) + more;
                                }
                                color: root.text
                                font.pixelSize: 16
                                font.bold: jobsCard.cardBusy
                                elide: Text.ElideRight
                            }

                            Text {
                                Layout.fillWidth: true
                                text: {
                                    if (!jobsCard.cardBusy) return "no background jobs";
                                    var j = jobsCard.topJob;
                                    if (String(j.id || "") === "task-loop") {
                                        return String(j.lastAction || "working") + " · " + root.shortText(String(j.task || "task loop"), 34);
                                    }
                                    var elapsed = Math.round(Number(j.elapsed) || 0);
                                    var calls = Number(j.calls) || 0;
                                    var act = root.shortText(String(j.lastAction || j.task || "working"), 12);
                                    return act + " · " + calls + " calls · " + elapsed + "s";
                                }
                                color: root.dim
                                font.pixelSize: 11
                                elide: Text.ElideRight
                            }
                        }

                        Canvas {
                            id: jobsSpark
                            Layout.preferredWidth: 96
                            Layout.preferredHeight: 28

                            onPaint: {
                                var ctx = getContext("2d");
                                ctx.clearRect(0, 0, width, height);
                                var h = jobsCard.hist;
                                if (!h || h.length < 2) return;
                                var maxV = 1;
                                for (var m = 0; m < h.length; m++) if (h[m] > maxV) maxV = h[m];
                                var n = h.length;
                                var step = width / 59;
                                var x0 = width - (n - 1) * step;
                                ctx.beginPath();
                                for (var i = 0; i < n; i++) {
                                    var v = Math.max(0, Math.min(maxV, h[i])) / maxV;
                                    var x = x0 + i * step;
                                    var y = height - 2 - v * (height - 4);
                                    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
                                }
                                ctx.lineWidth = 1.6;
                                ctx.lineJoin = "round";
                                ctx.strokeStyle = jobsCard.cardBusy ? "#ff3b45" : "#8a5a5f";
                                ctx.stroke();
                                ctx.lineTo(width, height);
                                ctx.lineTo(x0, height);
                                ctx.closePath();
                                ctx.fillStyle = jobsCard.cardBusy ? "rgba(255,59,69,0.16)" : "rgba(138,90,95,0.12)";
                                ctx.fill();
                            }
                        }
                    }
                }

                Item { Layout.fillWidth: true }

                ColumnLayout {
                    spacing: 0
                    Text {
                        id: clock
                        text: "—"
                        color: root.red
                        font.family: "monospace"
                        font.pixelSize: 34
                        font.bold: true
                        font.letterSpacing: 2
                        horizontalAlignment: Text.AlignRight
                    }
                    Text {
                        text: Qt.formatDate(new Date(), "ddd dd MMM").toUpperCase()
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                        font.letterSpacing: 2
                        horizontalAlignment: Text.AlignRight
                    }
                }
            }
        }

        Rectangle {
            Layout.fillWidth: true
            height: 1
            gradient: Gradient {
                orientation: Gradient.Horizontal
                GradientStop { position: 0.0; color: root.red; }
                GradientStop { position: 0.25; color: root.deepRed; }
                GradientStop { position: 1.0; color: root.border; }
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 4
            Repeater {
                model: root.order
                Rectangle {
                    height: 37
                    width: tabLabel.implicitWidth + 22
                    radius: 4
                    color: modelData === root.panelId ? "#2a0d10" : "#990d0809"
                    border.width: 1
                    border.color: modelData === root.panelId ? root.red : root.border
                    Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Text {
                        id: tabLabel
                        anchors.centerIn: parent
                        text: root.labels[modelData] || modelData
                        color: modelData === root.panelId ? root.text : root.dim
                        font.family: "monospace"
                        font.pixelSize: 15
                        font.bold: modelData === root.panelId
                    }
                    Rectangle {
                        anchors.bottom: parent.bottom
                        anchors.horizontalCenter: parent.horizontalCenter
                        width: parent.width * 0.6
                        height: 2
                        radius: 1
                        color: root.red
                        opacity: modelData === root.panelId ? 0.95 : 0
                        Behavior on opacity { NumberAnimation { duration: 160; easing.type: Easing.OutCubic } }
                    }
                }
            }
            Item { Layout.fillWidth: true }
        }

        // ── body ─────────────────────────────────────────────────────────────
        RowLayout {
            Layout.fillWidth: true
            Layout.fillHeight: true
            spacing: 14

            // center panel — bottom margin keeps the Console widget (which
            // floats over the wallpaper) from covering page content.
            Rectangle {
                Layout.fillWidth: true
                Layout.fillHeight: true
                Layout.bottomMargin: 140
                radius: 12
                color: root.card
                gradient: Gradient {
                    GradientStop { position: 0.0; color: "#2bffb283" }
                    GradientStop { position: 0.08; color: "#10ff9658" }
                    GradientStop { position: 0.22; color: "#1f0f11" }
                    GradientStop { position: 1.0; color: "#0d0809" }
                }
                border.width: 1
                border.color: root.border

                ColumnLayout {
                    anchors.fill: parent
                    anchors.margins: 10
                    spacing: 6

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 6
                        Rectangle { width: 4; height: 26; radius: 2; color: root.red }
                        Text {
                            text: (root.labels[root.panelId] || root.panelId).toUpperCase()
                            color: root.text
                            font.family: "monospace"
                            font.pixelSize: 20
                            font.bold: true
                            font.letterSpacing: 4
                        }
                        Text {
                            text: (root.order.indexOf(root.panelId) + 1) + " / " + root.order.length
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 15
                        }
                        Item { Layout.fillWidth: true }
                        Text { text: "● LIVE"; color: root.red; font.family: "monospace"; font.pixelSize: 14; font.letterSpacing: 2 }
                    }

                    Loader {
                        id: loader
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        source: root.panelSource(root.panelId)
                        NumberAnimation {
                            id: panelFade
                            target: loader
                            property: "opacity"
                            from: 0.88
                            to: 1.0
                            duration: 180
                            easing.type: Easing.OutCubic
                        }
                        onLoaded: {
                            if (item) {
                                item.apiBase = root.apiBase;
                                if (item.panelKind !== undefined) item.panelKind = root.panelId;
                                if (item.planMode !== undefined) item.planMode = Qt.binding(function () { return root.planMode; });
                                panelFade.restart();
                            }
                        }
                    }
                }
            }

            // right tab sidebar — not on VOICE, the hologram rail replaces it there
            Rectangle {
                visible: root.panelId !== "voice"
                Layout.preferredWidth: 270
                Layout.fillHeight: true
                radius: 10
                color: "#060506"
                gradient: Gradient {
                    GradientStop { position: 0.0; color: "#e6191718" }
                    GradientStop { position: 0.22; color: "#ed0f0d0e" }
                    GradientStop { position: 1.0; color: "#f5060506" }
                }
                border.width: 1
                border.color: root.border

                Sidebar {
                    anchors.fill: parent
                    anchors.margins: 9
                    apiBase: root.apiBase
                    panelKind: root.panelId
                    planMode: root.planMode
                }
            }
        }
    }

    Timer {
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: clock.text = Qt.formatTime(new Date(), "hh:mm:ss")
    }
}
