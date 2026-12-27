import { execSync, execFileSync } from 'child_process';
import { registry } from '../tool-registry.js';
import { log } from '../ipc-helpers.js';
import { writeCallbackAsync } from '../index.js';

const DISPLAY_ENV = {
    DISPLAY: process.env.DISPLAY || ':1',
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || 'unix:path=/run/user/1000/bus',
};

function run(cmd: string, extraEnv: Record<string, string> = {}): string {
    return execSync(cmd, {
        encoding: 'utf-8',
        timeout: 15000,
        env: { ...process.env, ...DISPLAY_ENV, ...extraEnv },
    }).trim();
}

/** Run a command with an ARGV array — no shell, so the bytes we pass are the
 *  bytes the program receives. Anything carrying user/model text (typed
 *  strings, key combos) must go through here, never through a shell string. */
function runArgs(cmd: string, args: string[], extraEnv: Record<string, string> = {}): string {
    return execFileSync(cmd, args, {
        encoding: 'utf-8',
        timeout: 30000,
        env: { ...process.env, ...DISPLAY_ENV, ...extraEnv },
    }).trim();
}

/** Models emit newlines two ways: a real newline in the JSON string, or the
 *  two characters backslash-n when they over-escape. Typing a literal "\n"
 *  into a markdown editor is never what anyone meant, so fold the escaped
 *  forms back into real characters before typing. */
function unescapeTypedText(text: string): string {
    return text
        .replace(/\r\n/g, '\n')
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t');
}

/** Push a base64 image into the vision-context queue consumed after this tool call. */
function queueForVision(b64: string): void {
    if (!b64) return;
    if (!(globalThis as any)._pendingImages) (globalThis as any)._pendingImages = [];
    (globalThis as any)._pendingImages.push(b64);
}

registry.register({
    name: 'desktop_screenshot',
    // Whole-screen capture only: the host serves one full frame and refuses a
    // per-window ask, so window_title is gone from the schema rather than
    // advertised-and-rejected. `region` is the way to narrow a capture.
    description: '{"what":"capture the whole screen into your vision context","use_when":"see a native desktop app before desktop_click","web_pages":"chrome_read_page"}',
    schema: {
        type: 'object',
        properties: {
            region: {
                type: 'object',
                description: '{"what":"narrow the capture to a sub-rectangle of the screen","unit":"pixels","fields":"x,y,w,h — all four required together","default":"omit = whole screen"}',
                properties: {
                    x: { type: 'number' }, y: { type: 'number' },
                    w: { type: 'number' }, h: { type: 'number' },
                },
            },
        },
        required: [],
    },
    handler: async (args) => {
        try {
            const res = await writeCallbackAsync('desktop_screenshot', args, 30000);
            if (!res || res.ok === false) {
                return `Error taking screenshot: ${res?.error || 'host callback failed'}`;
            }
            const b64 = typeof res.image === 'string' ? res.image : '';
            if (!b64) return `Error: host returned no image data${res?.error ? ` (${res.error})` : ''}.`;
            queueForVision(b64);
            const sizeDesc = res.width && res.height ? ` (${res.width}×${res.height}px — these are the exact screen coordinates)` : '';
            log(`desktop_screenshot: queued host capture ${res.width}x${res.height} for vision`);
            return `Screenshot taken${sizeDesc}. The image is now in your vision context — you can see the screen and identify element positions. Use desktop_click(x, y) with coordinates from the image to interact.`;
        } catch (err: any) {
            return `Error taking screenshot: ${err.message}`;
        }
    },
    toolset: 'terminal',
    tier: 'public',
});

registry.register({
    name: 'webcam_capture',
    description: '{"what":"photo/selfie from the host webcam into your vision context","use_when":"take a photo, see what the camera sees, who is in the room","rule":"call it yourself — sub-agents have no vision"}',
    schema: {
        type: 'object',
        properties: {
            device: { type: 'string', description: '{"what":"v4l2 device path","default":"/dev/video0","when":"omit unless the user names a second camera"}' },
            width: { type: 'number', description: '{"what":"requested frame width","unit":"pixels","default":640}' },
        },
        required: [],
    },
    handler: async (args) => {
        try {
            const res = await writeCallbackAsync('webcam_capture', args, 20000);
            if (!res || res.ok === false) {
                return `Error capturing webcam: ${res?.error || 'host callback failed'}`;
            }
            const b64 = typeof res.image === 'string' ? res.image : '';
            if (!b64) return `Error: host returned no image data${res?.error ? ` (${res.error})` : ''}.`;
            queueForVision(b64);
            log(`webcam_capture: queued host frame ${res.width}x${res.height} for vision`);
            return `Webcam frame captured (${res.width}×${res.height}px). The image is now in your vision context — describe what you see.`;
        } catch (err: any) {
            return `Error capturing webcam: ${err.message}`;
        }
    },
    toolset: 'terminal',
    tier: 'public',
});

registry.register({
    name: 'read_image',
    description: '{"what":"load a host image file into your vision context","use_when":"the user points at a specific image path","source":"absolute host path","rule":"call it yourself — sub-agents have no vision"}',
    schema: {
        type: 'object',
        properties: {
            path: { type: 'string', description: '{"what":"the image file to load","format":"absolute path on the host","source":"a path the user named, or one a file listing returned"}' },
        },
        required: ['path'],
    },
    handler: async (args) => {
        try {
            const res = await writeCallbackAsync('read_image', args, 20000);
            if (!res || res.ok === false) {
                return `Error reading image: ${res?.error || 'host callback failed'}`;
            }
            const b64 = typeof res.image === 'string' ? res.image : '';
            if (!b64) return `Error: host returned no image data${res?.error ? ` (${res.error})` : ''}.`;
            queueForVision(b64);
            log(`read_image: queued host image ${args.path} ${res.width}x${res.height} for vision`);
            return `Image loaded from ${args.path} (${res.width}×${res.height}px). It is now in your vision context — describe what you see.`;
        } catch (err: any) {
            return `Error reading image: ${err.message}`;
        }
    },
    toolset: 'terminal',
    tier: 'public',
});

registry.register({
    name: 'desktop_click',
    description: '{"what":"click at absolute screen coordinates","source":"coordinates read off a desktop_screenshot image","scope":"native desktop apps; a web page belongs to the browser tools"}',
    schema: {
        type: 'object',
        properties: {
            x: { type: 'number', description: '{"what":"horizontal position","unit":"pixels from the left edge","source":"a desktop_screenshot image"}' },
            y: { type: 'number', description: '{"what":"vertical position","unit":"pixels from the top edge","source":"a desktop_screenshot image"}' },
            button: { type: 'string', enum: ['left', 'right', 'middle'], description: '{"what":"mouse button","vals":"left|right|middle","default":"left"}' },
            double: { type: 'boolean', description: '{"what":"double-click instead of single","default":false}' },
        },
        required: ['x', 'y'],
    },
    handler: async (args) => {
        const x = Math.round(args.x);
        const y = Math.round(args.y);
        const btn = args.button === 'right' ? 3 : args.button === 'middle' ? 2 : 1;
        const double_ = !!args.double;

        try {
            if (process.platform === 'darwin') {
                const code = args.button === 'right' ? 'rc' : args.button === 'middle' ? 'mc' : 'c';
                runArgs('cliclick', [`m:${x},${y}`, `${code}:.`]);
                if (double_) runArgs('cliclick', [`${code}:.`]);
                return `Clicked at (${x}, ${y})${double_ ? ' (double)' : ''}.`;
            }
            run(`xdotool mousemove --sync ${x} ${y} click ${btn}`);
            if (double_) run(`xdotool click ${btn}`);
            return `Clicked at (${x}, ${y})${double_ ? ' (double)' : ''}.`;
        } catch (err: any) {
            return `Error clicking at (${x}, ${y}): ${err.message}`;
        }
    },
    toolset: 'terminal',
    tier: 'public',
});

registry.register({
    name: 'desktop_type',
    description: '{"what":"type text or send a key combo into the focused desktop field","multiline":"pass real line breaks — each line is typed with a Return between","one_of":"text or keys, never both"}',
    schema: {
        type: 'object',
        properties: {
            text: { type: 'string', description: '{"what":"the text to type","format":"real line breaks for multi-line; the document keeps its own shape","exclusive_with":"keys"}' },
            keys: { type: 'string', description: '{"what":"one key or combo to send","format":"xdotool key syntax — a key name, or modifiers joined by +","exclusive_with":"text"}' },
            delay_ms: { type: 'number', description: '{"what":"delay between keystrokes","unit":"ms","default":12,"raise_when":"the target app drops characters"}' },
        },
        required: [],
    },
    handler: async (args) => {
        const delay = args.delay_ms ?? 12;

        if (args.keys) {
            try {
                if (process.platform === 'darwin') {
                    const parts = String(args.keys).split('+').map((s) => s.trim()).filter(Boolean);
                    const key = parts.pop() || '';
                    const map: Record<string, string> = { ctrl: 'control down', control: 'control down', shift: 'shift down', alt: 'option down', option: 'option down', super: 'command down', cmd: 'command down', command: 'command down' };
                    const using = parts.map((m) => map[m.toLowerCase()]).filter(Boolean);
                    const usingClause = using.length ? ` using {${using.join(', ')}}` : '';
                    const codes: Record<string, number> = { return: 36, enter: 36, escape: 53, esc: 53, tab: 48, space: 49, delete: 51, backspace: 51, up: 126, down: 125, left: 123, right: 124 };
                    const code = codes[key.toLowerCase()];
                    const script = code !== undefined
                        ? `tell application "System Events" to key code ${code}${usingClause}`
                        : `tell application "System Events" to keystroke ${JSON.stringify(key)}${usingClause}`;
                    runArgs('osascript', ['-e', script]);
                    return `Sent keys: ${args.keys}`;
                }
                runArgs('xdotool', ['key', '--clearmodifiers', String(args.keys)]);
                return `Sent keys: ${args.keys}`;
            } catch (err: any) {
                return `Error sending keys "${args.keys}": ${err.message}`;
            }
        }

        if (args.text) {
            // The old path built a shell string with JSON.stringify(text) for
            // quoting. JSON.stringify turns a real newline into the two
            // characters backslash-n, the shell passes those through verbatim,
            // and xdotool TYPES them: every multi-line write landed in the
            // editor as one wall of text with literal \n between the lines —
            // the demo failure the user reported over and over (2026-09-17
            // "that is not markdown, that is a wall of text with backslash n").
            // argv, not a shell string, and press Return between lines.
            const text = unescapeTypedText(String(args.text));
            try {
                const lines = text.split('\n');
                for (let i = 0; i < lines.length; i++) {
                    if (process.platform === 'darwin') {
                        if (i > 0) runArgs('osascript', ['-e', 'tell application "System Events" to key code 36']);
                        if (lines[i].length > 0) runArgs('cliclick', [`t:${lines[i]}`]);
                        continue;
                    }
                    if (i > 0) runArgs('xdotool', ['key', '--clearmodifiers', 'Return']);
                    if (lines[i].length > 0) {
                        runArgs('xdotool', ['type', '--clearmodifiers', '--delay', String(delay), '--', lines[i]]);
                    }
                }
                const preview = text.slice(0, 80).replace(/\n/g, '⏎');
                return `Typed ${text.length} chars (${lines.length} line${lines.length === 1 ? '' : 's'}): ${preview}${text.length > 80 ? '…' : ''}`;
            } catch (err: any) {
                return `Error typing text: ${err.message}`;
            }
        }

        return 'Error: provide either text or keys.';
    },
    toolset: 'terminal',
    tier: 'public',
});