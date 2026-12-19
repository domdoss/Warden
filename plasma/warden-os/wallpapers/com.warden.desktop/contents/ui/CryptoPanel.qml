import QtQuick
import QtQuick.Layouts
import "components"
import "js/warden.js" as W

// CLOUD BOTS · right column — the NEW BOT hand-off card.
//
// This panel is only ever the connection settings for a bot that has not
// joined yet: endpoint, the QR that carries a one-time invite, the protocol.
// Connected bots live on the left list — they are not repeated here.
Item {
    id: cp
    property string apiBase: ""
    property var status: ({})
    property var connect: ({})

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    property int qrTick: 0
    property string qrError: ""
    property int lastBotCount: -1

    // the bot selected on the left — details/settings for the empty lower card
    property string botId: ""
    property string botLabel: ""
    property string botPrefix: ""
    property var botScopes: []
    property var botProfile: null

    readonly property var liveBot: {
        var list = (status && Array.isArray(status.bots)) ? status.bots : [];
        for (var i = 0; i < list.length; i++) if (list[i].id === botId) return list[i];
        return null;
    }
    readonly property bool botOnline: !!(liveBot && liveBot.online)
    function seenAgo(ts) {
        if (!ts) return "never";
        var d = (Date.now() - new Date(ts).getTime()) / 1000;
        if (d < 60) return "just now";
        if (d < 3600) return Math.round(d / 60) + "m ago";
        if (d < 86400) return Math.round(d / 3600) + "h ago";
        return Math.round(d / 86400) + "d ago";
    }

    readonly property var crypt: (status && status.crypto) ? status.crypto : ({})
    readonly property string endpoint: (status && status.tailscale && status.tailscale.dnsName)
        ? ("https://" + String(status.tailscale.dnsName).replace(/\.$/, "") + "/api/cloudbot")
        : ""

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/cloudbot/status", function (d) { if (d) cp.status = d; });
        // a bot just enrolled → the code that let it in is spent, show a new one
        const n = (status && Array.isArray(status.bots)) ? status.bots.length : -1;
        if (n !== lastBotCount) {
            cp.lastBotCount = n;
            cp.qrTick = Date.now();
            cp.qrError = "";
        }
    }
    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: cp.refresh() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 8

        // ── the hand-off card ────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 330
            radius: 10
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: cp.border

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 12
                spacing: 7

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Text {
                        text: "HAND-OFF"
                        color: cp.red
                        font.family: "monospace"
                        font.pixelSize: 13
                        font.letterSpacing: 2
                        font.bold: true
                    }
                    Text {
                        text: "new bot"
                        color: cp.text
                        font.family: "monospace"
                        font.pixelSize: 17
                        font.bold: true
                    }
                    Text {
                        text: "E2E"
                        color: "#7dffa8"
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.letterSpacing: 1
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: "one scan · one bot"
                        color: cp.dim
                        font.family: "monospace"
                        font.pixelSize: 12
                    }
                }

                Text {
                    Layout.fillWidth: true
                    text: cp.endpoint || "scan this to let an agent enroll itself — you do not fill anything in"
                    color: cp.ember
                    font.family: "monospace"
                    font.pixelSize: 15
                    elide: Text.ElideRight
                }

                RowLayout {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    spacing: 14

                    // QR tile — thin frame so it reads as a code chip, not a slab
                    Rectangle {
                        Layout.preferredWidth: 264
                        Layout.preferredHeight: 264
                        Layout.alignment: Qt.AlignTop
                        radius: 10
                        color: "#f4f1ee"
                        border.width: 1
                        border.color: cp.border

                        Image {
                            id: qr
                            anchors.centerIn: parent
                            width: 250
                            height: 250
                            visible: true
                            cache: false
                            fillMode: Image.PreserveAspectFit
                            source: cp.apiBase ? (cp.apiBase + "/api/cloudbot/qr.png?t=" + cp.qrTick) : ""
                            onStatusChanged: {
                                if (qr.status === Image.Error)
                                    cp.qrError = "qr unavailable — is the tunnel up?";
                            }
                        }
                        Text {
                            anchors.centerIn: parent
                            width: parent.width - 20
                            visible: qr.status === Image.Error || qr.status === Image.Null
                            text: cp.qrError || "qr unavailable — is the tunnel up?"
                            color: "#99241015"
                            font.family: "monospace"
                            font.pixelSize: 12
                            wrapMode: Text.WordWrap
                            horizontalAlignment: Text.AlignHCenter
                        }
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        spacing: 6

                        Text {
                            Layout.fillWidth: true
                            text: "scopes  chat, read\nno host control"
                            color: cp.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                            lineHeight: 1.25
                            wrapMode: Text.WordWrap
                        }

                        Text {
                            Layout.fillWidth: true
                            text: "the agent enrolls itself,\nthen reports its own name, model and role"
                            color: cp.dim
                            font.family: "monospace"
                            font.pixelSize: 13
                            wrapMode: Text.WordWrap
                            lineHeight: 1.2
                        }

                        Item { Layout.fillHeight: true }

                        Text {
                            Layout.fillWidth: true
                            text: "scan → the agent reads /docs, enrolls, and registers itself"
                            color: cp.dim
                            font.family: "monospace"
                            font.pixelSize: 12
                            wrapMode: Text.WordWrap
                        }
                    }
                }
            }
        }

        // ── protocol, collapsed to one strip ─────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 64
            radius: 10
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: cp.border

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 10
                spacing: 3
                Text {
                    text: "PROTOCOL"
                    color: cp.red
                    font.family: "monospace"
                    font.pixelSize: 11
                    font.letterSpacing: 2
                    font.bold: true
                }
                Text {
                    Layout.fillWidth: true
                    text: (cp.crypt.kex || "X25519") + " → " + (cp.crypt.kdf || "HKDF-SHA256") + " → " + (cp.crypt.cipher || "AES-256-GCM")
                        + "  ·  handshake → register → message → inbox"
                    color: cp.text
                    font.family: "monospace"
                    font.pixelSize: 13
                    elide: Text.ElideRight
                }
            }
        }

        Text {
            Layout.topMargin: 2
            Layout.fillWidth: true
            text: "cloud bots talk and ask. no exec, no shell, no file access — Warden decides and acts."
            color: cp.dim
            font.family: "monospace"
            font.pixelSize: 12
            wrapMode: Text.WordWrap
        }

        // ── selected bot: details / settings ────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.minimumHeight: 150
            radius: 10
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: cp.botId ? cp.ember : cp.border
            Behavior on border.color { ColorAnimation { duration: 160; easing.type: Easing.OutCubic } }

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 12
                spacing: 8

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Text {
                        text: "SELECTED"
                        color: cp.red
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.letterSpacing: 2
                        font.bold: true
                    }
                    Text {
                        Layout.fillWidth: true
                        text: cp.botId
                            ? ((cp.botProfile && cp.botProfile.name) ? cp.botProfile.name : (cp.botLabel || cp.botId))
                            : "none"
                        color: cp.text
                        font.family: "monospace"
                        font.pixelSize: 16
                        font.bold: true
                        elide: Text.ElideRight
                    }
                    Text {
                        visible: !!cp.botId
                        text: cp.botOnline ? "ONLINE" : "OFFLINE"
                        color: cp.botOnline ? "#7dffa8" : cp.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        font.letterSpacing: 1
                    }
                }

                Text {
                    Layout.fillWidth: true
                    visible: !!cp.botId
                    text: (cp.botProfile
                            ? ((cp.botProfile.model || "model –") + "  ·  " + (cp.botProfile.role || "role –"))
                            : "not registered yet")
                        + "\n" + (cp.botOnline
                            ? "talking to Warden now"
                            : "last seen " + cp.seenAgo(cp.liveBot && cp.liveBot.lastSeen))
                        + "\nscopes  " + ((cp.botScopes && cp.botScopes.join(", ")) || "chat, read")
                        + "  ·  key " + (cp.botPrefix || "–")
                        + "\n" + (cp.liveBot && cp.liveBot.revoked ? "REVOKED" : "no host control — Warden decides and acts")
                    color: cp.dim
                    font.family: "monospace"
                    font.pixelSize: 13
                    lineHeight: 1.3
                    wrapMode: Text.WordWrap
                }

                Text {
                    Layout.fillWidth: true
                    visible: !cp.botId
                    text: "pick a bot with ↑ ↓ on the left — its details and settings show here"
                    color: cp.dim
                    font.family: "monospace"
                    font.pixelSize: 13
                    wrapMode: Text.WordWrap
                }

                Item { Layout.fillHeight: true }

                Text {
                    Layout.fillWidth: true
                    visible: !!cp.botId
                    text: "console:  OK = kill/revoke  ·  KEY = rotate key  ·  ↑↓ = pick"
                    color: "#99241015"
                    font.family: "monospace"
                    font.pixelSize: 12
                    wrapMode: Text.WordWrap
                }
            }
        }
    }
}
