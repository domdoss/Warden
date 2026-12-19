import QtQuick
import QtQuick.Window
import QtQuick.Layouts
import QtQuick.Effects
import QtQuick.Controls as C
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import org.kde.kirigami as Kirigami
import "js/warden.js" as W

PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string screenName: (Screen && Screen.name) ? Screen.name : "display"

    readonly property var order: [
        "voice", "chat", "system", "agents", "bots", "memory",
        "automations", "calendar", "projects", "goal", "console"
    ]
    readonly property var labels: ({
        voice: "VOICE", chat: "CHAT", system: "SYSTEM", agents: "AGENTS", bots: "CLOUD BOTS", memory: "MEMORY",
        automations: "AUTOMATIONS", calendar: "CALENDAR", projects: "PROJECTS", goal: "GOAL", console: "OPENCODE"
    })

    property string panelId: "chat"
    property string flash: ""
    property var inputField: null
    property var tel: ({})

    // remote readout for the active page
    property string modeLabel: ""
    property string actionLabel: ""
    property string noticeText: ""
    property string lastComposer: ""

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground

    Plasmoid.contextualActions: [
        PlasmaCore.Action { text: "Warden: Next Panel"; icon.name: "go-next"; onTriggered: root.step(1) },
        PlasmaCore.Action { text: "Warden: Previous Panel"; icon.name: "go-previous"; onTriggered: root.step(-1) },
        PlasmaCore.Action { text: "VOICE"; onTriggered: root.setPanel("voice") },
        PlasmaCore.Action { text: "CHAT"; onTriggered: root.setPanel("chat") },
        PlasmaCore.Action { text: "SYSTEM"; onTriggered: root.setPanel("system") },
        PlasmaCore.Action { text: "AGENTS"; onTriggered: root.setPanel("agents") },
        PlasmaCore.Action { text: "CLOUD BOTS"; onTriggered: root.setPanel("bots") },
        PlasmaCore.Action { text: "MEMORY"; onTriggered: root.setPanel("memory") },
        PlasmaCore.Action { text: "AUTOMATIONS"; onTriggered: root.setPanel("automations") },
        PlasmaCore.Action { text: "CALENDAR"; onTriggered: root.setPanel("calendar") },
        PlasmaCore.Action { text: "PROJECTS"; onTriggered: root.setPanel("projects") },
        PlasmaCore.Action { text: "GOAL"; onTriggered: root.setPanel("goal") },
        PlasmaCore.Action { text: "OPENCODE"; onTriggered: root.setPanel("console") }
    ]

    function markActive() {
        W.post(apiBase, "/api/desktop/active", { screen: screenName }, function () {});
    }
    function setPanel(id) {
        panelId = id;
        lastComposer = "";
        W.post(apiBase, "/api/desktop/panel", { screen: screenName, panel: id }, function () {});
        pollFocus();
    }
    function step(delta) {
        W.post(apiBase, "/api/desktop/panel/step", { screen: screenName, order: order, delta: delta }, function (d) {
            if (d && d.panel) { panelId = d.panel; lastComposer = ""; pollFocus(); }
        });
    }
    function sync() {
        W.get(apiBase, "/api/desktop/state", function (d) {
            if (!d || !d.panels) return;
            var p = d.panels[screenName];
            if (p && order.indexOf(p) !== -1 && p !== panelId) { panelId = p; lastComposer = ""; }
        });
    }

    // Fold a focus reply into the readout, and pull a queued composer value in
    // once (QUOTE / REPLY / RECALL push text here instead of the page).
    function applyFocus(d) {
        if (!d) return;
        modeLabel = d.modeLabel || "";
        actionLabel = d.action || "";
        noticeText = d.notice || "";
        var c = d.composer || "";
        if (c && c !== lastComposer && root.inputField && root.inputField.text.length === 0) {
            lastComposer = c;
            root.inputField.text = c;
            root.inputField.cursorPosition = c.length;
            W.post(apiBase, "/api/desktop/focus/compose", { tab: panelId, take: true }, function () {});
            if (root.inputField) root.inputField.forceActiveFocus();
        }
    }

    function pollFocus() {
        if (!panelId) return;
        W.get(apiBase, "/api/desktop/focus?tab=" + panelId + "&light=1", function (d) { root.applyFocus(d); });
    }

    function sendKey(k) {
        markActive();
        var body;
        var path;
        // On the VOICE panel the up/down d-pad cycles the hologram variant —
        // the panel has no focus list, so those buttons were otherwise idle.
        if (panelId === "voice" && (k === "left" || k === "right")) {
            W.post(apiBase, "/api/desktop/holo/step", { screen: screenName, delta: k === "left" ? -1 : 1 }, function (d) {
                flash = (d && d.ok) ? ("HOLO " + (Number(d.index) + 1)) : "HOLO ERR";
                flashTimer.restart();
            });
            return;
        }
        if (k === "up" || k === "down") {
            path = "/api/desktop/focus/nav";
            body = { tab: panelId, axis: "y", delta: k === "up" ? -1 : 1 };
        } else if (k === "left" || k === "right") {
            path = "/api/desktop/focus/nav";
            body = { tab: panelId, axis: "x", delta: k === "left" ? -1 : 1 };
        } else {
            path = "/api/desktop/focus/ok";
            body = { tab: panelId };
        }
        W.post(apiBase, path, body, function (d) {
            root.applyFocus(d);
            if (k === "enter" && d && d.message) {
                flash = d.ok === false ? "FAILED" : "OK";
                flashTimer.restart();
            }
        });
    }

    function say() {
        if (!root.inputField) return;
        var t = root.inputField.text.trim();
        if (!t) return;
        root.inputField.text = "";
        lastComposer = "";
        if (root.panelId === "goal") {
            W.post(apiBase, "/api/goal-heartbeat", { goal: t }, function (d, code) {
                flash = (code >= 200 && code < 300) ? "GOAL SET" : ("ERR " + code);
                flashTimer.restart();
            });
            return;
        }
        var endpoint = (root.panelId === "console") ? "/api/opencode/prompt" : "/api/messages";
        W.post(apiBase, endpoint, { text: t }, function (d, code) {
            flash = (code >= 200 && code < 300) ? "SENT" : ("ERR " + code);
            flashTimer.restart();
        });
    }

    Timer { interval: 2500; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.sync() }
    Timer { interval: 600; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.pollFocus() }
    Timer {
        interval: 5000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: W.get(apiBase, "/api/telemetry", function (d) { if (d) root.tel = d; })
    }
    Timer { id: flashTimer; interval: 2000; onTriggered: root.flash = "" }

    // ── the bar ───────────────────────────────────────────────────────────────
    // Everything the wallpaper header used to carry (mark, telemetry, page tabs,
    // clock) lives here now. Sizes come from the frame Plasma actually gives the
    // widget, so it always sits inside its own drag/resize handles.
    fullRepresentation: Item {
        id: face
        implicitWidth: 760
        implicitHeight: 64

        HoverHandler { onHoveredChanged: if (hovered) root.markActive() }

        readonly property int gap: 2
        readonly property int pad: 6
        readonly property int key: Math.max(12, Math.min(34, Math.floor((height - pad * 2 - gap * 2) / 3)))
        readonly property int block: key * 3 + gap * 2
        readonly property int arrowFont: Math.max(8, Math.round(key * 0.56))
        readonly property int fieldH: Math.max(20, Math.min(34, height - pad * 2 - 12))
        readonly property real fs: Math.max(0.7, Math.min(1, key / 25))

        readonly property int markSize: Math.max(22, Math.min(36, fieldH + 2))
        readonly property int tabSize: Math.max(18, Math.min(28, key - 4))
        readonly property int tabIcon: Math.round(tabSize * 0.62)
        readonly property int pillW: Math.max(14, Math.round(key * 1.15))

        readonly property bool showTabs: width > 700
        readonly property bool showTelemetry: width > 1000
        readonly property bool showLabel: width > 640
        readonly property bool showClock: width > 1150

        readonly property string cpuText: (root.tel.host && root.tel.host.load)
            ? Number(root.tel.host.load[0]).toFixed(2) : "–"
        readonly property string memText: (root.tel.host && root.tel.host.mem && root.tel.host.mem.total)
            ? Math.round(root.tel.host.mem.used / root.tel.host.mem.total * 100) + "%" : "–"
        readonly property string botsText: (root.tel.bots ? root.tel.bots.length : 0) + ""

        readonly property var tabIcons: ({
            voice: "audio-input-microphone", chat: "dialog-messages",
            system: "preferences-system", agents: "system-users",
            bots: "network-workgroup", memory: "drive-harddisk",
            automations: "system-run", calendar: "x-office-calendar",
            projects: "folder-documents", goal: "flag", console: "utilities-terminal"
        })

        property date now: new Date()

        RowLayout {
            anchors.fill: parent
            anchors.margins: face.pad
            spacing: 6

            // Warden mark — the start button. Geometry only, so it never turns
            // into mush when Plasma scales it down.
            Rectangle {
                implicitWidth: face.markSize
                Layout.preferredWidth: face.markSize
                Layout.preferredHeight: face.markSize
                Layout.alignment: Qt.AlignVCenter
                radius: Math.max(4, Math.round(face.markSize * 0.2))
                color: "#140a0c"
                border.width: 1
                border.color: "#3a1a1f"
                Image {
                    anchors.fill: parent
                    anchors.margins: 2
                    source: "assets/warden-mark.svg"
                    fillMode: Image.PreserveAspectFit
                    smooth: true
                }
                MouseArea { anchors.fill: parent; onClicked: root.setPanel("chat") }
                HoverHandler { id: markHover }
                C.ToolTip {
                    visible: markHover.hovered
                    delay: 350
                    text: "WARDEN OS · agent control plane"
                }
            }

            // live telemetry, folded into the bar
            RowLayout {
                spacing: 4
                visible: face.showTelemetry
                Layout.alignment: Qt.AlignVCenter

                Repeater {
                    model: [
                        { k: "CPU", v: face.cpuText, tip: "Host CPU load" },
                        { k: "MEM", v: face.memText, tip: "Memory in use" },
                        { k: "BOTS", v: face.botsText, tip: "Cloud bots online" }
                    ]
                    Rectangle {
                        height: face.fieldH
                        width: 52
                        radius: 4
                        color: "#0d0708"
                        border.width: 1
                        border.color: "#2a0f13"
                        ColumnLayout {
                            anchors.centerIn: parent
                            spacing: -2
                            Text {
                                Layout.alignment: Qt.AlignHCenter
                                text: modelData.k
                                color: "#8a5a5f"
                                font.family: "monospace"
                                font.pixelSize: Math.round(8 * face.fs)
                                font.letterSpacing: 1
                            }
                            Text {
                                Layout.alignment: Qt.AlignHCenter
                                text: modelData.v
                                color: "#ff7a45"
                                font.family: "monospace"
                                font.pixelSize: Math.round(12 * face.fs)
                                font.bold: true
                            }
                        }
                        HoverHandler { id: chipHover }
                        C.ToolTip { visible: chipHover.hovered; delay: 350; text: modelData.tip }
                    }
                }
            }

            Rectangle {
                Layout.preferredWidth: 1
                Layout.fillHeight: true
                color: "#2a0f13"
                visible: face.showTabs
            }

            // page tabs as square icons — taskbar-shaped, name on hover
            Row {
                spacing: 2
                visible: face.showTabs
                Layout.alignment: Qt.AlignVCenter

                Repeater {
                    model: root.order
                    Rectangle {
                        width: face.tabSize
                        height: face.tabSize
                        radius: Math.max(3, Math.round(face.tabSize * 0.22))
                        color: modelData === root.panelId ? "#2a0d10" : "#120a0b"
                        border.width: 1
                        border.color: modelData === root.panelId ? "#ff2f3c" : "#2a0f13"

                        Kirigami.Icon {
                            id: tabGlyph
                            anchors.centerIn: parent
                            width: face.tabIcon
                            height: face.tabIcon
                            source: face.tabIcons[modelData] || "application-x-executable"
                            // Breeze icons ignore a colour hint, so tint them the
                            // way the rest of the bar is drawn: ember when live.
                            layer.enabled: true
                            layer.effect: MultiEffect {
                                colorization: 1.0
                                colorizationColor: modelData === root.panelId ? "#ff7a45" : "#8a5a5f"
                            }
                        }
                        MouseArea { anchors.fill: parent; onClicked: root.setPanel(modelData) }
                        HoverHandler { id: tabHover }
                        C.ToolTip {
                            visible: tabHover.hovered
                            delay: 300
                            text: root.labels[modelData] || modelData
                        }
                    }
                }
            }

            Rectangle {
                Layout.preferredWidth: 1
                Layout.fillHeight: true
                color: "#2a0f13"
                visible: face.showTabs
            }

            // page prev tab
            Rectangle {
                implicitWidth: face.pillW
                Layout.preferredWidth: face.pillW
                Layout.preferredHeight: face.block
                Layout.alignment: Qt.AlignVCenter
                radius: Math.min(6, face.key / 3)
                color: "#160b0d"
                border.width: 1
                border.color: "#2a0f13"
                Text {
                    anchors.centerIn: parent
                    text: "◀"
                    color: "#ff7a45"
                    font.family: "monospace"
                    font.pixelSize: face.arrowFont
                }
                MouseArea { anchors.fill: parent; onClicked: root.step(-1) }
            }

            // compass: all five keys identical, so nothing looks lopsided
            Grid {
                columns: 3
                spacing: face.gap
                Layout.alignment: Qt.AlignVCenter

                Item { width: face.key; height: face.key }
                Rectangle {
                    width: face.key; height: face.key; radius: Math.min(5, face.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "▲"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: face.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("up") }
                }
                Item { width: face.key; height: face.key }

                Rectangle {
                    width: face.key; height: face.key; radius: Math.min(5, face.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "←"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: face.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("left") }
                }
                Rectangle {
                    width: face.key; height: face.key; radius: Math.min(6, face.key / 3)
                    color: "#2a0d10"; border.width: 1; border.color: "#ff2f3c"
                    Text { anchors.centerIn: parent; text: "OK"; color: "#ff2f3c"; font.family: "monospace"; font.pixelSize: Math.max(7, face.arrowFont - 2); font.bold: true }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("enter") }
                }
                Rectangle {
                    width: face.key; height: face.key; radius: Math.min(5, face.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "→"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: face.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("right") }
                }

                Item { width: face.key; height: face.key }
                Rectangle {
                    width: face.key; height: face.key; radius: Math.min(5, face.key / 4)
                    color: "#160b0d"; border.width: 1; border.color: "#2a0f13"
                    Text { anchors.centerIn: parent; text: "▼"; color: "#ff7a45"; font.family: "monospace"; font.pixelSize: face.arrowFont }
                    MouseArea { anchors.fill: parent; onClicked: root.sendKey("down") }
                }
                Item { width: face.key; height: face.key }
            }

            // page next tab
            Rectangle {
                implicitWidth: face.pillW
                Layout.preferredWidth: face.pillW
                Layout.preferredHeight: face.block
                Layout.alignment: Qt.AlignVCenter
                radius: Math.min(6, face.key / 3)
                color: "#160b0d"
                border.width: 1
                border.color: "#2a0f13"
                Text {
                    anchors.centerIn: parent
                    text: "▶"
                    color: "#ff7a45"
                    font.family: "monospace"
                    font.pixelSize: face.arrowFont
                }
                MouseArea { anchors.fill: parent; onClicked: root.step(1) }
            }

            // what the compass is pointed at right now
            ColumnLayout {
                visible: face.showLabel
                Layout.alignment: Qt.AlignVCenter
                Layout.preferredWidth: 112
                Layout.minimumWidth: 56
                Layout.maximumWidth: 132
                spacing: 1

                Text {
                    Layout.fillWidth: true
                    text: root.panelId === "console" ? "OPENCODE" : root.labels[root.panelId]
                    color: "#8a5a5f"
                    font.family: "monospace"
                    font.pixelSize: Math.round(12 * face.fs)
                    font.letterSpacing: 1
                    elide: Text.ElideRight
                }
                Text {
                    Layout.fillWidth: true
                    text: root.modeLabel || "—"
                    color: "#ff7a45"
                    font.family: "monospace"
                    font.pixelSize: Math.round(14 * face.fs)
                    font.bold: true
                    elide: Text.ElideRight
                }
                Text {
                    Layout.fillWidth: true
                    text: root.noticeText ? root.noticeText : ("OK · " + (root.actionLabel || "—"))
                    color: root.noticeText ? "#ff7a45" : "#6d4548"
                    font.family: "monospace"
                    font.pixelSize: Math.round(12 * face.fs)
                    elide: Text.ElideRight
                }
            }

            Rectangle {
                Layout.fillWidth: true
                Layout.minimumWidth: 110
                Layout.preferredHeight: face.fieldH
                Layout.minimumHeight: face.fieldH
                Layout.maximumHeight: face.fieldH
                Layout.alignment: Qt.AlignVCenter
                radius: 5
                color: "#0d0809"
                border.width: 1
                border.color: "#2a0f13"
                C.TextField {
                    id: input
                    anchors.fill: parent
                    anchors.margins: 2
                    placeholderText: root.panelId === "console" ? "message opencode…" : root.panelId === "goal" ? "set goal…" : "message Warden…"
                    color: "#f2e9ea"
                    placeholderTextColor: "#8a5a5f"
                    font.family: "monospace"
                    font.pixelSize: Math.round(15 * face.fs)
                    background: Item {}
                    Component.onCompleted: root.inputField = input
                    Keys.onReturnPressed: root.say()
                    Keys.onEnterPressed: root.say()
                }
            }

            C.Button {
                text: root.flash || "SEND"
                font.family: "monospace"
                font.pixelSize: Math.round(13 * face.fs)
                Layout.preferredHeight: face.fieldH
                Layout.minimumHeight: face.fieldH
                Layout.maximumHeight: face.fieldH
                Layout.alignment: Qt.AlignVCenter
                onClicked: root.say()
            }

            // clock — the header's, now on the bar
            ColumnLayout {
                visible: face.showClock
                Layout.alignment: Qt.AlignVCenter
                spacing: -3
                Text {
                    Layout.alignment: Qt.AlignRight
                    text: Qt.formatTime(face.now, "HH:mm")
                    color: "#ff3b45"
                    font.family: "monospace"
                    font.pixelSize: Math.round(19 * face.fs)
                    font.bold: true
                    font.letterSpacing: 1
                }
                Text {
                    Layout.alignment: Qt.AlignRight
                    text: Qt.formatDate(face.now, "ddd dd")
                    color: "#6d4548"
                    font.family: "monospace"
                    font.pixelSize: Math.round(9 * face.fs)
                    font.letterSpacing: 1
                }
            }
        }

        Timer {
            interval: 1000
            running: true
            repeat: true
            onTriggered: face.now = new Date()
        }
    }
}
