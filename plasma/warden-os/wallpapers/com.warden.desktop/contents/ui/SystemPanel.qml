import QtQuick
import QtQuick.Layouts

Item {
    id: root
    property string apiBase: ""

    ColumnLayout {
        anchors.fill: parent
        spacing: 12
        // Telemetry needs its full stack (GPU row + logs + RAM/LOAD); services
        // takes whatever height is left so nothing spills or clips.
        TelemetryPanel {
            Layout.fillWidth: true
            Layout.preferredHeight: 520
            Layout.minimumHeight: 420
            apiBase: root.apiBase
        }
        ServicesPanel {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.minimumHeight: 180
            apiBase: root.apiBase
        }
    }
}
