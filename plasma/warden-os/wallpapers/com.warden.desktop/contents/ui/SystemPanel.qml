import QtQuick
import QtQuick.Layouts

Item {
    id: root
    property string apiBase: ""

    ColumnLayout {
        anchors.fill: parent
        spacing: 10
        TelemetryPanel {
            Layout.fillWidth: true
            Layout.fillHeight: true
            apiBase: root.apiBase
        }
        ServicesPanel {
            Layout.fillWidth: true
            Layout.fillHeight: true
            apiBase: root.apiBase
        }
    }
}
