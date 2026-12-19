import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

// AUTOMATIONS — the ones that are ON get detail cards you can read at a glance:
// what it is, when it fires, when it last ran, and what it actually does. The
// paused tail sits below as a compact list. Order comes from /api/desktop/focus
// so the console's highlight and OK always agree with what is drawn.
Item {
    id: root
    property string apiBase: ""

    property var focusItems: []
    property var detail: ({})
    property var rows: []
    property int selIndex: 0
    property string modeLabel: ""
    property string actionLabel: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    readonly property var activeRows: rows.filter(function (r) { return r.enabled; })
    readonly property var offRows: rows.filter(function (r) { return !r.enabled; })

    function rel(iso) {
        if (!iso) return "—";
        var t = Date.parse(iso);
        if (isNaN(t)) return "—";
        var d = (t - Date.now()) / 1000;
        var a = Math.abs(d);
        var s = a < 90 ? Math.round(a) + "s"
              : a < 5400 ? Math.round(a / 60) + "m"
              : a < 172800 ? Math.round(a / 3600) + "h"
              : Math.round(a / 86400) + "d";
        return d >= 0 ? "in " + s : s + " ago";
    }

    function humanCron(s) {
        var raw = String(s || "");
        var m = raw.match(/^cron\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)$/);
        if (!m) return raw;
        var mi = m[1], h = m[2], dom = m[3], mon = m[4], dow = m[5];
        function pad(v) { return v.length === 1 ? ("0" + v) : v; }
        function dayName(d) {
            if (d === "*") return "";
            var names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
            if (/^\d+$/.test(d)) return names[Number(d) % 7];
            if (/^[\d,]+$/.test(d)) return d.split(",").map(function (x) { return names[Number(x) % 7]; }).join(", ");
            var r = d.match(/^(\d)-(\d)$/);
            if (r) return names[Number(r[1]) % 7] + "–" + names[Number(r[2]) % 7];
            return d;
        }
        if (mi === "0" && h === "*" && dom === "*" && mon === "*" && dow === "*") return "hourly";
        if (mi.indexOf("*/") === 0 && h === "*") return "every " + mi.slice(2) + "m";
        if (mi !== "*" && h !== "*" && dom === "*" && mon === "*")
            return (dayName(dow) || "daily") + " " + pad(h) + ":" + pad(mi);
        if (mi !== "*" && h !== "*" && dom !== "*" && mon === "*" && dow === "*") {
            var sfx = dom === "1" ? "st" : dom === "2" ? "nd" : dom === "3" ? "rd" : "th";
            return "monthly " + dom + sfx + " at " + pad(h) + ":" + pad(mi);
        }
        return raw;
    }

    function whatItDoes(r) {
        if (r.description) return r.description;
        if (r.kind === "timer") return "systemd timer · " + (r.detailText || "unit");
        var raw = String(r.rawLabel || "");
        return raw.length ? raw : "Warden scheduled task";
    }

    function rebuild() {
        var out = [];
        for (var i = 0; i < focusItems.length; i++) {
            var f = focusItems[i];
            var d = detail[f.id] || ({});
            out.push({
                id: f.id,
                label: f.label || d.label || f.id,
                rawLabel: d.label || "",
                detailText: d.detail || "",
                description: d.description || "",
                enabled: !!d.enabled,
                kind: d.kind || "task",
                schedule: d.schedule || "",
                lastRun: d.lastRun || "",
                nextRun: d.nextRun || ""
            });
        }
        root.rows = out;
    }

    function load() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=automations", function (d) {
            if (!d) return;
            root.focusItems = Array.isArray(d.items) ? d.items : [];
            root.selIndex = typeof d.index === "number" ? d.index : 0;
            root.modeLabel = d.modeLabel || "";
            root.actionLabel = d.action || "";
            rebuild();
        });
        W.get(apiBase, "/api/automations", function (d) {
            if (!d || !Array.isArray(d.automations)) return;
            var m = ({});
            for (var i = 0; i < d.automations.length; i++) m[String(d.automations[i].id)] = d.automations[i];
            root.detail = m;
            rebuild();
        });
    }

    function cursor() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=automations&light=1", function (d) {
            if (!d) return;
            root.focusItems = Array.isArray(d.items) ? d.items : [];
            root.selIndex = typeof d.index === "number" ? d.index : 0;
            root.modeLabel = d.modeLabel || "";
            root.actionLabel = d.action || "";
            rebuild();
        });
    }

    onApiBaseChanged: load()
    Component.onCompleted: load()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.load() }
    Timer { interval: 200; running: true; repeat: true; onTriggered: root.cursor() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 6

        RowLayout {
            Layout.fillWidth: true
            spacing: 12
            Text {
                text: "AUTOMATIONS"
                color: root.red
                font.family: "monospace"
                font.pixelSize: 13
                font.letterSpacing: 2
                font.bold: true
            }
            Text {
                text: root.activeRows.length + " on"
                color: root.ember
                font.family: "monospace"
                font.pixelSize: 14
                font.bold: true
            }
            Text {
                text: root.offRows.length + " paused"
                color: root.dim
                font.family: "monospace"
                font.pixelSize: 14
            }
            Item { Layout.fillWidth: true }
            Text {
                text: "▲▼ select   ←→ " + (root.modeLabel || "mode") + "   OK " + (root.actionLabel || "act")
                color: "#9d7e83"
                font.family: "monospace"
                font.pixelSize: 13
            }
        }

        // ── ACTIVE: the jobs that are actually running ────────────────────
        Text {
            text: "ACTIVE"
            color: root.red
            font.family: "monospace"
            font.pixelSize: 11
            font.letterSpacing: 2
            font.bold: true
        }

        GridView {
            id: activeGrid
            Layout.fillWidth: true
            Layout.preferredHeight: Math.min(2, Math.ceil(root.activeRows.length / 3)) * 150
            clip: true
            cellWidth: Math.floor(width / 3)
            cellHeight: 150
            model: root.activeRows
            interactive: false

            delegate: Item {
                width: activeGrid.cellWidth
                height: activeGrid.cellHeight

                Rectangle {
                    anchors.fill: parent
                    anchors.margins: 4
                    radius: 10
                    color: index === root.selIndex ? "#1c0a0e" : "#990d0809"
                    border.width: 1
                    border.color: index === root.selIndex ? root.red : root.border
                    Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Rectangle {
                        anchors.left: parent.left
                        anchors.leftMargin: 3
                        anchors.verticalCenter: parent.verticalCenter
                        width: 2
                        height: Math.max(0, parent.height - 18)
                        radius: 1
                        color: root.red
                        opacity: index === root.selIndex ? 0.95 : 0
                        Behavior on opacity { NumberAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    }

                    ColumnLayout {
                        anchors.fill: parent
                        anchors.margins: 9
                        spacing: 4

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 6
                            Rectangle { width: 7; height: 7; radius: 4; color: root.red }
                            Text {
                                Layout.fillWidth: true
                                text: modelData.label
                                color: root.text
                                font.family: "monospace"
                                font.pixelSize: 16
                                font.bold: true
                                elide: Text.ElideRight
                            }
                            Text {
                                text: modelData.kind === "timer" ? "TIMER" : "TASK"
                                color: root.dim
                                font.family: "monospace"
                                font.pixelSize: 10
                                font.letterSpacing: 1
                            }
                        }

                        Text {
                            Layout.fillWidth: true
                            text: (modelData.kind === "timer"
                                ? "systemd · "
                                : root.humanCron(modelData.schedule) + " · ")
                                + "next " + root.rel(modelData.nextRun)
                            color: root.ember
                            font.family: "monospace"
                            font.pixelSize: 13
                            elide: Text.ElideRight
                        }

                        Text {
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            text: root.whatItDoes(modelData)
                            color: "#d4c0c2"
                            font.family: "monospace"
                            font.pixelSize: 13
                            wrapMode: Text.WordWrap
                            maximumLineCount: 3
                            elide: Text.ElideRight
                        }

                        Text {
                            Layout.fillWidth: true
                            text: "last run " + root.rel(modelData.lastRun)
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 12
                            elide: Text.ElideRight
                        }
                    }
                }
            }

            Text {
                anchors.centerIn: parent
                visible: root.activeRows.length === 0
                text: "nothing scheduled is on"
                color: "#3f2a2d"
                font.family: "monospace"
                font.pixelSize: 16
            }
        }

        // ── OFF: the paused tail, compact ────────────────────────────────
        Text {
            Layout.topMargin: 2
            text: "PAUSED"
            color: "#9d7e83"
            font.family: "monospace"
            font.pixelSize: 11
            font.letterSpacing: 2
            font.bold: true
        }

        GridView {
            id: offGrid
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            cellWidth: Math.floor(width / 2)
            cellHeight: 42
            model: root.offRows
            boundsBehavior: Flickable.StopAtBounds
            currentIndex: root.selIndex - root.activeRows.length
            onCurrentIndexChanged: if (currentIndex >= 0) positionViewAtIndex(currentIndex, GridView.Contain)

            delegate: Item {
                width: offGrid.cellWidth
                height: offGrid.cellHeight

                readonly property bool selected: (root.selIndex - root.activeRows.length) === index

                Rectangle {
                    anchors.fill: parent
                    anchors.leftMargin: 2
                    anchors.rightMargin: 2
                    color: parent.selected ? "#1c0a0e" : "transparent"
                    radius: 5
                    Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                }
                Rectangle {
                    width: 3
                    height: parent.height - 10
                    anchors.verticalCenter: parent.verticalCenter
                    x: 2
                    radius: 2
                    color: parent.selected ? root.red : "transparent"
                }

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 12
                    anchors.rightMargin: 10
                    spacing: 10

                    Rectangle {
                        width: 6; height: 6; radius: 3
                        color: "#36242a"
                        border.width: 1
                        border.color: root.border
                    }
                    Column {
                        Layout.fillWidth: true
                        spacing: 0
                        Text {
                            width: parent.width
                            text: modelData.label
                            color: ((root.selIndex - root.activeRows.length) === index) ? root.ember : "#a68e93"
                            font.family: "monospace"
                            font.pixelSize: 14
                            elide: Text.ElideRight
                        }
                        Text {
                            width: parent.width
                            text: (modelData.kind === "timer" ? "timer" : root.humanCron(modelData.schedule))
                                + (modelData.nextRun ? " · next " + root.rel(modelData.nextRun) : "")
                            color: "#8e7379"
                            font.family: "monospace"
                            font.pixelSize: 11
                            elide: Text.ElideRight
                        }
                    }
                    Text {
                        text: "OFF"
                        color: "#8e7379"
                        font.family: "monospace"
                        font.pixelSize: 12
                    }
                }
            }
        }
    }
}
