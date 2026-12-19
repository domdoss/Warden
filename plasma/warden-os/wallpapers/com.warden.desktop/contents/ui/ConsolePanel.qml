import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

Item {
    id: root
    property string apiBase: ""
    property var messages: []
    property var sessionId: null
    property var tokens: null
    property var cost: null
    property string title: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/opencode/messages", function (d) {
            if (!d) return;
            root.sessionId = d.sessionId || null;
            root.title = d.title || "";
            root.tokens = d.tokens || null;
            if (Array.isArray(d.messages)) {
                root.messages = d.messages;
                list.positionViewAtEnd();
            }
        });
        W.get(apiBase, "/api/opencode/status", function (d) {
            if (!d) return;
            if (d.tokens) root.tokens = d.tokens;
            if (d.cost !== undefined) root.cost = d.cost;
        });
    }

    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refresh() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 6

        RowLayout {
            Layout.fillWidth: true
            Text {
                text: root.title ? ("OPENCODE · " + root.title) : "OPENCODE"
                color: root.dim
                font.family: "monospace"
                font.pixelSize: 14
                elide: Text.ElideRight
                Layout.fillWidth: true
            }
            Text {
                visible: !!root.tokens
                text: root.tokens ? ("ctx " + root.tokens.input + " · out " + root.tokens.output + " · reason " + root.tokens.reasoning + (root.cost !== null && root.cost !== undefined ? " · $" + Number(root.cost).toFixed(2) : "")) : ""
                color: root.dim
                font.family: "monospace"
                font.pixelSize: 14
            }
        }

        ListView {
            id: list
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            spacing: 6
            model: root.messages
            delegate: Rectangle {
                width: ListView.view.width
                height: bubble.implicitHeight + 18
                radius: 10
                color: modelData.role === "user" ? "#241216" : "#990d0809"
                border.width: 1
                border.color: modelData.role === "user" ? "#b3121a" : root.border
                Rectangle {
                    anchors.left: parent.left
                    anchors.leftMargin: 3
                    anchors.top: parent.top
                    anchors.topMargin: 10
                    width: 2
                    height: Math.min(28, Math.max(0, parent.height - 20))
                    radius: 1
                    color: "#d15a60"
                    visible: modelData.role === "user"
                }

                ColumnLayout {
                    id: bubble
                    anchors.fill: parent
                    anchors.margins: 9
                    spacing: 3
                    RowLayout {
                        Layout.fillWidth: true
                        Text {
                            text: modelData.role === "user" ? "YOU" : "OPENCODE"
                            color: modelData.role === "user" ? root.red : root.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                            font.bold: true
                            font.letterSpacing: 2
                        }
                        Item { Layout.fillWidth: true }
                        Text {
                            text: modelData.time ? Qt.formatDateTime(new Date(modelData.time), "hh:mm:ss") : ""
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                        }
                    }
                    Text {
                        Layout.fillWidth: true
                        text: modelData.text ? modelData.text : (modelData.role === "assistant" ? "(working…)" : "")
                        color: root.text
                        font.family: "monospace"
                        font.pixelSize: 17
                        lineHeight: 1.12
                        wrapMode: Text.Wrap
                        textFormat: Text.MarkdownText
                    }
                    Text {
                        Layout.fillWidth: true
                        visible: !!(modelData.tools && modelData.tools.length > 0)
                        text: modelData.tools && modelData.tools.length > 0 ? ("tools: " + modelData.tools.join(", ")) : ""
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                        elide: Text.ElideRight
                    }
                }
            }
            Text {
                anchors.centerIn: parent
                visible: root.messages.length === 0
                text: "No session yet — type below to start one"
                color: "#3f2a2d"
                font.family: "monospace"
                font.pixelSize: 17
            }
        }
    }
}
