import QtQuick
import QtQuick.Layouts
import QtQuick.Window
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import "js/warden.js" as W

// Warden Dock — a panel applet: switch the wallpaper page, run that page's
// verbs, and type to Warden without leaving the bar. The same bar is used for
// the compact (panel) and full (popup) representation so a panel always has
// something to draw. A panel on a left/right edge lays the controls out as a
// column instead of a row.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string screenName: (Screen && Screen.name) ? Screen.name : "display"

    readonly property var order: [
        "voice", "projects", "chat", "system", "agents", "bots", "memory", "automations",
        "calendar", "console"
    ]
    readonly property var shortLabels: ({
        voice: "Voice", chat: "Chat", system: "System", agents: "Agents", bots: "Bots",
        memory: "Memory", automations: "Automations", calendar: "Calendar",
        projects: "Projects", goal: "Goal", console: "Code"
    })

    readonly property color accent: "#ff3b45"
    readonly property color chipHover: Qt.rgba(1, 1, 1, 0.13)
    readonly property color field: Qt.rgba(1, 1, 1, 0.06)
    readonly property color text: "#f5f5f7"
    readonly property color textDim: "#b4b4bb"
    readonly property color textFaint: "#8a8a92"

    // Basic things, per page, without needing the dash in view.
    readonly property var quick: ({
        voice:       [{ t: "Listen", v: "TOGGLE" }],
        chat:        [{ t: "Reply", v: "REPLY" }],
        system:      [{ t: "Restart", v: "RESTART" }, { t: "Stop", v: "STOP" }, { t: "Logs", v: "LOGS" }],
        agents:      [{ t: "Model", v: "MODEL" }],
        bots:        [{ t: "New key", v: "KEY" }, { t: "Revoke", v: "KILL" }],
        memory:      [{ t: "Recall", v: "RECALL" }, { t: "Scan", v: "SCAN" }, { t: "Open", v: "OPEN" }],
        automations: [{ t: "Run", v: "RUN" }, { t: "Toggle", v: "TOGGLE" }],
        calendar:    [{ t: "Postpone", v: "POSTPONE" }, { t: "Delete", v: "DELETE" }],
        projects:    [{ t: "Open", v: "OPEN" }, { t: "Done", v: "DONE" }],
        goal:        [{ t: "Toggle", v: "TOGGLE" }, { t: "Interval", v: "INTERVAL" }, { t: "Clear", v: "CLEAR" }],
        console:     [{ t: "Apply", v: "APPLY" }]
    })

    readonly property bool vertical: Plasmoid.location === PlasmaCore.Types.LeftEdge
        || Plasmoid.location === PlasmaCore.Types.RightEdge

    property string panelId: "chat"
    property string modeLabel: ""
    property string actionLabel: ""
    property string flash: ""
    property var modes: []
    property double clickedAt: 0

    // reply dropdown
    property bool thinking: false
    property string reply: ""
    property string replyNote: ""
    property double sentAt: 0
    property int dots: 0

    // Meta+Space hand-off
    property double lastAsk: 0
    // one-line context for the page you are on
    property string context: ""
    property var popupField: null
    property var barInput: null

    implicitWidth: root.vertical ? 46 : 1080
    implicitHeight: root.vertical ? 720 : 44

    preferredRepresentation: compactRepresentation

    Timer { id: flashTimer; interval: 2200; onTriggered: root.flash = "" }
    Timer { id: replyPoll; interval: 900; repeat: true; onTriggered: root.pollReply() }
    Timer { interval: 450; running: true; repeat: true; onTriggered: root.dots = (root.dots + 1) % 4 }
    Timer { interval: 300; running: true; repeat: true; onTriggered: root.checkAsk() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refreshContext() }
    Timer {
        id: giveUp
        interval: 120000
        running: root.thinking
        onTriggered: { root.thinking = false; root.replyNote = "No reply yet — it still may land in the chat."; }
    }

    function setPanel(id) {
        panelId = id;
        root.clickedAt = Date.now();
        W.post(apiBase, "/api/desktop/panel", { screen: screenName, panel: id }, function () {});
        poll();
    }

    function poll() {
        W.get(apiBase, "/api/desktop/state", function (d) {
            if (d && d.panels) {
                if (Date.now() - root.clickedAt < 800) return;
                var p = d.panels[screenName];
                if (p && order.indexOf(p) !== -1 && p !== root.panelId) root.panelId = p;
            }
        });
        W.get(apiBase, "/api/desktop/focus?tab=" + panelId + "&light=1", function (d) {
            if (!d) return;
            // QUOTE is not wanted on the bar
            root.modes = (Array.isArray(d.modes) ? d.modes : []).filter(function (m) {
                return String(m).toUpperCase() !== "QUOTE";
            });
            root.modeLabel = d.modeLabel || "";
            root.actionLabel = d.action || "";
        });
    }

    function act(verb) {
        W.post(apiBase, "/api/desktop/focus/act", { tab: panelId, verb: verb }, function (d, code) {
            root.flash = (code >= 200 && code < 300) ? (d && d.message ? String(d.message).slice(0, 60) : "OK") : "Error";
            flashTimer.restart();
            poll();
        });
    }

    function sayFrom(field) {
        var t = String(field.text || "").trim();
        if (!t) return;
        field.text = "";
        if (root.panelId === "goal") {
            W.post(apiBase, "/api/goal-heartbeat", { goal: t }, function (d, code) {
                root.flash = (code >= 200 && code < 300) ? "GOAL SET" : "ERR " + code;
                flashTimer.restart();
            });
            return;
        }
        var endpoint = (root.panelId === "console") ? "/api/opencode/prompt" : "/api/messages";
        root.sentAt = Date.now() / 1000;
        root.reply = "";
        root.replyNote = "";
        root.thinking = true;
        root.dots = 0;
        replyPoll.restart();
        W.post(apiBase, endpoint, { text: t }, function (d, code) {
            if (code < 200 || code >= 300) {
                root.thinking = false;
                root.replyNote = "Could not send (" + code + ")";
            }
        });
    }

    function checkAsk() {
        W.get(apiBase, "/api/desktop/focus/ask", function (d) {
            if (!d || !d.at) return;
            if (d.at > root.lastAsk) {
                root.lastAsk = d.at;
                root.openAnswer();
            }
        });
    }

    // The few facts that make the page's actions sensible, without the dash.
    function refreshContext() {
        if (!apiBase) return;
        var base = apiBase;
        if (panelId === "system") {
            W.get(base, "/api/telemetry", function (d) {
                if (!d) return;
                var cpu = d.host && d.host.cpu ? Math.round(d.host.cpu.usage) : null;
                var g = d.gpus && d.gpus.length ? d.gpus[0] : null;
                var gpu = g ? Math.round(100 * (g.util || 0)) : null;
                root.context = (cpu !== null ? "CPU " + cpu + "%" : "CPU —")
                    + "   ·   GPU " + (gpu !== null ? gpu + "%" : "—");
            });
            return;
        }
        if (panelId === "bots") {
            W.get(base, "/api/cloudbot/status", function (d) {
                if (!d) return;
                var n = Array.isArray(d.bots) ? d.bots.length : 0;
                var on = d.bots ? d.bots.filter(function (b) { return !b.revoked; }).length : 0;
                root.context = on + " connected" + (d.vulkan ? "   ·   vulkan " + d.vulkan.name : "");
            });
            return;
        }
        if (panelId === "automations") {
            W.get(base, "/api/automations", function (d) {
                if (!d || !Array.isArray(d.automations)) return;
                var on = d.automations.filter(function (a) { return a.enabled; }).length;
                var next = null;
                for (var i = 0; i < d.automations.length; i++) {
                    var a = d.automations[i];
                    if (!a.enabled || !a.nextRun) continue;
                    var t = Date.parse(a.nextRun);
                    if (!isNaN(t) && (next === null || t < next)) next = t;
                }
                root.context = on + " on" + (next ? "   ·   next " + root.relTime(next) : "");
            });
            return;
        }
        if (panelId === "calendar") {
            W.get(base, "/api/calendar/events", function (d) {
                if (!d || !Array.isArray(d.events)) { root.context = ""; return; }
                var now = Date.now();
                var next = null;
                for (var i = 0; i < d.events.length; i++) {
                    var e = d.events[i];
                    var t = Date.parse(e.start || e.startTime || "");
                    if (isNaN(t) || t < now) continue;
                    if (next === null || t < next.t) next = { t: t, e: e };
                }
                root.context = next
                    ? ("next " + (next.e.title || "event") + "   ·   " + root.relTime(next.t))
                    : "nothing scheduled";
            });
            return;
        }
        if (panelId === "memory") {
            W.get(base, "/api/memory-tree", function (d) {
                if (!d) return;
                var n = Array.isArray(d.facts) ? d.facts.length : 0;
                root.context = n + " facts";
            });
            return;
        }
        if (panelId === "agents") {
            W.get(base, "/api/agents", function (d) {
                if (!d || !Array.isArray(d.agents)) return;
                var a = d.agents.filter(function (x) { return x.id === "atlas"; })[0];
                root.context = a ? ("Atlas · " + (a.model || "—")) : "";
            });
            return;
        }
        if (panelId === "voice") {
            W.get(base, "/api/voice/state", function (d) {
                root.context = d && d.listening ? "listening" : "mic off";
            });
            return;
        }
        if (panelId === "chat") {
            W.get(base, "/api/generation", function (d) {
                var st = d && d.live ? d.live.state : null;
                var model = (d && d.engine && d.engine.model) ? d.engine.model : "";
                root.context = (model ? model + "   ·   " : "") + (st || "idle");
            });
            return;
        }
        if (panelId === "projects") {
            W.get(base, "/api/projects", function (d) {
                if (!d) return;
                var n = Array.isArray(d.projects) ? d.projects.length : 0;
                root.context = n + " projects";
            });
            return;
        }
        root.context = "";
    }

    function relTime(ms) {
        var d = (ms - Date.now()) / 1000;
        var a = Math.abs(d);
        var s = a < 90 ? Math.round(a) + "s"
              : a < 5400 ? Math.round(a / 60) + "m"
              : a < 172800 ? Math.round(a / 3600) + "h"
              : Math.round(a / 86400) + "d";
        return d >= 0 ? "in " + s : s + " ago";
    }

    // quick look: the last answer, without sending anything
    function openAnswer() {
        if (!root.thinking) root.refreshReplyPreview();
        var f = root.barInput;
        if (f) {
            var p = f.mapToGlobal(0, 0);
            answerWin.x = Math.round(p.x + f.width - answerWin.width);
            answerWin.y = Math.round(p.y + f.height + 6);
        }
        answerWin.visible = true;
        answerWin.requestActivate();
        Qt.callLater(function () {
            answerWin.requestActivate();
            askField.forceActiveFocus();
        });
    }

    function toggleAnswer() {
        if (answerWin.visible) answerWin.visible = false;
        else root.openAnswer();
    }

    function refreshReplyPreview() {
        W.get(apiBase, "/api/messages?jid=owner%40local&limit=8", function (d) {
            if (!d || !Array.isArray(d.messages)) return;
            for (var i = d.messages.length - 1; i >= 0; i--) {
                var m = d.messages[i];
                var bot = m.is_bot_message === 1 || String(m.sender || "").indexOf("assistant") === 0;
                if (!bot) continue;
                root.reply = String(m.content || "");
                root.replyNote = "";
                root.thinking = false;
                return;
            }
            root.reply = "";
            root.replyNote = "No answer yet.";
        });
    }

    function pollReply() {
        W.get(apiBase, "/api/messages?jid=owner%40local&limit=12", function (d) {
            if (!d || !Array.isArray(d.messages)) return;
            for (var i = d.messages.length - 1; i >= 0; i--) {
                var m = d.messages[i];
                var fromBot = m.is_bot_message === 1 || String(m.sender || "").indexOf("assistant") === 0;
                if (!fromBot) continue;
                var ts = Date.parse(m.timestamp) / 1000;
                if (!isNaN(ts) && ts >= root.sentAt - 1) {
                    root.reply = String(m.content || "");
                    root.thinking = false;
                    return;
                }
            }
        });
    }

    Component {
        id: barView

        Item {
            id: barItem
            // panel layouts read Layout hints; implicit size alone left the slot
            // at icon width (56px)
            implicitWidth: root.vertical ? 46 : 1080
            implicitHeight: root.vertical ? 720 : 44
            Layout.minimumWidth: root.vertical ? 40 : 640
            Layout.preferredWidth: root.vertical ? 46 : 1080
            Layout.maximumWidth: root.vertical ? 60 : 1400
            Layout.minimumHeight: 36
            Layout.fillHeight: true

            Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.poll() }
            Timer { interval: 300; running: true; repeat: true; onTriggered: root.poll() }

            // backplate
            Rectangle {
                anchors.fill: parent
                anchors.margins: 1
                radius: 10
                color: "#0b0b0d"
                border.width: 1
                border.color: "#202027"
            }

            // ── horizontal panel ────────────────────────────────────────
            RowLayout {
                id: barLayout
                anchors.fill: parent
                anchors.margins: 6
                spacing: 4
                visible: !root.vertical

                Row {
                    spacing: 2
                    Repeater {
                        model: root.order
                        Rectangle {
                            width: tabLabel.implicitWidth + 18
                            height: 28
                            radius: 7
                            color: modelData === root.panelId
                                ? root.accent
                                : (tabMouse.containsMouse ? root.chipHover : "transparent")
                            Text {
                                id: tabLabel
                                anchors.centerIn: parent
                                text: root.shortLabels[modelData] || modelData
                                color: modelData === root.panelId ? "#ffffff" : root.textDim
                                font.pixelSize: 12
                                font.weight: modelData === root.panelId ? Font.DemiBold : Font.Normal
                            }
                            MouseArea {
                                id: tabMouse
                                anchors.fill: parent
                                hoverEnabled: true
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.setPanel(modelData)
                            }
                        }
                    }
                }

                Rectangle {
                    width: 1
                    Layout.preferredHeight: 18
                    color: Qt.rgba(1, 1, 1, 0.10)
                }

                Row {
                    spacing: 2
                    Repeater {
                        model: root.quick[root.panelId] || []
                        Rectangle {
                            width: verbLabel.implicitWidth + 16
                            height: 28
                            radius: 7
                            color: modelData.v === root.modeLabel
                                ? Qt.rgba(1, 1, 1, 0.16)
                                : (verbMouse.containsMouse ? root.chipHover : "transparent")
                            Text {
                                id: verbLabel
                                anchors.centerIn: parent
                                text: modelData.t
                                color: modelData.v === root.modeLabel ? root.text : root.textFaint
                                font.pixelSize: 11
                            }
                            MouseArea {
                                id: verbMouse
                                anchors.fill: parent
                                hoverEnabled: true
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.act(modelData.v)
                            }
                        }
                    }
                }

                Text {
                    Layout.maximumWidth: 200
                    text: root.context
                    color: root.textFaint
                    font.pixelSize: 11
                    elide: Text.ElideRight
                }

                Rectangle {
                    id: askBar
                    Layout.fillWidth: true
                    Layout.minimumWidth: 360
                    Layout.preferredHeight: 30
                    radius: 8
                    color: askHover.containsMouse ? Qt.rgba(1, 1, 1, 0.09) : root.field

                    Component.onCompleted: root.barInput = askBar

                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.leftMargin: 11
                        anchors.left: parent.left
                        text: "Ask Warden"
                        color: root.textFaint
                        font.pixelSize: 12
                    }

                    MouseArea {
                        id: askHover
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.openAnswer()
                    }
                }

                // quick answer dropdown
                Rectangle {
                    Layout.preferredWidth: 26
                    Layout.preferredHeight: 30
                    radius: 8
                    color: chev.containsMouse ? root.chipHover : "transparent"
                    Text {
                        anchors.centerIn: parent
                        text: "▾"
                        color: root.textDim
                        font.pixelSize: 12
                    }
                    MouseArea {
                        id: chev
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.toggleAnswer()
                    }
                }
            }

            // ── left/right edge panel ───────────────────────────────────
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 5
                spacing: 3
                visible: root.vertical

                Repeater {
                    model: root.order
                    Rectangle {
                        Layout.fillWidth: true
                        Layout.preferredHeight: 24
                        radius: 6
                        color: modelData === root.panelId
                            ? root.accent
                            : (tabVMouse.containsMouse ? root.chipHover : "transparent")
                        Text {
                            anchors.centerIn: parent
                            width: parent.width - 6
                            text: root.shortLabels[modelData] || modelData
                            color: modelData === root.panelId ? "#ffffff" : root.textDim
                            font.pixelSize: 10
                            horizontalAlignment: Text.AlignHCenter
                            elide: Text.ElideRight
                        }
                        MouseArea {
                            id: tabVMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.setPanel(modelData)
                        }
                    }
                }

                Rectangle {
                    Layout.fillWidth: true
                    height: 1
                    color: Qt.rgba(1, 1, 1, 0.10)
                }

                Repeater {
                    model: root.quick[root.panelId] || []
                    Rectangle {
                        Layout.fillWidth: true
                        Layout.preferredHeight: 22
                        radius: 6
                        color: modelData.v === root.modeLabel
                            ? Qt.rgba(1, 1, 1, 0.16)
                            : (verbVMouse.containsMouse ? root.chipHover : "transparent")
                        Text {
                            anchors.centerIn: parent
                            width: parent.width - 4
                            text: modelData.t
                            color: modelData.v === root.modeLabel ? root.text : root.textFaint
                            font.pixelSize: 9
                            horizontalAlignment: Text.AlignHCenter
                            elide: Text.ElideRight
                        }
                        MouseArea {
                            id: verbVMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.act(modelData.v)
                        }
                    }
                }

                Text {
                    Layout.fillWidth: true
                    text: root.context
                    color: root.textFaint
                    font.pixelSize: 9
                    wrapMode: Text.WordWrap
                    maximumLineCount: 4
                    elide: Text.ElideRight
                    visible: text.length > 0
                }

                Item { Layout.fillHeight: true }

                Text {
                    Layout.fillWidth: true
                    text: root.flash.length ? root.flash : (root.actionLabel || "")
                    color: root.flash.length ? root.text : root.textFaint
                    font.pixelSize: 9
                    wrapMode: Text.WordWrap
                    maximumLineCount: 4
                    elide: Text.ElideRight
                    visible: text.length > 0
                }
            }
        }
    }

    compactRepresentation: barView

    // ── answer popup: a real window, dropped just under the field ──────
    Window {
        id: answerWin
        flags: Qt.Popup | Qt.FramelessWindowHint | Qt.NoDropShadowWindowHint
        color: "transparent"
        width: 460
        height: 300
        visible: false

        Rectangle {
            anchors.fill: parent
            radius: 12
            color: "#0b0b0d"
            border.width: 1
            border.color: "#202027"

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 14
                spacing: 8

                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 36
                    radius: 8
                    color: askField.activeFocus ? Qt.rgba(1, 1, 1, 0.10) : root.field
                    border.width: 1
                    border.color: askField.activeFocus ? Qt.rgba(1, 1, 1, 0.16) : "transparent"

                    TextInput {
                        id: askField
                        anchors.fill: parent
                        anchors.leftMargin: 12
                        anchors.rightMargin: 12
                        verticalAlignment: TextInput.AlignVCenter
                        color: root.text
                        selectionColor: root.accent
                        selectedTextColor: "#ffffff"
                        font.pixelSize: 14
                        clip: true
                        onAccepted: root.sayFrom(askField)
                        Keys.onEscapePressed: answerWin.visible = false

                        Text {
                            anchors.verticalCenter: parent.verticalCenter
                            visible: askField.text.length === 0
                            text: "Ask Warden"
                            color: root.textFaint
                            font.pixelSize: 14
                        }
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Rectangle { width: 6; height: 6; radius: 3; color: root.accent }
                    Text {
                        text: "Warden"
                        color: root.text
                        font.pixelSize: 13
                        font.weight: Font.DemiBold
                    }
                    Text {
                        Layout.fillWidth: true
                        text: root.thinking ? ("thinking" + ".".repeat(root.dots)) : ""
                        color: root.textFaint
                        font.pixelSize: 12
                    }
                    Text {
                        text: "close"
                        color: root.textFaint
                        font.pixelSize: 11
                        MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: answerWin.visible = false
                        }
                    }
                }

                Flickable {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    contentHeight: bodyText.implicitHeight
                    boundsBehavior: Flickable.StopAtBounds

                    Text {
                        id: bodyText
                        width: parent.width
                        text: root.reply.length ? root.reply
                            : (root.replyNote.length ? root.replyNote : "…")
                        color: root.reply.length ? root.text : root.textFaint
                        font.pixelSize: 13
                        wrapMode: Text.WordWrap
                        lineHeight: 1.25
                    }
                }

                Text {
                    Layout.fillWidth: true
                    text: "Esc closes"
                    color: root.textFaint
                    font.pixelSize: 10
                }
            }
        }

        Keys.onEscapePressed: answerWin.visible = false
    }

    fullRepresentation: barView
}
