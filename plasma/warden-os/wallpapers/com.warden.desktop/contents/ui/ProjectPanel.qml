import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

// PROJECTS — projects on the left, the selected project's tasks on the right.
// The remote driller (↑↓ / OK) works against these same two levels: index is a
// project until you press OK, then it is a task.
Item {
    id: root
    property string apiBase: ""
    property var projects: []
    property var tasks: []
    property var detail: ({})
    property int selIndex: 0
    property int taskIndex: 0
    property int depth: 0
    property var remote: ({})

    readonly property string red: "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    readonly property var selProject: (projects && projects.length > 0 && selIndex >= 0 && selIndex < projects.length) ? projects[selIndex] : null

    function refreshFocus() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=projects", function (d) {
            if (!d) return;
            remote = d;
            depth = d.depth || 0;
            if (depth === 1 && d.projectId) {
                taskIndex = d.index || 0;
            } else {
                selIndex = d.index || 0;
            }
        });
    }

    function refreshProjects() {
        if (!apiBase) return;
        W.get(apiBase, "/api/projects", function (d) {
            if (d && Array.isArray(d.projects)) projects = d.projects;
        });
    }

    function refreshDetail() {
        if (!apiBase) return;
        if (!selProject) { detail = ({}); tasks = []; return; }
        W.get(apiBase, "/api/projects/" + encodeURIComponent(selProject.id), function (d) {
            if (!d || d.error) return;
            detail = d;
            tasks = Array.isArray(d.tasks) ? d.tasks : [];
        });
    }

    onApiBaseChanged: { refreshFocus(); refreshProjects(); refreshDetail(); }
    onSelProjectChanged: refreshDetail()
    Component.onCompleted: { refreshFocus(); refreshProjects(); refreshDetail(); }

    Timer { interval: 2000; running: true; repeat: true; onTriggered: root.refreshFocus() }
    Timer { interval: 5000; running: true; repeat: true; onTriggered: root.refreshProjects() }
    Timer { interval: 3000; running: true; repeat: true; onTriggered: root.refreshDetail() }

    function doneCount() {
        var n = 0;
        for (var i = 0; i < tasks.length; i++) if (tasks[i].status === "completed") n++;
        return n;
    }
    function pct() {
        if (tasks.length === 0) return 0;
        return Math.round(doneCount() * 100 / tasks.length);
    }

    // Cards carry the DB's stored progress, which goes stale when tasks are
    // inserted in bulk; the selected card shows the live task ratio instead.
    function cardPct(i) {
        if (i === selIndex && tasks.length > 0) return pct();
        return Math.max(0, Math.min(100, Number(modelData.progress) || 0));
    }

    RowLayout {
        anchors.fill: parent
        spacing: 10

        // ── projects ────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillHeight: true
            Layout.preferredWidth: Math.max(300, parent.width * 0.36)
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: root.border
            radius: 8

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 10
                spacing: 4

                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "PROJECTS"
                        color: root.red
                        font.family: "monospace"
                        font.pixelSize: 15
                        font.letterSpacing: 2
                        font.bold: true
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: root.projects.length + ""
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 15
                    }
                }

                Rectangle { Layout.fillWidth: true; height: 1; color: root.border }

                ListView {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    spacing: 6
                    model: root.projects
                    delegate: Rectangle {
                        width: ListView.view.width
                        height: 83
                        radius: 10
                        color: index === root.selIndex ? "#1c0a0e" : "#990d0809"
                        border.width: 1
                        border.color: index === root.selIndex ? root.red : root.border
                        Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                        Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                        Rectangle {
                            anchors.left: parent.left
                            anchors.leftMargin: 3
                            anchors.verticalCenter: parent.verticalCenter
                            width: 2
                            height: Math.max(0, parent.height - 18)
                            radius: 1
                            color: root.red
                            opacity: index === root.selIndex ? 0.95 : 0
                            Behavior on opacity { NumberAnimation { duration: 140; easing.type: Easing.OutCubic } }
                        }

                        ColumnLayout {
                            anchors.fill: parent
                            anchors.margins: 7
                            spacing: 3

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 6
                                Text {
                                    text: index === root.selIndex ? "▸" : " "
                                    color: root.red
                                    font.family: "monospace"
                                    font.pixelSize: 15
                                }
                                Text {
                                    Layout.fillWidth: true
                                    text: modelData.name || "project"
                                    color: index === root.selIndex ? root.text : "#d4c0c2"
                                    font.family: "monospace"
                                    font.pixelSize: 17
                                    font.bold: index === root.selIndex
                                    elide: Text.ElideRight
                                }
                                Text {
                                    text: modelData.status || "—"
                                    color: modelData.status === "Completed" ? root.dim : root.ember
                                    font.family: "monospace"
                                    font.pixelSize: 14
                                }
                            }

                            Rectangle {
                                Layout.fillWidth: true
                                height: 3
                                radius: 2
                                color: "#120a0b"
                                Rectangle {
                                    width: parent.width * root.cardPct(index) / 100
                                    height: parent.height
                                    radius: 2
                                    color: root.red
                                }
                            }

                            Text {
                                Layout.fillWidth: true
                                text: (modelData.due_date ? "due " + String(modelData.due_date).slice(0, 10) + "  ·  " : "")
                                      + (root.cardPct(index) + "%")
                                      + (modelData.project_code ? "  ·  " + modelData.project_code : "")
                                color: root.dim
                                font.family: "monospace"
                                font.pixelSize: 14
                                elide: Text.ElideRight
                            }
                        }

                        MouseArea {
                            anchors.fill: parent
                            onClicked: W.post(root.apiBase, "/api/desktop/focus/ok", { tab: "projects" }, function () {});
                        }
                    }

                    Text {
                        anchors.centerIn: parent
                        visible: root.projects.length === 0
                        text: "No projects"
                        color: "#3f2a2d"
                        font.family: "monospace"
                        font.pixelSize: 17
                    }
                }
            }
        }

        // ── selected project's tasks ────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: root.border
            radius: 8

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 12
                spacing: 6

                Text {
                    Layout.fillWidth: true
                    text: root.selProject ? String(root.selProject.name || "").toUpperCase() : "NO PROJECT"
                    color: root.red
                    font.family: "monospace"
                    font.pixelSize: 18
                    font.letterSpacing: 2
                    font.bold: true
                    elide: Text.ElideRight
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 10
                    Text {
                        text: root.selProject ? (root.selProject.status || "—") : "—"
                        color: root.ember
                        font.family: "monospace"
                        font.pixelSize: 15
                    }
                    Text {
                        text: root.doneCount() + " / " + root.tasks.length + " tasks"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 15
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: root.depth === 1 ? "◂ OK = toggle · → BACK" : "OK = open tasks"
                        color: "#9d7e83"
                        font.family: "monospace"
                        font.pixelSize: 14
                    }
                }

                Rectangle {
                    Layout.fillWidth: true
                    height: 4
                    radius: 2
                    color: "#120a0b"
                    Rectangle {
                        width: parent.width * root.pct() / 100
                        height: parent.height
                        radius: 2
                        color: root.ember
                    }
                }

                Text {
                    Layout.fillWidth: true
                    visible: !!(root.selProject && root.selProject.description)
                    text: root.selProject ? String(root.selProject.description || "") : ""
                    color: root.dim
                    font.family: "monospace"
                    font.pixelSize: 15
                    wrapMode: Text.Wrap
                    maximumLineCount: 2
                    elide: Text.ElideRight
                }

                Rectangle { Layout.fillWidth: true; height: 1; color: root.border }

                ListView {
                    id: taskList
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    spacing: 4
                    model: root.tasks
                    delegate: Rectangle {
                        width: taskList.width
                        height: 48
                        radius: 5
                        color: (root.depth === 1 && index === root.taskIndex) ? "#1c0a0e" : "#990d0809"
                        border.width: 1
                        border.color: (root.depth === 1 && index === root.taskIndex) ? root.red : "#2a1a20"
                        Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                        Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                        Rectangle {
                            anchors.left: parent.left
                            anchors.leftMargin: 3
                            anchors.verticalCenter: parent.verticalCenter
                            width: 2
                            height: Math.max(0, parent.height - 18)
                            radius: 1
                            color: root.red
                            opacity: (root.depth === 1 && index === root.taskIndex) ? 0.95 : 0
                            Behavior on opacity { NumberAnimation { duration: 140; easing.type: Easing.OutCubic } }
                        }

                        RowLayout {
                            anchors.fill: parent
                            anchors.leftMargin: 9
                            anchors.rightMargin: 9
                            spacing: 8

                            Rectangle {
                                width: 12; height: 17; radius: 10
                                color: modelData.status === "completed" ? root.red : "transparent"
                                border.width: 1
                                border.color: modelData.status === "completed" ? root.red : "#5a2a2e"
                            }

                            Text {
                                Layout.fillWidth: true
                                text: modelData.title || "task"
                                color: modelData.status === "completed" ? "#9a8388" : root.text
                                font.family: "monospace"
                                font.pixelSize: 16
                                font.strikeout: modelData.status === "completed"
                                elide: Text.ElideRight
                            }

                            Text {
                                text: (modelData.priority || "medium").toUpperCase()
                                color: modelData.priority === "high" ? root.red : root.dim
                                font.family: "monospace"
                                font.pixelSize: 13
                                font.letterSpacing: 1
                            }

                            Text {
                                text: modelData.due_date ? String(modelData.due_date).slice(0, 10) : ""
                                color: root.dim
                                font.family: "monospace"
                                font.pixelSize: 14
                            }
                        }

                        MouseArea {
                            anchors.fill: parent
                            onClicked: {
                                // A single click on a task toggles it through the same
                                // endpoint the compass uses, so both paths agree.
                                if (root.depth !== 1) return;
                                W.post(root.apiBase, "/api/desktop/focus/nav", { tab: "projects", axis: "y", delta: 0 }, function () {});
                            }
                        }
                    }

                    Text {
                        anchors.centerIn: parent
                        visible: root.tasks.length === 0
                        text: root.selProject ? "No tasks in this project yet" : ""
                        color: "#3f2a2d"
                        font.family: "monospace"
                        font.pixelSize: 16
                    }
                }
            }
        }
    }
}
