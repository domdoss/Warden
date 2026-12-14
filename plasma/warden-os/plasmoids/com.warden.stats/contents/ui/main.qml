import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as C
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import "js/warden.js" as W

// Warden Stats — one widget, the live host readout. Sits in the taskbar.
// It shows dashes instead of a number when the feed goes stale, so nothing on
// this bar is ever a frozen lie.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"

    property var tel: ({})
    property double stamp: 0        // ms of the last good poll
    property double now: Date.now()

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    implicitWidth: 190
    implicitHeight: 34

    // 9s: three missed polls at 2.5s. Past that we stop claiming to know.
    readonly property bool live: stamp > 0 && (now - stamp) < 9000

    readonly property string cpuText: {
        if (!live) return "–";
        if (root.tel.host && root.tel.host.load) return Number(root.tel.host.load[0]).toFixed(2);
        return "–";
    }
    readonly property string memText: {
        if (!live) return "–";
        var m = root.tel.host && root.tel.host.mem;
        if (m && m.total) return Math.round(m.used / m.total * 100) + "%";
        return "–";
    }
    readonly property string botsText: {
        if (!live) return "–";
        if (root.tel.bots) return "" + root.tel.bots.length;
        return "–";
    }

    Timer {
        interval: 2500; running: true; repeat: true; triggeredOnStart: true
        onTriggered: W.get(root.apiBase, "/api/telemetry", function (d) {
            if (d && d.host) { root.tel = d; root.stamp = Date.now(); }
        })
    }
    Timer {
        interval: 1000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: root.now = Date.now()
    }

    fullRepresentation: RowLayout {
        spacing: 4

        Repeater {
            model: [
                { k: "CPU", v: root.cpuText, tip: "Host CPU load" },
                { k: "MEM", v: root.memText, tip: "Memory in use" },
                { k: "BOTS", v: root.botsText, tip: "Cloud bots online" }
            ]

            Rectangle {
                Layout.alignment: Qt.AlignVCenter
                Layout.preferredWidth: 58
                Layout.preferredHeight: Math.max(22, Math.min(34, root.height - 8))
                radius: 4
                color: "#0d0708"
                border.width: 1
                border.color: root.live ? "#2a0f13" : "#4a2028"

                ColumnLayout {
                    anchors.centerIn: parent
                    spacing: -2
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: modelData.k
                        color: "#8a5a5f"
                        font.family: "monospace"
                        font.pixelSize: 9
                        font.letterSpacing: 1
                    }
                    Text {
                        Layout.alignment: Qt.AlignHCenter
                        text: modelData.v
                        color: root.live ? "#ff7a45" : "#6d4548"
                        font.family: "monospace"
                        font.pixelSize: 13
                        font.bold: true
                    }
                }

                HoverHandler { id: chipHover }
                C.ToolTip {
                    visible: chipHover.hovered
                    delay: 350
                    text: root.live ? modelData.tip : modelData.tip + " — feed stale"
                }
            }
        }
    }
}
