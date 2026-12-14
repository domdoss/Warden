import QtQuick

Item {
    id: g
    property real value: 0
    property string label: ""
    property string sub: ""
    property color accent: "#ff2f3c"
    property color track: "#1c0a0d"
    property int thickness: 8

    onValueChanged: canvas.requestPaint()
    onAccentChanged: canvas.requestPaint()
    Component.onCompleted: canvas.requestPaint()

    Canvas {
        id: canvas
        anchors.fill: parent
        onPaint: {
            var ctx = getContext("2d");
            ctx.clearRect(0, 0, width, height);
            var cx = width / 2, cy = height / 2;
            var r = Math.min(width, height) / 2 - g.thickness;
            var start = Math.PI * 0.75;
            var span = Math.PI * 1.5;
            ctx.lineWidth = g.thickness;
            ctx.lineCap = "round";
            ctx.strokeStyle = g.track;
            ctx.beginPath();
            ctx.arc(cx, cy, r, start, start + span);
            ctx.stroke();
            var v = Math.max(0, Math.min(1, g.value));
            if (v > 0.002) {
                ctx.strokeStyle = g.accent;
                ctx.beginPath();
                ctx.arc(cx, cy, r, start, start + span * v);
                ctx.stroke();
            }
        }
    }

    Column {
        anchors.centerIn: parent
        spacing: 1
        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: Math.round(g.value * 100) + "%"
            color: "#f2e9ea"
            font.family: "monospace"
            font.pixelSize: Math.max(10, Math.min(20, g.width * 0.22))
            font.bold: true
        }
        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: g.label
            color: "#8a5a5f"
            font.family: "monospace"
            font.pixelSize: 13
            font.letterSpacing: 1
        }
    }
}
