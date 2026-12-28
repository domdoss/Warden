import Cocoa
import WebKit
import Darwin
import AVFoundation
import EventKit
import Contacts
import Photos
import UserNotifications
import ApplicationServices

class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var statusItem: NSStatusItem!
    var serverProcess: Process?
    var shimProcess: Process?
    var attached = false
    var intentionallyStopped = false
    let port = 3200
    let shimPort = 11435
    let base = URL(string: "http://127.0.0.1:3200")!
    let fm = FileManager.default

    var supportDir: URL {
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("Warden", isDirectory: true)
        try? fm.createDirectory(at: dir.appendingPathComponent("logs"), withIntermediateDirectories: true)
        return dir
    }
    var logFile: URL { supportDir.appendingPathComponent("logs/warden-stdout.log") }
    var shimLogFile: URL { supportDir.appendingPathComponent("logs/shim-stdout.log") }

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
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return r == 0
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Stale WebView/URL cache has served old dashboard assets after rebuilds.
        URLCache.shared.removeAllCachedResponses()
        WKWebsiteDataStore.default().removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
        grantPermissions()
        buildMenu()
        buildWindow()
        ensureServer()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    // MARK: Permissions
    func grantPermissions() {
        // Accessibility (prompts System Settings → Privacy → Accessibility).
        let axKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([axKey: true] as CFDictionary)
        // Screen Recording.
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        // Microphone + Camera.
        AVCaptureDevice.requestAccess(for: .audio) { _ in }
        AVCaptureDevice.requestAccess(for: .video) { _ in }
        // Calendar + Reminders.
        let ek = EKEventStore()
        if #available(macOS 14.0, *) {
            ek.requestFullAccessToEvents { _, _ in }
            ek.requestFullAccessToReminders { _, _ in }
        } else {
            ek.requestAccess(to: .event) { _, _ in }
            ek.requestAccess(to: .reminder) { _, _ in }
        }
        // Contacts.
        CNContactStore().requestAccess(for: .contacts) { _, _ in }
        // Photos.
        PHPhotoLibrary.requestAuthorization { _ in }
        // Notifications.
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        // Apple Events (touching System Events triggers the Automation prompt).
        DispatchQueue.global().async {
            if let script = NSAppleScript(source: "tell application \"System Events\" to count processes") {
                var err: NSDictionary?
                script.executeAndReturnError(&err)
            }
        }
    }

    @objc func grantPermissionsMenu() { grantPermissions() }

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
        viewMenu.addItem(withTitle: "Grant Permissions…", action: #selector(grantPermissionsMenu), keyEquivalent: "")
        viewMenu.addItem(withTitle: "Open Logs Folder", action: #selector(openLogs), keyEquivalent: "")
        for it in viewMenu.items { it.target = self }
        viewItem.submenu = viewMenu
        NSApp.mainMenu = main

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.title = "W"
        let sm = NSMenu()
        sm.addItem(withTitle: "Show Warden", action: #selector(showWindow), keyEquivalent: "")
        sm.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "")
        sm.addItem(withTitle: "Restart Server", action: #selector(restartServer), keyEquivalent: "")
        sm.addItem(withTitle: "Grant Permissions…", action: #selector(grantPermissionsMenu), keyEquivalent: "")
        sm.addItem(withTitle: "Open Logs Folder", action: #selector(openLogs), keyEquivalent: "")
        sm.addItem(.separator())
        sm.addItem(withTitle: "Quit", action: #selector(quitApp), keyEquivalent: "q")
        for it in sm.items { it.target = self }
        statusItem.menu = sm
    }

    @objc func showWindow() { window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    @objc func reload() { webView.reloadFromOrigin() }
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
            DispatchQueue.global().async {
                self.terminateServer()
                DispatchQueue.main.async { self.ensureServer() }
            }
        }
    }

    func terminateServer() {
        intentionallyStopped = true
        let procs = [serverProcess, shimProcess].compactMap { $0 }
        serverProcess = nil
        shimProcess = nil
        for p in procs where p.isRunning { p.terminate() }
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            let anyAlive = procs.contains { $0.isRunning }
            if !anyAlive && portFree(port) && portFree(shimPort) { break }
            usleep(100_000)
        }
        for p in procs where p.isRunning { _ = kill(p.processIdentifier, SIGKILL) }
        let killDeadline = Date().addingTimeInterval(2)
        while Date() < killDeadline && (!portFree(port) || !portFree(shimPort)) {
            usleep(100_000)
        }
    }

    // MARK: Server
    func findExecutable(_ name: String, candidates: [String]) -> String? {
        for c in candidates {
            if fm.isExecutableFile(atPath: c) { return c }
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "command -v \(name)"]
        let pipe = Pipe(); p.standardOutput = pipe
        try? p.run(); p.waitUntilExit()
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return out.isEmpty ? nil : out
    }

    func nodePath() -> String? {
        findExecutable("node", candidates: ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"])
    }

    func pythonPath() -> String? {
        findExecutable("python3", candidates: ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"])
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
        let supportData = supportDir.appendingPathComponent("data")
        try? fm.createDirectory(at: supportData, withIntermediateDirectories: true)
        // Sync bundled services manifest into the support dir.
        let svcSrc = res.appendingPathComponent("data/services.json")
        let svcDst = supportData.appendingPathComponent("services.json")
        if fm.fileExists(atPath: svcSrc.path) {
            if fm.fileExists(atPath: svcDst.path) { try? fm.removeItem(at: svcDst) }
            try? fm.copyItem(at: svcSrc, to: svcDst)
        }
        // Sync bundled skills into the support dir (copy missing files, keep user edits).
        let skillsSrc = res.appendingPathComponent("data/skills")
        let skillsDst = supportData.appendingPathComponent("skills")
        if let enumerator = fm.enumerator(at: skillsSrc, includingPropertiesForKeys: [.isDirectoryKey]) {
            for case let url as URL in enumerator {
                let rel = String(url.path.dropFirst(skillsSrc.path.count).drop(while: { $0 == "/" }))
                if rel.isEmpty { continue }
                let dst = skillsDst.appendingPathComponent(rel)
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue {
                    try? fm.createDirectory(at: dst, withIntermediateDirectories: true)
                } else {
                    try? fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true)
                    if !fm.fileExists(atPath: dst.path) { try? fm.copyItem(at: url, to: dst) }
                }
            }
        }
        let envFile = supportDir.appendingPathComponent("data/env/env")
        if !fm.fileExists(atPath: envFile.path) {
            let content = """
            ASSISTANT_NAME=Warden
            WORKSPACE_ROOT=\(supportDir.appendingPathComponent("workspace").path)
            OLLAMA_URL=http://127.0.0.1:11435
            SHIM_PORT=11435
            STATUS_PORT=3200
            BIND_HOST=127.0.0.1
            DESKTOP_CONTROL_ENABLED=true
            """
            try? content.write(to: envFile, atomically: true, encoding: .utf8)
        }
    }

    func spawnShim() {
        if let p = shimProcess, p.isRunning { return }
        if !portFree(shimPort) { return }
        guard let python = pythonPath() else { return }
        let res = Bundle.main.resourceURL!
        let p = Process()
        p.executableURL = URL(fileURLWithPath: python)
        p.arguments = [res.appendingPathComponent("llm/bin/shim.py").path]
        p.currentDirectoryURL = supportDir
        var env = ProcessInfo.processInfo.environment
        let home = fm.homeDirectoryForCurrentUser.path
        env["SHIM_PORT"] = "\(shimPort)"
        env["OLLAMA_URL"] = "http://127.0.0.1:11434"
        env["WARDEN_ENDPOINTS_FILE"] = supportDir.appendingPathComponent("data/llm-endpoints.json").path
        env["WARDEN_DB"] = supportDir.appendingPathComponent("store/messages.db").path
        env["PYTHONUNBUFFERED"] = "1"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:\(home)/.local/bin:\(home)/.opencode/bin:" + (env["PATH"] ?? "/usr/bin:/bin")
        p.environment = env
        fm.createFile(atPath: shimLogFile.path, contents: nil)
        if let fh = try? FileHandle(forWritingTo: shimLogFile) {
            p.standardOutput = fh
            p.standardError = fh
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if self.shimProcess === proc { self.shimProcess = nil }
            }
        }
        do {
            try p.run()
            shimProcess = p
        } catch {
            // Shim failure is non-fatal: Warden can still talk to Ollama directly.
        }
    }

    func spawnServer() {
        guard let node = nodePath() else {
            showError("Node.js not found", "Install Node >= 20 with: brew install node")
            return
        }
        prepareSupportDir()
        spawnShim()
        intentionallyStopped = false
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
        env["OLLAMA_URL"] = env["OLLAMA_URL"] ?? "http://127.0.0.1:11435"
        env["SHIM_PORT"] = "\(shimPort)"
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
                guard self.serverProcess === proc else { return }
                self.serverProcess = nil
                if self.intentionallyStopped { return }
                if proc.terminationStatus != 0 {
                    self.showError("Warden server exited", "Exit \(proc.terminationStatus)\n\n" + self.logTail())
                }
                // Supervise: respawn after 0.5s (also makes /api/server/restart exit-0 work).
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                    guard !self.intentionallyStopped, self.serverProcess == nil else { return }
                    if self.isServerUp() {
                        self.attached = true
                        self.loadDashboard()
                        return
                    }
                    self.spawnServer()
                    self.pollUntilUp(tries: 45)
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
        prepareSupportDir()
        spawnShim()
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
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { self.pollUntilUp(tries: tries - 1) }
    }

    func logTail() -> String {
        guard let data = try? Data(contentsOf: logFile), let s = String(data: data, encoding: .utf8) else { return "(no log)" }
        return String(s.suffix(4000))
    }

    func loadDashboard() {
        var req = URLRequest(url: base)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        webView.load(req)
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
