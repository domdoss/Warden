import QtQuick
import QtQuick.Layouts
import "components"
import "js/warden.js" as W

Item {
    id: tp
    property string apiBase: ""
    property var tel: ({})

    property bool planMode: false
    readonly property string red: planMode ? "#ffcc33" : "#ff2f3c"
    readonly property string ember: "#ff7a45"
    readonly property string border: "#2a0f13"
    readonly property string dim: "#8a5a5f"
    readonly property string text: "#f2e9ea"

    function refresh() {
        if (!apiBase) return;
        W.get(apiBase, "/api/telemetry", function (d) { if (d) tp.tel = d; });
    }
    onApiBaseChanged: refresh()
    Component.onCompleted: refresh()
    Timer { interval: 1000; running: true; repeat: true; triggeredOnStart: true; onTriggered: tp.refresh() }

    ColumnLayout {
        anchors.fill: parent
        spacing: 8

        // GPU row
        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            Repeater {
                model: (tp.tel.host && tp.tel.host.gpus) ? tp.tel.host.gpus : []
                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 118
                    radius: 10
                    color: "#0d0809"
                    border.width: 1
                    border.color: tp.border
                    RowLayout {
                        anchors.fill: parent
                        anchors.margins: 9
                        spacing: 8
                        Gauge {
                            Layout.preferredWidth: 96
                            Layout.preferredHeight: 96
                            value: modelData.util / 100
                            label: "GPU " + modelData.index
                            accent: tp.red
                            track: tp.border
                            thickness: 9
                        }
                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 4
                            Text {
                                text: modelData.name.replace("NVIDIA ", "")
                                color: tp.text
                                font.family: "monospace"
                                font.pixelSize: 15
                                Layout.fillWidth: true
                                elide: Text.ElideRight
                            }
                            Bar {
                                Layout.fillWidth: true
                                height: 8
                                value: modelData.memTotal > 0 ? modelData.memUsed / modelData.memTotal : 0
                                accent: tp.ember
                                track: tp.border
                            }
                            Text {
                                text: (modelData.memUsed / 1024).toFixed(1) + " / " + (modelData.memTotal / 1024).toFixed(0) + " GB VRAM"
                                color: tp.dim
                                font.family: "monospace"
                                font.pixelSize: 13
                            }
                            Text {
                                text: "peak " + Math.round(modelData.utilPeak || 0) + "% / 60s   ·   "
                                    + modelData.temp + "°C   " + modelData.power
                                color: tp.dim
                                font.family: "monospace"
                                font.pixelSize: 13
                            }
                        }
                    }
                }
            }
        }

        // recent GPU / driver errors from the kernel journal. The old span
        // list here just repeated the compositor every burst; this is what
        // actually needs reading after the fact.
        Rectangle {
            id: gpuCard
            Layout.fillWidth: true
            Layout.preferredHeight: 92
            radius: 10
            color: "#0d0809"
            border.width: 1
            border.color: tp.border

            readonly property var errs: (tp.tel.host && tp.tel.host.gpuErrors) ? tp.tel.host.gpuErrors : []

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 9
                spacing: 2

                RowLayout {
                    Layout.fillWidth: true
                    Text {
                        text: "GPU LOG"
                        color: tp.red
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.letterSpacing: 2
                        font.bold: true
                    }
                    Text {
                        Layout.fillWidth: true
                        text: gpuCard.errs.length ? gpuCard.errs.length + " in 24h" : "clean"
                        color: gpuCard.errs.length ? tp.ember : tp.dim
                        font.family: "monospace"
                        font.pixelSize: 11
                        horizontalAlignment: Text.AlignRight
                    }
                }

                Repeater {
                    model: gpuCard.errs.slice(0, 4)
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        Text {
                            Layout.preferredWidth: 54
                            text: Qt.formatTime(new Date(modelData.ts), "hh:mm:ss")
                            color: tp.dim
                            font.family: "monospace"
                            font.pixelSize: 12
                        }
                        Rectangle {
                            width: 6; height: 6; radius: 3
                            color: modelData.level === "err" ? tp.red : tp.ember
                        }
                        Text {
                            Layout.fillWidth: true
                            text: modelData.msg
                            color: modelData.level === "err" ? tp.text : tp.dim
                            font.family: "monospace"
                            font.pixelSize: 12
                            elide: Text.ElideRight
                        }
                    }
                }

                Text {
                    Layout.fillWidth: true
                    visible: gpuCard.errs.length === 0
                    text: tp.tel.host ? "no gpu / driver errors in the last 24h" : "waiting for telemetry…"
                    color: tp.dim
                    font.family: "monospace"
                    font.pixelSize: 12
                }
            }
        }

        // what is actually on the GPUs, and what asked for it
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 86
            radius: 10
            color: "#0d0809"
            border.width: 1
            border.color: tp.border

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 9
                spacing: 3

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Text {
                        text: "GPU WORK"
                        color: tp.red
                        font.family: "monospace"
                        font.pixelSize: 12
                        font.letterSpacing: 2
                        font.bold: true
                    }
                    Text {
                        Layout.fillWidth: true
                        text: {
                            var e = tp.tel.host && tp.tel.host.engine;
                            if (!e) return "no local engine reporting";
                            return (e.model || "engine") + "   ·   " + (e.state || "?")
                                + (e.queued ? "   ·   " + e.queued + " queued" : "")
                                + (e.tok_s ? "   ·   " + e.tok_s + " tok/s" : "");
                        }
                        color: (tp.tel.host && tp.tel.host.engine && tp.tel.host.engine.state === "generating")
                            ? tp.ember : tp.text
                        font.family: "monospace"
                        font.pixelSize: 13
                        elide: Text.ElideRight
                    }
                    Text {
                        text: {
                            var j = (tp.tel.jobs && tp.tel.jobs.length) ? tp.tel.jobs[0] : null;
                            if (!j) return "idle";
                            return j.agent + " · " + Math.round(j.elapsed) + "s";
                        }
                        color: (tp.tel.jobs && tp.tel.jobs.length) ? tp.ember : tp.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                    }
                }

                Text {
                    Layout.fillWidth: true
                    text: {
                        var a = (tp.tel.host && tp.tel.host.gpuApps) ? tp.tel.host.gpuApps : [];
                        if (!a.length) return "no compute processes";
                        var parts = [];
                        for (var i = 0; i < Math.min(a.length, 6); i++)
                            parts.push(a[i].name + " " + (a[i].memMiB / 1024).toFixed(1) + "G"
                                + (a[i].sm ? " " + a[i].sm + "%" : ""));
                        return parts.join("   ·   ");
                    }
                    color: tp.text
                    font.family: "monospace"
                    font.pixelSize: 13
                    elide: Text.ElideRight
                }

                Text {
                    Layout.fillWidth: true
                    text: {
                        var j = (tp.tel.jobs && tp.tel.jobs.length) ? tp.tel.jobs[0] : null;
                        if (!j) return "";
                        return "task: " + j.task;
                    }
                    color: "#8a5a5f"
                    font.family: "monospace"
                    font.pixelSize: 12
                    elide: Text.ElideRight
                    visible: text.length > 0
                }
            }
        }

        // RAM / load / disks
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 94
            Layout.minimumHeight: 94
            radius: 10
            color: "#0d0809"
            border.width: 1
            border.color: tp.border
            RowLayout {
                anchors.fill: parent
                anchors.margins: 9
                spacing: 18

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    Text { text: "MEMORY"; color: tp.red; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                    Bar {
                        Layout.fillWidth: true
                        height: 8
                        value: (tp.tel.host && tp.tel.host.mem) ? tp.tel.host.mem.used / tp.tel.host.mem.total : 0
                        accent: tp.red
                        track: tp.border
                    }
                    Text {
                        text: (tp.tel.host && tp.tel.host.mem)
                              ? (tp.tel.host.mem.used / 1073741824).toFixed(1) + " / " + (tp.tel.host.mem.total / 1073741824).toFixed(0) + " GB"
                              : "–"
                        color: tp.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    Text { text: "SWAP"; color: tp.ember; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                    Bar {
                        Layout.fillWidth: true
                        height: 8
                        value: (tp.tel.host && tp.tel.host.swap && tp.tel.host.swap.total > 0) ? tp.tel.host.swap.used / tp.tel.host.swap.total : 0
                        accent: tp.ember
                        track: tp.border
                    }
                    Text {
                        text: (tp.tel.host && tp.tel.host.swap)
                              ? (tp.tel.host.swap.used / 1073741824).toFixed(1) + " / " + (tp.tel.host.swap.total / 1073741824).toFixed(0) + " GB"
                              : "–"
                        color: tp.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    Text { text: "LOAD"; color: tp.dim; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2 }
                    Text {
                        text: (tp.tel.host && tp.tel.host.load) ? tp.tel.host.load.map(function (v) { return v.toFixed(2); }).join("  ") : "–"
                        color: tp.text
                        font.family: "monospace"
                        font.pixelSize: 23
                        font.bold: true
                    }
                    Text {
                        text: (tp.tel.host ? tp.tel.host.cpus : "–") + " vCPU   up " + (tp.tel.host ? Math.floor(tp.tel.host.uptime / 3600) : "–") + "h"
                        color: tp.dim
                        font.family: "monospace"
                        font.pixelSize: 13
                    }
                }
            }
        }

        // Service hogs
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            radius: 10
            color: "#0d0809"
            border.width: 1
            border.color: tp.border
            clip: true
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 9
                spacing: 6
                Text { text: "SERVICE HOGS"; color: tp.red; font.family: "monospace"; font.pixelSize: 13; font.letterSpacing: 2; font.bold: true }
                Repeater {
                    model: (tp.tel.userServices ? tp.tel.userServices.slice(0, 4) : [])
                    // ps/systemd report CPU% against ONE core; with 24 threads a
                    // full bar is 2400%, so 100% is 1/24th of the machine.

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        Text {
                            Layout.preferredWidth: 220
                            text: modelData.unit
                            color: tp.text
                            font.family: "monospace"
                            font.pixelSize: 14
                            elide: Text.ElideRight
                        }
                        Bar {
                            Layout.fillWidth: true
                            height: 6
                            value: Math.min(1, (modelData.cpuPct !== null ? modelData.cpuPct : 0)
                                / (100 * ((tp.tel.host && tp.tel.host.cpus) ? tp.tel.host.cpus : 1)))
                            accent: tp.red
                            track: tp.border
                        }
                        Text {
                            Layout.preferredWidth: 72
                            text: (modelData.cpuPct !== null ? modelData.cpuPct + "%" : "—")
                            color: tp.ember
                            font.family: "monospace"
                            font.pixelSize: 14
                            horizontalAlignment: Text.AlignRight
                        }
                        Text {
                            Layout.preferredWidth: 70
                            text: modelData.memoryBytes ? (modelData.memoryBytes / 1073741824).toFixed(1) + " GB" : "—"
                            color: tp.dim
                            font.family: "monospace"
                            font.pixelSize: 14
                            horizontalAlignment: Text.AlignRight
                        }
                    }
                }
            }
        }
    }
}
