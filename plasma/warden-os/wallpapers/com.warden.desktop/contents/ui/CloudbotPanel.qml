import QtQuick
import QtQuick.Layouts
import "components"
import "js/warden.js" as W

Item {
    id: cb
    property string apiBase: ""
    property var status: ({})

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/cloudbot/status", function (d) { if (d) cb.status = d; });
    }
    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: cb.refresh() }

    readonly property var ts: (status && status.tailscale) ? status.tailscale : ({})

    ColumnLayout {
        anchors.fill: parent
        spacing: 6

        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 70
            radius: 10
            color: "#990d0809"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#120a0b" }
                GradientStop { position: 1.0; color: "#110d11" }
            }
            border.width: 1
            border.color: cb.border
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 8
                spacing: 3
                Text { text: "TAILSCALE TUNNEL"; color: cb.red; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2; font.bold: true }
                Text {
                    text: ts.tunnelUrl ? ts.tunnelUrl : "no tailnet address"
                    color: cb.text
                    font.family: "monospace"
                    font.pixelSize: 19
                }
                Text {
                    text: "backend " + (ts.backendState || "–") + "   ·   serve " + (ts.serve ? "ON" : "OFF")
                    color: cb.dim
                    font.family: "monospace"
                    font.pixelSize: 15
                }
            }
        }

        Text { text: "BOTS"; color: cb.red; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2; font.bold: true }

        ListView {
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            spacing: 6
            model: status && Array.isArray(status.bots) ? status.bots : []
            delegate: Rectangle {
                width: ListView.view.width
                height: 65
                radius: 8
                color: "#060506"
                gradient: Gradient {
                    GradientStop { position: 0.0; color: "#120a0b" }
                    GradientStop { position: 1.0; color: "#110d11" }
                }
                border.width: 1
                border.color: cb.border
                RowLayout {
                    anchors.fill: parent
                    anchors.margins: 10
                    Text {
                        text: modelData.label || modelData.id
                        color: cb.text
                        font.family: "monospace"
                        font.pixelSize: 16
                        Layout.fillWidth: true
                    }
                    Text {
                        text: "scopes: " + ((modelData.scopes || []).join(",") || "–")
                        color: cb.dim
                        font.family: "monospace"
                        font.pixelSize: 14
                    }
                    Text {
                        text: modelData.revoked ? "REVOKED" : "ACTIVE"
                        color: modelData.revoked ? cb.red : "#7dffa8"
                        font.family: "monospace"
                        font.pixelSize: 14
                    }
                }
            }
            Text {
                anchors.centerIn: parent
                visible: !status || !status.bots || status.bots.length === 0
                text: "No cloudbots connected"
                color: "#3f2a2d"
                font.family: "monospace"
                font.pixelSize: 19
            }
        }
    }
}
