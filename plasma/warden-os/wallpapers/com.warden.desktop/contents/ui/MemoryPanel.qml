import QtQuick
import QtQuick.Layouts
import QtWebEngine
import "js/warden.js" as W

// MEMORY — neural passage (WebGL2, assets/memory-cinema.html). A slow
// fly-through of the firing neuron tissue; each topic label rides the neuron
// it is mapped to. Focus / tree / d-pad handling stay authoritative.
Item {
    id: root
    property string apiBase: ""

    property var roots: []
    property var facts: []
    property var path: []
    property var levelNodes: []
    property int selIndex: 0
    property string modeLabel: ""
    property string actionLabel: ""
    property int totalFacts: 0
    property bool pageReady: false
    property string lastSig: ""
    property string treeSig: ""
    property string focusSig: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    readonly property string parentPath: (path && path.length) ? path.join(" > ") : ""
    readonly property string selName: (levelNodes.length && selIndex >= 0 && selIndex < levelNodes.length)
        ? String(levelNodes[selIndex].label || levelNodes[selIndex].id || "") : ""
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
        var level = levelAt(path.length);
        for (var i = 0; i < level.length; i++) {
            if (nameOf(level[i]) === name) return Array.isArray(level[i].c) ? level[i].c : [];
        }
        return [];
    }

    function loadTree() {
        if (!apiBase) return;
        W.get(apiBase, "/api/memory-tree", function (d) {
            if (!d || !Array.isArray(d.roots)) return;
            var next = { roots: d.roots, facts: Array.isArray(d.facts) ? d.facts : [] };
            var sig = JSON.stringify(next);
            if (sig === root.treeSig) return;
            root.treeSig = sig;
            root.roots = next.roots;
            root.facts = next.facts;
            root.totalFacts = root.facts.length;
        });
    }

    function loadFocus() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=memory", function (d) {
            if (!d) return;
            var next = {
                items: Array.isArray(d.items) ? d.items : [],
                index: typeof d.index === "number" ? d.index : 0,
                path: Array.isArray(d.path) ? d.path : [],
                modeLabel: d.modeLabel || "",
                action: d.action || ""
            };
            var sig = JSON.stringify(next);
            if (sig === root.focusSig) return;
            root.focusSig = sig;
            root.levelNodes = next.items;
            root.selIndex = next.index;
            root.path = next.path;
            root.modeLabel = next.modeLabel;
            root.actionLabel = next.action;
        });
    }

    function pushMemory() {
        if (!pageReady) return;
        var w = webLoader.item;
        if (!w) return;
        var items = [];
        for (var i = 0; i < levelNodes.length; i++) {
            var nd = levelNodes[i];
            items.push({ label: String(nd.label || nd.id || "") });
        }
        var sig = path.join(">") + "|" + selIndex + "|" + items.length + "|" + (items.length ? items[0].label : "");
        if (sig === lastSig) return;
        root.lastSig = sig;
        var payload = { items: items, index: selIndex, selected: selIndex, path: path.join(">") };
        try { w.runJavaScript("window.wardenNeural && wardenNeural.setData(" + JSON.stringify(payload) + ")"); } catch (e) {}
    }

    onApiBaseChanged: { loadTree(); loadFocus(); }
    Component.onCompleted: { loadTree(); loadFocus(); }
    onSelIndexChanged: root.pushMemory()
    onLevelNodesChanged: root.pushMemory()
    onPathChanged: root.pushMemory()
    onTotalFactsChanged: root.pushMemory()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.loadTree() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.loadFocus() }

    Rectangle {
        anchors.fill: parent
        color: "#e60d0809"
        border.width: 1
        border.color: root.border
        radius: 10

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 12
            spacing: 8

            // ── header ──────────────────────────────────────────────────────
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Rectangle { width: 4; height: 20; radius: 2; color: root.red }
                Text {
                    text: "MEMORY"
                    color: root.red
                    font.family: "monospace"
                    font.pixelSize: 12
                    font.letterSpacing: 3
                    font.bold: true
                }
                Text {
                    Layout.fillWidth: true
                    text: root.parentPath ? ("▸ " + root.parentPath) : "root level"
                    color: root.ember
                    font.family: "monospace"
                    font.pixelSize: 11
                    elide: Text.ElideLeft
                }
                Text {
                    text: root.levelNodes.length + " regions  ·  " + root.totalFacts + " facts"
                    color: root.dim
                    font.family: "monospace"
                    font.pixelSize: 11
                }
                Text {
                    text: "←→ node  ·  ↑↓ action  ·  OK " + (root.modeLabel || "open").toLowerCase()
                    color: "#6d4548"
                    font.family: "monospace"
                    font.pixelSize: 11
                }
            }

            // ── neural passage (WebGL2) ─────────────────────────────────────
            Loader {
                id: webLoader
                Layout.fillWidth: true
                Layout.fillHeight: true
                Layout.minimumHeight: 360
                Layout.preferredHeight: 520
                sourceComponent: cinemaComp
                onLoaded: root.pushMemory()
            }
            Component {
                id: cinemaComp
                WebEngineView {
                    backgroundColor: "#070304"
                    url: Qt.resolvedUrl("assets/memory-cinema.html")
                    onLoadProgressChanged: {
                        if (loadProgress === 100) {
                            root.pageReady = true;
                            root.lastSig = "";
                            root.pushMemory();
                        }
                    }
                }
            }

            // ── selected node, below the connectome ───────────────────────────────
            // Read-only readout: one selected node, one list of facts, no boxes
            // to click — the d-pad is the only way to move through this page.
            RowLayout {
                Layout.fillWidth: true
                Layout.preferredHeight: 190
                spacing: 20

                ColumnLayout {
                    Layout.preferredWidth: 330
                    Layout.fillHeight: true
                    spacing: 4

                    Text {
                        Layout.fillWidth: true
                        text: root.selName ? root.selName.toUpperCase() : "—"
                        color: root.text
                        font.family: "monospace"
                        font.pixelSize: 18
                        font.letterSpacing: 2
                        font.bold: true
                        elide: Text.ElideRight
                    }
                    Text {
                        Layout.fillWidth: true
                        text: root.selFull
                        color: root.ember
                        font.family: "monospace"
                        font.pixelSize: 11
                        elide: Text.ElideMiddle
                    }
                    Text {
                        Layout.fillWidth: true
                        text: root.branchesOf(root.selName).length + " branches  ·  "
                            + root.factsFor(root.selFull).length + " facts"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                    }
                    Text {
                        Layout.fillWidth: true
                        visible: root.branchesOf(root.selName).length > 0
                        text: {
                            var b = root.branchesOf(root.selName).slice(0, 8).map(function (x) {
                                return String(x.n || x.name || "?");
                            });
                            if (root.branchesOf(root.selName).length > 8)
                                b.push("+" + (root.branchesOf(root.selName).length - 8));
                            return b.join("   ·   ");
                        }
                        color: "#c8aeb1"
                        font.family: "monospace"
                        font.pixelSize: 11
                        wrapMode: Text.WordWrap
                        maximumLineCount: 2
                        elide: Text.ElideRight
                    }

                    Item { Layout.fillHeight: true }

                    Text {
                        Layout.fillWidth: true
                        text: "OK " + (root.actionLabel || "open") + "   ·   ←→ " + (root.modeLabel || "back").toLowerCase()
                        color: "#6d4548"
                        font.family: "monospace"
                        font.pixelSize: 11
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
                            font.pixelSize: 11
                            font.letterSpacing: 2
                            font.bold: true
                        }
                        Item { Layout.fillWidth: true }
                        Text {
                            text: Math.min(40, root.factsFor(root.selFull).length) + " of " + root.factsFor(root.selFull).length
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 10
                        }
                    }

                    ListView {
                        interactive: false
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        clip: true
                        spacing: 8
                        model: root.factsFor(root.selFull).slice(0, 40)
                        delegate: ColumnLayout {
                            width: ListView.view.width
                            spacing: 1
                            Text {
                                Layout.fillWidth: true
                                text: String(modelData.fact || "")
                                color: "#dccbcd"
                                font.family: "monospace"
                                font.pixelSize: 12
                                wrapMode: Text.Wrap
                                maximumLineCount: 2
                                elide: Text.ElideRight
                            }
                            Text {
                                Layout.fillWidth: true
                                text: String(modelData.path || "") + "  ·  " + String(modelData.ts || "").slice(0, 16)
                                color: "#6b464b"
                                font.family: "monospace"
                                font.pixelSize: 10
                                elide: Text.ElideRight
                            }
                        }
                        Text {
                            anchors.centerIn: parent
                            visible: root.factsFor(root.selFull).length === 0
                            text: "Nothing filed directly here — OK opens a branch"
                            color: "#3f2a2d"
                            font.family: "monospace"
                            font.pixelSize: 11
                        }
                    }
                }
            }
        }
    }
}
