import QtQuick
import org.kde.plasma.plasmoid

PlasmoidItem {
    id: root
    preferredRepresentation: fullRepresentation
    implicitWidth: 300
    implicitHeight: 300

    fullRepresentation: Item {
        implicitWidth: 300
        implicitHeight: 300
        Rectangle {
            anchors.fill: parent
            color: "#d9b98a"
            Text {
                anchors.centerIn: parent
                text: "WARDEN ORB"
                color: "#2a1a10"
                font.pixelSize: 18
            }
        }
    }
}
