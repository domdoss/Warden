import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as C
import "js/warden.js" as W

Item {
    id: chat
    property string apiBase: ""
    property var messages: []
    property var gen: ({})
    property string jid: "owner@local"

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    readonly property var last: (gen && gen.last) ? gen.last : null
    readonly property var live: (gen && gen.live) ? gen.live : ({})

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/messages?chat.jid=" + encodeURIComponent(jid) + "&limit=60", function (d) {
            if (d && Array.isArray(d.messages)) {
                chat.messages = d.messages;
                list.positionViewAtEnd();
            }
        });
        W.get(apiBase, "/api/generation", function (d) { if (d) chat.gen = d; });
    }

    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: chat.refresh() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 4

        // token-speed strip
        Rectangle {
            Layout.fillWidth: true
            height: 48
            radius: 10
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: chat.border
            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: 10
                anchors.rightMargin: 10
                spacing: 16

                RowLayout {
                    spacing: 5
                    Text { text: "IN"; color: chat.dim; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                    Text {
                        text: last ? last.prompt_tokens : (live.prompt_tokens !== null && live.prompt_tokens !== undefined ? live.prompt_tokens : "—")
                        color: chat.text; font.family: "monospace"; font.pixelSize: 17; font.bold: true
                    }
                    Text {
                        text: last && last.prompt_ms ? Math.round(last.prompt_tokens / (last.prompt_ms / 1000)) + " tok/s" : "—"
                        color: chat.ember; font.family: "monospace"; font.pixelSize: 14
                    }
                }

                Rectangle { width: 1; height: 28; color: chat.border }

                RowLayout {
                    spacing: 5
                    Text { text: "OUT"; color: chat.dim; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                    Text {
                        text: last ? last.output_tokens : (live.generated !== null && live.generated !== undefined ? live.generated : "—")
                        color: chat.text; font.family: "monospace"; font.pixelSize: 17; font.bold: true
                    }
                    Text {
                        text: last ? (last.decode_tok_s + " tok/s") : "—"
                        color: chat.ember; font.family: "monospace"; font.pixelSize: 14
                    }
                }

                Rectangle { width: 1; height: 28; color: chat.border }

                RowLayout {
                    spacing: 5
                    Text { text: "THINK"; color: chat.dim; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                    Text {
                        text: last ? (last.drafts_accepted + " / " + last.drafts_offered) : "—"
                        color: chat.text; font.family: "monospace"; font.pixelSize: 17; font.bold: true
                    }
                    Text { text: "drafts"; color: chat.dim; font.family: "monospace"; font.pixelSize: 13 }
                }

                Rectangle { width: 1; height: 28; color: chat.border }

                RowLayout {
                    spacing: 5
                    Text { text: "STATE"; color: chat.dim; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                    Text {
                        text: (live.state ? String(live.state).toUpperCase() : "—")
                        color: chat.red; font.family: "monospace"; font.pixelSize: 15; font.bold: true
                    }
                }

                Item { Layout.fillWidth: true }
                Text {
                    text: gen && gen.model ? gen.model : ""
                    color: chat.dim; font.family: "monospace"; font.pixelSize: 13
                }
            }
        }

        ListView {
            id: list
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            spacing: 4
            model: chat.messages
            delegate: Rectangle {
                readonly property bool isLoop: String(modelData.sender_name || modelData.sender || "") === "task-loop"
                width: ListView.view.width
                height: bubble.implicitHeight + 18
                radius: 10
                color: isLoop ? "#0b1207" : ((modelData.is_from_me || modelData.sender === "assistant") ? "#241216" : "#990d0809")
                border.width: 1
                border.color: isLoop ? "#597a2a" : ((modelData.is_from_me || modelData.sender === "assistant") ? "#b3121a" : chat.border)
                Rectangle {
                    anchors.left: parent.left
                    anchors.leftMargin: 3
                    anchors.top: parent.top
                    anchors.topMargin: 10
                    width: 2
                    height: Math.min(28, Math.max(0, parent.height - 20))
                    radius: 1
                    color: "#d15a60"
                    visible: (modelData.is_from_me || modelData.sender === "assistant")
                }
                ColumnLayout {
                    id: bubble
                    anchors.fill: parent
                    anchors.margins: 9
                    spacing: 3
                    RowLayout {
                        Layout.fillWidth: true
                        Text {
                            text: W.text(modelData.sender_name || modelData.sender, "?")
                            color: isLoop ? "#b6ff4d" : chat.ember
                            font.family: "monospace"
                            font.pixelSize: 15
                            font.bold: true
                        }
                        Item { Layout.fillWidth: true }
                        Text {
                            text: W.text(String(modelData.timestamp || "").replace("T", " ").slice(0, 19), "")
                            color: chat.dim
                            font.family: "monospace"
                            font.pixelSize: 14
                        }
                    }
                    Text {
                        Layout.fillWidth: true
                        text: W.text(modelData.content, "")
                        color: chat.text
                        font.family: "monospace"
                        font.pixelSize: 17
                        lineHeight: 1.12
                        wrapMode: Text.Wrap
                        // Own/pasted text is shown verbatim — MarkdownText would
                        // treat a pasted "<port>" or "a & b" as HTML and eat the
                        // rest of the message. Agent replies keep their markdown.
                        textFormat: modelData.is_from_me ? Text.PlainText : Text.MarkdownText
                    }
                }
            }
            Text {
                anchors.centerIn: parent
                visible: chat.messages.length === 0
                text: "No messages — use the Console widget to send"
                color: "#3f2a2d"
                font.family: "monospace"
                font.pixelSize: 19
            }
        }
    }
}
