import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

Item {
    id: root
    property string apiBase: ""
    property var events: []
    property var byDay: ({})
    property int year: 0
    property int month: 0

    // remote state — the same cursor the compass drives
    property var focusItems: []
    property int focusIndex: 0
    property int focusMode: 0
    property var focusModes: []
    property string modeLabel: ""
    property string actionLabel: ""

    readonly property var monthNames: ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"]
    readonly property var weekdays: ["S", "M", "T", "W", "T", "F", "S"]
    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    readonly property string selId: (focusItems && focusIndex >= 0 && focusIndex < focusItems.length) ? String(focusItems[focusIndex].id) : ""

    function build() {
        var m = {};
        for (var i = 0; i < events.length; i++) {
            var e = events[i];
            var dt = new Date(e.start_time);
            if (isNaN(dt.getTime())) continue;
            if (dt.getFullYear() === year && dt.getMonth() === month) {
                var key = dt.getDate();
                if (!m[key]) m[key] = [];
                m[key].push(e);
            }
        }
        root.byDay = m;
    }

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/calendar/events", function (d) {
            if (d && Array.isArray(d.events)) { root.events = d.events; build(); }
        });
    }

    function refreshFocus() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=calendar&light=1", function (d) {
            if (!d) return;
            root.focusItems = Array.isArray(d.items) ? d.items : [];
            root.focusIndex = typeof d.index === "number" ? d.index : 0;
            root.focusModes = Array.isArray(d.modes) ? d.modes : [];
            root.focusMode = typeof d.mode === "number" ? d.mode : 0;
            root.modeLabel = d.modeLabel || "";
            root.actionLabel = d.action || "";
            if (focusIndex >= 0 && focusItems.length > 0) {
                remoteList.positionViewAtIndex(focusIndex, ListView.Contain);
            }
        });
    }

    function dayHasSelection(dayNum) {
        var list = root.byDay[dayNum];
        if (!list || !root.selId) return false;
        for (var i = 0; i < list.length; i++) {
            if (String(list[i].id) === root.selId) return true;
        }
        return false;
    }

    function offset() { return new Date(year, month, 1).getDay(); }
    function daysInMonth() { return new Date(year, month + 1, 0).getDate(); }
    function isToday(day) {
        var n = new Date();
        return n.getFullYear() === year && n.getMonth() === month && n.getDate() === day;
    }
    function monthEventCount() {
        var c = 0;
        for (var k in byDay) c += byDay[k].length;
        return c;
    }

    Component.onCompleted: {
        var n = new Date();
        root.year = n.getFullYear();
        root.month = n.getMonth();
        refresh();
        refreshFocus();
    }
    onApiBaseChanged: { refresh(); refreshFocus(); }
    onYearChanged: build()
    onMonthChanged: build()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refresh() }
    Timer { interval: 200; running: true; repeat: true; onTriggered: root.refreshFocus() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 6

        RowLayout {
            Layout.fillWidth: true
            spacing: 10

            Text {
                text: root.monthNames[root.month] + " " + root.year
                color: root.text
                font.family: "monospace"
                font.pixelSize: 21
                font.bold: true
                font.letterSpacing: 2
            }
            Text {
                text: root.monthEventCount() + " events"
                color: root.dim
                font.family: "monospace"
                font.pixelSize: 15
            }
            Item { Layout.fillWidth: true }

            // ← → lives here: the verbs, with the live one lit
            Text {
                text: "←→"
                color: root.dim
                font.family: "monospace"
                font.pixelSize: 15
            }
            Repeater {
                model: root.focusModes
                Rectangle {
                    height: 28
                    width: verbText.implicitWidth + 16
                    radius: 4
                    color: index === root.focusMode ? "#2a0d10" : "#990d0809"
                    border.width: 1
                    border.color: index === root.focusMode ? root.red : root.border
                    Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Text {
                        id: verbText
                        anchors.centerIn: parent
                        text: modelData
                        color: index === root.focusMode ? root.red : "#9d7e83"
                        font.family: "monospace"
                        font.pixelSize: 14
                        font.bold: index === root.focusMode
                        font.letterSpacing: 1
                    }
                }
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 0
            Repeater {
                model: 7
                Item {
                    Layout.fillWidth: true
                    height: 26
                    Text {
                        anchors.centerIn: parent
                        text: root.weekdays[index]
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 14
                        font.bold: true
                    }
                }
            }
        }

        Grid {
            id: grid
            Layout.fillWidth: true
            Layout.fillHeight: true
            columns: 7

            Repeater {
                model: 42
                Rectangle {
                    width: grid.width / 7
                    height: grid.height / 6
                    color: root.dayHasSelection(dayNum) ? "#1c0a0e" : "#100d11"
                    border.width: 1
                    border.color: root.dayHasSelection(dayNum) ? root.red : root.border
                    Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                    Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }

                    readonly property int dayNum: index - root.offset() + 1
                    readonly property bool valid: dayNum >= 1 && dayNum <= root.daysInMonth()
                    readonly property var dayEvents: valid && root.byDay[dayNum] ? root.byDay[dayNum] : []

                    Rectangle {
                        anchors.fill: parent
                        color: "transparent"
                        border.width: root.isToday(dayNum) && !root.dayHasSelection(dayNum) ? 1 : 0
                        border.color: root.ember
                    }

                    Text {
                        anchors.top: parent.top
                        anchors.left: parent.left
                        anchors.margins: 4
                        text: valid ? dayNum : ""
                        color: root.isToday(dayNum) ? root.ember : (valid ? root.text : "transparent")
                        font.family: "monospace"
                        font.pixelSize: 18
                        font.bold: root.isToday(dayNum)
                    }

                    Column {
                        anchors.left: parent.left
                        anchors.right: parent.right
                        anchors.bottom: parent.bottom
                        anchors.margins: 4
                        spacing: 1
                        Repeater {
                            model: Math.min(dayEvents.length, 2)
                            Text {
                                width: parent.width
                                text: "▸ " + (dayEvents[index].title || "event")
                                color: String(dayEvents[index].id) === root.selId ? root.ember : root.red
                                font.family: "monospace"
                                font.pixelSize: 15
                                font.bold: String(dayEvents[index].id) === root.selId
                                elide: Text.ElideRight
                            }
                        }
                        Text {
                            visible: dayEvents.length > 2
                            text: "+" + (dayEvents.length - 2)
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 14
                        }
                    }
                }
            }
        }

        // ── the remote's list: ↑↓ moves here, and it says so ────────────────
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 190
            color: "#120a0b"
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#e6191718" }
                GradientStop { position: 0.22; color: "#ed0f0d0e" }
                GradientStop { position: 1.0; color: "#f5060506" }
            }
            border.width: 1
            border.color: root.border
            radius: 6

            RowLayout {
                anchors.fill: parent
                anchors.margins: 6
                spacing: 8

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    spacing: 3

                    RowLayout {
                        Layout.fillWidth: true
                        Text {
                            text: "▲▼ SCHEDULE"
                            color: root.red
                            font.family: "monospace"
                            font.pixelSize: 14
                            font.letterSpacing: 2
                            font.bold: true
                        }
                        Item { Layout.fillWidth: true }
                        Text {
                            text: root.focusItems.length ? ((root.focusIndex + 1) + " / " + root.focusItems.length) : "—"
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 14
                        }
                    }

                    ListView {
                        id: remoteList
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        clip: true
                        spacing: 2
                        model: root.focusItems
                        delegate: Rectangle {
                            width: remoteList.width
                            height: 31
                            radius: 3
                            color: index === root.focusIndex ? "#1c0a0e" : "transparent"
                            border.width: index === root.focusIndex ? 1 : 0
                            border.color: root.red
                            Behavior on color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }
                            Behavior on border.color { ColorAnimation { duration: 140; easing.type: Easing.OutCubic } }

                            RowLayout {
                                anchors.fill: parent
                                anchors.leftMargin: 6
                                anchors.rightMargin: 6
                                spacing: 8
                                Text {
                                    text: index === root.focusIndex ? "▸" : " "
                                    color: root.red
                                    font.family: "monospace"
                                    font.pixelSize: 15
                                }
                                Text {
                                    Layout.preferredWidth: 96
                                    text: String(modelData.sub || "")
                                    color: index === root.focusIndex ? root.ember : root.dim
                                    font.family: "monospace"
                                    font.pixelSize: 15
                                }
                                Text {
                                    Layout.fillWidth: true
                                    text: String(modelData.label || "event")
                                    color: index === root.focusIndex ? root.text : "#c9b5b9"
                                    font.family: "monospace"
                                    font.pixelSize: 16
                                    font.bold: index === root.focusIndex
                                    elide: Text.ElideRight
                                }
                            }
                        }
                        Text {
                            anchors.centerIn: parent
                            visible: root.focusItems.length === 0
                            text: "Nothing scheduled"
                            color: "#3f2a2d"
                            font.family: "monospace"
                            font.pixelSize: 16
                        }
                    }
                }

                // what OK will do, in words
                Rectangle {
                    Layout.preferredWidth: 320
                    Layout.maximumWidth: 320
                    Layout.fillHeight: true
                    color: "#120a0b"
                    gradient: Gradient {
                        GradientStop { position: 0.0; color: "#e6191718" }
                        GradientStop { position: 0.22; color: "#ed0f0d0e" }
                        GradientStop { position: 1.0; color: "#f5060506" }
                    }
                    border.width: 1
                    border.color: root.border
                    radius: 5
                    clip: true

                    ColumnLayout {
                        anchors.fill: parent
                        anchors.margins: 8
                        spacing: 4

                        Text {
                            text: "OK"
                            color: root.red
                            font.family: "monospace"
                            font.pixelSize: 14
                            font.letterSpacing: 2
                            font.bold: true
                        }
                        Text {
                            Layout.fillWidth: true
                            Layout.maximumWidth: parent.width
                            text: root.actionLabel
                            color: root.ember
                            font.family: "monospace"
                            font.pixelSize: 17
                            font.bold: true
                            wrapMode: Text.Wrap
                            maximumLineCount: 4
                            elide: Text.ElideRight
                            clip: true
                        }
                        Text {
                            Layout.fillWidth: true
                            Layout.maximumWidth: parent.width
                            text: root.modeLabel === "DELETE" ? "press OK twice to confirm" : ""
                            color: "#8a5a5f"
                            font.family: "monospace"
                            font.pixelSize: 14
                            wrapMode: Text.WrapAtWordBoundaryOrAnywhere
                            maximumLineCount: 2
                            elide: Text.ElideRight
                        }
                        Item { Layout.fillHeight: true }
                        Text {
                            Layout.fillWidth: true
                            text: "↑↓ select\n←→ verb\nOK do it"
                            color: "#9d7e83"
                            font.family: "monospace"
                            font.pixelSize: 14
                            lineHeight: 1.2
                        }
                    }
                }
            }
        }
    }
}
