import QtQuick
import QtQuick.Layouts
import "components"
import "js/warden.js" as W

// AGENTS — Warden's own roster. One mini card per agent: what it does and the
// model it runs. ←/→ on the console steps that model; this panel follows.
Item {
    id: ap
    property string apiBase: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    property var agents: []
    property int focusIndex: 0
    property string notice: ""

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/agents", function (d) {
            if (d && Array.isArray(d.agents)) ap.agents = d.agents;
        });
        cursor();
    }

    // the cursor is polled far faster than the roster itself
    function cursor() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=agents&light=1", function (d) {
            if (!d) return;
            if (typeof d.index === "number" && d.index !== ap.focusIndex) ap.focusIndex = d.index;
            ap.notice = d.notice || "";
        });
    }
    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: ap.refresh() }
    Timer { interval: 200; running: true; repeat: true; onTriggered: ap.cursor() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 8

        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            Text {
                text: "WARDEN AGENT ROSTER"
                color: ap.red
                font.family: "monospace"
                font.pixelSize: 14
                font.letterSpacing: 2
                font.bold: true
            }
            Item { Layout.fillWidth: true }
            Text {
                text: "↑↓ select   ←→ ×2 to change model"
                color: ap.dim
                font.family: "monospace"
                font.pixelSize: 13
            }
        }

        GridView {
            id: grid
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            cellWidth: Math.floor(width / 2)
            cellHeight: 156
            model: ap.agents
            boundsBehavior: Flickable.StopAtBounds
            currentIndex: ap.focusIndex
            onCurrentIndexChanged: positionViewAtIndex(currentIndex, GridView.Contain)

            delegate: Item {
                width: grid.cellWidth
                height: grid.cellHeight

                Rectangle {
                    anchors.fill: parent
                    anchors.margins: 5
                    radius: 10
                    color: index === ap.focusIndex ? "#1c0a0e" : "#0b0708"
                    border.width: 1
                    border.color: index === ap.focusIndex ? ap.red : ap.border
                    Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Rectangle {
                        anchors.left: parent.left
                        anchors.leftMargin: 3
                        anchors.verticalCenter: parent.verticalCenter
                        width: 2
                        height: Math.max(0, parent.height - 18)
                        radius: 1
                        color: ap.red
                        opacity: index === ap.focusIndex ? 0.95 : 0
                        Behavior on opacity { NumberAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    }

                    RowLayout {
                        anchors.fill: parent
                        anchors.margins: 9
                        spacing: 10

                        // the agent's own portrait — the sticker that matches
                        // what it does (seat, builder, auditor, guard, …)
                        Item {
                            Layout.preferredWidth: 96
                            Layout.preferredHeight: 96
                            Layout.alignment: Qt.AlignTop
                            Rectangle {
                                anchors.fill: parent
                                radius: 10
                                color: "#1d1519"
                                border.width: 1
                                border.color: index === ap.focusIndex ? ap.red : ap.border
                            }
                            Image {
                                anchors.fill: parent
                                anchors.margins: 4
                                source: "assets/agents/" + modelData.id + ".png"
                                fillMode: Image.PreserveAspectFit
                                smooth: true
                                asynchronous: true
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            spacing: 3

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 8
                                Text {
                                    text: modelData.label || modelData.id
                                    color: index === ap.focusIndex ? ap.red : ap.text
                                    font.family: "monospace"
                                    font.pixelSize: 19
                                    font.bold: true
                                    font.letterSpacing: 2
                                }
                                Rectangle {
                                    Layout.preferredWidth: roleText.implicitWidth + 12
                                    Layout.preferredHeight: 18
                                    radius: 4
                                    color: "#2a1a20"
                                    border.width: 1
                                    border.color: ap.border
                                    Text {
                                        id: roleText
                                        anchors.centerIn: parent
                                        text: modelData.role || "agent"
                                        color: ap.ember
                                        font.family: "monospace"
                                        font.pixelSize: 11
                                        font.letterSpacing: 1
                                    }
                                }
                                Item { Layout.fillWidth: true }
                                Text {
                                    text: index === ap.focusIndex ? "▸" : ""
                                    color: ap.red
                                    font.family: "monospace"
                                    font.pixelSize: 16
                                }
                            }

                            Text {
                                Layout.fillWidth: true
                                Layout.fillHeight: true
                                text: modelData.description || ""
                                color: "#d4c0c2"
                                font.family: "monospace"
                                font.pixelSize: 14
                                wrapMode: Text.WordWrap
                                maximumLineCount: 3
                                elide: Text.ElideRight
                                lineHeight: 1.12
                            }

                            Text {
                                Layout.fillWidth: true
                                text: "model  " + (modelData.model || "—")
                                color: index === ap.focusIndex ? ap.ember : ap.dim
                                font.family: "monospace"
                                font.pixelSize: 14
                                elide: Text.ElideRight
                            }
                        }
                    }
                }
            }

            Text {
                anchors.centerIn: parent
                visible: ap.agents.length === 0
                text: "no agents reported"
                color: "#3f2a2d"
                font.family: "monospace"
                font.pixelSize: 18
            }
        }

        Text {
            Layout.fillWidth: true
            Layout.preferredHeight: 20
            text: ap.notice
            color: ap.ember
            font.family: "monospace"
            font.pixelSize: 14
            elide: Text.ElideRight
        }
    }
}
