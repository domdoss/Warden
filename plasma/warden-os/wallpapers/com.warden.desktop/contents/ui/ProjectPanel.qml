import QtQuick
import QtQuick.Layouts
import "js/warden.js" as W

// TASKS — tasks on the left, the selected task's GOAL + PROMPT + nested step
// tree on the right. Dpad: GOAL (0) -> PROMPT (1) -> steps; GOAL/PROMPT are
// edited in the bottom text bar.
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
    property var taskTree: []
    property string projectsSig: ""
    property string detailSig: ""
    property string treeSig: ""

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    readonly property var selProject: (projects && projects.length > 0 && selIndex >= 0 && selIndex < projects.length) ? projects[selIndex] : null
    readonly property string goalText: (root.detail && root.detail.description !== undefined) ? String(root.detail.description || "") : (root.selProject ? String(root.selProject.description || "") : "")
    readonly property string promptText: (root.detail && root.detail.loop_prompt !== undefined) ? String(root.detail.loop_prompt || "") : (root.selProject ? String(root.selProject.loop_prompt || "") : "")

    function buildTree(list) {
        list = Array.isArray(list) ? list : [];
        var ids = {};
        list.forEach(function (t) { ids[String(t.id)] = true; });
        function cmp(a, b) {
            var pa = Number(a.position) || 0, pb = Number(b.position) || 0;
            if (pa !== pb) return pa - pb;
            return String(a.created_at || "").localeCompare(String(b.created_at || ""));
        }
        var anyParent = list.some(function (t) { return t.parent_id && ids[String(t.parent_id)]; });
        if (anyParent) {
            var byParent = {};
            list.forEach(function (t) {
                var p = (t.parent_id && ids[String(t.parent_id)]) ? String(t.parent_id) : null;
                if (!p) return;
                if (!byParent[p]) byParent[p] = [];
                byParent[p].push(t);
            });
            Object.keys(byParent).forEach(function (k) { byParent[k].sort(cmp); });
            var roots = list.filter(function (t) { return !(t.parent_id && ids[String(t.parent_id)]); }).sort(cmp);
            var out = [], seen = {};
            function walk(t, depth, groupId) {
                var id = String(t.id);
                if (seen[id]) return;
                seen[id] = true;
                var kids = byParent[id] || [];
                out.push({ id: id, title: t.title, status: t.status, priority: t.priority, depth: depth, hasKids: kids.length > 0, has_test: !!t.test_command, groupId: groupId || id, virtual: false });
                for (var i = 0; i < kids.length; i++) walk(kids[i], depth + 1, groupId || id);
            }
            roots.forEach(function (r) { walk(r, 0, null); });
            list.forEach(function (t) { if (!seen[String(t.id)]) walk(t, 0, null); });
            return out;
        }
        // Flat plan: group "[ID STEP x/y ...]" steps under a virtual section row.
        var sorted = list.slice().sort(cmp);
        var groups = {}, order = [];
        sorted.forEach(function (t) {
            var title = String(t.title || "");
            var m = title.match(/^\[([A-Za-z0-9_-]+)\s+STEP\s+\d+\/\d+/);
            var gid = m ? m[1].toUpperCase() : null;
            if (gid) {
                if (!groups[gid]) { groups[gid] = { gid: gid, kids: [] }; order.push({ gid: gid }); }
                groups[gid].kids.push(t);
            } else {
                order.push({ task: t });
            }
        });
        var rows = [];
        order.forEach(function (o) {
            if (o.task) {
                var t = o.task;
                rows.push({ id: String(t.id), title: t.title, status: t.status, priority: t.priority, depth: 0, hasKids: false, has_test: !!t.test_command, groupId: null, virtual: false });
                return;
            }
            var g = groups[o.gid], kids = g.kids;
            var done = kids.filter(function (k) { return k.status === "completed" || k.status === "cancelled"; }).length;
            var anyIp = kids.some(function (k) { return k.status === "in_progress"; });
            var anyReview = kids.some(function (k) { return k.status === "review"; });
            var gStatus = done === kids.length ? "completed" : (anyIp ? "in_progress" : (anyReview ? "review" : "pending"));
            var gid = "__grp:" + g.gid;
            rows.push({ id: gid, title: g.gid + "  ·  " + done + "/" + kids.length, status: gStatus, priority: "", depth: 0, hasKids: true, has_test: false, groupId: gid, virtual: true });
            kids.forEach(function (k) {
                rows.push({ id: String(k.id), title: String(k.title || ""), status: k.status, priority: k.priority, depth: 1, hasKids: false, has_test: !!k.test_command, groupId: gid, virtual: false });
            });
        });
        return rows;
    }

    function focusItem() {
        var r = root.remote || {};
        var arr = r.items || [];
        var i = (typeof r.index === "number") ? r.index : -1;
        return (i >= 0 && i < arr.length) ? arr[i] : null;
    }
    function isSpecialFocus(id) {
        if (root.depth !== 1) return false;
        var it = root.focusItem();
        return !!it && String(it.id) === id;
    }
    function isTaskFocus(tid) {
        if (root.depth !== 1) return false;
        var it = root.focusItem();
        return !!it && String(it.id) === String(tid);
    }
    function isGroupFocus(gid) {
        if (root.depth !== 1) return false;
        var it = root.focusItem();
        if (!it) return false;
        var fid = String(it.id);
        if (fid === gid) return true;
        for (var i = 0; i < root.taskTree.length; i++) {
            var r = root.taskTree[i];
            if (String(r.id) === fid && r.groupId === gid) return true;
        }
        return false;
    }

    function refreshFocus() {
        if (!apiBase) return;
        W.get(apiBase, "/api/desktop/focus?tab=projects", function (d) {
            if (!d) return;
            root.remote = d;
            root.depth = d.depth || 0;
            if (root.depth === 1 && d.projectId) root.taskIndex = d.index || 0;
            else root.selIndex = d.index || 0;
        });
    }
    function refreshProjects() {
        if (!apiBase) return;
        W.get(apiBase, "/api/projects", function (d) {
            if (!d || !Array.isArray(d.projects)) return;
            var sig = JSON.stringify(d.projects.map(function (p) {
                return [p.id, p.name, p.status, p.progress, p.description, p.loop_prompt, p.due_date, p.project_code];
            }));
            if (sig !== root.projectsSig) { root.projectsSig = sig; root.projects = d.projects; }
        });
    }
    function refreshDetail() {
        if (!apiBase) return;
        if (!selProject) { root.detail = ({}); root.tasks = []; root.taskTree = []; return; }
        W.get(apiBase, "/api/projects/" + encodeURIComponent(selProject.id), function (d) {
            if (!d || d.error) return;
            var metaSig = JSON.stringify([selProject.id, d.description, d.loop_prompt, d.status,
                root.projects.length && root.projects[root.selIndex] ? root.projects[root.selIndex].progress : 0]);
            if (metaSig !== root.detailSig) { root.detailSig = metaSig; root.detail = d; }
            var nextTasks = Array.isArray(d.tasks) ? d.tasks : [];
            var sig = JSON.stringify(nextTasks.map(function (t) {
                return [t.id, t.title, t.status, t.priority, t.parent_id, t.position, t.test_command, t.created_at];
            }));
            if (sig !== root.treeSig) {
                root.treeSig = sig;
                root.tasks = nextTasks;
                root.taskTree = root.buildTree(nextTasks);
            }
        });
    }

    onApiBaseChanged: { refreshFocus(); refreshProjects(); refreshDetail(); }
    onSelProjectChanged: refreshDetail()
    Component.onCompleted: { refreshFocus(); refreshProjects(); refreshDetail(); }

    Timer { interval: 200; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refreshFocus() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refreshProjects() }
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refreshDetail() }

    function doneCount() {
        var n = 0;
        for (var i = 0; i < tasks.length; i++) {
            var st = tasks[i].status;
            // review = worker finished, parked for owner; count it as progress
            if (st === "completed" || st === "review" || st === "cancelled") n++;
        }
        return n;
    }
    function pct() {
        if (tasks.length === 0) return 0;
        // one decimal so a 314-step plan visibly advances on every finished step
        return Math.round(doneCount() * 1000 / tasks.length) / 10;
    }
    function cardPct(i) {
        if (i === selIndex && tasks.length > 0) return pct();
        var p = (projects && projects[i]) ? projects[i] : null;
        return Math.max(0, Math.min(100, Number(p && p.progress) || 0));
    }
    function planComplete(i, p) {
        return root.cardPct(i) >= 100
            || String((p && p.status) || "").toLowerCase() === "completed";
    }

    RowLayout {
        anchors.fill: parent
        spacing: 10

        // ── plans list ──────────────────────────────────────────────────────
        Rectangle {
            Layout.fillHeight: true
            Layout.preferredWidth: Math.max(260, parent.width * 0.28)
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
                        text: "TASKS"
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
                    id: projectList
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    spacing: 4
                    model: root.projects
                    delegate: Rectangle {
                        width: projectList.width
                        height: cardCol.implicitHeight + 14
                        radius: 5
                        color: index === root.selIndex ? "#1c0a0e" : "#990d0809"
                        border.width: 1
                        border.color: index === root.selIndex ? root.red : "#2a1a20"

                        ColumnLayout {
                            id: cardCol
                            anchors.left: parent.left
                            anchors.right: parent.right
                            anchors.top: parent.top
                            anchors.margins: 8
                            spacing: 3

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 6
                                Text {
                                    text: index === root.selIndex ? "▸" : " "
                                    color: root.red
                                    font.family: "monospace"
                                    font.pixelSize: 13
                                }
                                Text {
                                    Layout.fillWidth: true
                                    text: modelData.name || "plan"
                                    color: index === root.selIndex ? root.text : "#d4c0c2"
                                    font.family: "monospace"
                                    font.pixelSize: 15
                                    font.bold: index === root.selIndex
                                    elide: Text.ElideRight
                                }
                                Text {
                                    text: root.planComplete(index, modelData) ? "Completed" : (modelData.status || "—")
                                    color: root.planComplete(index, modelData) ? "#00ff88" : root.ember
                                    font.family: "monospace"
                                    font.pixelSize: 11
                                    font.bold: root.planComplete(index, modelData)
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
                                    color: root.planComplete(index, modelData) ? "#00ff88" : root.red
                                }
                            }
                            Text {
                                Layout.fillWidth: true
                                text: (modelData.due_date ? "due " + String(modelData.due_date).slice(0, 10) + "  ·  " : "")
                                      + (Number(root.cardPct(index)).toFixed(1) + "%")
                                      + (index === root.selIndex && root.tasks.length > 0 ? "  ·  " + root.doneCount() + "/" + root.tasks.length : "")
                                      + (modelData.project_code ? "  ·  " + modelData.project_code : "")
                                color: root.planComplete(index, modelData) ? "#00ff88" : root.dim
                                font.family: "monospace"
                                font.pixelSize: 11
                                elide: Text.ElideRight
                            }
                        }

                        MouseArea {
                            anchors.fill: parent
                            onClicked: W.post(root.apiBase, "/api/desktop/focus/ok", { tab: "projects" }, function () {});
                        }
                    }
                }

                Text {
                    Layout.fillWidth: true
                    visible: root.projects.length === 0
                    text: "No tasks"
                    color: "#3f2a2d"
                    font.family: "monospace"
                    font.pixelSize: 15
                }
            }
        }

        // ── selected plan: one unified scrolling detail (GOAL + PROMPT + STEPS) ──
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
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

                Text {
                    Layout.fillWidth: true
                    text: root.selProject ? String(root.selProject.name || "").toUpperCase() : "NO PLAN"
                    color: root.red
                    font.family: "monospace"
                    font.pixelSize: 17
                    font.letterSpacing: 2
                    font.bold: true
                    elide: Text.ElideRight
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Text {
                        text: root.selProject
                              ? (root.planComplete(root.selIndex, root.selProject) ? "Completed" : (root.selProject.status || "—"))
                              : "—"
                        color: root.selProject && root.planComplete(root.selIndex, root.selProject) ? "#00ff88" : root.ember
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.bold: root.selProject && root.planComplete(root.selIndex, root.selProject)
                    }
                    Text {
                        text: root.doneCount() + " / " + root.tasks.length + " steps"
                        color: root.dim
                        font.family: "monospace"
                        font.pixelSize: 12
                    }
                    Item { Layout.fillWidth: true }
                    Text {
                        text: root.depth === 1
                              ? (root.isSpecialFocus("__goal") ? "type below to edit GOAL" : root.isSpecialFocus("__prompt") ? "type below to edit PROMPT" : "OK = toggle · → BACK")
                              : "OK = open plan"
                        color: "#9d7e83"
                        font.family: "monospace"
                        font.pixelSize: 11
                    }
                }

                Rectangle {
                    Layout.fillWidth: true
                    height: 3
                    radius: 2
                    color: "#120a0b"
                    Rectangle {
                        width: parent.width * root.pct() / 100
                        height: parent.height
                        radius: 2
                        color: root.ember
                    }
                }

                // ONE unified scroll: goal + prompt + the full step tree move
                // together down and back up, instead of three separate tickers.
                Flickable {
                    id: detailScroll
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    contentWidth: width
                    contentHeight: detailContent.implicitHeight
                    interactive: false
                    boundsBehavior: Flickable.StopAtBounds

                    ColumnLayout {
                        id: detailContent
                        width: detailScroll.width
                        spacing: 6

                        // GOAL — natural height inside the unified scroll
                        Rectangle {
                            Layout.fillWidth: true
                            Layout.preferredHeight: goalCol.implicitHeight + 12
                            radius: 5
                            color: root.isSpecialFocus("__goal") ? "#1c0a0e" : "#120a0b"
                            border.width: 1
                            border.color: root.isSpecialFocus("__goal") ? root.red : root.border
                            ColumnLayout {
                                id: goalCol
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.top: parent.top
                                anchors.margins: 8
                                spacing: 3
                                RowLayout {
                                    Layout.fillWidth: true
                                    Text { text: "GOAL"; color: root.red; font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2 }
                                    Item { Layout.fillWidth: true }
                                    Text { visible: root.isSpecialFocus("__goal"); text: "EDIT IN BOTTOM BAR"; color: root.ember; font.family: "monospace"; font.pixelSize: 10; font.letterSpacing: 1 }
                                }
                                Text {
                                    Layout.fillWidth: true
                                    text: root.goalText || "(no goal set)"
                                    color: root.text
                                    font.family: "monospace"
                                    font.pixelSize: 14
                                    font.bold: true
                                    lineHeight: 1.15
                                    wrapMode: Text.Wrap
                                }
                            }
                        }

                        // PROMPT — natural height inside the unified scroll
                        Rectangle {
                            Layout.fillWidth: true
                            Layout.preferredHeight: promptCol.implicitHeight + 12
                            radius: 5
                            color: root.isSpecialFocus("__prompt") ? "#1c0a0e" : "#120a0b"
                            border.width: 1
                            border.color: root.isSpecialFocus("__prompt") ? root.red : root.border
                            ColumnLayout {
                                id: promptCol
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.top: parent.top
                                anchors.margins: 8
                                spacing: 3
                                RowLayout {
                                    Layout.fillWidth: true
                                    Text { text: "PROMPT"; color: root.ember; font.family: "monospace"; font.pixelSize: 11; font.bold: true; font.letterSpacing: 2 }
                                    Item { Layout.fillWidth: true }
                                    Text { visible: root.isSpecialFocus("__prompt"); text: "EDIT IN BOTTOM BAR"; color: root.ember; font.family: "monospace"; font.pixelSize: 10; font.letterSpacing: 1 }
                                }
                                Text {
                                    Layout.fillWidth: true
                                    text: root.promptText || "(no prompt set)"
                                    color: root.text
                                    font.family: "monospace"
                                    font.pixelSize: 12
                                    lineHeight: 1.12
                                    wrapMode: Text.Wrap
                                }
                            }
                        }

                        Text {
                            Layout.fillWidth: true
                            text: "STEPS"
                            color: root.dim
                            font.family: "monospace"
                            font.pixelSize: 10
                            font.letterSpacing: 2
                        }
                        Rectangle { Layout.fillWidth: true; height: 1; color: root.border }

                        Repeater {
                            model: root.taskTree
                            delegate: Rectangle {
                                Layout.fillWidth: true
                                Layout.preferredHeight: modelData.virtual ? 23 : 28
                                radius: 4
                                readonly property bool selected: modelData.virtual ? root.isGroupFocus(String(modelData.groupId)) : root.isTaskFocus(modelData.id)
                                color: selected ? "#1c0a0e" : (modelData.virtual ? "#140c0d" : "#990d0809")
                                border.width: 1
                                border.color: selected ? root.red : (modelData.virtual ? root.border : "#2a1a20")

                                RowLayout {
                                    anchors.fill: parent
                                    anchors.leftMargin: 6 + (Number(modelData.depth) || 0) * 14
                                    anchors.rightMargin: 6
                                    spacing: 5

                                    Rectangle {
                                        width: modelData.hasKids ? 7 : 10
                                        height: modelData.hasKids ? 7 : 10
                                        radius: modelData.hasKids ? 2 : 5
                                        color: modelData.status === "completed" ? root.red : (modelData.hasKids ? root.ember : "transparent")
                                        border.width: 1
                                        border.color: modelData.status === "completed" ? root.red : (modelData.hasKids ? root.ember : "#5a2a2e")
                                    }

                                    Text {
                                        Layout.fillWidth: true
                                        text: modelData.virtual ? ("▾ " + modelData.title) : ((Number(modelData.depth) > 0 ? "· " : "") + (modelData.title || "task"))
                                        color: modelData.status === "completed" ? "#9a8388" : (modelData.virtual ? root.ember : root.text)
                                        font.family: "monospace"
                                        font.pixelSize: modelData.virtual ? 12 : (Number(modelData.depth) > 0 ? 11 : 12)
                                        font.bold: !!modelData.virtual
                                        font.strikeout: !modelData.virtual && modelData.status === "completed"
                                        elide: Text.ElideRight
                                    }

                                    Text {
                                        visible: !modelData.virtual && (modelData.status === "in_progress" || modelData.status === "review" || modelData.has_test)
                                        text: modelData.status === "in_progress" ? "● RUN" : (modelData.status === "review" ? "◉ REVIEW" : "✓ test")
                                        color: modelData.status === "in_progress" ? root.ember : (modelData.status === "review" ? root.red : "#5a3d41")
                                        font.family: "monospace"
                                        font.pixelSize: 9
                                    }

                                    Text {
                                        visible: !modelData.virtual && (modelData.priority === "high" || modelData.priority === "urgent")
                                        text: String(modelData.priority || "").toUpperCase()
                                        color: root.red
                                        font.family: "monospace"
                                        font.pixelSize: 9
                                    }
                                }

                                MouseArea {
                                    anchors.fill: parent
                                    onClicked: {
                                        if (root.depth !== 1) return;
                                        W.post(root.apiBase, "/api/desktop/focus/nav", { tab: "projects", axis: "y", delta: 0 }, function () {});
                                    }
                                }
                            }
                        }

                        Text {
                            Layout.fillWidth: true
                            visible: root.taskTree.length === 0
                            text: root.selProject ? "No steps in this plan yet" : ""
                            color: "#3f2a2d"
                            font.family: "monospace"
                            font.pixelSize: 15
                        }
                    }
                }

                // ONE auto-scroll for the whole detail: down past the tasks and back up.
                Timer {
                    id: autoScroll
                    interval: 40
                    repeat: true
                    running: detailScroll.contentHeight > detailScroll.height + 1
                    property real step: 2.0
                    onTriggered: {
                        var maxY = detailScroll.contentHeight - detailScroll.height;
                        if (maxY <= 0) return;
                        if (detailScroll.contentY >= maxY - 0.5) step = -Math.abs(step);
                        else if (detailScroll.contentY <= 0.5) step = Math.abs(step);
                        detailScroll.contentY = Math.max(0, Math.min(maxY, detailScroll.contentY + step));
                    }
                }
            }
        }
    }
}
