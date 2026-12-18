import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as C
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore

// Warden Task Loop — start/stop + status (goal override removed; moot).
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
    property int reviewCount: 0
    property string currentTitle: ""
    property bool awaitingInput: false
    property bool haveCfg: false
    property bool toggling: false
    property string flash: ""
    // Plan model routing is automated: Vulkan authors the plan, Atlas executes.
    // No manual model toggle — see /api/plan-mode (automated: true).

    preferredRepresentation: fullRepresentation
    Layout.minimumWidth: 220
    Layout.minimumHeight: 32
    Layout.preferredHeight: 54
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 300
    implicitHeight: 44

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
            root.reviewCount = Number(d.reviewCount) || 0;
            root.awaitingInput = !!d.awaitingInput;
            var cur = d.inProgress || d.nextTask;
            root.currentTitle = cur && cur.title ? String(cur.title) : "";
            root.haveCfg = true;
        };
        xhr.send();
    }

    function toggleLoop() {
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
        xhr.ontimeout = function () {
            root.toggling = false;
            root.flash = "TIMEOUT";
            flashTimer.restart();
        };
        xhr.onerror = function () {
            root.toggling = false;
            root.flash = "NETWORK ERROR";
            flashTimer.restart();
        };
        xhr.send(JSON.stringify({ enabled: next }));
    }

    function statusLabel() {
        if (!root.serverEnabled && !root.awaitingInput) return "OFF";
        if (root.awaitingInput || root.phase === "awaiting_input") return "NEEDS INPUT";
        if (root.phase === "planning") return "PLANNING";
        if (root.phase === "executing" || root.phase === "testing") return "WORKING";
        if (root.phase === "idle") {
            if (root.openCount > 0 && root.reviewCount === root.openCount) return "REVIEW";
            return root.openCount > 0 ? "IDLE" : "DONE";
        }
        return String(root.phase || "").toUpperCase();
    }

    function detailLabel() {
        if (root.flash.length > 0) return root.flash;
        if (root.awaitingInput || root.phase === "awaiting_input") return "reply in chat";
        if (root.openCount === 0) return "no open tasks";
        if (root.currentTitle) return root.currentTitle;
        if (root.reviewCount > 0 && root.reviewCount === root.openCount) return root.reviewCount + " awaiting review";
        return root.openCount + " open";
    }

    // Pill with a status row and START/STOP button.
    component Pill: Rectangle {
        id: pill
        radius: 8
        color: root.bg
        border.width: 1
        border.color: root.serverEnabled ? root.red : root.border
        implicitWidth: 300
        implicitHeight: 44

        ColumnLayout {
            anchors.fill: parent
            anchors.leftMargin: 10
            anchors.rightMargin: 8
            anchors.topMargin: 4
            anchors.bottomMargin: 4
            spacing: 0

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
                            font.pixelSize: 12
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
                    implicitWidth: 50
                    implicitHeight: 24
                    font.family: "monospace"
                    font.pixelSize: 10
                    font.bold: true
                    onClicked: root.toggleLoop()
                }
            }

        }
    }

    fullRepresentation: Item {
        implicitWidth: 300
        implicitHeight: 44
        Layout.minimumWidth: 220
        Layout.minimumHeight: 36
        Layout.preferredWidth: 300
        Layout.preferredHeight: 54
        Pill { anchors.fill: parent }
    }

    compactRepresentation: MouseArea {
        id: compact
        implicitWidth: 176
        implicitHeight: 28
        onClicked: root.toggleLoop()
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
