import QtQuick

Item {
    id: b
    property real value: 0
    property color accent: "#ff2f3c"
    property color track: "#1c0a0d"
    property real radius: 3

    Rectangle {
        anchors.fill: parent
        radius: b.radius
        color: b.track
    }
    Rectangle {
        width: parent.width * Math.max(0, Math.min(1, b.value))
        height: parent.height
        radius: b.radius
        color: b.accent
    }
}
