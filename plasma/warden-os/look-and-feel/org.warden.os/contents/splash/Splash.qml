import QtQuick
import QtQuick.Layouts

// Warden OS splash — the hand-off between SDDM and the desktop.
// Same mark, same palette, same wordmark as the login and the wallpaper.
Rectangle {
    id: root
    color: "#0a0506"

    property int stage

    onStageChanged: {
        if (stage == 2) introAnimation.running = true;
    }

    Image {
        anchors.fill: parent
        source: "bg.png"
        fillMode: Image.PreserveAspectCrop
        asynchronous: true
    }

    Item {
        id: content
        anchors.fill: parent
        opacity: 0

        ColumnLayout {
            anchors.centerIn: parent
            spacing: 18

            Image {
                Layout.alignment: Qt.AlignHCenter
                source: "mark.png"
                sourceSize.width: 148
                sourceSize.height: 148
                smooth: true

                SequentialAnimation on scale {
                    running: true
                    loops: Animation.Infinite
                    NumberAnimation { from: 0.96; to: 1.04; duration: 1400; easing.type: Easing.InOutSine }
                    NumberAnimation { from: 1.04; to: 0.96; duration: 1400; easing.type: Easing.InOutSine }
                }
            }

            Image {
                Layout.alignment: Qt.AlignHCenter
                source: "wordmark.png"
                sourceSize.height: 26
                smooth: true
            }

            // progress ticks — stage 0..6
            Row {
                Layout.alignment: Qt.AlignHCenter
                spacing: 6
                Repeater {
                    model: 6
                    Rectangle {
                        width: 18
                        height: 4
                        radius: 2
                        color: index < root.stage ? "#ff7a45" : "#2a0f13"
                        Behavior on color { ColorAnimation { duration: 180 } }
                    }
                }
            }
        }
    }

    ParallelAnimation {
        id: introAnimation
        running: false
        NumberAnimation {
            target: content
            property: "opacity"
            from: 0
            to: 1
            duration: 450
            easing.type: Easing.OutCubic
        }
        NumberAnimation {
            target: content
            property: "scale"
            from: 0.94
            to: 1
            duration: 650
            easing.type: Easing.OutCubic
        }
    }
}
