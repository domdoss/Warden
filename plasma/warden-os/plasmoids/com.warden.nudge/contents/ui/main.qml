import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as C
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore

// Warden Nudge Loop — set the standing goal for the large chain and the interval
// at which the agent-runner injects it into Warden's live prompt.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string red: "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"
    readonly property string bg: "#0d0809"

    // Component-scoped ids live inside fullRepresentation; hold references here
    // so root-level functions can read/update the fields.
    property var goalField: null
    property var intervalInput: null
    property var enableControl: null

    property string serverGoal: ""
    property int serverInterval: 5
    property bool serverEnabled: false
    property string lastInjectedAt: ""
    property bool haveCfg: false
    property bool saving: false
    property string flash: ""
    property double nowMs: Date.now()
    property bool editing: false
    property bool suppressToggle: false

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 420
    implicitHeight: 330

    Timer { id: flashTimer; interval: 2200; onTriggered: root.flash = "" }
    Timer { id: clockTimer; interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.nowMs = Date.now() }
    Timer { id: loadTimer; interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.loadCfg() }

    function loadCfg() {
        var xhr = new XMLHttpRequest();
        xhr.open("GET", root.apiBase + "/api/goal-heartbeat");
        xhr.timeout = 5000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            if (xhr.status < 200 || xhr.status >= 400) return;
            var d = null;
            try { d = JSON.parse(xhr.responseText); } catch (e) { return; }
            if (!d) return;
            root.serverGoal = String(d.goal || "");
            root.serverInterval = Math.max(1, Math.round(Number(d.intervalMinutes) || 5));
            root.serverEnabled = !!d.enabled;
            root.lastInjectedAt = d.lastInjectedAt ? String(d.lastInjectedAt) : "";
            root.haveCfg = true;
            if (!root.editing && root.goalField && !root.goalField.activeFocus)
                root.goalField.text = root.serverGoal;
            if (!root.editing && root.intervalInput && !root.intervalInput.activeFocus)
                root.intervalInput.text = String(root.serverInterval);
            if (!root.editing && root.enableControl) {
                root.suppressToggle = true;
                root.enableControl.checked = root.serverEnabled;
                root.suppressToggle = false;
            }
        };
        xhr.send();
    }

    function saveCfg() {
        if (root.saving) return;
        var goalVal = root.goalField ? String(root.goalField.text || "") : root.serverGoal;
        var ivVal = root.intervalInput ? parseInt(String(root.intervalInput.text || "").trim(), 10) : root.serverInterval;
        if (!isFinite(ivVal) || ivVal < 1) ivVal = 5;
        if (ivVal > 1440) ivVal = 1440;
        var enabledVal = root.enableControl ? !!root.enableControl.checked : root.serverEnabled;
        root.saving = true;
        var xhr = new XMLHttpRequest();
        xhr.open("POST", root.apiBase + "/api/goal-heartbeat");
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.timeout = 8000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            root.saving = false;
            if (xhr.status >= 200 && xhr.status < 400) {
                root.flash = "SAVED";
                root.editing = false;
                root.loadCfg();
            } else {
                root.flash = "ERR " + xhr.status;
            }
            flashTimer.restart();
        };
        xhr.send(JSON.stringify({
            goal: goalVal,
            intervalMinutes: ivVal,
            enabled: enabledVal
        }));
    }

    function setInterval(mins) {
        if (root.intervalInput) root.intervalInput.text = String(mins);
        root.editing = true;
    }

    function ago(iso) {
        if (!iso) return "never";
        var t = Date.parse(iso);
        if (isNaN(t)) return "never";
        var d = Math.max(0, (root.nowMs - t) / 1000);
        if (d < 60) return Math.round(d) + "s ago";
        if (d < 3600) return Math.round(d / 60) + "m ago";
        if (d < 86400) return Math.round(d / 3600) + "h ago";
        return Math.round(d / 86400) + "d ago";
    }

    function nextIn() {
        if (!root.lastInjectedAt) return "next on first turn";
        var t = Date.parse(root.lastInjectedAt);
        if (isNaN(t)) return "";
        var due = t + root.serverInterval * 60000;
        var d = (due - root.nowMs) / 1000;
        if (d <= 0) return "due on next turn";
        if (d < 60) return "next in " + Math.round(d) + "s";
        return "next in " + Math.round(d / 60) + "m";
    }

    fullRepresentation: Item {
        id: fullRoot
        implicitWidth: 420
        implicitHeight: 330
        Component.onCompleted: root.loadCfg()

        Rectangle {
            anchors.fill: parent
            radius: 14
            color: root.bg
            border.width: 1
            border.color: root.border

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 14
                spacing: 8

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Rectangle {
                        width: 8
                        height: 8
                        radius: 4
                        color: root.serverEnabled ? root.red : "#5a3d41"
                    }
                    Text {
                        text: "WARDEN · NUDGE LOOP"
                        color: root.red
                        font.family: "monospace"
                        font.pixelSize: 13
                        font.bold: true
                        font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: root.serverEnabled ? "ON" : "OFF"
                        color: root.serverEnabled ? root.ember : root.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                        font.bold: true
                    }
                    C.Switch {
                        id: enableSwitch
                        checked: root.serverEnabled
                        onToggled: {
                            if (root.suppressToggle) return;
                            root.editing = true;
                            root.serverEnabled = checked;
                            root.saveCfg();
                        }
                        Component.onCompleted: root.enableControl = enableSwitch
                    }
                }

                Text {
                    Layout.fillWidth: true
                    text: "task loop · finish open tasks (do → test → mark complete → next) · nudge every " + root.serverInterval + " min"
                    color: root.dim
                    font.family: "monospace"
                    font.pixelSize: 11
                    wrapMode: Text.Wrap
                }

                Text {
                    text: "GOAL"
                    color: root.red
                    font.family: "monospace"
                    font.pixelSize: 11
                    font.bold: true
                    font.letterSpacing: 2
                }

                Rectangle {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    Layout.minimumHeight: 90
                    radius: 6
                    color: "#070405"
                    border.width: 1
                    border.color: goalArea.activeFocus ? root.red : root.border

                    C.TextArea {
                        id: goalArea
                        anchors.fill: parent
                        anchors.margins: 6
                        wrapMode: TextEdit.Wrap
                        color: root.text
                        placeholderText: "Optional goal override. Blank = finish the open work tasks: do → test → mark complete → next"
                        placeholderTextColor: root.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                        background: Item {}
                        Component.onCompleted: root.goalField = goalArea
                        onActiveFocusChanged: if (activeFocus) root.editing = true
                        onTextChanged: if (activeFocus) root.editing = true
                        Keys.onPressed: {
                            if ((event.key === Qt.Key_Return || event.key === Qt.Key_Enter)
                                    && (event.modifiers & Qt.ControlModifier)) {
                                root.saveCfg();
                                event.accepted = true;
                            }
                        }
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 6
                    Text {
                        text: "EVERY"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        font.letterSpacing: 1
                    }
                    Rectangle {
                        width: 56
                        height: 30
                        radius: 5
                        color: "#070405"
                        border.width: 1
                        border.color: intervalField.activeFocus ? root.red : root.border
                        C.TextField {
                            id: intervalField
                            anchors.fill: parent
                            horizontalAlignment: TextInput.AlignHCenter
                            color: root.text
                            font.family: "monospace"
                            font.pixelSize: 14
                            background: Item {}
                            validator: IntValidator { bottom: 1; top: 1440 }
                            Component.onCompleted: root.intervalInput = intervalField
                            onActiveFocusChanged: if (activeFocus) root.editing = true
                            onTextChanged: if (activeFocus) root.editing = true
                            Keys.onReturnPressed: root.saveCfg()
                            Keys.onEnterPressed: root.saveCfg()
                        }
                    }
                    Text {
                        text: "MIN"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        font.letterSpacing: 1
                    }
                    Item { Layout.fillWidth: true }
                    Repeater {
                        model: [1, 5, 10, 15, 30, 60]
                        C.Button {
                            text: String(modelData)
                            flat: true
                            implicitWidth: 30
                            implicitHeight: 26
                            font.family: "monospace"
                            font.pixelSize: 11
                            onClicked: root.setInterval(modelData)
                        }
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Text {
                        Layout.fillWidth: true
                        text: root.lastInjectedAt
                            ? ("last check-in " + root.ago(root.lastInjectedAt) + " · " + root.nextIn())
                            : "no check-in yet"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        elide: Text.ElideRight
                    }
                    Text {
                        visible: root.flash.length > 0
                        text: root.flash
                        color: root.ember
                        font.family: "monospace"
                        font.pixelSize: 11
                        font.bold: true
                    }
                    C.Button {
                        text: root.saving ? "SAVING…" : "SET NUDGE"
                        enabled: !root.saving
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.bold: true
                        Layout.preferredHeight: 32
                        onClicked: root.saveCfg()
                    }
                }
            }
        }
    }

    compactRepresentation: MouseArea {
        id: compact
        implicitWidth: compactLabel.implicitWidth + 20
        implicitHeight: 28
        onClicked: root.expanded = !root.expanded
        Rectangle {
            anchors.fill: parent
            radius: 5
            color: root.bg
            border.width: 1
            border.color: root.border
            RowLayout {
                anchors.centerIn: parent
                spacing: 5
                Rectangle {
                    width: 6
                    height: 6
                    radius: 3
                    color: root.serverEnabled ? root.red : "#5a3d41"
                }
                Text {
                    id: compactLabel
                    text: "NUDGE"
                    color: root.text
                    font.family: "monospace"
                    font.pixelSize: 11
                }
            }
        }
    }
}
