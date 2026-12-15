import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

// Second at-a-glance rail on VOICE — the people and work side: agents, open
// tasks, projects, cloud bots. Same chunky cards as AtAGlance, different data.
Item {
    id: side
    property string apiBase: ""

    readonly property string red: "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"
    readonly property string cardColor: "#e60d0809"

    property var agents: []
    property var jobs: []
    property var tasks: []
    property int tasksOpen: 0
    property var tasksDone: 0
    property bool loopEnabled: false
    property string loopTask: ""
    property var projects: []
    property var bots: []

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/agents", function (d) {
            if (d && d.agents) side.agents = d.agents.slice(0, 5);
        });
        W.get(apiBase, "/api/work-tasks", function (d) {
            if (!d || !d.tasks) return;
            var open = d.tasks.filter(function (t) {
                return t.status !== "completed" && t.status !== "cancelled" && t.status !== "done";
            });
            side.tasks = open.slice(0, 8);
            side.tasksOpen = open.length;
            side.tasksDone = d.tasks.length - open.length;
        });
        W.get(apiBase, "/api/task-loop", function (d) {
            if (!d) return;
            side.loopEnabled = !!d.enabled;
            var cur = d.inProgress || d.nextTask;
            side.loopTask = cur && cur.title ? String(cur.title) : "";
        });
        W.get(apiBase, "/api/cloudbot/bots", function (d) {
            if (!d || !d.bots) return;
            side.bots = d.bots.filter(function (b) {
                return !b.revoked && String(b.label || "").toLowerCase() !== "warden-seat";
            }).slice(0, 4);
        });
    }

    function agentActive(id) {
        var l = String(id || "").toLowerCase();
        for (var i = 0; i < side.jobs.length; i++) {
            var j = side.jobs[i] || {};
            if (String(j.agent || "").toLowerCase() === l) return true;
        }
        return false;
    }

    Timer {
        interval: 30000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: side.refresh()
    }
    Timer {
        interval: 2000; running: true; repeat: true; triggeredOnStart: true
        onTriggered: if (side.apiBase) W.get(side.apiBase, "/api/status", function (d) {
            side.jobs = (d && d.jobs) ? d.jobs : [];
        })
    }

    component Meter: Item {
        id: m
        property real value: 0
        property color tint: side.ember
        implicitHeight: 4
        Rectangle { anchors.fill: parent; radius: 2; color: "#1a0d10" }
        Rectangle {
            width: parent.width * Math.max(0, Math.min(1, m.value / 100))
            height: parent.height; radius: 2; color: m.tint
        }
    }

    implicitHeight: layout.implicitHeight
    clip: true

    ColumnLayout {
        id: layout
        anchors.fill: parent
        spacing: 10

        // ── AGENTS ─────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            implicitHeight: agentsCol.implicitHeight + 20
            radius: 10
            color: side.cardColor
            border.width: 1
            border.color: side.border
            ColumnLayout {
                id: agentsCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 4
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "AGENTS"
                        color: side.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: side.agents.length + " seats"
                        color: side.dim
                        font.family: "monospace"; font.pixelSize: 11
                    }
                }
                Repeater {
                    model: side.agents
                    Rectangle {
                        Layout.fillWidth: true
                        implicitHeight: 34
                        radius: 6
                        color: side.agentActive(modelData.id) ? "#241013" : "#120a0b"
                        border.width: 1
                        border.color: side.agentActive(modelData.id) ? side.ember : "#2a0f13"

                        RowLayout {
                            anchors.fill: parent
                            anchors.leftMargin: 6
                            anchors.rightMargin: 6
                            spacing: 7

                            Rectangle {
                                width: 6; height: 6; radius: 3
                                Layout.alignment: Qt.AlignVCenter
                                color: side.agentActive(modelData.id) ? side.ember : "#5a3d41"
                            }
                            ColumnLayout {
                                Layout.fillWidth: true
                                Layout.alignment: Qt.AlignVCenter
                                spacing: -1
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 4
                                    Text {
                                        Layout.fillWidth: true
                                        text: String(modelData.label || modelData.id || "").toUpperCase()
                                        color: side.agentActive(modelData.id) ? side.ember : side.text
                                        font.family: "monospace"; font.pixelSize: 11; font.bold: true
                                        elide: Text.ElideRight
                                    }
                                    Text {
                                        text: String(modelData.role || "").toUpperCase()
                                        color: side.dim
                                        font.family: "monospace"; font.pixelSize: 8; font.letterSpacing: 1
                                    }
                                }
                                Text {
                                    Layout.fillWidth: true
                                    text: String(modelData.model || "")
                                    color: side.dim
                                    font.family: "monospace"; font.pixelSize: 9
                                    elide: Text.ElideRight
                                }
                            }
                        }
                    }
                }
                Text {
                    Layout.fillWidth: true
                    visible: side.agents.length === 0
                    text: "no agents"
                    color: side.dim
                    font.family: "monospace"; font.pixelSize: 11
                }
            }
        }

        // ── TASKS ──────────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            radius: 10
            color: side.cardColor
            border.width: 1
            border.color: side.border
            implicitHeight: tasksCol.implicitHeight + 20
            ColumnLayout {
                id: tasksCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 4
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "TASKS"
                        color: side.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: side.tasksOpen ? (side.tasksOpen + " open") : "clear"
                        color: side.tasksOpen ? side.ember : side.dim
                        font.family: "monospace"; font.pixelSize: 11
                    }
                }
                Text {
                    Layout.fillWidth: true
                    text: side.loopEnabled
                        ? ("LOOP ON · next: " + (side.loopTask || "…"))
                        : "loop off"
                    color: side.loopEnabled ? side.ember : "#5a3d41"
                    font.family: "monospace"; font.pixelSize: 10
                    elide: Text.ElideRight
                }
                Repeater {
                    model: side.tasks
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 6
                        Rectangle {
                            width: 6; height: 6; radius: 3
                            color: modelData.priority === "high" ? side.red : side.ember
                        }
                        Text {
                            Layout.fillWidth: true
                            text: String(modelData.title || "")
                            color: side.text
                            font.family: "monospace"; font.pixelSize: 11
                            elide: Text.ElideRight
                        }
                    }
                }
                Text {
                    Layout.fillWidth: true
                    visible: side.tasksOpen === 0
                    text: "no open work tasks"
                    color: side.dim
                    font.family: "monospace"; font.pixelSize: 11
                }
                Text {
                    Layout.fillWidth: true
                    visible: side.tasksOpen > side.tasks.length
                    text: "+" + (side.tasksOpen - side.tasks.length) + " more in project tasks"
                    color: "#5a3d41"
                    font.family: "monospace"; font.pixelSize: 10
                }
                Text {
                    Layout.fillWidth: true
                    visible: side.tasksOpen === 0 && side.tasksDone > 0
                    text: side.tasksDone + " completed"
                    color: "#5a3d41"
                    font.family: "monospace"; font.pixelSize: 10
                }
            }
        }

        // ── CLOUD BOTS ─────────────────────────────────────────────────────
        Rectangle {
            Layout.fillWidth: true
            implicitHeight: botsCol.implicitHeight + 20
            radius: 10
            color: side.cardColor
            border.width: 1
            border.color: side.border
            ColumnLayout {
                id: botsCol
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.margins: 10
                spacing: 4
                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "CLOUD BOTS"
                        color: side.red
                        font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: side.bots.filter(function (b) { return b.online; }).length + " online"
                        color: side.dim
                        font.family: "monospace"; font.pixelSize: 11
                    }
                }
                Repeater {
                    model: side.bots
                    Rectangle {
                        Layout.fillWidth: true
                        implicitHeight: 34
                        radius: 6
                        color: modelData.online ? "#241013" : "#120a0b"
                        border.width: 1
                        border.color: modelData.online ? side.ember : "#2a0f13"

                        RowLayout {
                            anchors.fill: parent
                            anchors.leftMargin: 6
                            anchors.rightMargin: 6
                            spacing: 7

                            Rectangle {
                                width: 6; height: 6; radius: 3
                                Layout.alignment: Qt.AlignVCenter
                                color: modelData.online ? side.ember : "#5a3d41"
                            }
                            ColumnLayout {
                                Layout.fillWidth: true
                                Layout.alignment: Qt.AlignVCenter
                                spacing: -1
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 4
                                    Text {
                                        Layout.fillWidth: true
                                        text: String(modelData.label || modelData.id || "")
                                        color: modelData.online ? side.ember : side.text
                                        font.family: "monospace"; font.pixelSize: 11; font.bold: true
                                        elide: Text.ElideRight
                                    }
                                    Text {
                                        text: modelData.online ? "ONLINE" : "OFFLINE"
                                        color: side.dim
                                        font.family: "monospace"; font.pixelSize: 8; font.letterSpacing: 1
                                    }
                                }
                                Text {
                                    Layout.fillWidth: true
                                    text: String((modelData.profile && (modelData.profile.model || modelData.profile.role)) || "")
                                        + (modelData.profile && modelData.profile.model && modelData.profile.role ? " · " + String(modelData.profile.role) : "")
                                    color: side.dim
                                    font.family: "monospace"; font.pixelSize: 9
                                    elide: Text.ElideRight
                                }
                            }
                        }
                    }
                }
                Text {
                    Layout.fillWidth: true
                    visible: side.bots.length === 0
                    text: "no bots enrolled"
                    color: side.dim
                    font.family: "monospace"; font.pixelSize: 11
                }
            }
        }
    }
}
