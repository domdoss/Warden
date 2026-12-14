import QtQuick

Rectangle {
    id: nb

    property string label: ""
    signal clicked()

    implicitWidth: 46
    implicitHeight: 34
    radius: 6
    color: "#160b0d"
    border.width: 1
    border.color: "#2a0f13"

    Text {
        anchors.centerIn: parent
        text: nb.label
        color: "#ff7a45"
        font.family: "monospace"
        font.pixelSize: 14
        font.bold: true
    }

    MouseArea {
        anchors.fill: parent
        onClicked: nb.clicked()
    }
}
