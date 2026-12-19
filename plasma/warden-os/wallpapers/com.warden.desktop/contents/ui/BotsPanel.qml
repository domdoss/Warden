import QtQuick
import QtQuick.Layouts
import "components"
import "js/warden.js" as W

// CLOUD BOTS · left column — the bots that connected themselves. Nothing here
// is picked by hand: an agent scans the QR, enrolls, and registers its own
// name, model and role. This is the roster it lands in.
Item {
    id: bp
    property string apiBase: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"
    readonly property string ok: "#7dffa8"

    property var status: ({})
    property var bots: []
    property int focusIndex: 0

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/cloudbot/status", function (d) { if (d) bp.status = d; });
        W.get(apiBase, "/api/cloudbot/bots", function (d) {
            if (d && Array.isArray(d.bots)) bp.bots = d.bots;
        });
        W.get(apiBase, "/api/desktop/focus?tab=bots", function (d) {
            if (d && typeof d.index === "number") bp.focusIndex = d.index;
        });
    }
    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: bp.refresh() }

    readonly property var ts: (status && status.tailscale) ? status.tailscale : ({})
    readonly property int onlineCount: {
        if (status && status.counts && typeof status.counts.online === "number") return status.counts.online;
        var n = 0;
        for (var i = 0; i < bots.length; i++) if (bots[i].online && !bots[i].revoked) n++;
        return n;
    }
    function ago(ts) {
        if (!ts) return "never";
        var d = (Date.now() - new Date(ts).getTime()) / 1000;
        if (d < 60) return "just now";
        if (d < 3600) return Math.round(d / 60) + "m ago";
        if (d < 86400) return Math.round(d / 3600) + "h ago";
        return Math.round(d / 86400) + "d ago";
    }

    ColumnLayout {
        anchors.fill: parent
        spacing: 8

        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            Text {
                text: "TAILSCALE"
                color: bp.red
                font.family: "monospace"
                font.pixelSize: 12
                font.letterSpacing: 2
                font.bold: true
            }
            Text {
                text: (bp.ts.backendState || "—") + "  ·  serve " + (bp.ts.serve ? "ON" : "OFF")
                color: bp.text
                font.family: "monospace"
                font.pixelSize: 13
            }
            Item { Layout.fillWidth: true }
            Text {
                text: bp.onlineCount + " online  ·  " + bp.bots.length + " total"
                color: bp.dim
                font.family: "monospace"
                font.pixelSize: 13
            }
        }

        Text {
            text: "CONNECTED"
            color: bp.red
            font.family: "monospace"
            font.pixelSize: 12
            font.letterSpacing: 2
            font.bold: true
        }

        ListView {
            id: list
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            spacing: 6
            model: bp.bots
            boundsBehavior: Flickable.StopAtBounds
            currentIndex: bp.focusIndex
            onCurrentIndexChanged: positionViewAtIndex(currentIndex, ListView.Contain)

            delegate: Rectangle {
                width: list.width
                height: 78
                radius: 10
                color: index === bp.focusIndex ? "#1c0a0e" : "#990d0809"
                border.width: index === bp.focusIndex ? 2 : 1
                border.color: index === bp.focusIndex ? bp.red : bp.border
                Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                Rectangle {
                    anchors.left: parent.left
                    anchors.leftMargin: 3
                    anchors.verticalCenter: parent.verticalCenter
                    width: 2
                    height: Math.max(0, parent.height - 18)
                    radius: 1
                    color: bp.red
                    opacity: index === bp.focusIndex ? 0.95 : 0
                    Behavior on opacity { NumberAnimation { duration: 140; easing.type: Easing.OutCubic } }
                }

                RowLayout {
                    anchors.fill: parent
                    anchors.margins: 10
                    spacing: 10

                    Rectangle {
                        Layout.preferredWidth: 40
                        Layout.preferredHeight: 40
                        radius: 10
                        color: "#1d1519"
                        border.width: 1
                        border.color: modelData.revoked ? "#3a1216" : bp.ember
                        Text {
                            anchors.centerIn: parent
                            text: ((modelData.profile && modelData.profile.name)
                                ? modelData.profile.name
                                : (modelData.label || "?")).slice(0, 2).toUpperCase()
                            color: modelData.revoked ? "#99241015" : bp.ember
                            font.family: "monospace"
                            font.pixelSize: 16
                            font.bold: true
                        }
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 2

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 7
                            Text {
                                text: (modelData.profile && modelData.profile.name)
                                    ? modelData.profile.name
                                    : (modelData.label || modelData.id)
                                color: bp.text
                                font.family: "monospace"
                                font.pixelSize: 16
                                font.bold: true
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                            Text {
                                text: modelData.revoked ? "REVOKED" : (modelData.online ? "ONLINE" : "OFFLINE")
                                color: modelData.revoked ? bp.red : (modelData.online ? bp.ok : bp.dim)
                                font.family: "monospace"
                                font.pixelSize: 11
                                font.letterSpacing: 1
                            }
                            Text {
                                visible: bp.status && bp.status.vulkan && bp.status.vulkan.botId === modelData.id
                                text: "VULKAN"
                                color: bp.red
                                font.family: "monospace"
                                font.pixelSize: 11
                                font.letterSpacing: 1
                                font.bold: true
                            }
                        }

                        Text {
                            Layout.fillWidth: true
                            text: (modelData.profile && (modelData.profile.model || modelData.profile.role))
                                ? ((modelData.profile.model || "model –") + "  ·  " + (modelData.profile.role || "role –"))
                                : "connected · not registered yet"
                            color: (modelData.profile && modelData.profile.model) ? "#d4c0c2" : bp.dim
                            font.family: "monospace"
                            font.pixelSize: 12
                            elide: Text.ElideRight
                        }

                        Text {
                            Layout.fillWidth: true
                            text: "key " + (modelData.keyPrefix || "–")
                                + (modelData.preset ? ("   ·   pipeline " + modelData.preset) : "")
                                + (modelData.online ? "" : ("   ·   seen " + bp.ago(modelData.lastSeen)))
                            color: bp.dim
                            font.family: "monospace"
                            font.pixelSize: 12
                            elide: Text.ElideRight
                        }
                    }
                }
            }

            Text {
                anchors.centerIn: parent
                visible: bp.bots.length === 0
                width: parent.width - 40
                text: "no bots yet — an agent enrolls itself by scanning the code on the right and announces its name, model and role"
                color: "#3f2a2d"
                font.family: "monospace"
                font.pixelSize: 15
                wrapMode: Text.WordWrap
                horizontalAlignment: Text.AlignHCenter
            }
        }
    }
}
