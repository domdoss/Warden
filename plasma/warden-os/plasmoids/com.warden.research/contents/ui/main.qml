import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as C
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore

// Warden Deep Research — start a run (topic + START) and watch the pipeline.
// Pipeline: clarify -> plan -> fan-out -> gap review -> write -> report.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string red: "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"
    readonly property string bg: "#0d0809"

    property bool running: false
    property string phase: "idle"
    property string activeQuery: ""
    property string reportPath: ""
    property string errorText: ""
    property bool busy: false
    property string flash: ""

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 320
    implicitHeight: 64

    Timer { id: flashTimer; interval: 2200; onTriggered: root.flash = "" }
    Timer { id: pollTimer; interval: 2500; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refresh() }

    function refresh() {
        var xhr = new XMLHttpRequest();
        xhr.open("GET", root.apiBase + "/api/research-mode");
        xhr.timeout = 5000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            if (xhr.status < 200 || xhr.status >= 400) return;
            var d = null;
            try { d = JSON.parse(xhr.responseText); } catch (e) { return; }
            if (!d) return;
            root.running = !!d.running;
            root.phase = String(d.phase || "idle");
            root.activeQuery = String(d.query || "");
            root.reportPath = String(d.reportPath || "");
            root.errorText = String(d.error || "");
        };
        xhr.send();
    }

    function startRun() {
        if (root.busy) return;
        var q = queryField.text.trim();
        if (q.length < 4) { root.flash = "ENTER QUERY"; flashTimer.restart(); return; }
        root.busy = true;
        var xhr = new XMLHttpRequest();
        xhr.open("POST", root.apiBase + "/api/research-mode");
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.timeout = 8000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            root.busy = false;
            if (xhr.status >= 200 && xhr.status < 400) {
                root.flash = "STARTED";
                root.refresh();
            } else {
                root.flash = "ERR " + xhr.status;
            }
            flashTimer.restart();
        };
        xhr.ontimeout = function () { root.busy = false; root.flash = "TIMEOUT"; flashTimer.restart(); };
        xhr.onerror = function () { root.busy = false; root.flash = "NETWORK ERROR"; flashTimer.restart(); };
        xhr.send(JSON.stringify({ enabled: true, query: q }));
    }

    function statusLabel() {
        if (!root.running && root.phase === "idle") return "IDLE";
        if (root.phase === "done") return "DONE";
        if (root.phase === "error") return "ERROR";
        return String(root.phase || "idle").toUpperCase();
    }

    function detailLabel() {
        if (root.flash.length > 0) return root.flash;
        if (root.phase === "error" && root.errorText) return root.errorText;
        if (root.running && root.activeQuery) return root.activeQuery;
        if (root.phase === "done" && root.reportPath) return root.reportPath;
        return "enter a topic and START";
    }

    fullRepresentation: Item {
        implicitWidth: 320
        implicitHeight: 64

        Rectangle {
            anchors.fill: parent
            radius: 8
            color: root.bg
            border.width: 1
            border.color: root.running ? root.ember : root.border

            ColumnLayout {
                anchors.fill: parent
                anchors.leftMargin: 10
                anchors.rightMargin: 8
                anchors.topMargin: 5
                anchors.bottomMargin: 5
                spacing: 3

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 6

                    Rectangle {
                        width: 8; height: 8; radius: 4
                        color: root.running ? root.ember : (root.phase === "done" ? root.red : "#5a3d41")
                    }
                    Text {
                        text: "DEEP RESEARCH"
                        color: root.red
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.bold: true
                        font.letterSpacing: 1
                    }
                    Text {
                        text: root.statusLabel()
                        color: root.running ? root.ember : root.dim
                        font.family: "monospace"
                        font.pixelSize: 10
                        font.bold: true
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        Layout.fillWidth: true
                        Layout.maximumWidth: 150
                        horizontalAlignment: Text.AlignRight
                        text: root.detailLabel()
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 9
                        elide: Text.ElideRight
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 6

                    C.TextField {
                        id: queryField
                        Layout.fillWidth: true
                        Layout.preferredHeight: 24
                        placeholderText: "research question…"
                        color: root.text
                        font.family: "monospace"
                        font.pixelSize: 10
                        enabled: !root.running
                        onAccepted: root.startRun()
                    }

                    C.Button {
                        text: "START"
                        implicitWidth: 54
                        implicitHeight: 24
                        font.family: "monospace"
                        font.pixelSize: 10
                        font.bold: true
                        enabled: !root.running && !root.busy
                        onClicked: root.startRun()
                    }
                }
            }
        }
    }

    compactRepresentation: MouseArea {
        implicitWidth: 176
        implicitHeight: 28
        onClicked: root.refresh()
        Rectangle {
            anchors.fill: parent
            radius: 5
            color: root.bg
            border.width: 1
            border.color: root.running ? root.ember : root.border
            RowLayout {
                anchors.centerIn: parent
                spacing: 5
                Rectangle {
                    width: 6; height: 6; radius: 3
                    color: root.running ? root.ember : "#5a3d41"
                }
                Text {
                    text: "RESEARCH " + root.statusLabel()
                    color: root.text
                    font.family: "monospace"
                    font.pixelSize: 11
                }
            }
        }
    }
}
