import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

// MEMORY — regions orbit the hub on a horizontal ellipse with a faked depth of
// field (front nodes larger and brighter, the far side smaller and dimmer).
// ↑↓ spins the orbit to the next region, OK opens a branch, ←→ BACK climbs.
// Whatever is selected, its detail sits below the orbit.
Item {
    id: root
    property string apiBase: ""

    property var roots: []
    property var facts: []
    property var path: []
    property var levelItems: []
    property int selIndex: 0
    property string modeLabel: ""
    property string actionLabel: ""
    property int totalFacts: 0
    property real spin: 0
    property real spinTarget: 0

    readonly property string red: "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    readonly property string parentPath: (path && path.length) ? path.join(" > ") : ""
    readonly property string selName: (levelItems.length && selIndex >= 0 && selIndex < levelItems.length)
        ? String(levelItems[selIndex].label || levelItems[selIndex].id || "") : ""
    readonly property string selFull: parentPath ? (parentPath + " > " + selName) : selName

    function nameOf(n) { return String(n ? (n.n || n.name || "") : ""); }

    function levelAt(depth) {
        var level = roots;
        for (var i = 0; i < depth; i++) {
            var want = String(path[i] || "");
            var found = null;
            for (var j = 0; j < level.length; j++) {
                if (nameOf(level[j]) === want) { found = level[j]; break; }
            }
            if (!found) return [];
            level = Array.isArray(found.c) ? found.c : [];
        }
        return level;
    }

    function factsFor(full) {
        if (!full) return [];
        var out = [];
        for (var i = 0; i < facts.length; i++) {
            var p = String(facts[i].path || "");
            if (p === full || p.indexOf(full + " >") === 0) out.push(facts[i]);
        }
        return out;
    }

    function branchesOf(name) {
        // children of the selected node, from the tree
        var level = levelAt(path.length);
        for (var i = 0; i < level.length; i++) {
            if (nameOf(level[i]) === name) return Array.isArray(level[i].c) ? level[i].c : [];
        }
        return [];
    }

    function aimSpin() {
        var n = levelItems.length;
        if (!n) return;
        var want = Math.PI / 2 - selIndex * (2 * Math.PI / n);
        while (want - spin > Math.PI) want -= 2 * Math.PI;
        while (want - spin < -Math.PI) want += 2 * Math.PI;
        spinTarget = want;
        spinTimer.running = true;
    }

    function loadTree() {
        if (!apiBase) return;
        W.get(apiBase, "/api/memory-tree", function (d) {
            if (!d || !Array.isArray(d.roots)) return;
            roots = d.roots;
            facts = Array.isArray(d.facts) ? d.facts : [];
            totalFacts = facts.length;
            map.requestPaint();
        });
    }

    function loadFocus() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=memory", function (d) {
            if (!d) return;
            levelItems = Array.isArray(d.items) ? d.items : [];
            selIndex = typeof d.index === "number" ? d.index : 0;
            path = Array.isArray(d.path) ? d.path : [];
            modeLabel = d.modeLabel || "";
            actionLabel = d.action || "";
            map.requestPaint();
        });
    }

    onApiBaseChanged: { loadTree(); loadFocus(); }
    Component.onCompleted: { loadTree(); loadFocus(); }
    onSelIndexChanged: aimSpin()
    onLevelItemsChanged: { spin = spinTarget; aimSpin(); map.requestPaint(); }
    Timer { interval: 10000; running: true; repeat: true; onTriggered: root.loadTree() }
    Timer { interval: 800; running: true; repeat: true; onTriggered: root.loadFocus() }
    Timer {
        id: spinTimer
        interval: 33
        running: false
        repeat: true
        onTriggered: {
            var d = root.spinTarget - root.spin;
            if (Math.abs(d) < 0.004) { root.spin = root.spinTarget; running = false; }
            else root.spin += d * 0.16;
            map.requestPaint();
        }
    }

    Rectangle {
        anchors.fill: parent
        color: "#070405"
        border.width: 1
        border.color: root.border
        radius: 10

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 12
            spacing: 6

            // ── header ──────────────────────────────────────────────────────
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Rectangle { width: 4; height: 18; radius: 2; color: root.red }
                Text {
                    text: "MEMORY"
                    color: root.red
                    font.family: "monospace"
                    font.pixelSize: 11
                    font.letterSpacing: 3
                    font.bold: true
                }
                Text {
                    Layout.fillWidth: true
                    text: root.parentPath ? ("▸ " + root.parentPath) : "root level"
                    color: root.ember
                    font.family: "monospace"
                    font.pixelSize: 10
                    elide: Text.ElideLeft
                }
                Text {
                    text: root.levelItems.length + " regions  ·  " + root.totalFacts + " facts"
                    color: root.dim
                    font.family: "monospace"
                    font.pixelSize: 10
                }
                Text {
                    text: "←→ node  ·  ↑↓ action  ·  OK " + (root.modeLabel || "open").toLowerCase()
                    color: "#6d4548"
                    font.family: "monospace"
                    font.pixelSize: 10
                }
            }

            // ── orbit ───────────────────────────────────────────────────────
            Canvas {
                id: map
                Layout.fillWidth: true
                Layout.fillHeight: true

                onPaint: {
                    var ctx = getContext("2d");
                    ctx.reset();
                    var w = width, h = height;
                    if (w < 80 || h < 80) return;

                    var items = root.levelItems;
                    var n = items.length;
                    var cx = w * 0.5, cy = h * 0.5;
                    var rx = w * 0.36;
                    var ry = h * 0.30;

                    // orbit path drawn as a polyline so it is guaranteed to sit
                    // exactly where the nodes are placed (ctx.ellipse anchors
                    // differently across Qt versions)
                    function ring(rX, rY, colour, width) {
                        ctx.beginPath();
                        for (var a = 0; a <= Math.PI * 2 + 0.01; a += 0.04) {
                            var px = cx + Math.cos(a) * rX;
                            var py = cy + Math.sin(a) * rY;
                            if (a === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                        }
                        ctx.closePath();
                        ctx.strokeStyle = colour;
                        ctx.lineWidth = width;
                        ctx.stroke();
                    }
                    ring(rx, ry, "rgba(120,40,48,0.55)", 1);
                    ring(rx * 0.60, ry * 0.60, "rgba(70,24,30,0.25)", 1);

                    // hub
                    var hubR = Math.min(w, h) * 0.10;
                    var hg = ctx.createRadialGradient(cx, cy, 2, cx, cy, hubR);
                    hg.addColorStop(0, "#3a1017");
                    hg.addColorStop(1, "#0e0407");
                    ctx.beginPath();
                    ctx.arc(cx, cy, hubR, 0, Math.PI * 2);
                    ctx.fillStyle = hg;
                    ctx.fill();
                    ctx.strokeStyle = "rgba(255,47,60,0.6)";
                    ctx.lineWidth = 1;
                    ctx.stroke();
                    ctx.textAlign = "center";
                    ctx.textBaseline = "middle";
                    ctx.fillStyle = "#ff2f3c";
                    ctx.font = "bold 15px monospace";
                    ctx.fillText("MEMORY", cx, cy - 10);
                    ctx.fillStyle = "rgba(255,122,69,0.85)";
                    ctx.font = "11px monospace";
                    ctx.fillText(root.totalFacts + " facts", cx, cy + 10);

                    if (n === 0) return;

                    // depth order, far side first
                    var order = [];
                    for (var i = 0; i < n; i++) {
                        var ang = root.spin + i * (2 * Math.PI / n);
                        order.push({ i: i, ang: ang, z: Math.sin(ang) });
                    }
                    order.sort(function (a, b) { return a.z - b.z; });

                    for (var k = 0; k < order.length; k++) {
                        var o = order[k];
                        var it = items[o.i];
                        var persp = (o.z + 1) / 2;
                        var scale = 0.55 + 0.45 * persp;
                        var x = cx + Math.cos(o.ang) * rx;
                        var y = cy + Math.sin(o.ang) * ry;
                        var lit = (o.i === root.selIndex);
                        var nm = String(it.label || "");
                        var branches = Number(String(it.sub || "").split(" ")[0]) || 0;
                        var rad = (9 + Math.min(7, branches * 2)) * scale;

                        // ground shadow (scaled circle — same centre as the node)
                        ctx.save();
                        ctx.translate(x, y + ry * 0.10);
                        ctx.scale(1, 0.3);
                        ctx.beginPath();
                        ctx.arc(0, 0, rad * 0.9, 0, Math.PI * 2);
                        ctx.fillStyle = "rgba(0,0,0,0.55)";
                        ctx.fill();
                        ctx.restore();

                        if (lit) {
                            var glow = ctx.createRadialGradient(x, y, rad, x, y, rad + 26);
                            glow.addColorStop(0, "rgba(255,47,60,0.40)");
                            glow.addColorStop(1, "rgba(255,47,60,0)");
                            ctx.beginPath();
                            ctx.arc(x, y, rad + 26, 0, Math.PI * 2);
                            ctx.fillStyle = glow;
                            ctx.fill();

                            ctx.beginPath();
                            ctx.moveTo(x, y);
                            ctx.lineTo(cx, cy);
                            ctx.strokeStyle = "rgba(255,47,60,0.45)";
                            ctx.lineWidth = 1.2;
                            ctx.stroke();
                        }

                        var ng = ctx.createRadialGradient(x - rad * 0.35, y - rad * 0.35, 0.5, x, y, rad);
                        ng.addColorStop(0, lit ? "#ff7b83" : (persp > 0.6 ? "#8a3038" : "#4a181e"));
                        ng.addColorStop(1, lit ? "#b3121a" : (persp > 0.6 ? "#3a1014" : "#1d0a0d"));
                        ctx.beginPath();
                        ctx.arc(x, y, rad, 0, Math.PI * 2);
                        ctx.fillStyle = ng;
                        ctx.fill();
                        ctx.lineWidth = lit ? 1.5 : 1;
                        ctx.strokeStyle = lit ? "#ff2f3c" : "rgba(170,70,80," + (0.25 + persp * 0.45).toFixed(2) + ")";
                        ctx.stroke();

                        if (persp > 0.40 || lit) {
                            ctx.globalAlpha = lit ? 1 : (0.35 + persp * 0.55);
                            ctx.textAlign = "center";
                            ctx.textBaseline = "top";
                            ctx.font = (lit ? "bold " : "") + (lit ? "13" : "11") + "px monospace";
                            ctx.fillStyle = lit ? "#ffe7e9" : "#c8aeb1";
                            var label = nm.length > 15 ? nm.slice(0, 14) + "…" : nm;
                            ctx.fillText(label, x, y + rad + 6);
                            ctx.globalAlpha = 1;
                        }
                    }
                }
            }

            // ── selected node, below the orbit ───────────────────────────────
            Rectangle {
                Layout.fillWidth: true
                Layout.preferredHeight: 210
                color: "#0a0607"
                border.width: 1
                border.color: root.border
                radius: 8

                RowLayout {
                    anchors.fill: parent
                    anchors.margins: 12
                    spacing: 16

                    ColumnLayout {
                        Layout.preferredWidth: parent.width * 0.34
                        Layout.fillHeight: true
                        spacing: 5

                        Text {
                            Layout.fillWidth: true
                            text: root.selName ? root.selName.toUpperCase() : "—"
                            color: root.text
                            font.family: "monospace"
                            font.pixelSize: 15
                            font.letterSpacing: 2
                            font.bold: true
                            elide: Text.ElideRight
                        }
                        Text {
                            Layout.fillWidth: true
                            text: root.selFull
                            color: root.ember
                            font.family: "monospace"
                            font.pixelSize: 10
                            elide: Text.ElideMiddle
                        }
                        Text {
                            Layout.fillWidth: true
                            text: root.branchesOf(root.selName).length + " branches   " + root.factsFor(root.selFull).length + " facts"
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 10
                        }

                        Flow {
                            Layout.fillWidth: true
                            spacing: 5
                            Repeater {
                                model: root.branchesOf(root.selName).slice(0, 9)
                                Rectangle {
                                    height: 24
                                    width: bchip.implicitWidth + 16
                                    radius: 12
                                    color: "#14080a"
                                    border.width: 1
                                    border.color: "#3a171b"
                                    Text {
                                        id: bchip
                                        anchors.centerIn: parent
                                        text: String(modelData.n || modelData.name || "?")
                                        color: "#d3b6b9"
                                        font.family: "monospace"
                                        font.pixelSize: 10
                                    }
                                }
                            }
                            Rectangle {
                                visible: root.branchesOf(root.selName).length > 9
                                height: 24
                                width: moreChip.implicitWidth + 16
                                radius: 12
                                color: "#1a0b0e"
                                border.width: 1
                                border.color: "#5a2a2e"
                                Text {
                                    id: moreChip
                                    anchors.centerIn: parent
                                    text: "+" + (root.branchesOf(root.selName).length - 9) + " more"
                                    color: root.ember
                                    font.family: "monospace"
                                    font.pixelSize: 10
                                }
                            }
                        }

                        Item { Layout.fillHeight: true }

                        Text {
                            Layout.fillWidth: true
                            text: "OK " + (root.actionLabel || "open") + "   ·   ←→ " + (root.modeLabel || "back").toLowerCase()
                            color: "#6d4548"
                            font.family: "monospace"
                            font.pixelSize: 10
                            elide: Text.ElideRight
                        }
                    }

                    Rectangle { Layout.fillHeight: true; width: 1; color: root.border }

                    ColumnLayout {
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        spacing: 4
                        RowLayout {
                            Layout.fillWidth: true
                            Text {
                                text: "FILED FACTS"
                                color: root.red
                                font.family: "monospace"
                                font.pixelSize: 9
                                font.letterSpacing: 2
                                font.bold: true
                            }
                            Item { Layout.fillWidth: true }
                            Text {
                                text: Math.min(40, root.factsFor(root.selFull).length) + " of " + root.factsFor(root.selFull).length
                                color: root.dim
                                font.family: "monospace"
                                font.pixelSize: 9
                            }
                        }
                        ListView {
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            clip: true
                            spacing: 4
                            model: root.factsFor(root.selFull).slice(0, 40)
                            delegate: RowLayout {
                                width: ListView.view.width
                                spacing: 8
                                Rectangle {
                                    width: 2
                                    Layout.fillHeight: true
                                    Layout.minimumHeight: 16
                                    radius: 1
                                    color: "#3a171b"
                                }
                                Column {
                                    Layout.fillWidth: true
                                    spacing: 1
                                    Text {
                                        width: parent.width
                                        text: String(modelData.fact || "")
                                        color: "#dccbcd"
                                        font.family: "monospace"
                                        font.pixelSize: 11
                                        wrapMode: Text.Wrap
                                        maximumLineCount: 2
                                        elide: Text.ElideRight
                                    }
                                    Text {
                                        text: String(modelData.path || "") + "  ·  " + String(modelData.ts || "").slice(0, 16)
                                        color: "#5c3c40"
                                        font.family: "monospace"
                                        font.pixelSize: 9
                                    }
                                }
                            }
                            Text {
                                anchors.centerIn: parent
                                visible: root.factsFor(root.selFull).length === 0
                                text: "Nothing filed directly here — OK opens a branch"
                                color: "#3f2a2d"
                                font.family: "monospace"
                                font.pixelSize: 10
                            }
                        }
                    }
                }
            }
        }
    }
}
