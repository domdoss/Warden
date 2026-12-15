import QtQuick
import QtQuick.Layouts

Item {
    id: root
    property string apiBase: ""

    RowLayout {
        anchors.fill: parent
        spacing: 12
        ListPanel {
            Layout.fillWidth: true
            Layout.fillHeight: true
            apiBase: root.apiBase
            panelKind: "imagegen"
        }
        ListPanel {
            Layout.fillWidth: true
            Layout.fillHeight: true
            apiBase: root.apiBase
            panelKind: "video"
        }
    }
}
