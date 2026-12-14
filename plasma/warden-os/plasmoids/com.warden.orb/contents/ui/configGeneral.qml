import QtQuick
import QtQuick.Controls as QQC2
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.plasmoid

Item {
    id: page
    width: childrenRect.width
    height: childrenRect.height

    ColumnLayout {
        spacing: Kirigami.Units.smallSpacing

        Kirigami.FormLayout {
            QQC2.ComboBox {
                Kirigami.FormData.label: "Hologram:"
                model: ["Lattice (sand)", "Instrument (eye)", "Fire Eye", "Wireframe"]
                currentIndex: plasmoid.configuration.variant
                onActivated: plasmoid.configuration.variant = index
            }
        }

        QQC2.CheckBox {
            text: "Click the orb to toggle the microphone"
            checked: plasmoid.configuration.clickToTalk
            onToggled: plasmoid.configuration.clickToTalk = checked
        }
        QQC2.CheckBox {
            text: "Look toward the pointer"
            checked: plasmoid.configuration.gaze
            onToggled: plasmoid.configuration.gaze = checked
        }
    }
}
