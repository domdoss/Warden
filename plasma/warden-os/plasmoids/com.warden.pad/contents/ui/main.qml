import QtQuick
import QtQuick.Window
import QtQuick.Layouts
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import "js/warden.js" as W

// Warden Pad — one widget, one job: the direction keys. Sides step the page,
// the compass drives the focused list. Keys are all identical by construction.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string screenName: (Screen && Screen.name) ? Screen.name : "display"

    readonly property var order: [
        "voice", "chat", "system", "agents", "bots", "memory",
        "automations", "calendar", "projects", "goal", "console"
    ]

    property string panelId: "chat"
    property string flash: ""
    property string modeLabel: ""
    property string actionLabel: ""
    property string noticeText: ""

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 296
    implicitHeight: 96

    readonly property int gap: 2
    readonly property int pad: 6
    readonly property int key: Math.max(12, Math.min(34, Math.floor((height - pad * 2 - gap * 2) / 3)))
    readonly property int block: key * 3 + gap * 2
    readonly property int arrowFont: Math.max(8, Math.round(key * 0.56))
    readonly property int pillW: Math.max(14, Math.round(key * 1.15))
    readonly property real fs: Math.max(0.7, Math.min(1, height / 70))

    readonly property var labels: ({
        voice: "VOICE", chat: "CHAT", system: "SYSTEM", agents: "AGENTS", bots: "CLOUD BOTS",
        memory: "MEMORY", automations: "AUTOMATIONS", calendar: "CALENDAR",
        projects: "PROJECTS", goal: "GOAL", console: "OPENCODE"
    })

    function step(delta) {
        W.post(apiBase, "/api/desktop/panel/step", { screen: screenName, order: order, delta: delta }, function (d) {
            if (d && d.panel) panelId = d.panel;
        });
    }

    function sendKey(k) {
        W.post(apiBase, "/api/desktop/active", { screen: screenName }, function () {});
        if (panelId === "voice" && (k === "left" || k === "right")) {
            W.post(apiBase, "/api/desktop/holo/step", { screen: screenName, delta: k === "left" ? -1 : 1 }, function (d) {
                flash = (d && d.ok) ? ("HOLO " + (Number(d.index) + 1)) : "HOLO ERR";
                flashTimer.restart();
            });
            return;
        }
        if (k === "up" || k === "down" || k === "left" || k === "right") {
            var axis = (k === "up" || k === "down") ? "y" : "x";
            var delta = (k === "up" || k === "left") ? -1 : 1;
            W.post(apiBase, "/api/desktop/focus/nav", { tab: panelId, axis: axis, delta: delta }, function () {});
        } else {
            W.post(apiBase, "/api/desktop/focus/ok", { tab: panelId }, function () {});
        }
    }

    Timer {
        interval: 1200; running: true; repeat: true; triggeredOnStart: true
        onTriggered: W.get(apiBase, "/api/desktop/state", function (d) {
            if (!d || !d.panels) return;
            var p = d.panels[screenName];
            if (p && order.indexOf(p) !== -1 && p !== panelId) panelId = p;
        })
    }
    Timer {
        interval: 400; running: true; repeat: true
        onTriggered: W.get(apiBase, "/api/desktop/focus?tab=" + panelId + "&light=1", function (d) {
            if (!d) return;
            root.modeLabel = d.modeLabel || "";
            root.actionLabel = d.action || "";
            root.noticeText = d.notice || "";
        })
    }
    Timer { id: flashTimer; interval: 1600; onTriggered: root.flash = "" }

    fullRepresentation: Item {
        RowLayout {
            anchors.fill: parent
            anchors.margins: root.pad
            spacing: 4

            // page prev
            Rectangle {
                implicitWidth: root.pillW
                Layout.preferredWidth: root.pillW
                Layout.preferredHeight: root.block
                Layout.alignment: Qt.AlignVCenter
                radius: Math.min(6, root.key / 3)
                color: "#160b0d"
                border.width: 1
                border.color: "#2a0f13"
                Text { anchors.centerIn: parent; text: "◀"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: root.arrowFont }
                MouseArea { anchors.fill: parent; onClicked: root.step(-1) }
            }

            Grid {
                columns: 3
                spacing: root.gap
                Layout.alignment: Qt.AlignVCenter

                Item { width: root.key; height: root.key }
                Rectangle {
                    width: root.key; height: root.key; radius: Math.min(5, root.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "▲"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: root.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("up") }
                }
                Item { width: root.key; height: root.key }

                Rectangle {
                    width: root.key; height: root.key; radius: Math.min(5, root.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "←"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: root.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("left") }
                }
                Rectangle {
                    width: root.key; height: root.key; radius: Math.min(6, root.key / 3)
                    color: "#2a0d10"; border.width: 1; border.color: "#ff2f3c"
                    Text { anchors.centerIn: parent; text: "OK"; color: "#ff2f3c"; font.family: "monospace"; font.pixelSize: Math.max(7, root.arrowFont - 2); font.bold: true }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("enter") }
                }
                Rectangle {
                    width: root.key; height: root.key; radius: Math.min(5, root.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "→"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: root.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("right") }
                }

                Item { width: root.key; height: root.key }
                Rectangle {
                    width: root.key; height: root.key; radius: Math.min(5, root.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "▼"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: root.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("down") }
                }
                Item { width: root.key; height: root.key }
            }

            // page next
            Rectangle {
                implicitWidth: root.pillW
                Layout.preferredWidth: root.pillW
                Layout.preferredHeight: root.block
                Layout.alignment: Qt.AlignVCenter
                radius: Math.min(6, root.key / 3)
                color: "#160b0d"
                border.width: 1
                border.color: "#2a0f13"
                Text { anchors.centerIn: parent; text: "▶"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: root.arrowFont }
                MouseArea { anchors.fill: parent; onClicked: root.step(1) }
            }

            // what the keys are pointed at — the arrows are useless without it
            ColumnLayout {
                Layout.alignment: Qt.AlignVCenter
                Layout.preferredWidth: 104
                Layout.minimumWidth: 78
                Layout.maximumWidth: 130
                spacing: 1

                Text {
                    Layout.fillWidth: true
                    text: root.panelId === "console" ? "OPENCODE" : root.labels[root.panelId]
                    color: "#8a5a5f"
                    font.family: "monospace"
                    font.pixelSize: Math.round(11 * root.fs)
                    font.letterSpacing: 1
                    elide: Text.ElideRight
                }
                Text {
                    Layout.fillWidth: true
                    text: root.modeLabel || "—"
                    color: "#ff7a45"
                    font.family: "monospace"
                    font.pixelSize: Math.round(14 * root.fs)
                    font.bold: true
                    elide: Text.ElideRight
                }
                Text {
                    Layout.fillWidth: true
                    text: root.noticeText ? root.noticeText : ("OK · " + (root.actionLabel || "—"))
                    color: root.noticeText ? "#ff7a45" : "#6d4548"
                    font.family: "monospace"
                    font.pixelSize: Math.round(11 * root.fs)
                    elide: Text.ElideRight
                }
            }
        }

        // page-step feedback (HOLO n) floats above the keys
        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            anchors.top: parent.top
            anchors.topMargin: 1
            text: root.flash
            visible: root.flash.length > 0
            color: "#ff7a45"
            font.family: "monospace"
            font.pixelSize: Math.max(8, Math.round(root.key * 0.4))
        }
    }
}
