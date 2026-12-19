import QtQuick
import QtQuick.Window
import QtQuick.Layouts
import QtQuick.Controls as C
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import "js/warden.js" as W

// Warden Chat — one widget, one job: type to Warden. Read the focused page's
// mode, take a queued QUOTE/REPLY, and send it where that page wants it.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string screenName: (Screen && Screen.name) ? Screen.name : "display"

    readonly property var order: [
        "voice", "projects", "chat", "system", "agents", "bots", "memory", "automations",
        "calendar", "console"
    ]
    readonly property var labels: ({
        voice: "VOICE", chat: "CHAT", system: "SYSTEM", agents: "AGENTS", bots: "CLOUD BOTS",
        memory: "MEMORY", automations: "AUTOMATIONS", calendar: "CALENDAR",
        projects: "TASKS", console: "OPENCODE"
    })

    property string panelId: "chat"
    property string modeLabel: ""
    property string actionLabel: ""
    property string noticeText: ""
    property string lastComposer: ""
    property string flash: ""
    property var inputField: null
    property string editField: ""
    property string editValue: ""
    property string lastEditKey: ""

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 340
    implicitHeight: 60

    readonly property int fs: Math.max(0.75, Math.min(1, height / 70))
    readonly property int fieldH: Math.max(22, Math.min(38, height - 16))

    function applyFocus(d) {
        if (!d) return;
        modeLabel = d.modeLabel || "";
        actionLabel = d.action || "";
        noticeText = d.notice || "";
        // Plans tab: when GOAL/PROMPT is selected on the dpad, the bottom text
        // bar becomes an editor for that field.
        var ef = d.editField || "";
        var ev = d.editValue || "";
        if (ef) {
            root.editField = ef;
            root.editValue = ev;
            var key = ef + "|" + ev;
            if (root.inputField && !root.inputField.activeFocus && key !== root.lastEditKey) {
                root.lastEditKey = key;
                root.inputField.text = ev;
                root.inputField.cursorPosition = ev.length;
            }
        } else if (root.editField !== "") {
            root.editField = "";
            root.editValue = "";
            root.lastEditKey = "";
            if (root.inputField && !root.inputField.activeFocus) root.inputField.text = "";
        }
        var c = d.composer || "";
        if (c && c !== lastComposer && root.inputField && root.inputField.text.length === 0) {
            lastComposer = c;
            root.inputField.text = c;
            root.inputField.cursorPosition = c.length;
            W.post(apiBase, "/api/desktop/focus/compose", { tab: panelId, take: true }, function () {});
            if (root.inputField) root.inputField.forceActiveFocus();
        }
    }

    function say() {
        if (!root.inputField) return;
        var t = root.inputField.text.trim();
        if (!t) return;
        root.inputField.text = "";
        lastComposer = "";
        if (root.panelId === "projects" && root.editField) {
            W.post(apiBase, "/api/desktop/focus/edit", { tab: "projects", field: root.editField, text: t }, function (d, code) {
                flash = (code >= 200 && code < 300) ? ("SAVED " + root.editField.toUpperCase()) : ("ERR " + code);
                flashTimer.restart();
            });
            root.lastEditKey = "";
            root.editValue = "";
            return;
        }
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

    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: W.get(apiBase, "/api/desktop/state", function (d) {
            if (!d || !d.panels) return;
            var p = d.panels[screenName];
            if (p && order.indexOf(p) !== -1 && p !== panelId) { panelId = p; lastComposer = ""; }
        })
    }
    Timer {
        interval: 250; running: true; repeat: true
        onTriggered: W.get(apiBase, "/api/desktop/focus?tab=" + panelId + "&light=1", function (d) { root.applyFocus(d); })
    }
    Timer { id: flashTimer; interval: 2000; onTriggered: root.flash = "" }

    fullRepresentation: RowLayout {
        spacing: 6

        Rectangle {
            Layout.fillWidth: true
            Layout.minimumWidth: 140
            Layout.preferredHeight: root.fieldH
            Layout.minimumHeight: root.fieldH
            Layout.maximumHeight: root.fieldH
            Layout.alignment: Qt.AlignVCenter
            radius: 5
            color: "#0d0809"
            border.width: 1
            border.color: "#2a0f13"

            C.TextField {
                id: input
                anchors.fill: parent
                anchors.margins: 2
                placeholderText: root.panelId === "console" ? "message opencode…" : root.panelId === "goal" ? "set goal…" : (root.panelId === "projects" && root.editField ? ("edit " + root.editField + "… (type + SEND)") : "message Warden…")
                color: "#f2e9ea"
                placeholderTextColor: "#8a5a5f"
                font.family: "monospace"
                font.pixelSize: Math.round(15 * root.fs)
                background: Item {}
                Component.onCompleted: root.inputField = input
                Keys.onReturnPressed: root.say()
                Keys.onEnterPressed: root.say()
            }
        }

        C.Button {
            text: root.flash || "SEND"
            font.family: "monospace"
            font.pixelSize: Math.round(13 * root.fs)
            Layout.preferredHeight: root.fieldH
            Layout.minimumHeight: root.fieldH
            Layout.maximumHeight: root.fieldH
            Layout.alignment: Qt.AlignVCenter
            onClicked: root.say()
        }
    }
}
