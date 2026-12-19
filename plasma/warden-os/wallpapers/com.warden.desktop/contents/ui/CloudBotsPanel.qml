import QtQuick
import QtQuick.Layouts
import "components"
import "js/warden.js" as W

// CLOUD BOTS page: connected bots on the left, the connect packet + encryption
// on the right. The console's ←→ picks the bot whose packet is shown; ↑↓ walk
// the bots, and OK runs NEW / KEY / KILL.
Item {
    id: root
    property string apiBase: ""

    property var bots: []
    property int focusIndex: 0

    readonly property var sel: (bots.length > 0 && focusIndex >= 0 && focusIndex < bots.length) ? bots[focusIndex] : null

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/cloudbot/bots", function (d) {
            if (d && Array.isArray(d.bots)) root.bots = d.bots;
        });
        W.get(apiBase, "/api/desktop/focus?tab=bots", function (d) {
            if (d && typeof d.index === "number" && d.index !== root.focusIndex) root.focusIndex = d.index;
        });
    }
    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refresh() }

    RowLayout {
        anchors.fill: parent
        spacing: 10

        BotsPanel {
            Layout.fillWidth: true
            Layout.fillHeight: true
            apiBase: root.apiBase
        }

        CryptoPanel {
            Layout.fillWidth: true
            Layout.fillHeight: true
            apiBase: root.apiBase
            botId: root.sel ? String(root.sel.id) : ""
            botLabel: root.sel ? String(root.sel.label || root.sel.id) : ""
            botPrefix: root.sel ? String(root.sel.keyPrefix || "") : ""
            botScopes: root.sel && Array.isArray(root.sel.scopes) ? root.sel.scopes : []
            botProfile: root.sel ? (root.sel.profile || null) : null
        }
    }
}
