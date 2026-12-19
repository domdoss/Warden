import QtQuick
import QtQuick.Window
import QtQuick.Layouts
import QtQuick.Effects
import QtQuick.Controls as C
import org.kde.kirigami as Kirigami
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import "js/warden.js" as W

// Warden Tabs — one widget, one job: pick the page. Square tiles only, so the
// bar reads like a taskbar; the name appears on hover and in the tooltip.
PlasmoidItem {
    id: root

    readonly property string apiBase: "http://127.0.0.1:3200"
    readonly property string screenName: (Screen && Screen.name) ? Screen.name : "display"

    readonly property var order: [
        "voice", "chat", "system", "agents", "bots", "memory",
        "automations", "calendar", "projects", "goal", "console"
    ]
    readonly property var labels: ({
        voice: "VOICE", chat: "CHAT", system: "SYSTEM", agents: "AGENTS", bots: "CLOUD BOTS",
        memory: "MEMORY", automations: "AUTOMATIONS", calendar: "CALENDAR",
        projects: "PROJECTS", goal: "GOAL", console: "OPENCODE"
    })
    readonly property var icons: ({
        voice: "audio-input-microphone", chat: "dialog-messages",
        system: "preferences-system", agents: "system-users",
        bots: "network-workgroup", memory: "drive-harddisk",
        automations: "system-run", calendar: "x-office-calendar",
        projects: "folder-documents", goal: "flag", console: "utilities-terminal"
    })

    property string panelId: "chat"
    // A click wins over an in-flight poll — without this the 1.2s state poll
    // can land with the old panel and snap the tab back, so the first click
    // looks ignored and the next one finally sticks.
    property double stickyUntil: 0

    preferredRepresentation: fullRepresentation
    Plasmoid.backgroundHints: PlasmaCore.Types.NoBackground
    // Width must track the tiles exactly: 10 tiles at 30px + 9*2 spacing = 318
    // inside a fixed 300 box made RowLayout squeeze/flicker the last tile.
    implicitWidth: root.order.length * root.tile + Math.max(0, root.order.length - 1) * 2
    implicitHeight: 40

    // Fixed tile size: deriving it from `height` made the row width (and so
    // every widget to its right) jump by a tile whenever the panel re-measured.
    readonly property int tile: 28
    readonly property int glyph: Math.round(tile * 0.6)

    function setPanel(id) {
        panelId = id;
        stickyUntil = Date.now() + 2500;
        W.post(apiBase, "/api/desktop/panel", { screen: screenName, panel: id }, function () {});
    }

    Timer {
        interval: 1200; running: true; repeat: true; triggeredOnStart: true
        onTriggered: {
            if (Date.now() < stickyUntil) return;
            W.get(apiBase, "/api/desktop/state", function (d) {
                if (!d || !d.panels) return;
                var p = d.panels[screenName];
                if (p && order.indexOf(p) !== -1 && p !== panelId) panelId = p;
            });
        }
    }

    fullRepresentation: RowLayout {
        spacing: 2

        Repeater {
            model: root.order

            Rectangle {
                Layout.alignment: Qt.AlignVCenter
                // RowLayout sizes children from their implicit size, not width —
                // without these the tiles collapsed to nothing in the panel.
                implicitWidth: root.tile
                implicitHeight: root.tile
                Layout.preferredWidth: root.tile
                Layout.preferredHeight: root.tile
                radius: Math.max(3, Math.round(root.tile * 0.22))
                color: modelData === root.panelId ? "#2a0d10" : "#120a0b"
                border.width: 1
                border.color: modelData === root.panelId ? "#ff2f3c" : "#2a0f13"

                Kirigami.Icon {
                    anchors.centerIn: parent
                    width: root.glyph
                    height: root.glyph
                    source: root.icons[modelData] || "application-x-executable"
                    layer.enabled: true
                    layer.effect: MultiEffect {
                        colorization: 1.0
                        colorizationColor: modelData === root.panelId ? "#ff7a45" : "#8a5a5f"
                    }
                }

                MouseArea { anchors.fill: parent; onClicked: root.setPanel(modelData) }
                PlasmaCore.ToolTipArea {
                    anchors.fill: parent
                    mainText: root.labels[modelData] || modelData
                }
            }
        }
    }
}
