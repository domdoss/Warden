import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as C
import "js/warden.js" as W

Item {
    id: panel
    property bool planMode: false
    property string apiBase: ""
    property string panelKind: "calendar"

    property var rows: []
    property string errorText: ""

    readonly property var kinds: ({
        calendar:  { ep: "/api/calendar/events", key: "events",  t: "title",       s: "start_time",  empty: "No events" },
        alarms:    { ep: "/api/alarms",          key: "alarms",  t: "label",       s: "time",        empty: "No alarms" },
        projects:  { ep: "/api/projects",        key: "projects",t: "name",        s: "description", empty: "No projects" },
        mcp:       { ep: "/api/mcp-servers",     key: "servers", t: "name",        s: "command",     empty: "No MCP servers" },
        models:    { ep: "/api/models", special: "models",  empty: "No models" },
        system:    { ep: "/api/sys",             special: "system",     empty: "No data" },
        heartbeat: { ep: "/api/heartbeat",       special: "kv",         empty: "No heartbeat config" },
        imagegen:  { ep: "/api/imagegen/status", special: "kv",         empty: "No imagegen status" },
        video:     { ep: "/api/video/status",    special: "kv",         empty: "No ComfyUI status" },
        skills:    { ep: "/api/skills",          special: "skills",     empty: "No skills" }
    })

    function refresh() {
        if (!apiBase) return;
        var k = kinds[panelKind];
        if (!k || !k.ep) { panel.rows = []; return; }
        W.get(apiBase, k.ep, function (d, status) {
            if (!d) { panel.errorText = "HTTP " + status; return; }
            panel.errorText = "";
            if (k.special === "system") {
                var out = [];
                out.push({ t: "CPU", s: W.text(d.cpu) + "%" });
                if (d.mem) out.push({ t: "Memory", s: Math.round(d.mem.used / 1024) + " / " + Math.round(d.mem.total / 1024) + " GB" });
                (d.gpus || []).forEach(function (g, i) {
                    out.push({ t: "GPU " + i, s: g.util + "%  ·  " + Math.round(g.used / 1024) + "/" + Math.round(g.total / 1024) + " GB" });
                });
                panel.rows = out;
            } else if (k.special === "kv") {
                var kv = [];
                Object.keys(d).forEach(function (key) {
                    var v = d[key];
                    kv.push({ t: key, s: (v === null || v === undefined) ? "–" : (typeof v === "object" ? JSON.stringify(v) : String(v)) });
                });
                panel.rows = kv;
            } else if (k.special === "skills") {
                var sk = [];
                var inst = (d && d.installed) ? d.installed : d;
                Object.keys(inst || {}).forEach(function (key) {
                    sk.push({ t: key, s: inst[key] ? "installed" : "not installed" });
                });
                panel.rows = sk;
            } else if (k.special === "models") {
                var ms = W.arr(d, "models").concat(W.arr(d, "model-names").concat(Array.isArray(d) ? d : []));
                panel.rows = ms.map(function (m) {
                    return { t: (typeof m === "string") ? m : W.text(m.name || m.id), s: (typeof m === "string") ? "" : W.text(m.size || m.details || "") };
                });
            } else {
                var list = W.arr(d, k.key);
                panel.rows = list.map(function (item) {
                    return { t: W.text(item[k.t], "–"), s: W.text(item[k.s], "") };
                });
            }
        });
    }

    onApiBaseChanged: refresh()
    onPanelKindChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: panel.refresh() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 6
        Text {
            text: errorText
            visible: errorText !== ""
            color: (panel.planMode ? "#ffcc33" : "#ff2f3c")
            font.family: "monospace"
            font.pixelSize: 17
        }
        Item {
            Layout.fillWidth: true
            Layout.fillHeight: true

            GridView {
                id: grid
                anchors.fill: parent
                clip: true
                cellWidth: width / Math.max(1, Math.min(3, Math.floor(width / 420)))
                cellHeight: 26
                model: panel.rows
                delegate: Rectangle {
                    width: GridView.view.cellWidth
                    height: 37
                    color: index % 2 === 0 ? "#0d0809" : "transparent"
                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 8
                        anchors.rightMargin: 10
                        spacing: 8
                        Text {
                            text: modelData.t
                            color: "#f2e9ea"
                            font.family: "monospace"
                            font.pixelSize: 17
                            elide: Text.ElideRight
                            Layout.fillWidth: true
                        }
                        Text {
                            text: modelData.s
                            color: "#8a5a5f"
                            font.family: "monospace"
                            font.pixelSize: 15
                            elide: Text.ElideRight
                            Layout.maximumWidth: parent.width * 0.45
                            horizontalAlignment: Text.AlignRight
                        }
                    }
                }
            }

            Text {
                anchors.centerIn: parent
                visible: panel.rows.length === 0
                text: kinds[panelKind] ? kinds[panelKind].empty : "No data"
                color: "#3f2a2d"
                font.family: "monospace"
                font.pixelSize: 18
            }
        }
    }
}
