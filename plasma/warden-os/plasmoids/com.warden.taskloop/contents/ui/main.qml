import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as C
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore

// Warden Task Loop — start/stop + status + a small goal override input.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string red: "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"
    readonly property string bg: "#0d0809"

    property bool serverEnabled: false
    property string phase: "idle"
    property int openCount: 0
    property string currentTitle: ""
    property bool awaitingInput: false
    property bool haveCfg: false
    property bool toggling: false
    property bool savingGoal: false
    property string serverGoal: ""
    property bool editingGoal: false
    property string flash: ""
    property var goalField: null

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 300
    implicitHeight: 96

    Timer { id: flashTimer; interval: 1800; onTriggered: root.flash = "" }
    Timer { id: pollTimer; interval: 2000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refresh() }

    function refresh() {
        var xhr = new XMLHttpRequest();
        xhr.open("GET", root.apiBase + "/api/task-loop");
        xhr.timeout = 5000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            if (xhr.status < 200 || xhr.status >= 400) return;
            var d = null;
            try { d = JSON.parse(xhr.responseText); } catch (e) { return; }
            if (!d) return;
            root.serverEnabled = !!d.enabled;
            root.phase = String(d.phase || "idle");
            root.openCount = Number(d.openCount) || 0;
            root.awaitingInput = !!d.awaitingInput;
            root.serverGoal = String(d.goal || "");
            var cur = d.inProgress || d.nextTask;
            root.currentTitle = cur && cur.title ? String(cur.title) : "";
            root.haveCfg = true;
            if (root.goalField && !root.goalField.activeFocus && !root.editingGoal) {
                root.goalField.text = root.serverGoal;
            }
        };
        xhr.send();
    }

    function toggle() {
        if (root.toggling) return;
        root.toggling = true;
        var next = !root.serverEnabled;
        var xhr = new XMLHttpRequest();
        xhr.open("POST", root.apiBase + "/api/task-loop");
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.timeout = 8000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            root.toggling = false;
            if (xhr.status >= 200 && xhr.status < 400) {
                root.serverEnabled = next;
                root.flash = next ? "STARTED" : "STOPPED";
            } else {
                root.flash = "ERR " + xhr.status;
            }
            flashTimer.restart();
            root.refresh();
        };
        xhr.send(JSON.stringify({ enabled: next }));
    }

    function saveGoal() {
        if (root.savingGoal) return;
        var val = root.goalField ? String(root.goalField.text || "") : root.serverGoal;
        root.savingGoal = true;
        var xhr = new XMLHttpRequest();
        xhr.open("POST", root.apiBase + "/api/task-loop");
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.timeout = 8000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            root.savingGoal = false;
            if (xhr.status >= 200 && xhr.status < 400) {
                root.flash = "GOAL SET";
                root.editingGoal = false;
                root.serverGoal = val;
            } else {
                root.flash = "ERR " + xhr.status;
            }
            flashTimer.restart();
            root.refresh();
        };
        xhr.send(JSON.stringify({ goal: val }));
    }

    function statusLabel() {
        if (!root.serverEnabled && !root.awaitingInput) return "OFF";
        if (root.awaitingInput || root.phase === "awaiting_input") return "NEEDS INPUT";
        if (root.phase === "planning") return "PLANNING";
        if (root.phase === "executing" || root.phase === "testing") return "WORKING";
        if (root.phase === "idle") return root.openCount > 0 ? "IDLE" : "DONE";
        return String(root.phase || "").toUpperCase();
    }

    function detailLabel() {
        if (root.flash.length > 0) return root.flash;
        if (root.awaitingInput || root.phase === "awaiting_input") return "reply in chat";
        if (root.openCount === 0) return "no open tasks";
        if (root.currentTitle) return root.currentTitle;
        return root.openCount + " open";
    }

    // Pill with a top status row and a bottom goal field.
    component Pill: Rectangle {
        id: pill
        radius: 8
        color: root.bg
        border.width: 1
        border.color: root.serverEnabled ? root.red : root.border
        implicitWidth: 300
        implicitHeight: 96

        ColumnLayout {
            anchors.fill: parent
            anchors.leftMargin: 10
            anchors.rightMargin: 8
            anchors.topMargin: 8
            anchors.bottomMargin: 8
            spacing: 6

            RowLayout {
                Layout.fillWidth: true
                spacing: 8

                Rectangle {
                    width: 8
                    height: 8
                    radius: 4
                    color: root.awaitingInput ? root.ember : (root.serverEnabled ? root.red : "#5a3d41")
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 0
                    RowLayout {
                        spacing: 6
                        Text {
                            text: "TASK LOOP"
                            color: root.red
                            font.family: "monospace"
                            font.pixelSize: 11
                            font.bold: true
                            font.letterSpacing: 1
                        }
                        Text {
                            text: root.statusLabel()
                            color: root.serverEnabled ? root.ember : root.dim
                            font.family: "monospace"
                            font.pixelSize: 10
                            font.bold: true
                        }
                    }
                    Text {
                        Layout.fillWidth: true
                        text: root.detailLabel()
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 10
                        elide: Text.ElideRight
                    }
                }

                C.Button {
                    text: root.serverEnabled ? "STOP" : "START"
                    implicitWidth: 52
                    implicitHeight: 26
                    font.family: "monospace"
                    font.pixelSize: 11
                    font.bold: true
                    onClicked: root.toggle()
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 4

                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 30
                    radius: 5
                    color: "#070405"
                    border.width: 1
                    border.color: goalEdit.activeFocus ? root.red : root.border

                    C.TextField {
                        id: goalEdit
                        anchors.fill: parent
                        anchors.margins: 2
                        topPadding: 0
                        bottomPadding: 0
                        leftPadding: 4
                        rightPadding: 4
                        verticalAlignment: TextInput.AlignVCenter
                        placeholderText: "goal override (blank = finish tasks)"
                        placeholderTextColor: root.dim
                        color: root.text
                        font.family: "monospace"
                        font.pixelSize: 10
                        background: Item {}
                        Component.onCompleted: {
                            root.goalField = goalEdit;
                            goalEdit.text = root.serverGoal;
                        }
                        onActiveFocusChanged: if (activeFocus) root.editingGoal = true
                        onTextChanged: if (activeFocus) root.editingGoal = true
                        Keys.onReturnPressed: root.saveGoal()
                        Keys.onEnterPressed: root.saveGoal()
                    }
                }

                C.Button {
                    text: "SET"
                    implicitWidth: 40
                    implicitHeight: 30
                    font.family: "monospace"
                    font.pixelSize: 10
                    font.bold: true
                    onClicked: root.saveGoal()
                }
            }
        }
    }

    fullRepresentation: Item {
        implicitWidth: 300
        implicitHeight: 96
        Pill { anchors.fill: parent }
    }

    compactRepresentation: MouseArea {
        id: compact
        implicitWidth: 176
        implicitHeight: 28
        onClicked: root.toggle()
        Rectangle {
            anchors.fill: parent
            radius: 5
            color: root.bg
            border.width: 1
            border.color: root.serverEnabled ? root.red : root.border
            RowLayout {
                anchors.centerIn: parent
                spacing: 5
                Rectangle {
                    width: 6
                    height: 6
                    radius: 3
                    color: root.awaitingInput ? root.ember : (root.serverEnabled ? root.red : "#5a3d41")
                }
                Text {
                    text: "TASK LOOP " + root.statusLabel()
                    color: root.text
                    font.family: "monospace"
                    font.pixelSize: 11
                }
            }
        }
    }
}
