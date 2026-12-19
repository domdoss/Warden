import QtQuick
import QtQuick.Layouts
import "components"
import "js/warden.js" as W

Item {
    id: sp
    property string apiBase: ""
    property var tel: ({})

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/telemetry", function (d) { if (d) sp.tel = d; });
    }
    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: sp.refresh() }

    RowLayout {
        anchors.fill: parent
        spacing: 12

        // USER services
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            radius: 10
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: sp.border
            clip: true
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 8
                spacing: 3
                Text { text: "USER SERVICES"; color: sp.red; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2; font.bold: true }
                ListView {
                    id: userList
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    spacing: 3
                    boundsBehavior: Flickable.StopAtBounds
                    model: sp.tel.userServices || []
                    delegate: RowLayout {
                        width: userList.width
                        spacing: 6
                        Rectangle {
                            width: 6; height: 6; radius: 3
                            color: modelData.active === "active" ? "#7dffa8" : (modelData.active === "failed" ? sp.red : "#3f2a2d")
                            Behavior on color { ColorAnimation { duration: 160 } }
                        }
                        Text {
                            Layout.fillWidth: true
                            text: modelData.unit
                            color: sp.text
                            font.family: "monospace"
                            font.pixelSize: 14
                            elide: Text.ElideRight
                        }
                        Bar {
                            Layout.preferredWidth: 90
                            height: 5
                            value: Math.min(1, (modelData.cpuPct !== null ? modelData.cpuPct : 0)
                                / (100 * ((sp.tel.host && sp.tel.host.cpus) ? sp.tel.host.cpus : 1)))
                            accent: sp.red
                            track: sp.border
                        }
                        Text {
                            Layout.preferredWidth: 44
                            text: modelData.cpuPct !== null ? modelData.cpuPct + "%" : "—"
                            color: sp.ember
                            font.family: "monospace"
                            font.pixelSize: 13
                            horizontalAlignment: Text.AlignRight
                        }
                        Text {
                            Layout.preferredWidth: 58
                            text: modelData.memoryBytes ? (modelData.memoryBytes / 1073741824).toFixed(1) + "G" : "—"
                            color: sp.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                            horizontalAlignment: Text.AlignRight
                        }
                    }
                }
            }
        }

        // SYSTEM services
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            radius: 10
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: sp.border
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 8
                spacing: 3
                Text { text: "SYSTEM SERVICES"; color: sp.ember; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2; font.bold: true }
                ListView {
                    id: systemList
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    spacing: 3
                    boundsBehavior: Flickable.StopAtBounds
                    model: sp.tel.systemServices || []
                    delegate: RowLayout {
                        width: systemList.width
                        spacing: 6
                        Rectangle {
                            width: 6; height: 6; radius: 3
                            color: modelData.active === "active" ? "#7dffa8" : "#3f2a2d"
                            Behavior on color { ColorAnimation { duration: 160 } }
                        }
                        Text {
                            Layout.fillWidth: true
                            text: modelData.unit
                            color: sp.text
                            font.family: "monospace"
                            font.pixelSize: 14
                            elide: Text.ElideRight
                        }
                        Text {
                            Layout.preferredWidth: 58
                            text: modelData.memoryBytes ? (modelData.memoryBytes / 1073741824).toFixed(1) + "G" : "—"
                            color: sp.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                            horizontalAlignment: Text.AlignRight
                        }
                    }
                }
            }
        }
    }
}
