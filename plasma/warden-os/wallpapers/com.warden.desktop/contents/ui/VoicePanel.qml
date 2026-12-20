import QtQuick
import QtQuick.Layouts
import QtWebEngine
import "js/warden.js" as W

// VOICE — the real Three.js hologram (jarvis.html, eyes_ears/ui) embedded
// full-bleed. It IS the state indicator: setState lerps the orb's colour and
// motion. We feed it the mic level and the engine's thinking state; no local
// particle code, so the GPU does the work it was written to do.
Item {
    id: root
    property string apiBase: ""

    property bool listening: false
    property real level: 0
    property bool speaking: false
    property bool thinking: false
    property bool pageReady: false
    property string lastState: ""

    // Live work signal: reading / writing / calling tools / looping.
    property bool busy: false
    property var taskLoop: ({})
    readonly property bool loopBusy: {
        var l = root.taskLoop || {};
        if (l.awaitingInput === true) return true;
        if (l.enabled !== true) return false;
        var ph = String(l.phase || "");
        if (ph === "planning" || ph === "executing" || ph === "testing") return true;
        return !!l.inProgress;
    }
    property int loops: 0
    property string activityKind: "tool"
    property string activityLabel: ""
    property string lastPulseLabel: ""

    // Hologram variants — cycle with the ‹ › arrows. The choice persists per
    // screen in the host's desktop state (/api/desktop/holo), so every screen
    // can run a different one and it survives a plasmashell restart.
    property int holoIndex: 3   // LATTICE is the house default
    readonly property var holos: [
        { file: "assets/warden-instrument.html", label: "INSTRUMENT" },
        { file: "assets/warden-fire-eye.html",   label: "FIRE EYE" },
        { file: "assets/warden-wireframe.html",  label: "WIREFRAME" },
        { file: "assets/warden-lattice.html",    label: "LATTICE" }
    ]
    readonly property int holoCount: holos.length
    readonly property int holoSafe: Math.max(0, Math.min(holoCount - 1, holoIndex))
    readonly property string holoLabel: holos[holoSafe].label
    readonly property string holoFile: holos[holoSafe].file
    readonly property string holoScreen: (Screen && Screen.name) ? Screen.name : "display"


    function reloadHolo() {
        webviewLoader.active = false;
        holoRebuild.restart();
    }
    function applyHolo(d) {
        if (!d || !d.holo) return;
        var v = d.holo[root.holoScreen];
        if (typeof v === "number" && v !== holoIndex) { root.holoIndex = v; reloadHolo(); }
    }
    property var sys: ({ cpu: 0, mem: 0, gpu: 0, jobs: 0, node: "", model: "", mic: 0, tts: "" })

    function pushTelemetry() {
        var o = {
            cpu: Number(sys.cpu) || 0,
            mem: Number(sys.mem) || 0,
            gpu: Number(sys.gpu) || 0,
            jobs: Number(loops) || 0,
            node: String(sys.node || ""),
            model: String(sys.model || ""),
            mic: Number(level) || 0,
            listening: !!listening,
            speaking: !!speaking,
            activity: String(activityKind || ""),
            state: String(holoState || "idle")
        };
        js("try{jarvis.setTelemetry(" + JSON.stringify(o) + ")}catch(e){}");
    }

    function pollTelemetry() {
        if (!apiBase) return;
        W.get(apiBase, "/api/telemetry", function (d) {
            if (!d) return;
            var host = d.host || {};
            var load = host.load && host.load.length ? host.load[0] : 0;
            var mem = host.mem && host.mem.total ? (host.mem.used / host.mem.total) * 100 : 0;
            var cores = Number(host.cpus) || 16;
            var cpu = Math.max(0, Math.min(100, (Number(load) || 0) * 100 / Math.max(1, cores)));
            var gpu = 0;
            if (host.gpuSpans && host.gpuSpans.length) gpu = Math.min(100, Number(host.gpuSpans[0].peak) || 0);
            sys.cpu = Math.round(cpu);
            sys.mem = Math.round(mem);
            sys.gpu = Math.round(gpu);
            sys.node = String(host.hostname || d.node || "");
            var eng = host.engine || d.engine || {};
            if (eng.model) sys.model = String(eng.model);
            pushTelemetry();
        });
    }

    function syncHolo() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/state", applyHolo);
    }
    function cycleHolo(delta) {
        var n = holoCount;
        root.holoIndex = ((holoIndex + delta) % n + n) % n;
        reloadHolo();
        if (apiBase) W.post(apiBase, "/api/desktop/holo", { screen: holoScreen, index: holoIndex }, function () {});
    }

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    // Classify the runner's current label into a hologram activity flavour.
    function activityFor(label) {
        var s = String(label || "").toLowerCase();
        if (/read|cat |grep|search|view|inspect|open file|sqlite|select /.test(s)) return "read";
        if (/write|edit|patch|save|create|mkdir|append|rm /.test(s)) return "write";
        if (/bash|shell|exec|run |npm|pnpm|cargo|make|test|build|git /.test(s)) return "code";
        if (/browser|chrome|navigate|click|fetch|curl|http|api|web/.test(s)) return "net";
        if (loops > 0) return "loop";
        return "tool";
    }

    function pollStatus() {
        if (!apiBase) return;
        W.get(apiBase, "/api/status", function (d) {
            if (!d) return;
            var groups = d.groups || [];
            var fg = null;
            for (var i = 0; i < groups.length; i++) {
                if (groups[i] && groups[i].active && !groups[i].idle) { fg = groups[i]; break; }
            }
            var jobs = d.jobs || [];
            // Standalone task-loop/sub-agent workers stream progress entries
            // without registering in groups/jobs — treat a fresh progress line
            // as busy so the hologram animates instead of showing IDLE.
            var prog = d.progress || [];
            var lastProg = prog.length ? prog[prog.length - 1] : null;
            var progLive = !!(lastProg && lastProg.ts && (Date.now() - lastProg.ts) < 120000);
            root.loops = jobs.length;
            root.busy = !!fg || jobs.length > 0 || progLive || root.loopBusy;
            if (fg) {
                root.activityLabel = String(fg.liveLabel || fg.livePhase || "working")
                    .replace(/^[^A-Za-z0-9]+\s*/, "").slice(0, 64);
            } else if (jobs.length) {
                var j = jobs[0];
                root.activityLabel = ((j.agent ? j.agent + " · " : "") + (j.action || "working")).slice(0, 64);
            } else if (progLive) {
                root.activityLabel = String(lastProg.label || lastProg.phase || "working")
                    .replace(/^[^A-Za-z0-9]+\s*/, "").slice(0, 64);
            } else if (root.loopBusy) {
                var l = root.taskLoop || {};
                var cur = l.inProgress || l.nextTask || null;
                root.activityLabel = (cur && cur.title)
                    ? ("task loop · " + String(cur.title))
                    : ("task loop · " + String(l.phase || "working"));
            } else {
                root.activityLabel = "";
            }
            root.activityKind = activityFor(activityLabel);
            pushState();
            // Every new action label = a visible pop on the orb.
            if (busy && activityLabel && activityLabel !== lastPulseLabel && pageReady) {
                root.lastPulseLabel = activityLabel;
                js("try{jarvis.setActivity('" + activityKind + "');jarvis.pulse()}catch(e){}");
            }
        });
    }

    readonly property string stateLabel: busy ? "WORKING" : (thinking ? "THINKING" : (speaking ? "SPEAKING" : (listening ? "LISTENING" : "IDLE")))
    readonly property string holoState: busy ? "working" : (thinking ? "processing" : (speaking ? "speaking" : (listening ? "listening" : "idle")))

    function js(code) {
        var w = webviewLoader.item;
        if (!w) return;
        try { w.runJavaScript(code); } catch (e) {}
    }

    function pushState() {
        if (!pageReady || holoState === lastState) return;
        root.lastState = holoState;
        js("try{jarvis.setState('" + holoState + "')}catch(e){}");
    }

    function pushLevel() {
        if (!pageReady) return;
        js("try{jarvis.setAudioLevel(" + (level * 2).toFixed(3) + ")}catch(e){}");
    }

    function pollTaskLoop() {
        if (!apiBase) return;
        W.get(apiBase, "/api/task-loop", function (d) {
            if (d) root.taskLoop = d;
        });
    }

    function pollVoice() {
        if (!apiBase) return;
        W.get(apiBase, "/api/voice/level", function (d) {
            if (!d) return;
            root.listening = !!d.listening;
            root.level = (typeof d.level === "number") ? d.level : 0;
            root.speaking = !!d.speaking;
            pushLevel();
        });
    }

    function pollEngine() {
        if (!apiBase) return;
        W.get(apiBase, "/api/generation", function (d) {
            if (!d) return;
            var st = d.live && d.live.state ? d.live.state : "";
            root.thinking = (st === "generating" || st === "running");
            pushState();
        });
    }

    onApiBaseChanged: { pollVoice(); pollEngine(); pollStatus(); pollTaskLoop(); pollTelemetry(); syncHolo(); }
    Component.onCompleted: { pollVoice(); pollEngine(); pollStatus(); pollTaskLoop(); pollTelemetry(); syncHolo(); }
    onHoloStateChanged: pushState()
    Timer { interval: 250; running: true; repeat: true; onTriggered: root.pollVoice() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.pollEngine() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.pollStatus() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.pollTaskLoop() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: { root.syncHolo(); root.pollTelemetry(); } }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.pushTelemetry() }

    Rectangle {
        anchors.fill: parent
        color: "#060304"
        border.width: 1
        border.color: root.border
        radius: 10
        clip: true

        // Recreated on every variant change. Switching WebEngineView.url in
        // place took the render process down; a fresh view per variant is stable.
        Loader {
            id: webviewLoader
            anchors.fill: parent
            sourceComponent: holoViewComp
        }
        Component {
            id: holoViewComp
            WebEngineView {
                anchors.fill: parent
                url: Qt.resolvedUrl(root.holoFile + "?labels=0")
                backgroundColor: "#060304"
                onLoadProgressChanged: {
                    if (loadProgress === 100) {
                        root.pageReady = true;
                            runJavaScript("(function(){var r=window.requestAnimationFrame.bind(window),l=0;window.requestAnimationFrame=function(c){return r(function(t){if(t-l<50){window.requestAnimationFrame(c);return}l=t;c(t)})}})();");
                        root.lastState = "";
                        runJavaScript("try{document.querySelectorAll('.hud').forEach(function(e){e.style.display='none'})}catch(e){}");
                        root.pushState();
                        if (root.busy) {
                            root.lastPulseLabel = root.activityLabel;
                            runJavaScript("try{jarvis.setActivity('" + root.activityKind + "');jarvis.pulse()}catch(e){}");
                        }
                    }
                }
            }
        }
        Timer {
            id: holoRebuild
            interval: 150
            onTriggered: webviewLoader.active = true
        }


        // top chrome, drawn over the hologram
        RowLayout {
            z: 5
            anchors.top: parent.top
            anchors.left: parent.left
            anchors.right: parent.right
            anchors.margins: 12
            spacing: 10
            Text {
                Layout.fillWidth: true
                text: root.listening ? "mic live — just talk" : "mic off — OK to listen"
                color: root.listening ? root.ember : root.dim
                font.family: "monospace"
                font.pixelSize: 10
            }
            Text {
                text: root.holoLabel + " · " + (root.busy ? (root.loops > 0 ? (root.loops + " LOOP" + (root.loops > 1 ? "S" : "")) : "TOOL") : "OK " + (root.listening ? "STOP" : "LISTEN"))
                color: root.busy ? root.ember : "#6d4548"
                font.family: "monospace"
                font.pixelSize: 10
            }
        }

        // two rails flanking the hologram — symmetric, vertically centred,
        // clipped to the card so nothing spills.
        AtAGlance {
            id: railA
            z: 6
            apiBase: root.apiBase
            planMode: root.planMode
            anchors.left: parent.left
            anchors.leftMargin: 14
            anchors.verticalCenter: parent.verticalCenter
            width: 280
            height: Math.min(implicitHeight, parent.height - 24)
        }
        AtAGlanceSide {
            id: railB
            z: 6
            apiBase: root.apiBase
            planMode: root.planMode
            anchors.right: parent.right
            anchors.rightMargin: 14
            anchors.verticalCenter: parent.verticalCenter
            width: 280
            height: railA.height
        }

        // state + level caption at the bottom
        Column {
            anchors.horizontalCenter: parent.horizontalCenter
            anchors.bottom: parent.bottom
            anchors.bottomMargin: 10
            spacing: 3
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: root.busy
                    ? (root.activityLabel ? (root.activityKind.toUpperCase() + " · " + root.activityLabel) : "WORKING")
                    : root.stateLabel
                color: "#ffe7e9"
                font.family: "monospace"
                font.pixelSize: 16
                font.bold: true
                font.letterSpacing: 3
            }
            Rectangle {
                anchors.horizontalCenter: parent.horizontalCenter
                width: 220
                height: 4
                radius: 2
                color: "#1a0d10"
                Rectangle {
                    width: parent.width * Math.min(1, root.level)
                    height: parent.height
                    radius: 2
                    color: root.listening ? root.red : "#3a171b"
                }
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: root.listening ? (Math.round(root.level * 100) + "%") : "standby"
                color: "#d9ff7a45"
                font.family: "monospace"
                font.pixelSize: 9
            }
        }
    }
}
