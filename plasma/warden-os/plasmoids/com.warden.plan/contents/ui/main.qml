import QtQuick
import QtQuick.Layouts
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore

// Warden Plan Mode — PLAN toggle (red = normal, yellow = plan mode).
// Model routing is automated: Vulkan authors the plan, Atlas executes (no
// manual model toggle).
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string red: "#ff2f3c"
    readonly property string yellow: "#ffcc33"
    readonly property string dim: "#bda6a9"
    readonly property string bg: "#0d0809"
    readonly property string border: "#2a0f13"
    readonly property color accent: planMode ? yellow : red

    property bool planMode: false
    property bool busy: false

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 132
    implicitHeight: 44

    Timer {
        id: pollTimer
        interval: 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: root.refresh()
    }

    function applyState(d) {
        if (!d) return;
        root.planMode = !!d.enabled;
    }

    function refresh() {
        var xhr = new XMLHttpRequest();
        xhr.open("GET", root.apiBase + "/api/plan-mode");
        xhr.timeout = 5000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            if (xhr.status < 200 || xhr.status >= 400) return;
            try { root.applyState(JSON.parse(xhr.responseText)); } catch (e) { /* ignore */ }
        };
        xhr.send();
    }

    function togglePlanMode() {
        if (root.busy) return;
        root.busy = true;
        var xhr = new XMLHttpRequest();
        xhr.open("POST", root.apiBase + "/api/plan-mode");
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.timeout = 8000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            root.busy = false;
            if (xhr.status >= 200 && xhr.status < 400) {
                try { root.applyState(JSON.parse(xhr.responseText)); }
                catch (e) { root.planMode = !root.planMode; }
            }
        };
        xhr.ontimeout = function () { root.busy = false; };
        xhr.onerror = function () { root.busy = false; };
        xhr.send(JSON.stringify({ toggle: true }));
    }

    component PlanButton: Rectangle {
        id: btn
        radius: 8
        color: root.planMode ? "#1a1408" : root.bg
        border.width: 1
        border.color: root.accent
        implicitWidth: 132
        implicitHeight: 44

        RowLayout {
            anchors.centerIn: parent
            spacing: 7
            Rectangle {
                width: 8
                height: 8
                radius: 4
                color: root.accent
            }
            Text {
                text: "TASK MODE"
                color: root.accent
                font.family: "monospace"
                font.pixelSize: 12
                font.bold: true
                font.letterSpacing: 2
            }
        }

        MouseArea {
            anchors.fill: parent
            hoverEnabled: true
            onClicked: root.togglePlanMode()
        }
    }

    fullRepresentation: Item {
        implicitWidth: 132
        implicitHeight: 44
        PlanButton { anchors.fill: parent }
    }

    compactRepresentation: Item {
        implicitWidth: 132
        implicitHeight: 44
        PlanButton { anchors.fill: parent }
    }
}
