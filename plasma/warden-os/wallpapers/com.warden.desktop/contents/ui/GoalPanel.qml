import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

// GOAL — the standing desktop goal and its periodic prompt-injection heartbeat.
// Displays the goal, on/off state, interval and last check-in. The compass
// (▲▼ select, ◀▶ action, OK run) drives TOGGLE / INTERVAL / CLEAR through the
// focus API. Type in the chat widget while this page is showing to set the goal.
Item {
    id: root
    property string apiBase: ""

    property var cfg: ({ enabled: false, goal: "", intervalMinutes: 5, lastInjectedAt: null })
    property var focusItems: []
    property int selIndex: 0
    property string modeLabel: ""
    property string actionLabel: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    function rel(iso) {
        if (!iso) return "never";
        var t = Date.parse(iso);
        if (isNaN(t)) return "—";
        var d = (Date.now() - t) / 1000;
        var a = Math.abs(d);
        var s = a < 90 ? Math.round(a) + "s"
              : a < 5400 ? Math.round(a / 60) + "m"
              : a < 172800 ? Math.round(a / 3600) + "h"
              : Math.round(a / 86400) + "d";
        return d >= 0 ? s + " ago" : "in " + s;
    }

    function load() {
        if (!apiBase) return;
        W.get(apiBase, "/api/goal-heartbeat", function (d) {
            if (d) root.cfg = d;
        });
        W.get(apiBase, "/api/desktop/focus?tab=goal", function (d) {
            if (!d) return;
            root.focusItems = Array.isArray(d.items) ? d.items : [];
            root.selIndex = typeof d.index === "number" ? d.index : 0;
            root.modeLabel = d.modeLabel || "";
            root.actionLabel = d.action || "";
        });
    }

    function cursor() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=goal&light=1", function (d) {
            if (!d) return;
            root.focusItems = Array.isArray(d.items) ? d.items : [];
            root.selIndex = typeof d.index === "number" ? d.index : 0;
            root.modeLabel = d.modeLabel || "";
            root.actionLabel = d.action || "";
        });
    }

    onApiBaseChanged: load()
    Component.onCompleted: load()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.load() }
    Timer { interval: 200; running: true; repeat: true; onTriggered: root.cursor() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 10

        RowLayout {
            Layout.fillWidth: true
            spacing: 12
            Text {
                text: "GOAL HEARTBEAT"
                color: root.red
                font.family: "monospace"
                font.pixelSize: 13
                font.letterSpacing: 2
                font.bold: true
            }
            Rectangle {
                width: 8
                height: 8
                radius: 4
                color: root.cfg && root.cfg.enabled ? root.red : "#5a3d41"
            }
            Text {
                text: root.cfg && root.cfg.enabled ? "ON" : "OFF"
                color: root.cfg && root.cfg.enabled ? root.ember : root.dim
                font.family: "monospace"
                font.pixelSize: 14
                font.bold: true
            }
            Item { Layout.fillWidth: true }
            Text {
                text: "▲▼ select   ←→ " + (root.modeLabel || "mode") + "   OK " + (root.actionLabel || "act")
                color: "#9d7e83"
                font.family: "monospace"
                font.pixelSize: 13
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 10

            Rectangle {
                Layout.fillWidth: true
                height: 58
                radius: 9
                color: "#990d0809"
                border.width: 1
                border.color: root.border
                ColumnLayout {
                    anchors.centerIn: parent
                    spacing: 1
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: "INTERVAL"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        font.letterSpacing: 2
                    }
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: "every " + (Number(root.cfg.intervalMinutes) || 5) + " min"
                        color: root.ember
                        font.family: "monospace"
                        font.pixelSize: 18
                        font.bold: true
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                height: 58
                radius: 9
                color: "#990d0809"
                border.width: 1
                border.color: root.border
                ColumnLayout {
                    anchors.centerIn: parent
                    spacing: 1
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: "LAST CHECK-IN"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        font.letterSpacing: 2
                    }
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: (root.cfg && root.cfg.lastInjectedAt) ? root.rel(root.cfg.lastInjectedAt) : "never"
                        color: root.text
                        font.family: "monospace"
                        font.pixelSize: 18
                        font.bold: true
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                height: 58
                radius: 9
                color: "#990d0809"
                border.width: 1
                border.color: root.border
                ColumnLayout {
                    anchors.centerIn: parent
                    spacing: 1
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: "STATE"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        font.letterSpacing: 2
                    }
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: root.cfg && root.cfg.enabled ? "ACTIVE" : "PAUSED"
                        color: root.cfg && root.cfg.enabled ? root.red : root.dim
                        font.family: "monospace"
                        font.pixelSize: 18
                        font.bold: true
                    }
                }
            }
        }

        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            radius: 10
            color: "#0d0809"
            border.width: 1
            border.color: root.border
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 16
                spacing: 10
                Text {
                    text: "STANDING GOAL"
                    color: root.red
                    font.family: "monospace"
                    font.pixelSize: 12
                    font.letterSpacing: 2
                    font.bold: true
                }
                Text {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    text: (root.cfg && root.cfg.goal && String(root.cfg.goal).trim().length)
                        ? String(root.cfg.goal)
                        : "(not set — type in the chat widget while this page is showing)"
                    color: root.text
                    font.family: "monospace"
                    font.pixelSize: 17
                    wrapMode: Text.Wrap
                    elide: Text.ElideRight
                }
                Rectangle { Layout.fillWidth: true; height: 1; color: root.border }
                Text {
                    Layout.fillWidth: true
                    text: "type in the chat widget to set the goal · every "
                        + (Number(root.cfg.intervalMinutes) || 5)
                        + " min the agent-runner injects it into the live prompt"
                    color: root.dim
                    font.family: "monospace"
                    font.pixelSize: 12
                    wrapMode: Text.Wrap
                }
            }
        }

        ColumnLayout {
            Layout.fillWidth: true
            spacing: 4
            Repeater {
                model: root.focusItems
                Rectangle {
                    Layout.fillWidth: true
                    height: 34
                    radius: 6
                    color: index === root.selIndex ? "#1c0a0e" : "transparent"
                    border.width: 1
                    border.color: index === root.selIndex ? root.red : "transparent"
                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 10
                        anchors.rightMargin: 10
                        spacing: 8
                        Text {
                            text: (index === root.selIndex ? "▸ " : "  ") + String(modelData.label || "")
                            color: index === root.selIndex ? root.ember : root.text
                            font.family: "monospace"
                            font.pixelSize: 14
                            font.bold: index === root.selIndex
                        }
                        Item { Layout.fillWidth: true }
                        Text {
                            text: String(modelData.sub || "")
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                            elide: Text.ElideRight
                            Layout.maximumWidth: 420
                        }
                    }
                }
            }
        }
    }
}
