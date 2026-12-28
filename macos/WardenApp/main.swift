import Cocoa
import WebKit
import Darwin

class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var statusItem: NSStatusItem!
    var serverProcess: Process?
    var attached = false
    let port = 3200
    let base = URL(string: "http://127.0.0.1:3200")!
    let fm = FileManager.default

    var supportDir: URL {
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("Warden", isDirectory: true)
        try? fm.createDirectory(at: dir.appendingPathComponent("logs"), withIntermediateDirectories: true)
        return dir
    }
    var logFile: URL { supportDir.appendingPathComponent("logs/warden-stdout.log") }

    func portFree(_ port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        if fd < 0 { return true }
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(UInt16(port).bigEndian)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let r = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return r == 0
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        buildWindow()
        ensureServer()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    // MARK: UI
    func buildWindow() {
        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.navigationDelegate = self
        webView.uiDelegate = self

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "Warden"
        window.center()
        window.contentView = webView
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Warden", action: #selector(quitApp), keyEquivalent: "q")
        appItem.submenu = appMenu

        let viewItem = NSMenuItem(); main.addItem(viewItem)
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Show Window", action: #selector(showWindow), keyEquivalent: "0")
        viewMenu.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
        viewMenu.addItem(withTitle: "Restart Server", action: #selector(restartServer), keyEquivalent: "")
        viewMenu.addItem(withTitle: "Open Logs Folder", action: #selector(openLogs), keyEquivalent: "")
        viewItem.submenu = viewMenu
        NSApp.mainMenu = main

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.title = "W"
        let sm = NSMenu()
        sm.addItem(withTitle: "Show Warden", action: #selector(showWindow), keyEquivalent: "")
        sm.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "")
        sm.addItem(withTitle: "Restart Server", action: #selector(restartServer), keyEquivalent: "")
        sm.addItem(withTitle: "Open Logs Folder", action: #selector(openLogs), keyEquivalent: "")
        sm.addItem(.separator())
        sm.addItem(withTitle: "Quit", action: #selector(quitApp), keyEquivalent: "q")
        for it in sm.items { it.target = self }
        statusItem.menu = sm
    }

    @objc func showWindow() { window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    @objc func reload() { webView.reload() }
    @objc func openLogs() { NSWorkspace.shared.open(supportDir.appendingPathComponent("logs")) }
    @objc func quitApp() { terminateServer(); NSApp.terminate(nil) }

    @objc func restartServer() {
        if attached {
            let uid = getuid()
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            p.arguments = ["kickstart", "-k", "gui/\(uid)/com.warden.warden"]
            try? p.run(); p.waitUntilExit()
        } else {
            terminateServer()
            ensureServer()
        }
    }

    func terminateServer() {
        if let p = serverProcess, p.isRunning { p.terminate() }
        serverProcess = nil
    }

    // MARK: Server
    func nodePath() -> String? {
        for c in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
            if fm.isExecutableFile(atPath: c) { return c }
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "command -v node"]
        let pipe = Pipe(); p.standardOutput = pipe
        try? p.run(); p.waitUntilExit()
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return out.isEmpty ? nil : out
    }

    func isServerUp() -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/status") else { return false }
        var req = URLRequest(url: url); req.timeoutInterval = 1.5
        var ok = false
        let sem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            if let h = resp as? HTTPURLResponse, h.statusCode == 200 { ok = true }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 2.5)
        return ok
    }

    func prepareSupportDir() {
        let res = Bundle.main.resourceURL!
        let links = ["dist", "public", "node_modules", "package.json", "package-lock.json", ".opencode", "llm", "scripts", "src"]
        for name in links {
            let src = res.appendingPathComponent(name)
            let dst = supportDir.appendingPathComponent(name)
            if !fm.fileExists(atPath: src.path) { continue }
            if fm.fileExists(atPath: dst.path) { try? fm.removeItem(at: dst) }
            try? fm.createSymbolicLink(at: dst, withDestinationURL: src)
        }
        for d in ["data/env", "store", "logs", "groups", "workspace"] {
            try? fm.createDirectory(at: supportDir.appendingPathComponent(d), withIntermediateDirectories: true)
        }
        // Seed packaged default data (services manifest etc.) without overwriting user data.
        let bundledData = res.appendingPathComponent("data")
        if fm.fileExists(atPath: bundledData.path), let items = try? fm.contentsOfDirectory(atPath: bundledData.path) {
            let supportData = supportDir.appendingPathComponent("data")
            try? fm.createDirectory(at: supportData, withIntermediateDirectories: true)
            for item in items {
                let dst = supportData.appendingPathComponent(item)
                if !fm.fileExists(atPath: dst.path) {
                    try? fm.copyItem(at: bundledData.appendingPathComponent(item), to: dst)
                }
            }
        }
        let envFile = supportDir.appendingPathComponent("data/env/env")
        if !fm.fileExists(atPath: envFile.path) {
            let content = """
            ASSISTANT_NAME=Warden
            WORKSPACE_ROOT=\(supportDir.appendingPathComponent("workspace").path)
            OLLAMA_URL=http://127.0.0.1:11434
            SHIM_PORT=11435
            STATUS_PORT=3200
            BIND_HOST=127.0.0.1
            DESKTOP_CONTROL_ENABLED=true
            """
            try? content.write(to: envFile, atomically: true, encoding: .utf8)
        }
    }

    func spawnServer() {
        guard let node = nodePath() else {
            showError("Node.js not found", "Install Node >= 20 with: brew install node")
            return
        }
        prepareSupportDir()
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        // Real path (not the supportDir/dist symlink): dist/index.js only boots when
        // import.meta.url matches process.argv[1], and Node resolves symlinks.
        p.arguments = [Bundle.main.resourceURL!.appendingPathComponent("dist/index.js").path]
        p.currentDirectoryURL = supportDir
        var env = ProcessInfo.processInfo.environment
        env["STATUS_PORT"] = "3200"
        env["BIND_HOST"] = "127.0.0.1"
        env["CLOUD_BOT_GATEWAY_PORT"] = env["CLOUD_BOT_GATEWAY_PORT"] ?? (portFree(3201) ? "3201" : "3211")
        env["WORKSPACE_ROOT"] = supportDir.appendingPathComponent("workspace").path
        env["OLLAMA_URL"] = env["OLLAMA_URL"] ?? "http://127.0.0.1:11434"
        env["SHIM_PORT"] = "11435"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + (env["PATH"] ?? "/usr/bin:/bin")
        p.environment = env
        fm.createFile(atPath: logFile.path, contents: nil)
        if let fh = try? FileHandle(forWritingTo: logFile) {
            p.standardOutput = fh
            p.standardError = fh
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if self.serverProcess === proc && proc.terminationStatus != 0 {
                    self.showError("Warden server exited", "Exit \(proc.terminationStatus)\n\n" + self.logTail())
                }
            }
        }
        do {
            try p.run()
            serverProcess = p
        } catch {
            showError("Could not start Warden server", "\(error.localizedDescription)\n\n" + logTail())
        }
    }

    func ensureServer() {
        if isServerUp() {
            attached = true
            loadDashboard()
            return
        }
        attached = false
        showMessage("Starting Warden…", "Waiting for http://127.0.0.1:\(port)")
        spawnServer()
        pollUntilUp(tries: 45) // ~90s
    }

    func pollUntilUp(tries: Int) {
        if isServerUp() {
            DispatchQueue.main.async { self.loadDashboard() }
            return
        }
        if tries <= 0 {
            DispatchQueue.main.async { self.showError("Warden did not answer", "Timed out waiting for http://127.0.0.1:\(self.port)\n\n" + self.logTail()) }
            return
        }
        if let p = serverProcess, !p.isRunning {
            DispatchQueue.main.async { self.showError("Warden server exited", "Exit \(p.terminationStatus)\n\n" + self.logTail()) }
            return
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { self.pollUntilUp(tries: tries - 1) }
    }

    func logTail() -> String {
        guard let data = try? Data(contentsOf: logFile), let s = String(data: data, encoding: .utf8) else { return "(no log)" }
        return String(s.suffix(4000))
    }

    func loadDashboard() {
        webView.load(URLRequest(url: base))
    }

    func showMessage(_ title: String, _ body: String) {
        let html = "<html><body style='font-family:-apple-system;padding:40px;background:#111;color:#eee'><h2>\(title)</h2><p>\(body)</p></body></html>"
        webView.loadHTMLString(html, baseURL: nil)
    }

    func showError(_ title: String, _ body: String) {
        let esc = body.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: "\n", with: "<br>")
        let html = "<html><body style='font-family:-apple-system;padding:40px;background:#111;color:#eee'><h2>\(title)</h2><pre style='white-space:pre-wrap'>\(esc)</pre></body></html>"
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: WKWebView delegation
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url, let scheme = url.scheme?.lowercased(),
           (scheme == "http" || scheme == "https"),
           let host = url.host, host != "127.0.0.1" && host != "localhost" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert(); a.messageText = "Warden"; a.informativeText = message
        a.addButton(withTitle: "OK"); a.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert(); a.messageText = "Warden"; a.informativeText = message
        a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
        completionHandler(a.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.begin { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
