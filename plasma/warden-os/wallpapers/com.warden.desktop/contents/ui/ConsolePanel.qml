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

    readonly property string red: "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/opencode/messages", function (d) {
            if (!d) return;
            sessionId = d.sessionId || null;
            title = d.title || "";
            tokens = d.tokens || null;
            if (Array.isArray(d.messages)) {
                messages = d.messages;
                list.positionViewAtEnd();
            }
        });
        W.get(apiBase, "/api/opencode/status", function (d) {
            if (!d) return;
            if (d.tokens) tokens = d.tokens;
            if (d.cost !== undefined) cost = d.cost;
        });
    }

    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 2500; running: true; repeat: true; onTriggered: root.refresh() }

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
                height: bubble.implicitHeight + 12
                radius: 6
                color: modelData.role === "user" ? "#1a0a0d" : "#0d0809"
                border.width: 1
                border.color: modelData.role === "user" ? "#b3121a" : root.border

                ColumnLayout {
                    id: bubble
                    anchors.fill: parent
                    anchors.margins: 6
                    spacing: 2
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
