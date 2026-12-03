import AppKit
import Foundation
import CryptoKit

private func check(_ condition: @autoclosure () -> Bool, _ message: String) {
  if !condition() { fatalError(message) }
}

private func waitUntil(_ message: String, _ predicate: () -> Bool) {
  let deadline = Date().addingTimeInterval(5)
  while !predicate() && Date() < deadline {
    RunLoop.current.run(until: Date().addingTimeInterval(0.005))
  }
  check(predicate(), message)
}

private struct CrossProjectTestProvider: NativeReaderDocumentProviding {
  let documentValue: NativeReaderDocument
  let fail: Bool
  func document(for context: NativeReaderRequestContext) async throws -> NativeReaderDocument {
    if fail { throw NativeReaderOperationFailure.unavailable }
    return documentValue.rebinding(generation: context.generation)
  }
}

private struct DelayedCrossProjectProvider: NativeReaderDocumentProviding {
  let documentValue: NativeReaderDocument
  let entered: DispatchSemaphore
  let release: DispatchSemaphore
  let finished: DispatchSemaphore
  var fail = false
  func document(for context: NativeReaderRequestContext) async throws -> NativeReaderDocument {
    entered.signal()
    let release = self.release
    await withCheckedContinuation { continuation in
      DispatchQueue.global().async {
        _ = release.wait(timeout: .now() + 5)
        continuation.resume()
      }
    }
    finished.signal()
    if fail { throw NativeReaderOperationFailure.unavailable }
    return documentValue.rebinding(generation: context.generation)
  }
}

private final class CompletionCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0
  func increment() { lock.lock(); defer { lock.unlock() }; value += 1 }
  var count: Int { lock.lock(); defer { lock.unlock() }; return value }
}

private final class FindSenderTextView: NSTextView {
  var receivedTag: Int?
  override func performTextFinderAction(_ sender: Any?) {
    receivedTag = (sender as? NSMenuItem)?.tag
  }
}

// AppKit does not key invisible windows. Override only that lookup so Find
// exercises NSApp's real responder dispatch without displaying or activating UI.
private final class OffscreenApplication: NSApplication {
  var readerKeyWindow: NSWindow?
  override var keyWindow: NSWindow? { readerKeyWindow ?? super.keyWindow }
}

private final class PIDGate {
  let entered = CompletionCounter()
  let release = DispatchSemaphore(value: 0)
}

// Every mutable field is protected by lock, including gated PID observations.
private final class Services: ProjectControlling, @unchecked Sendable {
  private let lock = NSLock()
  private var running: [String: Int] = [:]
  private var commands: [String] = []
  private var gates: [String: [PIDGate]] = [:]
  private var observations: [String: Int] = [:]
  func holdNextPID(_ label: String) -> PIDGate {
    lock.lock(); defer { lock.unlock() }
    let gate = PIDGate(); gates[label, default: []].append(gate); return gate
  }
  func observationCount(_ label: String) -> Int {
    lock.lock(); defer { lock.unlock() }; return observations[label, default: 0]
  }
  func jobPID(_ label: String) -> Int? {
    check(!Thread.isMainThread, "PID observation blocked the UI thread")
    lock.lock()
    let pid = running[label]
    observations[label, default: 0] += 1
    let gate = gates[label]?.isEmpty == false ? gates[label]?.removeFirst() : nil
    lock.unlock()
    if let gate { gate.entered.increment(); _ = gate.release.wait(timeout: .now() + 5) }
    return pid
  }
  func control(_ action: String, _ profile: Profile) throws {
    check(!Thread.isMainThread, "service command blocked the UI thread")
    lock.lock()
    defer { lock.unlock() }
    commands.append(action)
    running[profile.label] = action == "stop" ? nil : 712
  }
  func setRunningExternally(_ profile: Profile, running isRunning: Bool) {
    lock.lock(); defer { lock.unlock() }
    running[profile.label] = isRunning ? 712 : nil
  }
  var actions: [String] {
    lock.lock()
    defer { lock.unlock() }
    return commands
  }
}

private final class BlockingStore: SettingsPersisting {
  let store: SettingsStore
  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  var blocked = false
  var failSave = false
  init(_ store: SettingsStore) { self.store = store }
  func save(_ settings: Settings) throws {
    if blocked {
      entered.signal()
      _ = release.wait(timeout: .now() + 5)
    }
    if failSave { throw FlowError(message: "injected selection save failure") }
    try store.save(settings)
  }
}

private func allDescendants(of view: NSView) -> [NSView] {
  [view] + view.subviews.flatMap { allDescendants(of: $0) }
}

// AppKit discards dirty regions for invisible windows; retain invalidation requests
// while still forwarding them to the real view implementation.
private final class OffscreenSettingsCard: SettingsCardView {
  private var displayRequested = false
  override var needsDisplay: Bool {
    get { displayRequested }
    set { displayRequested = newValue; super.needsDisplay = newValue }
  }
}

private func verifyOverflow(_ app: FlowApp) {
  let items = app.overflowMenu().items
  check(items.map(\.title) == ["미리보기 재시작", "미리보기 주소 복사", "로그 보기", "", "에디터 연결…", "", "설정 파일 보기", "사용·업데이트·복구 안내"], "unified overflow grouping")
  check(items.compactMap(\.action) == [#selector(FlowApp.restart), #selector(FlowApp.copyPreviewAddress), #selector(FlowApp.openLogs), #selector(FlowApp.connectEditor), #selector(FlowApp.revealSettings), #selector(FlowApp.guide)], "overflow actions")
  check(items.filter { $0.action != nil }.allSatisfy { $0.target === app }, "overflow target wiring")
}

private func verifyStatusMenu(_ app: FlowApp) {
  let items = app.statusItem.menu!.items
  check(items.first?.title == (app.active.map { "\($0.name) · " + (app.snapshot?.pid != nil ? "실행 중" : "중지됨") } ?? "프로젝트 없음"), "menu status summary")
  check(items.first?.isEnabled == false && items.first?.action == nil, "status line must be disabled")
  check(items.filter(\.isSeparatorItem).count == 4, "menu groups")
  check(items.dropFirst().map(\.title) == [
    "", "홈 열기", "읽기 시작", "웹 브라우저에서 열기", "오프라인 문서 열기", "",
    app.snapshot?.pid != nil ? "미리보기 중지" : "미리보기 시작", "미리보기 재시작", "에디터 연결…", "미리보기 주소 복사", "로그 보기", "",
    "설정…", "상태 새로고침", "로그인 시 자동 실행", "사용·업데이트·복구 안내", "Lagrangian 정보", "", "Lagrangian 종료 (미리보기 유지)",
  ], "Korean status menu order")
  for (selector, key) in [(#selector(FlowApp.showWindow), "0"), (#selector(FlowApp.openPreview), "o"), (#selector(FlowApp.showSettings), ","), (#selector(FlowApp.quit), "q")] {
    let item = items.first { $0.action == selector }
    check(item?.keyEquivalent == key && item?.target === app, "menu shortcut/target")
  }
  let login = items.first { $0.action == #selector(FlowApp.toggleLogin) }!
  check(login.title == "로그인 시 자동 실행" && login.state == (app.loginEnabled ? .on : .off), "login menu state")
  check(app.validateMenuItem(login) == app.enabled(#selector(FlowApp.toggleLogin)), "login menu permission")
}

private func verifyMinimalHome(_ app: FlowApp, profile: Profile) {
  let root = app.window.contentView!
  root.layoutSubtreeIfNeeded()
  let home = app.homeView!
  let views = allDescendants(of: root)
  check(app.window.titleVisibility == .hidden && app.window.titlebarAppearsTransparent && app.window.titlebarSeparatorStyle == .none, "Home chrome")
  check(app.window.styleMask.contains(.resizable) && app.window.minSize == NSSize(width: 520, height: 440), "resizable Home minimum")
  check(app.window.frame.size == NSSize(width: 760, height: 656), "library default geometry")
  check(home.header.frame.height == 56 && home.header.frame.minY >= root.bounds.height - app.window.contentLayoutRect.height, "traffic-light-safe header")
  check(app.brandMark.frame.size == NSSize(width: 32, height: 30), "brand size")
  let headerButtons = allDescendants(of: home.header).compactMap { $0 as? NativeDesignButton }
  check(headerButtons.map { $0.identifier?.rawValue ?? "" } == ["home.addProject", "home.search", "home.graph", "home.settings"], "header icon actions only")
  check(headerButtons.allSatisfy { $0.designRole == .ghost && $0.title.isEmpty && $0.imagePosition == .imageOnly }, "ghost icon header roles")
  check(!allDescendants(of: home.header).contains { $0.identifier?.rawValue.contains("appearance") == true }, "header theme toggle")
  check(!views.contains { $0.identifier?.rawValue == "home.sectionHeading" || $0.identifier?.rawValue == "home.searchField" || $0.identifier?.rawValue == "home.refreshStatus" }, "legacy heading, inline search, and bottom refresh removed")
  check(!home.searchOverlay.isOpen && home.searchOverlay.isHidden, "search overlay starts closed")
  check(home.cards.count == app.settings.profiles.count && home.visibleIDs == app.settings.profiles.map(\.id), "one card per profile")
  check(home.scrollView.frame.width == root.bounds.width, "scrollbar at trailing edge")
  let card = home.cards[profile.id]!
  check(card.openButton.superview === card && card.overflowButton.superview === card, "sibling card controls")
  check(card.overflowButton.frame.size == NSSize(width: 40, height: 40) && card.overflowButton.radius == 8 && card.overflowButton.image != nil, "vernier overflow target and concentric radius")
  check(card.titleLabel.maximumNumberOfLines == 3 && card.openButton.toolTip == "\(profile.displayName)\n\(profile.path(profile.entry))", "wrapping card and tooltip")
  check(card.openButton.accessibilityLabel() == "\(profile.displayName), 미리보기 중지됨, 열기", "unique open AX")
  check(card.overflowButton.accessibilityLabel() == "\(profile.displayName) 작업 메뉴", "unique overflow AX")
  let labels = views.compactMap { $0 as? NSTextField }.filter { !$0.isHiddenOrHasHiddenAncestor }.map(\.stringValue)
  check(!labels.contains { $0.contains(profile.root) || $0.contains(profile.url) || $0.contains("127.0.0.1") || $0.contains("https://") }, "raw Home path/address")
  check(!views.contains { $0 is NSTabView || $0 is NSPopUpButton }, "legacy tabs or picker in Home")
}

private actor EditorRevocationTrace {
  var managerCalls: [[String]] = []
  var tombstones: [String] = []
  var closedConsents: [String] = []
  func manager(_ args: [String]) { managerCalls.append(args) }
  func tombstone(_ operation: String, consent: String) {
    tombstones.append(operation)
    if operation == "close" { closedConsents.append(consent) }
  }
}

private func editorResolver(trace: EditorRevocationTrace, failBeforeAttach: Bool = false) -> NativeReaderManagedResolver {
  let scope = String(repeating: "a", count: 64)
  let service = ["pid": 123, "startedAt": 456]
  let network = NativeReaderNetwork(send: { request, _ in
    if request.url!.path.hasSuffix("api/state") {
      return NativeReaderHTTPResponse(status: 200, headers: [:], data: try JSONSerialization.data(withJSONObject:
        ["documentID": "doc", "service": service, "revision": "rev"]))
    }
    if request.url!.path.hasSuffix("api/native-document") {
      let identity = NativeDocumentIdentity(documentID: "doc", serviceID: "reader:123:456", revision: "rev", scope: .service)
      let node = NativeReaderNode(id: "n", sectionID: "s", kind: .text, canonicalText: "x", displayText: "x",
        rangeUTF16: [0, 1], offsets: NativeTextOffsets("x"), children: [], anchors: [], annotationTargets: [],
        visible: true, mapping: .unmapped, passageKey: nil, direction: nil, language: nil, headingLevel: nil,
        math: nil, cell: nil, link: nil, assetID: nil, alt: nil)
      let generation = Int(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "generation" }?.value ?? "1")!
      let document = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: generation,
        requiredCapabilities: ["semantic-tree-v1"], blocks: [node], assets: [], diagnostics: [])
      return NativeReaderHTTPResponse(status: 200, headers: ["content-type": "application/json", "x-native-input-id": scope], data: try JSONEncoder().encode(document))
    }
    let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
    await trace.tombstone(body["operation"] as! String, consent: body["consentID"] as! String)
    return NativeReaderHTTPResponse(status: 200, headers: ["content-type": "application/json"], data: Data("{}".utf8))
  }, stream: { _ in AsyncThrowingStream { $0.finish() } })
  return NativeReaderManagedResolver(attach: { args in
    await trace.manager(args)
    if args.contains("--native-editor-scope") {
      if failBeforeAttach { throw NativeReaderOperationFailure.unavailable }
      return try JSONSerialization.data(withJSONObject: ["scope": scope, "requestBinding": String(repeating: "b", count: 64)])
    }
    if args.contains("--release-native-editor-operation") { return Data("{\"released\":true}".utf8) }
    let operation = args[args.firstIndex(of: "--native-editor-operation")! + 1]
    return try JSONSerialization.data(withJSONObject: ["url": "http://127.0.0.1:1234/", "documentID": "doc",
      "service": service, "editorAttachment": "token", "nativeEditorActions": 1,
      "nativeEditorOperation": operation, "nativeEditorScope": scope])
  }, network: network)
}

private func verifyManagedRevocation() async throws {
  let trace = EditorRevocationTrace()
  let resolver = editorResolver(trace: trace)
  let editor = NativeReaderManagedEditor(address: "editor", executable: "/bin/sh", ownerPID: 123,
    controlFile: "/fixture/control", consentID: UUID())
  let client = NativeReaderManagedClient(resolver: resolver, root: "/fixture", entry: "main.typ", editor: editor)
  let identity = try await client.target()
  let context = NativeReaderRequestContext(requestID: UUID(), viewID: UUID(), generation: 1, target: identity)
  _ = try await client.document(for: context)
  let transport = try await client.currentActions().transport
  // Establish an editor context; the preliminary selection tombstone is excluded below.
  try await transport.revokeEditorSelection(context: context)
  await client.revokeEditorConsent()
  await client.revokeEditorConsent()
  let calls = await trace.managerCalls
  let tombstones = await trace.tombstones
  check(calls.filter { $0.contains("--attach") }.count == 1, "managed attach")
  check(calls.filter { $0.contains("--native-editor-scope") }.count == 1, "scope lookup repeated")
  check(calls.filter { $0.contains("--release-native-editor-operation") }.count == 1, "editor lease cleanup repeated")
  check(tombstones == ["revoke", "close"], "managed editor tombstone repeated")
}

@MainActor private func verifyCrossProjectManagedConsent(environment: AppEnvironment, descriptor: URL,
    profile: Profile, other: Profile) async throws {
  func until(_ message: String, _ predicate: () async -> Bool) async throws {
    for _ in 0..<500 {
      if await predicate() { return }
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    check(false, message)
  }
  var closedConsents = [String]()
  for mode in ["pre-attach-failure", "post-attach-failure", "post-attach-cancel"] {
    let flow = FlowApp(environment: environment, isolated: true, noActivate: true, showNativeWindow: false)
    flow.settings.profiles = [profile, other]; flow.settings.selectedID = profile.id
    defer { flow.cancelPendingCrossProjectTransition(); flow.nativeWindow?.dispose(); flow.session.dispose() }
    flow.settings.selectedID = other.id
    let targetConnected = try await flow.connectEditor(descriptor: descriptor, for: other, consent: { true })
    check(targetConnected, "target consent")
    flow.settings.selectedID = profile.id
    let originConnected = try await flow.connectEditor(descriptor: descriptor, for: profile, consent: { true })
    check(originConnected, "origin consent")
    let trace = EditorRevocationTrace()
    flow.managedResolver = editorResolver(trace: trace)
    _ = flow.readNative(profile, progress: { _ in })
    try await until("managed origin ready") { flow.nativeWindow?.session.state == .reading }
    let origin = flow.nativeWindow!
    var candidate: NativeReaderWindowController?
    var progress: ((NativeReadProgress) -> Void)?
    var candidateFailed = false
    // Hold only adoption notification; the real managed resolver, transport and
    // window still attach/load/prepare. This exposes the provisional interval.
    flow.crossProjectOpen = { window, target, callback in
      candidate = window; progress = callback
      return window.open(target, progress: { event in
        if case .failed = event { candidateFailed = true; callback(event) }
      })
    }
    let location = CrossProjectNavigationEntry(profileID: other.id, documentTitle: other.name,
      anchor: nil, blockID: nil, scrollOffset: 0)
    flow.settings.selectedID = other.id
    flow.managedResolver = editorResolver(trace: trace, failBeforeAttach: mode == "pre-attach-failure")
    let attachesBefore = await trace.managerCalls.filter { $0.contains("--attach") }.count
    let closesBefore = await trace.closedConsents.count
    let revokesBefore = await trace.tombstones.filter { $0 == "revoke" }.count
    check(flow.beginCrossProjectTransition(to: other, targetLocation: location,
      pushOnSuccess: nil, popOnSuccess: false), "managed candidate created")
    if mode == "pre-attach-failure" {
      try await until("pre-attach failure returned reservation") { candidateFailed }
      let attaches = await trace.managerCalls.filter { $0.contains("--attach") }.count
      check(attaches == attachesBefore, "pre-attach failure invoked attach")
    } else {
      try await until("managed candidate ready before adoption") { candidate?.session.state == .reading }
      let args = await trace.managerCalls.last { $0.contains("--attach") }!
      check(args.contains("--native-editor-consent") && args.contains("--native-editor-operation"), "attach omitted consent")
      for (flag, value) in [("--editor-server", "fixture"), ("--nvim", "/bin/sh"),
                            ("--owner-pid", String(ProcessInfo.processInfo.processIdentifier)),
                            ("--control-file", descriptor.deletingLastPathComponent().appendingPathComponent("editor-control").path)] {
        check(args[args.firstIndex(of: flag)! + 1] == value, "attach descriptor argument")
      }
      try candidate!.textView.select(from: .init(blockID: "n", utf16: 0, affinity: .downstream),
                                    to: .init(blockID: "n", utf16: 1, affinity: .upstream))
      try await until("candidate editor context") { await trace.tombstones.filter { $0 == "revoke" }.count > revokesBefore }
      if mode == "post-attach-cancel" { flow.cancelPendingCrossProjectTransition() }
      else { progress?(.failed("after attach")) }
      try await until("candidate close tombstone") { await trace.closedConsents.count > closesBefore }
      let closed = await trace.closedConsents.last!
      check(UUID(uuidString: closed) != nil, "close tombstone omitted consent")
    }
    check(flow.nativeWindow === origin && !flow.crossProjectNavigationStack.canGoBack, "failure replaced origin/history")
    let action: Selector = mode == "pre-attach-failure" ? #selector(FlowApp.disconnectEditor) : #selector(FlowApp.connectEditor as (FlowApp) -> () -> Void)
    let title = mode == "pre-attach-failure" ? "에디터 연결 해제" : "에디터 연결…"
    check(flow.overflowMenu().items.contains { $0.action == action && $0.title == title }, "consent restoration boundary")
    flow.settings.selectedID = profile.id
    check(flow.overflowMenu().items.contains { $0.action == #selector(FlowApp.disconnectEditor) }, "origin consent lost")
    let calls = await trace.managerCalls
    let expected = mode == "pre-attach-failure" ? 0 : 1
    check(calls.filter { $0.contains("--release-native-editor-operation") }.count == expected, "candidate editor lease not retired")
    closedConsents += await trace.closedConsents
  }
  check(closedConsents.count == 2 && Set(closedConsents).count == 2, "candidate reused closed consent")
}

@main
struct FlowAppTests {
  @MainActor static func main() throws {
    _ = OffscreenApplication.shared
    NSApp.setActivationPolicy(.prohibited)
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    try Data("Hello".utf8).write(to: root.appendingPathComponent("main.typ"))
    let profile = Profile(
      id: "test", name: "Reading fixture", root: root.path, entry: "main.typ",
      fonts: [], packages: "", port: 23625, publicURL: "", label: "test.reading")
    var other = profile
    other.id = "other"
    other.name = "Other project"
    other.port = 23626
    other.label = "test.other"
    let environment = AppEnvironment(
      variables: ["FLOW_DATA_DIR": root.appendingPathComponent("data").path],
      userHome: root, executable: root.appendingPathComponent("flow"))
    let store = SettingsStore(directory: environment.support)
    let storage = BlockingStore(store)
    let services = Services()
    let appearanceDomain = "nhu.tests." + UUID().uuidString
    let appearanceDefaults = UserDefaults(suiteName: appearanceDomain)!
    defer { appearanceDefaults.removePersistentDomain(forName: appearanceDomain) }
    let delegate = FlowApp(
      environment: environment,
      projectService: ProjectService(store: storage, launchAgents: services), appearanceDefaults: appearanceDefaults)
    var opens: [URL] = []
    var probes: [(PreviewReadiness) -> Void] = []
    delegate.session = ReadingSessionController(
      launchAgents: services,
      onChange: { [weak delegate] in delegate?.render($0) },
      openBrowser: {
        opens.append($0)
        return true
      },
      probe: { _, completion in
        probes.append(completion)
        return {}
      },
      startupTimeout: 2, retryInterval: 0.01)
    delegate.settings = Settings(selectedID: profile.id, profiles: [profile, other])
    try store.save(delegate.settings)
    delegate.buildWindow()
    check(delegate.window.frame.size == NSSize(width: 760, height: 656), "initial Home frame before session snapshot")
    check(delegate.status.isHiddenOrHasHiddenAncestor, "initial populated Home banner must be collapsed")
    delegate.populate()
    defer {
      delegate.session.dispose()
      delegate.settingsWindow?.close()
      delegate.window.close()
    }
    waitUntil("initial stopped status") { delegate.snapshot?.phase == .stopped }

    switch CommandLine.arguments[1] {
    case "cross-project-navigation":
      let packages = root.appendingPathComponent("packages")
      let catalogURL = packages.appendingPathComponent("local/project-references/0.1.0/projects.json")
      try FileManager.default.createDirectory(at: catalogURL.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data("""
        {"schema":1,"projects":{"other":{"title":"Other","pdf_url":"https://example.test/other.pdf","references":{"target":{"page":1,"text":"Target text"}},"ambiguous_labels":[]}}}
        """.utf8).write(to: catalogURL)
      var origin = profile; origin.packages = packages.path
      other.packages = packages.path; other.projectRefKey = "other"
      delegate.settings.profiles = [origin, other]
      let identity = NativeDocumentIdentity(documentID: "doc", serviceID: "service", revision: "rev", scope: .fixture)
      let text = "Target text"
      let leaf = NativeReaderNode(id: "leaf", sectionID: "section", kind: .text, canonicalText: text, displayText: text,
        rangeUTF16: [0, text.utf16.count], offsets: NativeTextOffsets(text), children: [], anchors: [],
        annotationTargets: [], visible: true, mapping: .unmapped, passageKey: nil, direction: nil, language: nil,
        headingLevel: nil, math: nil, cell: nil, link: nil, assetID: nil, alt: nil)
      var link = NativeReaderNode(id: "link", sectionID: "section", kind: .link, canonicalText: text, displayText: text,
        rangeUTF16: [0, text.utf16.count], offsets: NativeTextOffsets(text), children: [leaf], anchors: ["origin", "target"],
        annotationTargets: [], visible: true, mapping: .unmapped, passageKey: "published-block", direction: nil, language: nil,
        headingLevel: nil, math: nil, cell: nil, link: "https://example.test/other.pdf#page=1", assetID: nil, alt: nil)
      link.projectRef = NativeProjectRefMetadata(project: "other", label: "target", title: nil, page: nil, text: nil)
      let document = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: 1,
        requiredCapabilities: ["semantic-tree-v1"], blocks: [link], assets: [], diagnostics: [])
      var failing = false
      var lastCandidate: NativeReaderWindowController?
      delegate.nativeWindowControllerFactory = { _ in
        let made = NativeReaderWindowController(provider: CrossProjectTestProvider(documentValue: document, fail: failing),
          target: { _ in identity }, show: false, avoidActivation: true, fixtureMode: true)
        lastCandidate = made
        return made
      }
      delegate.crossProjectDocumentLoader = { _ in document }
      var ready = false
      _ = delegate.readNative(origin) { if case .windowInitialized = $0 { ready = true } }
      waitUntil("origin ready or failed") { ready || delegate.nativeWindow?.session.failure != nil }
      check(ready, "origin failed: " + (delegate.nativeWindow?.session.failure ?? "unknown"))
      let initial = delegate.nativeWindow!
      check(initial.crossProjectCatalogProvider?()?.projects["other"] != nil, "catalog loaded")
      guard case let .unique(target) = initial.crossProjectCatalogProvider?()?.resolve(projectKey: "other", label: "target") else { fatalError("catalog target") }
      var loaded = false
      var snippet: CrossProjectPreviewContent?
      Task { @MainActor in snippet = await initial.crossProjectSnippetLoader?(target); loaded = true }
      waitUntil("snippet loaded") { loaded }
      check(snippet?.snippetText == text, "snippet extracted")
      let missing = CrossProjectTarget(projectKey: "missing", label: target.label, project: target.project, entry: target.entry)
      loaded = false; Task { @MainActor in snippet = await initial.crossProjectSnippetLoader?(missing); loaded = true }
      waitUntil("unmatched snippet") { loaded }
      check(snippet == nil, "unmatched snippet fallback")
      delegate.crossProjectDocumentLoader = { _ in throw NativeReaderOperationFailure.unavailable }
      loaded = false; Task { @MainActor in snippet = await initial.crossProjectSnippetLoader?(target); loaded = true }
      waitUntil("snippet error") { loaded }
      check(snippet == nil, "snippet error fallback")
      delegate.crossProjectDocumentLoader = { _ in document }
      var duplicate = other; duplicate.id = "duplicate"
      delegate.settings.profiles.append(duplicate)
      loaded = false; Task { @MainActor in snippet = await initial.crossProjectSnippetLoader?(target); loaded = true }
      waitUntil("ambiguous snippet") { loaded }
      check(snippet == nil, "ambiguous snippet fallback")
      let content = CrossProjectPreviewContent(projectKey: "other", projectTitle: "Other", referenceText: text, label: "target", snippetText: text, truncated: false)
      let position = initial.textView.currentCrossProjectPosition()
      let returnEntry = CrossProjectNavigationEntry(profileID: origin.id, documentTitle: origin.name, anchor: position.anchor, blockID: position.blockID, scrollOffset: position.scrollOffset)
      initial.onOpenCrossProjectTarget?(content, returnEntry)
      check(delegate.nativeWindow === initial && !delegate.crossProjectNavigationStack.canGoBack, "ambiguous jump ignored")
      delegate.settings.profiles.removeLast()
      check(initial.textView.activate(nodeID: "link"), "first click")
      waitUntil("preview") { initial.activeCrossProjectPreviewView?.content.snippetText == text }
      initial.activeCrossProjectPreviewView?.openButton.performClick(nil)
      waitUntil("jump committed") { delegate.nativeProfile?.id == other.id }
      let destination = delegate.nativeWindow!
      check(destination !== initial && delegate.crossProjectNavigationStack.peek() == returnEntry, "jump pushed origin")
      check(destination.textView.focusedNodeID == "link", "target anchor restored")
      check(destination.textView.scrollToCrossProjectLocation(anchor: "published-block", blockID: nil, scrollOffset: nil),
            "the native reader can also reach a published passage key")
      delegate.crossProjectNavigationStack.push(.init(profileID: "deleted-profile", documentTitle: "Deleted", anchor: nil, blockID: nil, scrollOffset: 0))
      check(destination.onReturnFromCrossProject?() == true, "back skips deleted profile and starts next entry")
      waitUntil("back committed") { delegate.nativeProfile?.id == origin.id }
      let restored = delegate.nativeWindow!
      check(!delegate.crossProjectNavigationStack.canGoBack && restored.textView.focusedNodeID == "link", "back popped and restored origin")
      failing = true
      restored.onOpenCrossProjectTarget?(content, returnEntry)
      waitUntil("failed jump disposed") { lastCandidate?.session.state == .disposed }
      check(delegate.nativeWindow === restored && !delegate.crossProjectNavigationStack.canGoBack, "failed jump preserved origin")
      delegate.crossProjectNavigationStack.push(returnEntry)
      check(restored.onReturnFromCrossProject?() == true, "failed back started")
      waitUntil("failed back disposed") { lastCandidate?.session.state == .disposed }
      check(delegate.nativeWindow === restored && delegate.nativeProfile?.id == origin.id && delegate.crossProjectNavigationStack.peek() == returnEntry, "failed back preserved state")
      let exactEntry = CrossProjectNavigationEntry(profileID: origin.id, documentTitle: origin.name, anchor: "b-auto", blockID: "link", scrollOffset: 312)
      delegate.crossProjectNavigationStack.push(exactEntry)
      check(restored.onReturnFromCrossProject?() == true, "exact back started")
      check(lastCandidate?.pendingCrossProjectTarget?.anchor == nil && lastCandidate?.pendingCrossProjectTarget?.blockID == "link"
        && lastCandidate?.pendingCrossProjectTarget?.scrollOffset == 312, "back prefers exact block position")
      waitUntil("exact back failed") { lastCandidate?.session.state == .disposed }
      check(delegate.crossProjectNavigationStack.peek() == exactEntry, "failed exact back preserves original entry")
      _ = delegate.crossProjectNavigationStack.pop()
      for blockID in [nil, ""] as [String?] {
        let fallbackEntry = CrossProjectNavigationEntry(profileID: origin.id, documentTitle: origin.name, anchor: "target", blockID: blockID, scrollOffset: 0)
        delegate.crossProjectNavigationStack.push(fallbackEntry)
        check(restored.onReturnFromCrossProject?() == true, "fallback back started")
        check(lastCandidate?.pendingCrossProjectTarget?.anchor == "target", "back preserves fallback anchor")
        waitUntil("fallback back failed") { lastCandidate?.session.state == .disposed }
        check(delegate.crossProjectNavigationStack.peek() == fallbackEntry, "failed fallback back preserves entry")
        _ = delegate.crossProjectNavigationStack.pop()
      }
      // A stale local layout must not commit a transition before live confirmation.
      for liveFails in [true, false] {
        let cacheRoot = URL(fileURLWithPath: root.path.hasPrefix("/var/") ? "/private" + root.path : root.path)
        let cache = NativeReaderLayoutCache(root: cacheRoot.appendingPathComponent("stale-cache-\(liveFails)"))
        let staleLink = NativeReaderNode(id: "link", sectionID: "section", kind: .link, canonicalText: text, displayText: text,
          rangeUTF16: [0, text.utf16.count], offsets: NativeTextOffsets(text), children: [leaf], anchors: ["origin"],
          annotationTargets: [], visible: true, mapping: .unmapped, passageKey: nil, direction: nil, language: nil,
          headingLevel: nil, math: nil, cell: nil, link: "https://example.test/other.pdf#page=1", assetID: nil, alt: nil)
        let stale = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: 1,
          requiredCapabilities: ["semantic-tree-v1"], blocks: [staleLink], assets: [], diagnostics: [])
        let snapshot = NativeReaderLayoutSnapshot(ownerID: [other.id, other.root, other.entry].joined(separator: "\n"),
          key: NativeReaderLayoutCacheKey(documentID: identity.documentID, revision: identity.revision,
            width: 640, fontSize: 14, fontName: "system", theme: "light"), document: stale,
          restoration: .init(blockID: "link", offset: 0, zoom: 1, selectionTicket: nil, fragments: []),
          viewedBlockIDs: ["link"], layouts: [:], assets: [:])
        var saved = false; var saveError: Error?
        Task { @MainActor in
          do { try await cache.save(snapshot) } catch { saveError = error }
          saved = true
        }
        waitUntil("stale cache saved") { saved }
        check(saveError == nil, "stale cache fixture invalid: \(String(describing: saveError))")
        let entered = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0), finished = DispatchSemaphore(value: 0)
        delegate.nativeWindowControllerFactory = { _ in
          let provider = DelayedCrossProjectProvider(documentValue: document, entered: entered, release: release,
            finished: finished, fail: liveFails)
          let made = NativeReaderWindowController(provider: provider, target: { _ in identity },
            show: false, avoidActivation: true, fixtureMode: true, layoutCache: cache)
          lastCandidate = made
          return made
        }
        let before = delegate.crossProjectNavigationStack.peek()
        var sawOffline = false
        delegate.crossProjectOpen = { window, profile, progress in
          let cancel = window.open(profile, progress: progress)
          let original = window.session.onChange
          window.session.onChange = {
            original?()
            if !sawOffline && window.session.isCachedCopy && window.session.state == .offline && window.session.failure == nil {
              sawOffline = true
              check(window.pendingCrossProjectTarget != nil && delegate.nativeWindow === restored &&
                delegate.crossProjectNavigationStack.peek() == before, "offline snapshot does not commit")
            }
          }
          return cancel
        }
        let target = CrossProjectNavigationEntry(profileID: other.id, documentTitle: other.name,
          anchor: "target", blockID: nil, scrollOffset: 0)
        check(delegate.beginCrossProjectTransition(to: other, targetLocation: target, pushOnSuccess: returnEntry, popOnSuccess: false), "stale jump started")
        var didEnter = false
        waitUntil("stale cached copy adopted and live loading") {
          if !didEnter { didEnter = entered.wait(timeout: .now()) == .success }
          return didEnter && sawOffline
        }
        let candidate = lastCandidate!
        check(candidate.pendingCrossProjectTarget == target && delegate.nativeWindow === restored &&
          delegate.crossProjectNavigationStack.peek() == before, "stale copy keeps origin and pending target")
        release.signal()
        if liveFails {
          waitUntil("stale jump failure disposed") { candidate.session.state == .disposed }
          check(delegate.nativeWindow === restored && delegate.crossProjectNavigationStack.peek() == before,
            "live failure preserves origin and back stack")
        } else {
          waitUntil("stale jump live commit") { delegate.nativeWindow === candidate }
          check(candidate.pendingCrossProjectTarget == nil && candidate.textView.focusedNodeID == "link" &&
            delegate.crossProjectNavigationStack.peek() == returnEntry, "live document restores anchor and commits")
        }
      }
      var bounded = CrossProjectNavigationStack()
      bounded.push(.init(profileID: "", documentTitle: "", anchor: nil, blockID: nil, scrollOffset: 0))
      check(!bounded.canGoBack, "empty origin never enters history")
      check(bounded.maxDepth == 64, "default stack depth")
      for index in 0..<65 {
        bounded.push(CrossProjectNavigationEntry(profileID: String(index), documentTitle: "", anchor: nil, blockID: nil, scrollOffset: 0))
      }
      for index in stride(from: 64, through: 1, by: -1) { check(bounded.pop()?.profileID == String(index), "oldest entry evicted") }
      check(bounded.pop() == nil, "stack bounded")
      delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    case "cross-project-session-lifecycle":
      let identity = NativeDocumentIdentity(documentID: "doc", serviceID: "service", revision: "rev", scope: .fixture)
      let text = "Target text"
      let node = NativeReaderNode(id: "target", sectionID: "section", kind: .text, canonicalText: text, displayText: text,
        rangeUTF16: [0, text.utf16.count], offsets: NativeTextOffsets(text), children: [], anchors: ["target"],
        annotationTargets: [], visible: true, mapping: .unmapped, passageKey: nil, direction: nil, language: nil,
        headingLevel: nil, math: nil, cell: nil, link: nil, assetID: nil, alt: nil)
      let document = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: 1,
        requiredCapabilities: ["semantic-tree-v1"], blocks: [node], assets: [], diagnostics: [])
      let subject = FlowApp(environment: environment, projectService: ProjectService(store: storage, launchAgents: services))
      subject.settings = Settings(selectedID: profile.id, profiles: [profile, other])
      subject.buildWindow(); subject.populate()
      defer { subject.session.dispose(); subject.window.close() }
      let entered = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0), finished = DispatchSemaphore(value: 0)
      var delayed = false
      var candidate: NativeReaderWindowController?
      subject.nativeWindowControllerFactory = { _ in
        let provider: NativeReaderDocumentProviding = delayed
          ? DelayedCrossProjectProvider(documentValue: document, entered: entered, release: release, finished: finished)
          : CrossProjectTestProvider(documentValue: document, fail: false)
        let window = NativeReaderWindowController(provider: provider, target: { _ in identity },
          show: false, avoidActivation: true, fixtureMode: true)
        candidate = window
        return window
      }
      subject.session.read()
      waitUntil("session origin ready") { subject.nativeWindow?.session.state == .reading }
      let entry = CrossProjectNavigationEntry(profileID: profile.id, documentTitle: profile.name, anchor: nil, blockID: nil, scrollOffset: 0)
      let target = CrossProjectNavigationEntry(profileID: other.id, documentTitle: other.name, anchor: "target", blockID: nil, scrollOffset: 0)
      check(subject.beginCrossProjectTransition(to: other, targetLocation: target, pushOnSuccess: entry, popOnSuccess: false), "jump started")
      waitUntil("session jump committed") { subject.nativeProfile?.id == other.id }
      let adopted = subject.nativeWindow!
      check(subject.crossProjectNavigationStack.canGoBack, "jump retains origin")
      subject.nativeReadOverride = { _, _ in {} }
      _ = subject.readNative(other, progress: { _ in })
      check(!subject.crossProjectNavigationStack.canGoBack, "new Read resets cross-project history")
      subject.nativeReadOverride = nil
      subject.session.setSleeping(true)
      check(adopted.session.state == .sleeping, "sleep delivered to adopted window")
      subject.session.select(nil)
      waitUntil("adopted read cancelled") { adopted.session.state == .offline }
      check(!adopted.environmentChanged(.sleep), "adopted ticket cancelled")

      subject.session.setSleeping(false)
      subject.session.select(profile); subject.session.read()
      waitUntil("second origin ready") { subject.nativeProfile?.id == profile.id && subject.nativeWindow?.session.state == .reading }
      let origin = subject.nativeWindow!
      let stackBefore = subject.crossProjectNavigationStack.peek()
      delayed = true
      var lateProgress: ((NativeReadProgress) -> Void)?
      subject.crossProjectOpen = { window, profile, progress in
        lateProgress = progress
        return window.open(profile, progress: progress)
      }
      check(subject.beginCrossProjectTransition(to: other, targetLocation: target, pushOnSuccess: entry, popOnSuccess: false), "delayed jump started")
      var didEnter = false
      waitUntil("delayed document started") {
        if !didEnter { didEnter = entered.wait(timeout: .now()) == .success }
        return didEnter
      }
      let pending = candidate!
      subject.crossProjectNavigationStack.push(entry)
      subject.picker.selectItem(at: 1)
      subject.selectProfile()
      check(!subject.crossProjectNavigationStack.canGoBack, "profile selection resets cross-project history")
      check(pending.session.state == .disposed, "selection cancels pending transition")
      lateProgress?(.windowInitialized)
      check(subject.nativeWindow === origin && subject.crossProjectNavigationStack.peek() == stackBefore,
        "late initialization callback ignored")
      release.signal()
      var didFinish = false
      waitUntil("late document returned") {
        if !didFinish { didFinish = finished.wait(timeout: .now()) == .success }
        return didFinish
      }
      RunLoop.current.run(until: Date().addingTimeInterval(0.1))
      check(subject.nativeWindow === origin && subject.nativeProfile?.id == profile.id &&
        subject.crossProjectNavigationStack.peek() == stackBefore, "late completion preserved window and stack")
      waitUntil("profile selection completed") { !subject.mutating }
    case "ide-directory-add":
      let manager = FileManager.default
      let packages = root.appendingPathComponent("custom-packages")
      let catalog = packages.appendingPathComponent("local/project-references/0.1.0/projects.json")
      try manager.createDirectory(at: catalog.deletingLastPathComponent(), withIntermediateDirectories: true)
      let catalogJSON = """
        {"schema":1,"projects":{
          "my-book":{"title":"Book","pdf_url":"https://example.test/book.pdf","references":{},"ambiguous_labels":[]},
          "invalid_key":{"title":"Book","pdf_url":"https://example.test/book.pdf","references":{},"ambiguous_labels":[]},
          "ambiguous-book":{"title":"Book","pdf_url":"https://example.test/book.pdf","references":{},"ambiguous_labels":[]},
          "ambiguous_book":{"title":"Book","pdf_url":"https://example.test/book.pdf","references":{},"ambiguous_labels":[]}
        }}
        """
      try Data(catalogJSON.utf8).write(to: catalog)
      delegate.settings.profiles[0].packages = packages.path
      let mainDirectory = root.appendingPathComponent("My_Book")
      try manager.createDirectory(at: mainDirectory, withIntermediateDirectories: true)
      try Data().write(to: mainDirectory.appendingPathComponent("main.typ"))
      try Data().write(to: mainDirectory.appendingPathComponent("other.typ"))
      delegate.registerProjectSelection(at: mainDirectory, chooseEntry: { _, _ in fatalError("main.typ prompted") })
      waitUntil("main directory registered") { !delegate.mutating && delegate.active?.root == mainDirectory.path }
      check(delegate.active?.entry == "main.typ" && delegate.active?.projectRefKey == "my-book", "main entry or key missing")
      let savedMain = try store.load()
      let savedMainProfile = try savedMain.profile(delegate.settings.selectedID)
      check(savedMainProfile.projectRefKey == "my-book", "key not persisted")

      let invalidKeyDirectory = root.appendingPathComponent("Invalid Key")
      try manager.createDirectory(at: invalidKeyDirectory, withIntermediateDirectories: true)
      try Data().write(to: invalidKeyDirectory.appendingPathComponent("main.typ"))
      delegate.settings.profiles[delegate.settings.profiles.count - 1].packages = packages.path
      delegate.registerProjectSelection(at: invalidKeyDirectory)
      waitUntil("invalid key directory registered") { !delegate.mutating && delegate.active?.root == invalidKeyDirectory.path }
      check(delegate.active?.projectRefKey == nil, "invalid catalog key was assigned")
      let savedInvalidKey = try store.load()
      let savedInvalidKeyProfile = try savedInvalidKey.profile(delegate.settings.selectedID)
      check(savedInvalidKeyProfile.projectRefKey == nil, "invalid key persisted")

      let ambiguous = root.appendingPathComponent("Ambiguous Book")
      try manager.createDirectory(at: ambiguous, withIntermediateDirectories: true)
      try Data().write(to: ambiguous.appendingPathComponent("a.typ"))
      try Data().write(to: ambiguous.appendingPathComponent("b.typ"))
      // Use the custom catalog again after the newly created profile becomes active.
      delegate.settings.profiles[delegate.settings.profiles.count - 1].packages = packages.path
      var pickerCalled = false
      delegate.registerProjectSelection(at: ambiguous, chooseEntry: { directory, candidates in
        pickerCalled = true
        check(directory == ambiguous && candidates == ["a.typ", "b.typ"], "incorrect picker inputs")
        return "b.typ"
      })
      waitUntil("selected directory registered") { !delegate.mutating && delegate.active?.root == ambiguous.path }
      check(pickerCalled && delegate.active?.entry == "b.typ" && delegate.active?.projectRefKey == nil, "selection or ambiguous key incorrect")
      let beforeCancel = try store.load()
      func sameSettings(_ lhs: Settings, _ rhs: Settings) -> Bool {
        lhs.selectedID == rhs.selectedID && lhs.profiles == rhs.profiles
      }
      delegate.registerProjectSelection(at: ambiguous, chooseEntry: { _, _ in nil })
      let afterCancel = try store.load()
      check(!delegate.mutating && sameSettings(delegate.settings, beforeCancel), "cancel changed settings")
      check(sameSettings(afterCancel, beforeCancel), "cancel persisted settings")

      let empty = root.appendingPathComponent("empty")
      try manager.createDirectory(at: empty, withIntermediateDirectories: true)
      delegate.registerProjectSelection(at: empty)
      check(delegate.snapshot?.phase == .failed && delegate.snapshot?.detail.contains(".typ") == true, "empty directory failure missing")
      let afterEmpty = try store.load()
      check(sameSettings(afterEmpty, beforeCancel) && sameSettings(delegate.settings, beforeCancel), "empty directory changed settings")

      let sole = root.appendingPathComponent("sole")
      try manager.createDirectory(at: sole, withIntermediateDirectories: true)
      let soleFile = sole.appendingPathComponent("only.typ")
      try Data().write(to: soleFile)
      delegate.registerProjectSelection(at: sole, chooseEntry: { _, _ in fatalError("sole entry prompted") })
      waitUntil("sole directory registered") { !delegate.mutating && delegate.active?.root == sole.path }
      check(delegate.active?.entry == "only.typ", "sole entry missing")
      let fileDirectory = root.appendingPathComponent("file-project")
      try manager.createDirectory(at: fileDirectory, withIntermediateDirectories: true)
      let file = fileDirectory.appendingPathComponent("document.typ")
      try Data().write(to: file)
      delegate.registerProjectSelection(at: file)
      waitUntil("file registered") { !delegate.mutating && delegate.active?.root == fileDirectory.path }
      check(delegate.active?.entry == "document.typ" && delegate.active?.projectRefKey == nil, "file registration changed")
      let savedFile = try store.load()
      check(sameSettings(savedFile, delegate.settings), "file registration not persisted")
    case "library-reader-find":
      let identity = NativeDocumentIdentity(documentID: "find", serviceID: "fixture", revision: "rev", scope: .fixture)
      let document = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: 1,
        requiredCapabilities: ["semantic-tree-v1"], blocks: [], assets: [], diagnostics: [])
      for offline in [false, true] {
        let reader = NativeReaderWindowController(provider: CrossProjectTestProvider(documentValue: document, fail: false),
          target: { _ in identity }, show: false, avoidActivation: true, fixtureMode: true)
        reader.hostWindow.initialize()
        if offline { delegate.offlineWindow = reader } else { delegate.nativeWindow = reader }
        let window = reader.hostWindow.window!, responder = FindSenderTextView()
        window.contentView!.addSubview(responder)
        window.makeFirstResponder(responder)
        let application = NSApp as! OffscreenApplication
        application.readerKeyWindow = window
        check(NSApp.keyWindow === window && !window.isVisible, "offscreen Reader key window")
        delegate.focusHomeSearch()
        check(responder.receivedTag == NSTextFinder.Action.showFindInterface.rawValue, "Reader Find sender lost showFindInterface tag")
        application.readerKeyWindow = nil
        reader.dispose()
        delegate.nativeWindow = nil; delegate.offlineWindow = nil
      }
      check(NSApp.activationPolicy() == .prohibited && NSApp.windows.allSatisfy { !$0.isVisible }, "find remains headless")
    case "library-cancel-preparation":
      delegate.openPreview()
      waitUntil("A preparation") { !probes.isEmpty && delegate.homeView.cards[profile.id]?.state == .preparing }
      delegate.showProjectSettings()
      delegate.picker.selectItem(at: 1); delegate.selectProfile()
      waitUntil("Settings selects B") { !delegate.mutating && delegate.active?.id == other.id }
      delegate.refreshHomeStatus()
      waitUntil("post-cancellation inventory") { !delegate.refreshingStatus }
      check(delegate.homeView.cards[profile.id]?.state == .running, "cancelled A stayed preparing despite running PID")
      probes[0](.ready)
      RunLoop.current.run(until: Date().addingTimeInterval(0.03))
      check(opens.isEmpty, "cancelled preparation opened A")
      // Also cover cancellation before a service ever starts.
      delegate.render(.init(profileID: other.id, phase: .requested, isBusy: true))
      delegate.session.select(nil); delegate.refreshHomeStatus()
      waitUntil("stopped cancellation inventory") { !delegate.refreshingStatus }
      check(delegate.homeView.cards[other.id]?.state == .stopped, "cancelled stopped card stayed preparing")
      delegate.closeSettings()
    case "library-inventory-generation":
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      let lastCheck = delegate.lastStatusCheck
      let baseline = services.observationCount(other.label)
      let stale = services.holdNextPID(other.label)
      delegate.refreshHomeStatus()
      waitUntil("stale scan captured stopped B") { stale.entered.count == 1 }
      let followup = services.holdNextPID(other.label)
      // A lifecycle mutation overlaps the old inventory, while B starts externally.
      delegate.start()
      waitUntil("start requested document") { !probes.isEmpty }
      probes.last?(.ready)
      waitUntil("start completed") { delegate.snapshot?.phase == .ready }
      let changed = CompletionCounter(), startedProfile = other
      DispatchQueue.global().async { try! services.control("start", startedProfile); changed.increment() }
      waitUntil("B started") { changed.count == 1 }
      delegate.refreshHomeStatus(); delegate.refreshHomeStatus(); delegate.refreshHomeStatus()
      stale.release.signal()
      waitUntil("coalesced follow-up scan") { followup.entered.count == 1 }
      check(delegate.lastStatusCheck == lastCheck, "stale generation published a check time")
      check(delegate.homeView.cards[other.id]?.state == .stopped, "stale generation published card state")
      followup.release.signal()
      waitUntil("follow-up published running B") { !delegate.refreshingStatus && delegate.homeView.cards[other.id]?.state == .running }
      check(services.observationCount(other.label) == baseline + 2, "refresh requests did not coalesce into one follow-up")
    case "library-preparation-failure-refresh":
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      delegate.session.dispose()
      var progress: ((NativeReadProgress) -> Void)?
      var published: [ReadingSessionSnapshot] = []
      let attempts = CompletionCounter()
      delegate.session = ReadingSessionController(launchAgents: services,
        onChange: { published.append($0); delegate.render($0) }, openBrowser: { _ in false },
        nativeRead: { _, callback in progress = callback; return {} },
        validate: { _ in
          attempts.increment()
          if attempts.count == 1 { throw FlowError(message: "injected native preparation failure") }
        })
      delegate.session.select(profile)
      waitUntil("native session stopped") { delegate.snapshot?.phase == .stopped }
      let inventory = services.holdNextPID(profile.label)
      let priorCheck = delegate.lastStatusCheck
      delegate.openPreview()
      check(delegate.snapshot?.isBusy == true, "Read never entered preparation")
      waitUntil("automatic post-failure inventory entered") { inventory.entered.count == 1 }
      check(published.suffix(2).first?.isBusy == true && published.last?.phase == .failed, "failure did not follow actual busy preparation")
      inventory.release.signal()
      waitUntil("automatic post-failure inventory completed") { !delegate.refreshingStatus && delegate.lastStatusCheck != priorCheck }
      // Also cover another passive refresh after the automatic completion.
      delegate.refreshHomeStatus()
      waitUntil("subsequent passive inventory completed") { !delegate.refreshingStatus }
      check(delegate.homeView.cards[profile.id]?.state == .failed, "inventory erased preparation failure")
      check(delegate.controls[#selector(FlowApp.openPreview)]?.title == "다시 읽기", "inventory erased retry button")
      check(delegate.homeBrandPhase == .error && delegate.homeView.banner.isError && !delegate.homeView.banner.isHidden, "inventory erased error chrome")
      check(delegate.failedProfile?.id == profile.id && delegate.failureDetail == "injected native preparation failure" && delegate.status.stringValue.contains(profile.name), "inventory erased failure target/detail")
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      delegate.openFailedLogs()
      check(effects == [environment.logRoot.appendingPathComponent("test.err.log")], "failure logs lost A")
      progress = nil
      delegate.openPreview()
      waitUntil("manual retry starts new preparation") { progress != nil && delegate.snapshot?.isBusy == true }
      check(delegate.failedProfile == nil && delegate.homeView.cards[profile.id]?.state == .preparing && !delegate.homeView.banner.isError, "manual retry retained obsolete failure")
      check(NSApp.activationPolicy() == .prohibited && NSApp.windows.allSatisfy { !$0.isVisible }, "preparation fixture remains headless")
    case "library-failure-external-stop", "library-failure-external-start":
      let initiallyRunning = CommandLine.arguments[1] == "library-failure-external-stop"
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      if initiallyRunning {
        delegate.start()
        waitUntil("readiness probe after start") { !probes.isEmpty }
        let inventory = services.holdNextPID(profile.label)
        probes.last?(.failed("injected readiness failure"))
        waitUntil("failure and automatic inventory") {
          delegate.failedProfile?.id == profile.id && inventory.entered.count == 1
        }
        check(delegate.snapshot?.phase == .failed && delegate.snapshot?.pid != nil, "readiness failure lost observed PID")
        check(delegate.snapshot?.isPassiveObservation == false, "explicit start readiness failure was tagged passive")
        services.setRunningExternally(profile, running: false)
        inventory.release.signal()
      } else {
        delegate.session.dispose()
        delegate.session = ReadingSessionController(launchAgents: services,
          onChange: { delegate.render($0) }, openBrowser: { _ in true },
          probe: { _, completion in probes.append(completion); return {} },
          validate: { _ in throw FlowError(message: "injected no-PID failure") })
        delegate.session.select(profile)
        waitUntil("replacement session stopped") { delegate.snapshot?.phase == .stopped }
        let inventory = services.holdNextPID(profile.label)
        delegate.openPreview()
        waitUntil("failure and automatic inventory") {
          delegate.failedProfile?.id == profile.id && inventory.entered.count == 1
        }
        check(delegate.snapshot?.phase == .failed && delegate.snapshot?.pid == nil, "expected no-PID failure")
        services.setRunningExternally(profile, running: true)
        inventory.release.signal()
      }
      waitUntil("automatic inventory settles") { !delegate.refreshingStatus }
      delegate.refreshHomeStatus()
      waitUntil("external service observation") {
        !delegate.refreshingStatus && delegate.snapshot?.pid == (initiallyRunning ? nil : 712)
      }
      let expectedAction: Selector = initiallyRunning ? #selector(FlowApp.start) : #selector(FlowApp.stop)
      let expectedLabel = initiallyRunning ? "미리보기 시작" : "미리보기 중지"
      check(delegate.brandMark.showsRunningIndicator == !initiallyRunning &&
        delegate.serviceToggleButton.showsRunningIndicator == !initiallyRunning &&
        delegate.serviceToggleButton.action == expectedAction && delegate.serviceToggleButton.toolTip == expectedLabel,
        "service controls did not reflect external change")
      check(delegate.homeView.cards[profile.id]?.state == .failed &&
        delegate.controls[#selector(FlowApp.openPreview)]?.title == "다시 읽기" && delegate.homeBrandPhase == .error,
        "passive observation erased failure presentation")
      check(delegate.failedProfile?.id == profile.id && delegate.failureDetail != nil &&
        delegate.homeView.banner.isError && delegate.status.stringValue.contains(profile.name), "failure target lost")
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      delegate.openFailedLogs()
      check(effects == [environment.logRoot.appendingPathComponent("test.err.log")], "failure logs lost profile")
      delegate.openPreview()
      check(delegate.failedProfile == nil && delegate.controls[#selector(FlowApp.openPreview)]?.title == "읽기", "retry did not clear failure")
      check(NSApp.activationPolicy() == .prohibited && NSApp.windows.allSatisfy { !$0.isVisible }, "fixture remains headless")
    case "library-selection-failure-session-isolation":
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      delegate.start()
      waitUntil("A running probe") { !probes.isEmpty }
      probes.last?(.ready)
      waitUntil("A ready and inventory settled") { delegate.snapshot?.phase == .ready && !delegate.refreshingStatus }
      let pid = delegate.snapshot!.pid
      check(pid != nil && delegate.serviceToggleButton.isEnabled, "A service not running")
      storage.failSave = true
      let inventoryOrSession = services.holdNextPID(profile.label)
      let sessionOrInventory = services.holdNextPID(profile.label)
      delegate.performCardAction(.native, profile: other)
      waitUntil("B failure with delayed A observations") {
        !delegate.mutating && delegate.failedProfile?.id == other.id &&
          inventoryOrSession.entered.count == 1 && sessionOrInventory.entered.count == 1
      }
      func verifyIsolation() throws {
        let session = delegate.session.snapshot
        check(delegate.snapshot?.profileID == profile.id && delegate.snapshot?.pid == pid &&
          delegate.snapshot?.phase == session.phase && delegate.snapshot?.isBusy == session.isBusy &&
          delegate.snapshot?.detail == session.detail, "B failure replaced controller-owned A snapshot")
        let persisted = try store.load()
        check(delegate.active?.id == profile.id && persisted.selectedID == profile.id, "B failure changed persisted A selection")
        check(delegate.brandMark.showsRunningIndicator && delegate.serviceToggleButton.showsRunningIndicator &&
          delegate.serviceToggleButton.action == #selector(FlowApp.stop) && delegate.serviceToggleButton.isEnabled, "B failure erased A service controls")
        check(delegate.homeView.cards[other.id]?.state == .failed && delegate.homeView.cards[profile.id]?.state != .failed, "B failure contaminated A card")
        check(delegate.failedProfile?.id == other.id && delegate.failureDetail?.contains("injected selection save failure") == true &&
          delegate.homeView.banner.isError && delegate.status.stringValue.contains(other.name), "A observation erased B failure display")
      }
      try verifyIsolation()
      let probeCount = probes.count
      inventoryOrSession.release.signal(); sessionOrInventory.release.signal()
      waitUntil("delayed A PID completion") { probes.count > probeCount }
      probes.last?(.ready)
      waitUntil("delayed A ready and inventory settled") { delegate.snapshot?.phase == .ready && !delegate.refreshingStatus }
      try verifyIsolation()
      check(delegate.homeView.cards[profile.id]?.state == .running &&
        delegate.controls[#selector(FlowApp.openPreview)]?.title == "읽기", "B failure changed A card or read button")
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      delegate.openFailedLogs()
      check(effects == [environment.logRoot.appendingPathComponent("other.err.log")] && services.actions == ["start"], "B failure logs/continuation changed service A")
      delegate.stop()
      check(delegate.failedProfile == nil && delegate.homeView.cards[other.id]?.state == .stopped, "new operation retained B failure")
      check(NSApp.activationPolicy() == .prohibited && NSApp.windows.allSatisfy { !$0.isVisible }, "selection fixture remains headless")
    case "library-invalid-port-replaces-foreign-failure", "library-add-discovery-replaces-foreign-failure":
      let invalidPort = CommandLine.arguments[1] == "library-invalid-port-replaces-foreign-failure"
      let emptyDirectory = root.appendingPathComponent("empty-project")
      try FileManager.default.createDirectory(at: emptyDirectory, withIntermediateDirectories: true)
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      for running in [false, true] {
        services.setRunningExternally(other, running: running)
        delegate.refreshHomeStatus()
        waitUntil("A non-busy and B inventory settled") {
          !delegate.refreshingStatus && delegate.snapshot?.phase == .stopped &&
            delegate.homeView.cards[other.id]?.state == (running ? .running : .stopped)
        }
        storage.failSave = true
        delegate.performCardAction(.native, profile: other)
        waitUntil("foreign B failure preserved with non-busy A") {
          !delegate.mutating && !delegate.refreshingStatus && delegate.failedProfile?.id == other.id &&
            delegate.snapshot?.phase == .stopped && delegate.snapshot?.isBusy == false
        }
        let oldDetail = delegate.failureDetail
        let logs = delegate.homeView.banner.subviews.first { $0.identifier?.rawValue == "home.errorLogs" } as! NSButton
        logs.performClick(nil)
        check(effects.last == environment.logRoot.appendingPathComponent("other.err.log"), "initial B log target lost")
        storage.failSave = false
        if invalidPort {
          delegate.showProjectSettings()
          delegate.fields["port"]!.stringValue = "not-a-number"
          delegate.openPreview()
        } else {
          delegate.registerProjectSelection(at: emptyDirectory, chooseEntry: { _, _ in
            fatalError("empty directory must fail discovery before entry selection")
          })
        }
        // Both failures occur synchronously before mutate() or a busy snapshot.
        check(!delegate.mutating && delegate.snapshot?.phase == .failed &&
          delegate.snapshot?.isPassiveObservation == false, "explicit pre-mutation failure was tagged passive")
        check(delegate.failedProfile?.id == profile.id && delegate.failureDetail == delegate.snapshot?.detail &&
          delegate.failureDetail != oldDetail && delegate.failureDetail?.contains(invalidPort ? "포트를 숫자로" : ".typ") == true,
          "new pre-mutation error did not replace B detail/attribution")
        check(delegate.status.stringValue == "「Reading fixture」 작업을 완료하지 못했습니다. 로그를 확인해 주세요." &&
          delegate.homeView.banner.isError && delegate.homeView.cards[profile.id]?.state == .failed &&
          delegate.controls[#selector(FlowApp.openPreview)]?.title == "다시 읽기", "new A failure banner/card/retry missing")
        check(delegate.homeView.cards[other.id]?.state == (running ? .running : .stopped),
          "B failed card was not reconciled to its observed service state")
        check(!logs.isHidden, "new failure log action hidden")
        logs.performClick(nil)
        check(effects.last == environment.logRoot.appendingPathComponent("test.err.log"), "new error retained B log target")
        let persisted = try store.load()
        check(persisted.selectedID == profile.id && persisted.profiles == [profile, other] &&
          delegate.active == profile && services.actions.isEmpty && opens.isEmpty,
          "pre-mutation failure changed profiles, service or browser")
        if invalidPort { delegate.closeSettings() }
        delegate.session.refresh()
        waitUntil("post-failure passive A observation") { delegate.snapshot?.phase == .stopped }
        check(delegate.snapshot?.isPassiveObservation == false, "nonfailure snapshot retained passive failure tag")
        check(delegate.failedProfile?.id == profile.id && delegate.homeView.cards[other.id]?.state == (running ? .running : .stopped),
          "passive observation changed replacement failure")
      }
      check(NSApp.activationPolicy() == .prohibited && NSApp.windows.allSatisfy { !$0.isVisible }, "pre-mutation fixture remains headless")
    case "library-passive-probe-failure-isolation":
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      delegate.start()
      waitUntil("A running probe") { !probes.isEmpty }
      probes.last?(.ready)
      waitUntil("A ready") { delegate.snapshot?.phase == .ready && !delegate.refreshingStatus }
      storage.failSave = true
      let beforeSelectionProbeCount = probes.count
      delegate.performCardAction(.native, profile: other)
      waitUntil("B selection-save failure and passive A probe") {
        !delegate.mutating && delegate.failedProfile?.id == other.id && probes.count > beforeSelectionProbeCount
      }
      let detail = delegate.failureDetail
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      func verifyPassiveIsolation(running: Bool) throws {
        check(delegate.failedProfile?.id == other.id && delegate.failureDetail == detail,
          "passive A probe overwrote B failure attribution or detail")
        check(delegate.status.stringValue == "「Other project」 작업을 완료하지 못했습니다. 로그를 확인해 주세요." &&
          delegate.homeView.banner.isError && delegate.homeView.cards[other.id]?.state == .failed,
          "passive A probe erased B banner/card")
        check(delegate.homeView.cards[profile.id]?.state == (running ? .running : .stopped) &&
          delegate.serviceToggleButton.showsRunningIndicator == running,
          "passive A probe contaminated observed service state")
        let persisted = try store.load()
        check(delegate.active?.id == profile.id && persisted.selectedID == profile.id,
          "failed selection changed active A")
        let logs = delegate.homeView.banner.subviews.first { $0.identifier?.rawValue == "home.errorLogs" } as! NSButton
        check(!logs.isHidden, "B banner logs hidden")
        logs.performClick(nil)
        check(effects.last == environment.logRoot.appendingPathComponent("other.err.log"), "passive probe retargeted B logs")
      }
      check(delegate.snapshot?.isBusy == false, "readiness probe must be passive")
      probes.last?(.failed("passive A readiness failure"))
      waitUntil("passive A probe failed") { delegate.snapshot?.phase == .failed }
      check(delegate.snapshot?.isPassiveObservation == true, "passive session probe lacked origin tag")
      try verifyPassiveIsolation(running: true)
      let probeCount = probes.count
      delegate.refreshHomeStatus()
      waitUntil("Home refresh probes A") { !delegate.refreshingStatus && probes.count > probeCount }
      probes.last?(.failed("another passive A readiness failure"))
      waitUntil("Home refresh probe failed") { delegate.snapshot?.detail == "another passive A readiness failure" }
      check(delegate.snapshot?.isPassiveObservation == true, "passive Home probe lacked origin tag")
      try verifyPassiveIsolation(running: true)
      services.setRunningExternally(profile, running: false)
      delegate.session.refresh()
      waitUntil("passive A stop observation") { delegate.snapshot?.phase == .stopped }
      try verifyPassiveIsolation(running: false)

      delegate.session.reportFailure(FlowError(message: "explicit A report without a busy transition"))
      check(delegate.snapshot?.isPassiveObservation == false && delegate.failedProfile?.id == profile.id &&
        delegate.failureDetail == "explicit A report without a busy transition" &&
        delegate.homeView.cards[other.id]?.state == .stopped, "explicit reportFailure was treated as a passive probe")

      // Explicit selection-save failures also replace attribution and reconcile
      // prior cards, even though successful Settings selection preserves H4.
      delegate.showProjectSettings()
      delegate.picker.selectItem(at: 0); delegate.selectProfile()
      waitUntil("explicit A selection-save failure") { !delegate.mutating && delegate.failedProfile?.id == profile.id }
      check(delegate.homeView.cards[other.id]?.state == .stopped && delegate.homeView.cards[profile.id]?.state == .failed,
        "replacing stopped B failure left two failed cards")
      services.setRunningExternally(profile, running: true)
      let replacementProbeCount = probes.count
      delegate.session.refresh()
      waitUntil("observe running A with retained failure") { probes.count > replacementProbeCount }
      probes.last?(.ready)
      waitUntil("running A observation ready") { delegate.snapshot?.phase == .ready }
      delegate.performCardAction(.native, profile: other)
      waitUntil("explicit B selection-save failure replaces A") { !delegate.mutating && delegate.failedProfile?.id == other.id }
      check(delegate.homeView.cards[profile.id]?.state == .running && delegate.homeView.cards[other.id]?.state == .failed,
        "replacing running A failure left two failed cards")
      delegate.closeSettings()
      check(services.actions == ["start"] && NSApp.activationPolicy() == .prohibited &&
        NSApp.windows.allSatisfy { !$0.isVisible }, "fixture escaped injected headless operations")
    case "library-settings-switch-discards-edits":
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      delegate.showProjectSettings()
      let pendingRoot = root.appendingPathComponent("pending-project")
      try FileManager.default.createDirectory(at: pendingRoot, withIntermediateDirectories: true)
      try Data("Pending".utf8).write(to: pendingRoot.appendingPathComponent("pending.typ"))
      let pendingFields = ["name": "Unsaved project", "root": pendingRoot.path, "entry": "pending.typ",
        "fonts": pendingRoot.path, "packages": pendingRoot.path, "port": "23700", "publicURL": "https://localhost:23700"]
      func verifyFields(_ expected: Profile) throws {
        let persistedFields = ["name": expected.name, "root": expected.root, "entry": expected.entry,
          "fonts": expected.fonts.joined(separator: "; "), "packages": expected.packages,
          "port": String(expected.port), "publicURL": expected.publicURL]
        check(persistedFields.allSatisfy { delegate.fields[$0.key]?.stringValue == $0.value }, "picker did not reload all seven persisted fields")
        let edited = try delegate.editedProfile()
        check(edited == expected, "editedProfile is not bound to newly selected profile")
        let persisted = try store.load()
        check(persisted.profiles == [profile, other] && delegate.settings.profiles == persisted.profiles,
          "switch persisted pending edits into a profile")
      }
      for invalid in [false, true] {
        let target = invalid ? profile : other
        for (key, value) in pendingFields { delegate.fields[key]!.stringValue = value }
        if invalid {
          delegate.fields["port"]!.stringValue = "invalid-port"
          do { _ = try delegate.editedProfile(); fatalError("invalid pending fields accepted") }
          catch { /* Switching must discard these without requiring validation. */ }
        } else {
          let edited = try delegate.editedProfile()
          try edited.validate(checkFiles: true)
        }
        delegate.picker.selectItem(at: invalid ? 0 : 1); delegate.selectProfile()
        check(delegate.fields["name"]!.stringValue != pendingFields["name"], "switch retained pending edits during persistence")
        waitUntil("Settings picker selected target") { !delegate.mutating && delegate.active?.id == target.id }
        try verifyFields(target)
        let persisted = try store.load()
        check(persisted.selectedID == target.id, "picker target not persisted")
      }
      storage.failSave = true
      for (key, value) in pendingFields { delegate.fields[key]!.stringValue = value }
      delegate.picker.selectItem(at: 1); delegate.selectProfile()
      waitUntil("failed selection returns to prior profile") { !delegate.mutating && delegate.failedProfile?.id == other.id }
      check(delegate.active?.id == profile.id && delegate.picker.indexOfSelectedItem == 0, "failed picker selection did not revert")
      try verifyFields(profile)
      delegate.closeSettings()
      check(services.actions.isEmpty && NSApp.activationPolicy() == .prohibited &&
        NSApp.windows.allSatisfy { !$0.isVisible }, "Settings fixture escaped headless isolation")
    case "library-original-reader-appearance":
      let identity = NativeDocumentIdentity(documentID: "original-theme", serviceID: "fixture", revision: "rev", scope: .fixture)
      let document = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: 1,
        requiredCapabilities: ["semantic-tree-v1"], blocks: [], assets: [], diagnostics: [])
      let reader = NativeReaderWindowController(provider: CrossProjectTestProvider(documentValue: document, fail: false),
        target: { _ in identity }, show: false, avoidActivation: true, fixtureMode: true)
      let host = reader.hostWindow
      host.initialize(); host.installOriginal(reader.originalPageView)
      delegate.nativeWindow = reader
      defer { reader.dispose(); delegate.nativeWindow = nil }
      delegate.showSettings()
      for setting in [2, 1, 0] {
        host.displayMode(.originalPages)
        let prior = reader.textView.textAppearance
        let pdfGeneration = reader.originalPageView.store.viewGeneration
        delegate.appearanceMode.selectItem(at: setting); delegate.changeAppearanceMode()
        let expectedIndex = setting == 2 ? 1 : (setting == 1 ? 0 : 2)
        let expectedChrome: NSAppearance.Name? = setting == 2 ? .darkAqua : (setting == 1 ? .aqua : nil)
        check(reader.textView.isHidden && host.selectedThemeIndex == expectedIndex && host.window?.appearance?.name == expectedChrome, "Original PDF ignored Settings appearance")
        check(reader.textView.textAppearance == prior && reader.originalPageView.store.viewGeneration == pdfGeneration, "Original PDF appearance mutated document rendering")
        host.updateStatus(state: .reading, failed: false, allowsModeSwitch: false)
        check(host.selectedThemeIndex == expectedIndex && host.window?.appearance?.name == expectedChrome, "offline PDF status reset app chrome")
        host.updateStatus(state: .reading, failed: false)
        host.displayMode(.nativeReflow)
        let expectedTheme: NativeReaderTextAppearance.Theme = setting == 2 ? .dark : (setting == 1 ? .light :
          (host.window!.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? .dark : .light))
        check(!reader.textView.isHidden && host.selectedThemeIndex == expectedIndex && host.window?.appearance?.name == expectedChrome &&
          reader.textView.textAppearance.theme == expectedTheme, "Reflow lost retained Settings appearance")
      }
      delegate.closeSettings()
      check(NSApp.activationPolicy() == .prohibited && NSApp.windows.allSatisfy { !$0.isVisible }, "appearance fixture remains headless")
    case "library-selection-save-failure":
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      storage.failSave = true
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      delegate.performCardAction(.native, profile: other)
      waitUntil("B selection save failed") { !delegate.mutating && delegate.failedProfile?.id == other.id }
      let persisted = try store.load()
      check(delegate.active?.id == profile.id && persisted.selectedID == profile.id, "failed save changed active selection")
      check(delegate.status.stringValue == "「Other project」 작업을 완료하지 못했습니다. 로그를 확인해 주세요.", "B save failure banner attributed to A")
      check(delegate.homeView.cards[other.id]?.state == .failed && delegate.homeView.cards[profile.id]?.state != .failed, "B failure marked A")
      delegate.openFailedLogs()
      check(effects == [environment.logRoot.appendingPathComponent("other.err.log")] && services.actions.isEmpty, "B failure logs/continuation wrong")
    case "library-reader-appearance":
      let identity = NativeDocumentIdentity(documentID: "theme", serviceID: "fixture", revision: "rev", scope: .fixture)
      let document = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: 1,
        requiredCapabilities: ["semantic-tree-v1"], blocks: [], assets: [], diagnostics: [])
      delegate.nativeWindowControllerFactory = { _ in
        NativeReaderWindowController(provider: CrossProjectTestProvider(documentValue: document, fail: false),
          target: { _ in identity }, show: false, avoidActivation: true, fixtureMode: true)
      }
      let reader = delegate.makeNativeReaderWindowController(for: profile)!
      delegate.nativeWindow = reader
      defer { reader.dispose(); delegate.offlineWindow?.dispose() }
      delegate.showSettings()
      delegate.appearanceMode.selectItem(at: 2); delegate.changeAppearanceMode()
      check(reader.hostWindow.selectedThemeIndex == 1 && reader.hostWindow.window?.appearance?.name == .darkAqua, "Settings dark bypassed Reader theme owner")
      reader.hostWindow.prepareForOpen()
      check(reader.hostWindow.selectedThemeIndex == 1 && reader.hostWindow.window?.appearance?.name == .darkAqua, "Reader state update reverted dark to aqua")
      let initialized = delegate.makeNativeReaderWindowController(for: other)!
      defer { initialized.dispose() }
      check(initialized.hostWindow.selectedThemeIndex == 1 && initialized.hostWindow.window?.appearance?.name == .darkAqua, "new Reader ignored app theme")
      reader.hostWindow.selectLightTheme()
      delegate.performCardAction(.offline, profile: other)
      check(reader.hostWindow.selectedThemeIndex == 0 && reader.hostWindow.window?.appearance?.name == .aqua, "opening offline reset explicit Reader Aa choice")
      check(delegate.offlineWindow?.hostWindow.selectedThemeIndex == 1, "new offline Reader ignored app theme")
      reader.hostWindow.prepareForOpen()
      check(reader.hostWindow.selectedThemeIndex == 0, "state update reset Reader Aa choice")
      delegate.changeAppearanceMode()
      check(reader.hostWindow.selectedThemeIndex == 1, "new Settings choice did not override Reader Aa")
      delegate.appearanceMode.selectItem(at: 0); delegate.changeAppearanceMode()
      check(reader.hostWindow.selectedThemeIndex == 2 && reader.hostWindow.window?.appearance == nil, "system setting bypassed automatic Reader theme")
      delegate.appearanceMode.selectItem(at: 1); delegate.changeAppearanceMode()
      check(reader.hostWindow.selectedThemeIndex == 0 && reader.hostWindow.window?.appearance?.name == .aqua, "light setting bypassed Reader theme")
      delegate.closeSettings()
    case "library-failure-selection-logs":
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      delegate.session.reportFailure(FlowError(message: "A failed"))
      check(delegate.failedProfile?.id == profile.id, "A failure missing")
      delegate.showProjectSettings()
      delegate.picker.selectItem(at: 1); delegate.selectProfile()
      waitUntil("H4 selection switched to B") { !delegate.mutating && delegate.active?.id == other.id && delegate.snapshot?.phase == .stopped }
      check(delegate.status.stringValue == "「Reading fixture」 작업을 완료하지 못했습니다. 로그를 확인해 주세요.", "selection lost A failure banner")
      let logs = delegate.homeView.banner.subviews.first { $0.identifier?.rawValue == "home.errorLogs" } as! NSButton
      check(!logs.isHidden && delegate.homeView.cards[profile.id]?.state == .failed, "H4 A failure UI lost")
      logs.performClick(nil)
      check(effects == [environment.logRoot.appendingPathComponent("test.err.log")] && delegate.active?.id == other.id, "H4 banner logs did not open A")
      delegate.closeSettings()
    case "library-visual-refinements":
      let home = delegate.homeView!
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      delegate.window.contentView!.layoutSubtreeIfNeeded()
      let settings = allDescendants(of: home.header).compactMap { $0 as? NSButton }.first { $0.identifier?.rawValue == "home.settings" }!
      check(settings.frame.size == NSSize(width: 36, height: 36) && settings.title.isEmpty && settings.imagePosition == .imageOnly, "settings icon geometry")
      check(settings.accessibilityLabel() == "설정" && settings.toolTip == "설정" && settings.image?.size == NSSize(width: 20, height: 20), "settings icon accessibility")
      let card = home.cards[profile.id]!
      let shortHeight = card.preferredHeight(width: 300)
      var longProfile = profile; longProfile.name = String(repeating: "긴 문서 이름 ", count: 12)
      card.update(profile: longProfile, state: .stopped, active: false, disambiguate: false, enabled: true)
      check(shortHeight < 68 && card.preferredHeight(width: 300) > shortHeight, "slim card measured height")
      card.update(profile: profile, state: .stopped, active: false, disambiguate: true, enabled: true)
      check(card.preferredHeight(width: 300) > shortHeight, "duplicate subtitle height")
      var duplicate = profile; duplicate.id = "duplicate"; duplicate.root = root.appendingPathComponent("duplicate").path
      var fourth = other; fourth.id = "fourth"; fourth.name = "Fourth project"
      home.reconcile([profile, duplicate, other, fourth], activeID: profile.id, states: [:], busy: false)
      home.layoutSubtreeIfNeeded()
      let viewport = home.scrollView.contentView.bounds
      check(home.visibleIDs.count == 4 && home.documentList.frame.maxY <= viewport.maxY, "four slim cards fit initial viewport")
      home.reconcile([profile, other], activeID: profile.id, states: [:], busy: false)
      home.frame.size.width = 520; home.layout()
      delegate.render(.init(profileID: other.id, phase: .failed, message: "err", detail: "detail", pid: nil, isBusy: false))
      home.layout(); home.banner.layoutSubtreeIfNeeded()
      let banner = home.banner
      check(!banner.isHidden && banner.frame.height == banner.preferredHeight(width: banner.frame.width), "banner measured height")
      let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(banner.bounds.width), pixelsHigh: Int(banner.bounds.height),
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
      NSGraphicsContext.saveGraphicsState()
      NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
      banner.draw(banner.bounds)
      NSGraphicsContext.restoreGraphicsState()
      let fill = bitmap.colorAt(x: Int(banner.bounds.width / 2), y: 5)!.usingColorSpace(.deviceRGB)!
      let expectedFill = NativeAppDesign.palette(.current(appearance: banner.effectiveAppearance)).panel.usingColorSpace(.deviceRGB)!
      check(abs(fill.redComponent - expectedFill.redComponent) < 0.02 && abs(fill.greenComponent - expectedFill.greenComponent) < 0.02, "banner surface fill")
      check(bitmap.colorAt(x: 0, y: 0)!.alphaComponent < 0.1, "banner rounded corners")
      let shortBannerHeight = banner.preferredHeight(width: banner.frame.width)
      delegate.status.stringValue = String(repeating: "긴 상태 메시지 ", count: 30)
      check(banner.preferredHeight(width: banner.frame.width) > shortBannerHeight, "banner expands for text")
      let light = NativeAppDesign.Preferences(theme: .light), dark = NativeAppDesign.Preferences(theme: .dark)
      home.preferencesOverride = light
      let lightImage = settings.image!.tiffRepresentation!
      let lightSearch = home.searchButton.image!.tiffRepresentation!
      let lightGraph = home.graphButton.image!.tiffRepresentation!
      let lightVernier = card.overflowButton.image!.tiffRepresentation!
      home.preferencesOverride = dark
      check(settings.image!.tiffRepresentation! != lightImage, "orbital image retints")
      check(home.searchButton.image!.tiffRepresentation! != lightSearch, "search loupe retints")
      check(home.graphButton.image!.tiffRepresentation! != lightGraph, "constellation graph retints")
      check(card.overflowButton.image!.tiffRepresentation! != lightVernier, "vernier slider retints")
      home.preferencesOverride = NativeAppDesign.Preferences(theme: .dark, increasedContrast: true)
      check(settings.image!.tiffRepresentation! != NativeBrandMark.orbitalDialImage(preferences: dark).tiffRepresentation!, "orbital high contrast retints")
      check(!delegate.window.isVisible, "offscreen visual review")
    case "library-search":
      let home = delegate.homeView!
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      verifyMinimalHome(delegate, profile: profile)
      let card = home.cards[profile.id]!
      home.focusSearchField()
      check(home.searchOverlay.isOpen && !home.searchOverlay.isHidden, "search overlay opens")
      home.searchOverlay.searchField.stringValue = "OTHER"
      home.searchOverlay.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
      check(home.searchOverlay.results.contains { $0.profile.id == other.id && $0.kind == .title }, "overlay live case-insensitive title search")
      home.searchOverlay.searchField.stringValue = "일치하지 않는 검색어"
      home.searchOverlay.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
      check(home.searchOverlay.results.isEmpty, "overlay search empty state")
      let editor = NSTextView()
      check(home.searchOverlay.control(home.searchOverlay.searchField, textView: editor, doCommandBy: #selector(NSResponder.cancelOperation(_:))), "first Escape clears query")
      check(home.query.isEmpty && home.searchOverlay.isOpen, "first Escape keeps overlay open")
      check(home.searchOverlay.control(home.searchOverlay.searchField, textView: editor, doCommandBy: #selector(NSResponder.cancelOperation(_:))), "second Escape closes overlay")
      check(!home.searchOverlay.isOpen && delegate.window.firstResponder === card.openButton, "second Escape focuses list")
      delegate.buildMenu()
      let findMenu = NSApp.mainMenu?.items[1].submenu?.items.first { $0.title == "Find" }?.submenu
      let find = findMenu?.items.first { $0.keyEquivalent == "f" }
      let quick = findMenu?.items.first { $0.keyEquivalent == "k" }
      check(find?.keyEquivalentModifierMask == .command && find?.action == #selector(FlowApp.focusHomeSearch) && find?.target === delegate, "Command-F menu binding")
      check(quick?.keyEquivalentModifierMask == .command && quick?.action == #selector(FlowApp.focusHomeSearch) && quick?.target === delegate, "Command-K menu binding")
      check(NSApp.sendAction(#selector(FlowApp.focusHomeSearch), to: find?.target, from: find), "Command-F dispatch")
      check(home.searchOverlay.isOpen, "Command-F opens search overlay")
      home.clearSearch()
      check(!home.searchOverlay.isOpen && delegate.window.firstResponder === card.openButton, "clearSearch closes overlay and focuses list")
      delegate.settings = Settings(); delegate.populate()
      let emptyAdd = home.banner.subviews.first { $0.identifier?.rawValue == "home.emptyAdd" }!
      check(home.cards.isEmpty && delegate.status.stringValue.contains("아직 등록된 문서"), "library empty state")
      check(!emptyAdd.isHidden && (emptyAdd as! NativeDesignButton).designRole == .primary, "library empty primary CTA")
      check(!delegate.window.isVisible, "offscreen search")
    case "library-cards":
      let home = delegate.homeView!
      waitUntil("inventory ready") { !delegate.refreshingStatus }
      var copied: [String] = [], effects: [URL] = [], announcements: [String] = []
      delegate.copyText = { copied.append($0); return true }
      delegate.openExternalURL = { effects.append($0); return true }
      home.announce = { _, text in announcements.append(text) }
      let first = home.cards[profile.id]!, second = home.cards[other.id]!
      delegate.window.makeFirstResponder(first.openButton)
      let menu = second.cardMenu()
      check(menu.items.map(\.title) == ["네이티브 리더에서 열기", "웹 뷰어에서 열기", "오프라인 문서 열기", "", "미리보기 시작", "미리보기 재시작", "미리보기 주소 복사", "에디터 연결…", "", "프로젝트 설정…", "로그 보기"], "card menu contract")
      check(!menu.items[1].isEnabled && !menu.items[5].isEnabled && menu.items[6].isEnabled, "stopped card permissions")
      delegate.invokeCardMenu(menu.items[6])
      check(copied == [other.url] && delegate.active?.id == profile.id, "copy targets non-active card without selection")
      check(delegate.status.stringValue == "미리보기 주소를 복사했습니다" && announcements.last == delegate.status.stringValue, "copy toast and announcement")
      waitUntil("two-second toast expires") { delegate.status.stringValue.isEmpty }
      delegate.invokeCardMenu(menu.items[10])
      check(effects.last == environment.logRoot.appendingPathComponent("other.err.log"), "non-active exact log")
      second.menuWillOpen(menu); check(second.overflowButton.menuVisible, "overflow highlighted")
      second.menuDidClose(menu)
      check(!second.overflowButton.menuVisible && delegate.window.firstResponder === second.overflowButton, "menu close restores overflow focus")
      check(second.menu(for: NSEvent())?.items.map(\.title) == menu.items.map(\.title), "context menu parity")
      func key(_ code: UInt16) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: delegate.window.windowNumber,
          context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: code)!
      }
      delegate.window.makeFirstResponder(first.openButton)
      first.openButton.keyDown(with: key(125))
      check(delegate.window.firstResponder === second.openButton && services.actions.isEmpty, "down moves focus only")
      second.openButton.keyDown(with: key(124))
      check(delegate.window.firstResponder === second.overflowButton, "right moves to overflow")
      second.overflowButton.keyDown(with: key(123))
      check(delegate.window.firstResponder === second.openButton, "left moves to primary")
      // A captured card command must win over a different focused card.
      delegate.window.makeFirstResponder(first.openButton)
      storage.blocked = true
      delegate.invokeCardMenu(menu.items[0])
      waitUntil("card selection queued") { delegate.mutating }
      first.openButton.performClick(nil)
      storage.release.signal()
      waitUntil("card opens selected project") { delegate.active?.id == other.id && !probes.isEmpty }
      probes.last?(.ready)
      waitUntil("non-active document delivered") { !opens.isEmpty }
      check(opens.last == URL(string: other.url) && delegate.active?.id == other.id, "card primary must not use unrelated focus")
      storage.blocked = false
      delegate.performCardAction(.settings, profile: profile)
      waitUntil("card settings opens exact project") { delegate.isSettingsPresented && delegate.active?.id == profile.id }
      delegate.closeSettings()
      check(!delegate.window.isVisible, "offscreen card operations")
    case "library-refresh":
      let home = delegate.homeView!
      waitUntil("inventory ready") { !delegate.refreshingStatus }
      var many = [profile, other]
      for index in 0..<18 { var next = other; next.id = "doc-\(index)"; next.name = "문서 \(index)"; next.label = "test.\(index)"; many.append(next) }
      delegate.settings.profiles = many; delegate.populate()
      waitUntil("large inventory ready") { !delegate.refreshingStatus }
      delegate.window.contentView!.layoutSubtreeIfNeeded()
      let card = home.cards[other.id]!
      delegate.window.makeFirstResponder(card.overflowButton)
      home.scrollView.contentView.scroll(to: NSPoint(x: 0, y: 150))
      let offset = home.scrollView.contentView.bounds.origin
      delegate.refreshHomeStatus()
      check(home.isRefreshing && home.pullIndicator.isRefreshing && !home.pullIndicator.isHidden, "pull-to-refresh orbital pending feedback")
      waitUntil("refresh complete") { !delegate.refreshingStatus }
      check(!home.isRefreshing && !home.pullIndicator.isRefreshing, "pull-to-refresh orbital clears on completion")
      check(home.cards[other.id] === card && delegate.window.firstResponder === card.overflowButton, "refresh preserves keyed focus")
      check(home.scrollView.contentView.bounds.origin == offset && delegate.lastStatusCheck != nil, "refresh preserves scroll")
      for width: CGFloat in [520, 1200] {
        delegate.window.setFrame(NSRect(x: 0, y: 0, width: width, height: 440), display: false)
        home.needsLayout = true; home.layoutSubtreeIfNeeded()
        let list = home.documentList.frame
        check(list.width <= 880 && abs(list.midX - home.scrollView.contentSize.width / 2) < 0.5, "centered capped library column")
        check(home.header.frame.height == 56 && home.scrollView.frame.maxX == home.bounds.maxX, "compact safe layout")
      }
      check(!delegate.window.isVisible, "offscreen refresh")
    case "library-settings":
      let before = try Data(contentsOf: environment.support.appendingPathComponent("profiles.json"))
      delegate.settings = Settings(); delegate.populate()
      delegate.window.setFrame(NSRect(x: 0, y: 0, width: 520, height: 440), display: false)
      delegate.showSettings()
      check(delegate.isSettingsPresented && delegate.enabled(#selector(FlowApp.showSettings)), "nil-active settings")
      let sheet = delegate.settingsWindow!, root = delegate.settingsWindow!.contentView!
      root.layoutSubtreeIfNeeded()
      let views = allDescendants(of: root)
      let scroll = views.first { $0.identifier?.rawValue == "settings.scrollView" } as! NSScrollView
      check(sheet.frame.width == 440, "compact app sheet width")
      check(scroll.contentView.bounds.origin == .zero, "app sheet starts at top")
      let topCard = views.first { $0.identifier?.rawValue == "settings.section.화면 설정" }!
      check(scroll.contentView.bounds.contains(topCard.convert(topCard.bounds, to: scroll.contentView)), "app top card clipped")
      check(views.filter { ($0 as? NSButton)?.title == "닫기" }.count == 1, "single close")
      check(!views.contains { $0.identifier?.rawValue == "settings.save" }, "app has no save")
      let disclosure = views.first { $0.identifier?.rawValue == "settings.serviceDetails" } as! NSButton
      check(!disclosure.isBordered && disclosure.alignment == .left && disclosure.imagePosition == .imageLeading && disclosure.imageHugsTitle, "disclosure layout")
      check(disclosure.accessibilityLabel() == "서비스 상태" && disclosure.font?.pointSize == 13.5, "disclosure label and typography")
      func luminance(_ color: NSColor) -> CGFloat {
        let rgb = color.usingColorSpace(.sRGB)!
        func linear(_ x: CGFloat) -> CGFloat { x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear(rgb.redComponent) + 0.7152 * linear(rgb.greenComponent) + 0.0722 * linear(rgb.blueComponent)
      }
      for setting in [1, 2] {
        delegate.appearanceMode.selectItem(at: setting); delegate.changeAppearanceMode()
        let appearance = disclosure.effectiveAppearance
        appearance.performAsCurrentDrawingAppearance {
          let palette = NativeAppDesign.palette(.current(appearance: appearance))
          let titleColor = disclosure.attributedTitle.attribute(.foregroundColor, at: 0, effectiveRange: nil) as! NSColor
          let ink = luminance(palette.ink), panel = luminance(palette.panel)
          check(abs(luminance(titleColor) - ink) < 0.001 && abs(luminance(disclosure.contentTintColor!) - ink) < 0.001, "disclosure ink and icon tint")
          check((max(ink, panel) + 0.05) / (min(ink, panel) + 0.05) >= 7, "disclosure contrast")
        }
      }
      check(disclosure.image?.name() == NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?.name(), "collapsed chevron")
      disclosure.performClick(nil)
      check(disclosure.image?.name() == NSImage(systemSymbolName: "chevron.down", accessibilityDescription: nil)?.name(), "expanded chevron")
      let reveal = views.first { $0.identifier?.rawValue == "settings.revealSettings" }!
      let actions = reveal.superview as! NSStackView
      check(actions.distribution == .fillEqually && actions.spacing == 8 && actions.arrangedSubviews.count == 2, "balanced service actions")
      disclosure.performClick(nil)
      check(disclosure.image?.name() == NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?.name(), "collapsed chevron after toggle")
      check(delegate.fields.values.allSatisfy { !$0.isEnabled }, "empty fields disabled")
      delegate.appearanceMode.selectItem(at: 2); delegate.changeAppearanceMode()
      check(delegate.appearanceDefaults.string(forKey: "LagrangianAppearanceMode") == "dark", "appearance persisted")
      check(NSApp.appearance?.name == .darkAqua && sheet.appearance?.name == .darkAqua && delegate.projectSettingsWindow?.appearance?.name == .darkAqua && delegate.window.appearance?.name == .darkAqua, "immediate native appearance")
      delegate.closeSettings(); delegate.showSettings()
      check(delegate.appearanceMode.indexOfSelectedItem == 2 && NSApp.appearance?.name == .darkAqua, "close retains immediate app setting")
      let after = try Data(contentsOf: environment.support.appendingPathComponent("profiles.json"))
      check(after == before, "appearance must not mutate profiles.json")
      delegate.closeSettings()
      let isolated = FlowApp(environment: environment, isolated: true)
      isolated.buildWindow(); isolated.populate(); isolated.showSettings()
      check(!isolated.controls[#selector(FlowApp.toggleLogin)]!.isEnabled, "isolated login disabled")
      isolated.appearanceMode.selectItem(at: 1); isolated.changeAppearanceMode(); isolated.closeSettings()
      let again = FlowApp(environment: environment, isolated: true)
      check(again.appearanceDefaults.string(forKey: "LagrangianAppearanceMode") == "light", "isolated appearance survives instance")
      check(delegate.appearanceDefaults.string(forKey: "LagrangianAppearanceMode") == "dark", "isolated defaults independent")
      isolated.session.dispose(); isolated.settingsWindow?.close(); isolated.window.close()
      isolated.appearanceDefaults.removePersistentDomain(forName: "Lagrangian.isolated." + SHA256.hash(data: Data(environment.userHome.path.utf8)).map { String(format: "%02x", $0) }.joined())
    case "library-failure":
      let home = delegate.homeView!, frame = delegate.window.frame
      var effects: [URL] = []
      delegate.openExternalURL = { effects.append($0); return true }
      delegate.render(.init(profileID: other.id, phase: .failed, message: "raw English path /tmp/bad", detail: other.url, pid: nil, isBusy: false))
      check(delegate.status.stringValue == "「Other project」 작업을 완료하지 못했습니다. 로그를 확인해 주세요.", "project-scoped safe error")
      check(home.banner.isError && home.cards[other.id]?.state == .failed && delegate.failedProfile?.id == other.id, "error card state")
      (home.banner.subviews.first { $0.identifier?.rawValue == "home.errorLogs" } as! NSButton).performClick(nil)
      check(effects == [environment.logRoot.appendingPathComponent("other.err.log")] && delegate.active?.id == profile.id, "error logs bind failed non-active project")
      home.preferencesOverride = .init(theme: .light, reduceMotion: true)
      delegate.render(.init(profileID: other.id, phase: .requested, message: "", detail: "", pid: nil, isBusy: true))
      check((home.banner.subviews.first { $0 is NSProgressIndicator }!).isHidden && delegate.status.stringValue == "문서를 준비하는 중…", "reduced motion static busy")
      check(delegate.window.frame == frame, "banner never resizes Home")
      for theme in NativeAppDesign.Theme.allCases {
        for hc in [false, true] {
          let palette = NativeAppDesign.palette(.init(theme: theme, increasedContrast: hc))
          func luminance(_ color: NSColor) -> CGFloat {
            let rgb = color.usingColorSpace(.sRGB)!
            func linear(_ x: CGFloat) -> CGFloat { x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4) }
            return 0.2126 * linear(rgb.redComponent) + 0.7152 * linear(rgb.greenComponent) + 0.0722 * linear(rgb.blueComponent)
          }
          let a = luminance(palette.accent), b = luminance(palette.panel)
          check((max(a, b) + 0.05) / (min(a, b) + 0.05) >= 4.5, "running cue contrast")
        }
      }
    case "timeline-owner":
      let timeline = NativeStartupTimeline(root: root)
      var owner: NSObject? = NSObject()
      timeline.owner = owner
      owner = nil
      check(timeline.owner == nil, "timeline retained its weak owner")
      timeline.record("released-owner")
    case "duplicate-names":
      delegate.settings.profiles[1].name = profile.name
      delegate.populate()
      check(delegate.picker.numberOfItems == 2, "duplicate labels dropped a valid profile")
      delegate.picker.selectItem(at: 1)
      check(NSApp.sendAction(delegate.picker.action!, to: delegate.picker.target, from: delegate.picker), "profile target/action")
      waitUntil("same-name profile selected by exact index") { !delegate.mutating && delegate.active?.id == other.id }
    case "read":
      delegate.controls[#selector(FlowApp.openPreview)]!.performClick(nil)
      waitUntil("read requested a document") { probes.count == 1 }
      check(opens.isEmpty, "browser opened before document was ready")
      check(!delegate.controls[#selector(FlowApp.openPreview)]!.isEnabled, "duplicate read enabled")
      check(!delegate.serviceToggleButton.isEnabled && delegate.serviceToggleButton.symbolName == "arrow.triangle.2.circlepath", "busy service slot must be disabled")
      check(delegate.picker.isEnabled, "project switch unavailable while reading")
      probes[0](.ready)
      waitUntil("browser opened after readiness") { opens.count == 1 }
      check(delegate.brandMark.phase == .completed && delegate.status.isHiddenOrHasHiddenAncestor,
            "ready state must use brand status and collapse the banner")
      check(services.actions == ["start"], "read created duplicate commands")
    case "switch":
      delegate.openPreview()
      waitUntil("first probe") { probes.count == 1 }
      delegate.picker.selectItem(at: 1)
      delegate.selectProfile()
      probes[0](.ready)
      waitUntil("selection saved asynchronously") {
        !delegate.mutating && delegate.active?.id == other.id
      }
      check(opens.isEmpty, "old project opened a browser")
      let saved = try store.load()
      check(saved.selectedID == other.id, "new selection was not persisted")
    case "save-and-read":
      delegate.fields["name"]!.stringValue = "Edited reading fixture"
      delegate.openPreview()
      waitUntil("settings then read") { !probes.isEmpty }
      check(delegate.active?.name == "Edited reading fixture", "Read ignored edited settings")
      let saved = try store.load()
      check(saved.profiles[0].name == "Edited reading fixture", "settings not persisted")
      probes.last?(.ready)
      waitUntil("ready opens saved project") { opens.count == 1 }
    case "failure":
      delegate.fields["port"]!.stringValue = "invalid"
      delegate.openPreview()
      check(delegate.snapshot?.phase == .failed, "invalid configuration not shown inline")
      check(delegate.snapshot!.detail.contains("포트"), "failure cause missing")
      check(delegate.controls[#selector(FlowApp.openPreview)]!.title == "다시 읽기", "retry missing")
      check(services.actions.isEmpty, "invalid settings changed service")
      delegate.fields["port"]!.stringValue = String(profile.port)
      delegate.openPreview()
      waitUntil("retry requested document") { !probes.isEmpty }
      probes.last?(.failed("컴파일 실패 테스트"))
      waitUntil("compile failure visible") { delegate.snapshot?.phase == .failed }
      check(delegate.snapshot!.detail.contains("컴파일 실패"), "compile failure cause lost")
      check(opens.isEmpty, "failed document opened")
    case "sleep-save":
      storage.blocked = true
      delegate.fields["name"]!.stringValue = "Saved through sleep"
      delegate.openPreview()
      var entered = false
      waitUntil("settings save started") {
        if !entered { entered = storage.entered.wait(timeout: .now()) == .success }
        return entered
      }
      delegate.sleepChanged(true)
      delegate.sleepChanged(false)
      storage.release.signal()
      waitUntil("settings completion delivered after wake") { !delegate.mutating }
      check(delegate.active?.name == "Saved through sleep", "saved settings lost on wake")
      check(services.actions.isEmpty, "sleep revived an earlier read intention")
      check(opens.isEmpty, "sleep during save opened a browser after wake")
    case "environment":
      var sleepEvents: [Bool] = []
      var powerEvents: [Bool] = []
      let monitor = NativeReadingEnvironment(
        onSleep: { sleepEvents.append($0) },
        onNetwork: { _ in }, onPower: { powerEvents.append($0) })
      monitor.start()
      NSWorkspace.shared.notificationCenter.post(
        name: NSWorkspace.willSleepNotification, object: nil)
      NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.didWakeNotification, object: nil)
      waitUntil("native wake/sleep delivery") { sleepEvents == [true, false] }
      check(!powerEvents.isEmpty, "power policy not initialized")
      monitor.dispose()
      NSWorkspace.shared.notificationCenter.post(
        name: NSWorkspace.willSleepNotification, object: nil)
      RunLoop.current.run(until: Date().addingTimeInterval(0.02))
      check(sleepEvents == [true, false], "disposed lifecycle observer fired")
    case "minimal-home-layout":
      verifyMinimalHome(delegate, profile: profile)
      var managedTestFinished = false
      var managedTestError: Error?
      Task { @MainActor in
        do { try await verifyManagedRevocation() } catch { managedTestError = error }
        managedTestFinished = true
      }
      waitUntil("managed revocation test") { managedTestFinished }
      check(managedTestError == nil, "managed revocation fixture failed: \(String(describing: managedTestError))")
      delegate.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
      defer { NSStatusBar.system.removeStatusItem(delegate.statusItem) }
      delegate.buildMenu()
      delegate.render(delegate.snapshot!)
      check(delegate.statusItem.button?.title == "", "menu bar title must be empty")
      check(delegate.statusItem.button?.image?.isTemplate == true, "menu bar must use template brand image")
      check(delegate.statusItem.button?.image?.size == NSSize(width: 18, height: 18), "menu bar image size")
      verifyStatusMenu(delegate)
      let close = NSApp.windowsMenu?.items.first { $0.action == #selector(NSWindow.performClose(_:)) }
      check(close?.title == "창 닫기" && close?.keyEquivalent == "w", "standard Window close shortcut missing")
      let original = delegate.snapshot!
      let states: [(ReadingSessionPhase, Bool, Int?, NativeBrandMark.Phase, String)] = [
        (.idle, false, nil, .offline, "미리보기 중지됨"),
        (.requested, true, nil, .busy, "준비 중"),
        (.running, true, 712, .reconnecting, "준비 중"),
        (.ready, false, 712, .completed, "미리보기 실행 중"),
        (.failed, false, 712, .error, "오류"),
        (.sleeping, false, nil, .error, "오류"),
      ]
      var images = Set<Data>()
      for (phase, busy, pid, brand, tooltip) in states {
        delegate.render(ReadingSessionSnapshot(profileID: profile.id, phase: phase,
          message: "raw English exception /private/project https://private.invalid", detail: profile.url, pid: pid, isBusy: busy))
        check(delegate.brandMark.phase == brand, "brand phase transition")
        check(delegate.brandMark.showsRunningIndicator == (pid != nil), "brand running indicator")
        check(delegate.brandMark.toolTip == "Lagrangian · " + tooltip, "brand tooltip transition")
        check(delegate.statusItem.button?.image?.isTemplate == true, "dynamic menu bar image lost template")
        images.insert(delegate.statusItem.button!.image!.tiffRepresentation!)
        verifyStatusMenu(delegate)
        // Passive state changes retain the captured failure and its log action.
        let showFailure = phase == .failed || delegate.failedProfile != nil
        let showBanner = busy || showFailure
        check(delegate.window.frame.size == NSSize(width: 760, height: 656), "banner-only window expansion")
        check(delegate.status.isHiddenOrHasHiddenAncestor != showBanner, "banner visibility")
        check(!delegate.status.stringValue.contains("raw English") && !delegate.status.stringValue.contains(profile.url), "Home leaked diagnostic text")
        check(delegate.controls[#selector(FlowApp.openLogs)]!.isHidden == !showFailure, "inline log action only on error")
      }
      check(images.count >= 4, "menu bar status cues must produce different images")
      // A passive sleep observation retains the error; an explicit new
      // preparation clears it before returning to the baseline/empty state.
      delegate.render(.init(profileID: profile.id, phase: .requested, isBusy: true))
      check(delegate.failedProfile == nil && delegate.homeBrandPhase == .busy, "new operation did not clear retained error")
      delegate.render(original)
      delegate.settings = Settings(); delegate.populate()
      check(delegate.brandMark.phase == .idle && delegate.brandMark.toolTip == "Lagrangian · 프로젝트 없음", "empty project identity")
      verifyStatusMenu(delegate)
    case "service-card-states":
      let slot = delegate.serviceToggleButton
      let external = delegate.controls[#selector(FlowApp.openExternalPreview)]!
      let copy = delegate.controls[#selector(FlowApp.copyPreviewAddress)] as! NativeDesignButton
      check(slot.action == #selector(FlowApp.start) && slot.symbolName == "play.fill" && slot.isEnabled, "stopped slot")
      check(!external.isEnabled && copy.isEnabled && !delegate.overflowButton.isHidden, "stopped dock availability")
      let stoppedCopy = FlowApp(environment: environment, isolated: true, fixture: root.appendingPathComponent("fixture.json"))
      stoppedCopy.settings = delegate.settings
      check(NSApp.sendAction(#selector(FlowApp.copyURL), to: stoppedCopy, from: nil), "copyURL selector")
      check(NSPasteboard(name: FlowApp.isolatedCopyBoard(home: environment.userHome)).string(forType: .string) == profile.url, "stopped fixture copies to isolated board")
      slot.performClick(nil)
      waitUntil("service started probe") { probes.count == 1 }
      check(!slot.isEnabled && slot.symbolName == "arrow.triangle.2.circlepath", "busy slot")
      probes[0](.ready)
      waitUntil("service running settled") { delegate.snapshot?.phase == .ready && !delegate.snapshot!.isBusy }
      check(slot.action == #selector(FlowApp.stop) && slot.symbolName == "stop.fill" && slot.showsRunningIndicator, "running slot")
      check(external.isEnabled && copy.isEnabled, "running dock availability")
      check(delegate.brandMark.phase == .completed && delegate.brandMark.showsRunningIndicator, "running header")
      verifyOverflow(delegate)
      let isolatedCopy = FlowApp(environment: environment, isolated: true, devIsolatedServicePreview: true)
      isolatedCopy.settings = delegate.settings; isolatedCopy.buildWindow(); isolatedCopy.populate()
      defer { isolatedCopy.session.dispose(); isolatedCopy.settingsWindow?.close(); isolatedCopy.window.close() }
      isolatedCopy.render(delegate.snapshot!)
      let privateCopy = isolatedCopy.controls[#selector(FlowApp.copyPreviewAddress)] as! NativeDesignButton
      privateCopy.performClick(nil)
      check(privateCopy.symbolName == "checkmark" && isolatedCopy.status.stringValue == "미리보기 주소를 복사했습니다", "copy confirmation missing")
      check(NSPasteboard(name: FlowApp.isolatedCopyBoard(home: environment.userHome)).string(forType: .string) == profile.url, "copy address effect")
      waitUntil("copy confirmation resets") { privateCopy.symbolName == "link" }
      check(privateCopy.toolTip == "미리보기 주소 복사", "copy tooltip did not reset")
      slot.performClick(nil)
      waitUntil("service returned to stopped") { delegate.snapshot?.phase == .stopped }
      check(slot.action == #selector(FlowApp.start) && slot.symbolName == "play.fill" && !slot.showsRunningIndicator, "stop restores slot")
      check(!external.isEnabled && copy.isEnabled && !delegate.overflowButton.isHidden, "stopped dock remains visible")
      check(services.actions == ["start", "stop"], "dock actions changed lifecycle")
      fallthrough
    case "editor-consent-menu", "cross-project-consent", "cross-project-managed-consent":
      let revocations = CompletionCounter()
      NativeReaderManagedClient.onRevokeEditorConsentDidFinish = { revocations.increment() }
      defer { NativeReaderManagedClient.onRevokeEditorConsentDidFinish = nil }
      delegate.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
      defer { NSStatusBar.system.removeStatusItem(delegate.statusItem); delegate.nativeWindow?.dispose() }
      delegate.buildMenu()
      let control = root.appendingPathComponent("editor-control")
      let descriptor = root.appendingPathComponent("editor.json")
      try Data().write(to: control)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: control.path)
      let value: [String: Any] = ["address": "fixture", "executable": "/bin/sh", "ownerPID": ProcessInfo.processInfo.processIdentifier, "controlFile": control.path]
      try JSONSerialization.data(withJSONObject: value).write(to: descriptor)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: descriptor.path)
      var finished = false
      var connected = false
      Task { @MainActor in
        connected = (try? await delegate.connectEditor(descriptor: descriptor, for: profile, consent: { true })) == true
        finished = true
      }
      waitUntil("editor consent") { finished }
      check(connected, "editor consent accepted")
      if CommandLine.arguments[1] == "cross-project-managed-consent" {
        finished = false
        Task { @MainActor in
          do { try await verifyCrossProjectManagedConsent(environment: environment, descriptor: descriptor, profile: profile, other: other) }
          catch { check(false, "managed cross-project consent: \(error)") }
          finished = true
        }
        waitUntil("managed cross-project consent scenarios") { finished }
        return
      }
      if CommandLine.arguments[1] == "cross-project-consent" {
        // Establish B's consent first, then A's active reader consent.
        delegate.settings.selectedID = other.id
        finished = false
        Task { @MainActor in
          connected = (try? await delegate.connectEditor(descriptor: descriptor, for: other, consent: { true })) == true
          finished = true
        }
        waitUntil("target consent") { finished }; check(connected, "target consent accepted")
        delegate.settings.selectedID = profile.id
        finished = false
        Task { @MainActor in
          connected = (try? await delegate.connectEditor(descriptor: descriptor, for: profile, consent: { true })) == true
          finished = true
        }
        waitUntil("origin consent") { finished }; check(connected, "origin consent accepted")
        let identity = NativeDocumentIdentity(documentID: "doc", serviceID: "service", revision: "rev", scope: .fixture)
        let node = NativeReaderNode(id: "text", sectionID: "section", kind: .text, canonicalText: "Text", displayText: "Text",
          rangeUTF16: [0, 4], offsets: NativeTextOffsets("Text"), children: [], anchors: [], annotationTargets: [], visible: true,
          mapping: .unmapped, passageKey: nil, direction: nil, language: nil, headingLevel: nil, math: nil,
          cell: nil, link: nil, assetID: nil, alt: nil)
        let document = NativeReaderDocument(schemaVersion: 1, identity: identity, generation: 1,
          requiredCapabilities: ["semantic-tree-v1"], blocks: [node], assets: [], diagnostics: [])
        delegate.nativeWindowControllerFactory = { _ in
          NativeReaderWindowController(provider: CrossProjectTestProvider(documentValue: document, fail: false),
            target: { _ in identity }, show: false, avoidActivation: true, fixtureMode: true)
        }
        _ = delegate.readNative(profile, progress: { _ in })
        waitUntil("origin reader") { delegate.nativeWindow?.session.state == .reading }
        let origin = delegate.nativeWindow!
        var progress: ((NativeReadProgress) -> Void)?
        delegate.crossProjectOpen = { _, _, callback in progress = callback; return {} }
        let target = CrossProjectNavigationEntry(profileID: other.id, documentTitle: other.name, anchor: nil, blockID: nil, scrollOffset: 0)
        func connectedMenu() -> Bool {
          delegate.overflowMenu().items.contains { $0.action == #selector(FlowApp.disconnectEditor) }
        }
        for cancel in [false, true] {
          check(delegate.beginCrossProjectTransition(to: other, targetLocation: target, pushOnSuccess: nil, popOnSuccess: false), "candidate created")
          check(connectedMenu(), "candidate overwrote origin consent")
          if cancel { delegate.cancelPendingCrossProjectTransition() }
          else { progress?(.failed("fixture")) }
          check(delegate.nativeWindow === origin && connectedMenu(), "failure changed origin consent")
          delegate.settings.selectedID = other.id
          check(connectedMenu(), "target consent not returned on failure/cancel")
          delegate.settings.selectedID = profile.id
        }
        check(delegate.beginCrossProjectTransition(to: other, targetLocation: target, pushOnSuccess: nil, popOnSuccess: false), "successful candidate")
        progress?(.windowInitialized)
        check(delegate.nativeWindow !== origin, "candidate not committed")
        delegate.settings.selectedID = other.id
        check(connectedMenu(), "successful candidate did not adopt consent")
        return
      }
      var scopeRequests = 0
      var attachRequests: [[String]] = []
      delegate.managedResolver = NativeReaderManagedResolver(attach: { args in
        if args.contains("--native-editor-scope") {
          await MainActor.run { scopeRequests += 1 }
        }
        if args.contains("--attach") {
          await MainActor.run { attachRequests.append(args) }
        }
        throw NativeReaderOperationFailure.unavailable
      }, network: .urlSession())
      func checkEditorMenu(_ action: Selector, _ title: String) {
        check(delegate.overflowMenu().items.contains { $0.action == action && $0.title == title }, "overflow consent state")
        check(delegate.statusItem.menu!.items.contains { $0.action == action && $0.title == title }, "menubar consent state")
      }
      checkEditorMenu(#selector(FlowApp.disconnectEditor), "에디터 연결 해제")
      for cancelled in [false, true] {
        if cancelled {
          // This resolver deliberately fails every scope request; reconnect the
          // local consent before restoring it for the second close path.
          let failingResolver = delegate.managedResolver
          delegate.managedResolver = nil
          finished = false; connected = false
          Task { @MainActor in
            connected = (try? await delegate.connectEditor(descriptor: descriptor, for: profile, consent: { true })) == true
            finished = true
          }
          waitUntil("renewed editor consent") { finished }
          check(connected, "renewed editor consent accepted")
          delegate.managedResolver = failingResolver
        }
        let beforeRead = scopeRequests
        let cancelRead = delegate.readNative(profile, progress: { _ in })
        checkEditorMenu(#selector(FlowApp.disconnectEditor), "에디터 연결 해제")
        waitUntil("editor resolution") { scopeRequests > beforeRead }
        if cancelled { cancelRead() }
        let beforeClose = scopeRequests
        delegate.nativeWindow!.hostWindow.window!.close()
        waitUntil("reader consent revoked") {
          scopeRequests > beforeClose && delegate.statusItem.menu!.items.contains { $0.action == #selector(FlowApp.connectEditor) }
        }
        check(scopeRequests == beforeClose + 1, "reader close revoked editor consent more than once")
        checkEditorMenu(#selector(FlowApp.connectEditor), "에디터 연결…")
        if !cancelled {
          let beforeSwitchAttach = attachRequests.count
          var switchFailed = false
          let switchRead = delegate.readNative(other, progress: { progress in
            if case .failed = progress { switchFailed = true }
          })
          waitUntil("switched reader attach completed") { attachRequests.count > beforeSwitchAttach && switchFailed }
          waitUntil("disposed reader consent revocation completed") { revocations.count >= 2 }
          check(scopeRequests == beforeClose + 1, "profile switch revoked closed consent again")
          checkEditorMenu(#selector(FlowApp.connectEditor), "에디터 연결…")
          switchRead()
          delegate.settings.selectedID = other.id
          let failingResolver = delegate.managedResolver
          delegate.managedResolver = nil
          finished = false; connected = false
          Task { @MainActor in
            connected = (try? await delegate.connectEditor(descriptor: descriptor, for: other, consent: { true })) == true
            finished = true
          }
          waitUntil("editor reconnect after profile switch") { finished }
          check(connected, "editor reconnect accepted")
          check(scopeRequests == beforeClose + 1, "editor reconnect revoked closed consent again")
          delegate.disconnectEditor()
          checkEditorMenu(#selector(FlowApp.connectEditor), "에디터 연결…")
          check(scopeRequests == beforeClose + 1, "editor disconnect revoked closed consent again")
          delegate.settings.selectedID = profile.id
          delegate.managedResolver = failingResolver
        }
        let beforeReopen = attachRequests.count
        let reopen = delegate.readNative(profile, progress: { _ in })
        waitUntil("reader reopens without editor consent") { attachRequests.count > beforeReopen }
        check(!attachRequests.last!.contains("--native-editor-consent") && !attachRequests.last!.contains("--editor-server"), "closed reader retained editor authority")
        checkEditorMenu(#selector(FlowApp.connectEditor), "에디터 연결…")
        reopen()
      }
    case "separated-settings-sheet":
      check(!delegate.isSettingsPresented, "settings sheet should start closed")
      check(delegate.enabled(#selector(FlowApp.showSettings)), "showSettings should be enabled with active project")
      let saveButton = delegate.controls[#selector(FlowApp.save)]!
            let closeButton = delegate.controls[#selector(FlowApp.closeProjectSettings)]!
      let browseButton = delegate.controls[#selector(FlowApp.browseRoot)]!
      guard let sheetRoot = delegate.projectSettingsWindow?.contentView else { fatalError("settings window missing") }
      let sheetViews = allDescendants(of: sheetRoot)
      let nameLabel = sheetViews.first { $0.identifier?.rawValue == "settings.projectName" } as! NSTextField
      let pathLabel = sheetViews.first { $0.identifier?.rawValue == "settings.entryPath" } as! NSTextField
      check(nameLabel.stringValue == profile.name && pathLabel.stringValue == profile.path(profile.entry), "separate Settings header fields")
      check(pathLabel.lineBreakMode == .byTruncatingHead, "Settings path truncation")
      let homeViews = allDescendants(of: delegate.window.contentView!)
      check(!homeViews.contains(saveButton), "save button must live only in settings sheet")
      check(sheetViews.contains(saveButton) && sheetViews.contains(closeButton) && sheetViews.contains(browseButton), "settings sheet controls missing")
      check(["name", "root", "entry", "fonts", "packages", "port", "publicURL"].allSatisfy { key in
        delegate.fields[key].map { sheetViews.contains($0) } == true
      }, "all 7 profile fields must live in settings sheet")

      check(NSApp.sendAction(#selector(FlowApp.showProjectSettings), to: delegate, from: nil), "showSettings action failed")
      check(delegate.isSettingsPresented, "showSettings did not open settings sheet")
      check(!delegate.window.isVisible && NSApp.activationPolicy() == .prohibited, "showSettings violated offscreen policy")

      sheetRoot.layoutSubtreeIfNeeded()
      let scroll = sheetViews.first { $0.identifier?.rawValue == "settings.scrollView" } as! NSScrollView
      check(scroll.contentView.bounds.origin == .zero, "project sheet starts at top")
      let topCard = sheetViews.first { $0.identifier?.rawValue == "settings.section.기본 정보" }!
      check(scroll.contentView.bounds.contains(topCard.convert(topCard.bounds, to: scroll.contentView)), "project top card clipped")
      let projectCard = OffscreenSettingsCard(frame: NSRect(x: 0, y: 0, width: 20, height: 20))
      sheetRoot.addSubview(projectCard)
      projectCard.needsDisplay = false
      NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
      waitUntil("project settings card accessibility change") { projectCard.needsDisplay }
      projectCard.needsDisplay = false
      delegate.refreshAppearanceColors()
      check(projectCard.needsDisplay, "project settings card did not refresh appearance")
      let folder = delegate.fields["root"]!.convert(delegate.fields["root"]!.bounds, to: sheetRoot)
      let browseFrame = browseButton.convert(browseButton.bounds, to: sheetRoot)
      check(abs(folder.midY - browseFrame.midY) < 2 && browseFrame.minX >= folder.maxX, "browse inline")
      let portFrame = delegate.fields["port"]!.convert(delegate.fields["port"]!.bounds, to: sheetRoot)
      let urlFrame = delegate.fields["publicURL"]!.convert(delegate.fields["publicURL"]!.bounds, to: sheetRoot)
      check(abs(portFrame.midY - urlFrame.midY) < 2 && urlFrame.minX >= portFrame.maxX, "port and URL columns")
      check(!closeButton.isDescendant(of: scroll) && !saveButton.isDescendant(of: scroll), "fixed footer")
      check(delegate.projectSettingsWindow?.contentMinSize == NSSize(width: 460, height: 440), "project minimum size")
      let homePhaseBeforeSettingsError = delegate.snapshot?.phase
      delegate.fields["port"]!.stringValue = "bad-port"
      saveButton.performClick(nil)
      check(delegate.isSettingsPresented, "invalid save should keep settings sheet open")
      check(!delegate.settingsStatus.isHidden && delegate.settingsStatus.stringValue.contains("포트"), "settings sheet inline error missing")
      let errorInWindow = delegate.settingsStatus.convert(delegate.settingsStatus.bounds, to: sheetRoot)
      let errorInClip = delegate.settingsStatus.convert(delegate.settingsStatus.bounds, to: scroll.contentView)
      check(!errorInWindow.isEmpty && sheetRoot.bounds.contains(errorInWindow), "settings error outside window: \(errorInWindow)")
      check(scroll.contentView.bounds.contains(errorInClip), "settings error outside visible scroll area: \(errorInClip)")
      check(delegate.snapshot?.phase == homePhaseBeforeSettingsError && delegate.snapshot?.phase != .failed,
            "settings sheet validation error polluted Home snapshot.phase")

      delegate.fields["port"]!.stringValue = String(profile.port)
      delegate.fields["entry"]!.stringValue = "missing-entry.typ"
      saveButton.performClick(nil)
      waitUntil("async settings validation failure") { !delegate.mutating && !delegate.settingsStatus.isHidden }
      check(delegate.isSettingsPresented, "async save error should keep settings sheet open")
      check(delegate.settingsStatus.stringValue.contains("진입 파일"), "async settings error missing")
      waitUntil("home snapshot restored without failure") { delegate.snapshot?.phase == .stopped }
      check(delegate.snapshot?.phase != .failed, "async settings mutation error polluted Home snapshot.phase")

      delegate.fields["name"]!.stringValue = "Cancelled unsaved name"
      closeButton.performClick(nil)
      check(!delegate.isSettingsPresented, "close button should dismiss settings sheet after error")
      check(delegate.fields["name"]!.stringValue == profile.name, "cancelled name edit was not discarded")
      check(delegate.fields["entry"]!.stringValue == profile.entry, "cancelled entry edit was not discarded")
      check(delegate.settingsStatus.isHidden && delegate.settingsStatus.stringValue.isEmpty, "settingsStatus not cleared on cancel")

      delegate.openPreview()
      waitUntil("openPreview after cancelled settings") { probes.count == 1 }
      check(delegate.active?.name == profile.name, "cancelled settings edit leaked into openPreview")
      probes[0](.ready)
      waitUntil("openPreview ready after cancelled settings") { opens.count == 1 }
      delegate.stop()
      waitUntil("stopped after cancelled settings check") { delegate.snapshot?.phase == .stopped }
      probes.removeAll()
      opens.removeAll()

      delegate.showProjectSettings()
      delegate.fields["port"]!.stringValue = String(profile.port)
      delegate.fields["name"]!.stringValue = "Sheet updated"
      saveButton.performClick(nil)
      waitUntil("settings saved from sheet") { !delegate.mutating && delegate.active?.name == "Sheet updated" }
      let saved = try store.load()
      check(saved.profiles[0].name == "Sheet updated", "sheet save did not persist")
      check(!delegate.isSettingsPresented, "successful save should close settings sheet")

      let longDir = root.appendingPathComponent(String(repeating: "very-long-segment-", count: 7))
      try FileManager.default.createDirectory(at: longDir, withIntermediateDirectories: true)
      try Data("Hello".utf8).write(to: longDir.appendingPathComponent("main.typ"))
      delegate.settings.profiles[0].root = longDir.path
      delegate.settings.profiles[0].name = String(repeating: "긴 프로젝트 이름 ", count: 30)
      delegate.populate()
      delegate.showProjectSettings()
      check(delegate.isSettingsPresented, "reopening settings sheet failed")
      delegate.settingsStatus.stringValue = "1줄 오류 메시지: 경로 확인 필요\n2줄 오류 메시지: 프로젝트 설정을 다시 확인하세요\n3줄 오류 메시지: 포트와 진입 파일을 확인하세요"
      delegate.settingsStatus.isHidden = false
      sheetRoot.layoutSubtreeIfNeeded()
      let nameFrame = nameLabel.convert(nameLabel.bounds, to: sheetRoot)
      let pathFrame = pathLabel.convert(pathLabel.bounds, to: sheetRoot)
      check(nameFrame.width <= sheetRoot.bounds.width && pathFrame.width <= sheetRoot.bounds.width, "long Settings header width clipped")
      check(!nameFrame.intersects(pathFrame), "Settings name and entry path collide")
      check(delegate.projectSettingsWindow!.frame.width <= 580, "settings sheet width blew up: \(delegate.projectSettingsWindow!.frame.width)")
      check(sheetRoot.bounds.width <= 580, "settings sheet content width blew up: \(sheetRoot.bounds.width)")
      let settingsScroll = allDescendants(of: sheetRoot).first { $0.identifier?.rawValue == "settings.scrollView" } as! NSScrollView
      check(settingsScroll.documentView!.frame.width <= settingsScroll.contentView.bounds.width + 0.5, "settings document exceeds scroll content width")
      let statusFrame = delegate.settingsStatus.convert(delegate.settingsStatus.bounds, to: sheetRoot)
      for button in [closeButton, saveButton] {
        let frame = button.convert(button.bounds, to: sheetRoot)
        check(sheetRoot.bounds.contains(frame), "settings button clipped: \(button.identifier?.rawValue ?? button.title)")
        check(!frame.intersects(statusFrame), "settings button overlapped 3-line status")
      }
      closeButton.performClick(nil)
      check(!delegate.isSettingsPresented, "close button did not dismiss settings sheet")

      delegate.settings = Settings(selectedID: "", profiles: [])
      delegate.populate()
      check(delegate.enabled(#selector(FlowApp.showSettings)), "showSettings must remain enabled when active == nil")
      delegate.showSettings()
      check(delegate.isSettingsPresented, "showSettings must open when active == nil")
      let appCard = OffscreenSettingsCard(frame: NSRect(x: 0, y: 0, width: 20, height: 20))
      delegate.settingsWindow!.contentView!.addSubview(appCard)
      appCard.needsDisplay = false
      NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
      waitUntil("app settings card accessibility change") { appCard.needsDisplay }
      appCard.needsDisplay = false
      delegate.refreshAppearanceColors()
      check(appCard.needsDisplay, "app settings card did not refresh appearance")
      check(delegate.fields.values.allSatisfy { !$0.isEnabled }, "empty project fields disabled")
      delegate.closeSettings()
    case "home-ux-improvements":
      let home = delegate.homeView!
      waitUntil("initial inventory") { !delegate.refreshingStatus }
      // 1. Bespoke CGContext icons render and retint
      let lightPref = NativeAppDesign.Preferences(theme: .light)
      let darkPref = NativeAppDesign.Preferences(theme: .dark)
      check(NativeBrandMark.searchLoupeImage(preferences: lightPref).tiffRepresentation!
        != NativeBrandMark.searchLoupeImage(preferences: darkPref).tiffRepresentation!, "search loupe retints")
      check(NativeBrandMark.constellationGraphImage(preferences: lightPref).tiffRepresentation!
        != NativeBrandMark.constellationGraphImage(preferences: darkPref).tiffRepresentation!, "constellation graph retints")
      check(NativeBrandMark.vernierSliderImage(preferences: lightPref).tiffRepresentation!
        != NativeBrandMark.vernierSliderImage(preferences: darkPref).tiffRepresentation!, "vernier slider retints")
      check(NativeBrandMark.pdfFolioImage(preferences: lightPref).tiffRepresentation!
        != NativeBrandMark.pdfFolioImage(preferences: darkPref).tiffRepresentation!, "pdf folio retints")

      // 2. Prose-only Typst scanner skips directives, comments, and code blocks
      let typstSample = """
      #let hidden_macro = 42
      #let multiline_fn(x) = {
        let hidden_multiline_let = x + 1
        hidden_multiline_let
      }
      #set page(margin: 2cm)
      #show heading: it => it
      #canvas({
        draw.line((0, 0), (1, 1), name: "hidden_canvas_draw")
      })
      // hidden_line_comment
      /* hidden_block_comment */
      ```typ
      let hidden_code_block = true
      ```
      = Sobolev Spaces <sec:sobolev>
      Weak derivatives define Sobolev regularity in L2 theory.
      """
      let passages = NativeTypstProseScanner.extractProse(from: typstSample)
      let combinedProse = passages.map(\.text).joined(separator: " ")
      check(combinedProse.contains("Sobolev Spaces") && combinedProse.contains("Weak derivatives"), "prose scanner keeps headings and body")
      check(!combinedProse.contains("hidden_macro") && !combinedProse.contains("hidden_multiline_let")
        && !combinedProse.contains("hidden_canvas_draw") && !combinedProse.contains("draw.line")
        && !combinedProse.contains("hidden_line_comment")
        && !combinedProse.contains("hidden_block_comment") && !combinedProse.contains("hidden_code_block"),
        "prose scanner excludes directives, multiline code blocks, nested calls, comments, and raw blocks")
      let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
      let codeFixture = repo.appendingPathComponent("tools/flow-reader/tests/fixtures/home-search-code.typ")
      let codeSource = try String(contentsOf: codeFixture, encoding: .utf8)
      let codeProse = NativeTypstProseScanner.extractProse(from: codeSource).map(\.text).joined(separator: " ")
      check(codeProse.contains("Ordinary paragraph outside the code.")
        && codeProse.contains("followed by visible prose.") && codeProse.contains("Prose after both raw delimiters."),
        "source search keeps ordinary prose")
      check(!["range", "condition_probe", "loop_condition", "hidden_raw_double", "hidden_raw_fence"].contains(where: codeProse.contains),
        "source search omits Typst code and both kinds of raw span")

      // 3. Math-Block Area Graph builder extracts areas, exportable nodes, internal + cross-project edges
      let p1Typ = root.appendingPathComponent("graph1")
      let p2Typ = root.appendingPathComponent("graph2")
      try FileManager.default.createDirectory(at: p1Typ, withIntermediateDirectories: true)
      try FileManager.default.createDirectory(at: p2Typ, withIntermediateDirectories: true)
      try codeSource.write(to: p1Typ.appendingPathComponent("raw-delimiters.typ"), atomically: true, encoding: .utf8)
      let wide = root.appendingPathComponent("wide-typst-tree")
      for index in 0..<6 {
        let child = wide.appendingPathComponent(String(index))
        try FileManager.default.createDirectory(at: child, withIntermediateDirectories: true)
        try "Bounded scan".write(to: child.appendingPathComponent("doc.typ"), atomically: true, encoding: .utf8)
      }
      check(NativeTypstScannerSupport.collectTypstFiles(in: wide.path, maxEntries: 2).isEmpty,
          "candidate budget stops discovery before descending into wide trees")
      check(NativeTypstScannerSupport.collectTypstFiles(in: wide.path).count == 6,
          "the default scan discovers normal project subdirectories")
      let oversized = "Oversized fixture <thm:oversized>\n" + String(repeating: "x", count: 256 * 1024)
      try oversized.write(to: p1Typ.appendingPathComponent("oversized.typ"), atomically: true, encoding: .utf8)
      try """
      = PDE <pde-heading>
      $ Delta u = 0 $ <eq:laplace>
      $ u_t = Delta u $ <eq:heat>
      $ x = 0 $ <eq:fake>
      $ y = 0 $ <eq:commented>
      $ z = 0 $ <eq:blockcommented>
      #theorem[
        Using @eq:heat and "quoted @eq:fake" // @eq:commented
        /* @eq:blockcommented */
      ] <thm:energy>
      By @eq:laplace and #project-ref("other-key", <thm:fourier>). <thm:harmonic>
      <flow-native-annotation-1>
      <mannot-scope-9>
      """.write(to: p1Typ.appendingPathComponent("main.typ"), atomically: true, encoding: .utf8)
      try """
      = Fourier
      Fourier inversion holds. <thm:fourier>
      """.write(to: p2Typ.appendingPathComponent("main.typ"), atomically: true, encoding: .utf8)
      var g1 = profile; g1.root = p1Typ.path; g1.entry = "main.typ"; g1.projectRefKey = "pde-key"
      var g2 = other; g2.root = p2Typ.path; g2.entry = "main.typ"; g2.projectRefKey = "other-key"
      try #"Prose cites #pref("other-key", <sec:fourier>) and #pref("other-key", <thm:fourier>)."#
        .write(to: p1Typ.appendingPathComponent("pref-prose.typ"), atomically: true, encoding: .utf8)
      let graphConfig = root.appendingPathComponent("graph-reader-config.json")
      try #"{"shared":{"port":28411}}"#.write(to: graphConfig, atomically: true, encoding: .utf8)
      let graphEndpoint = try NativeHomeGraphIndex.publishedEndpoint(configuration: graphConfig)
      check(graphEndpoint?.absoluteString == "http://127.0.0.1:28411/api/home/graph",
            "native graph uses the configured local Reader")
      let publishedData = Data("""
      {"nodes":[{"id":"\(g1.id)::eq:published","areaId":"\(g1.id)","label":"eq:published",
                 "title":"Published equation","kind":"equation","preview":"Verified content","inDegree":2,
                 "url":"/doc/fixture/view#published%3A%EB%B8%94%EB%A1%9D","pdfUrl":"/doc/fixture/pdf#page=12"}],
       "edges":[],"projectEdges":[{"source":"\(g1.id)","target":"\(g2.id)","count":1},
         {"source":"\(g2.id)","target":"\(g1.id)","targetNodeId":"\(g1.id)::eq:published","count":2},
         {"source":"\(g1.id)","target":"\(g2.id)","targetNodeId":"\(g1.id)::eq:published","count":1}]}
      """.utf8)
      let publishedGraph = try NativeHomeGraphIndex.decodePublishedGraph(publishedData, profiles: [g1, g2])
      check(publishedGraph.nodes.map(\.label) == ["eq:published"],
            "published graph keeps accepted labels without merging local source nodes")
      check(publishedGraph.nodes.first?.preview == "Verified content", "published graph keeps its accepted preview")
      check(publishedGraph.projectEdges == [
        .init(source: g1.id, target: g2.id, count: 1),
        .init(source: g2.id, target: g1.id, count: 2, targetNodeID: "\(g1.id)::eq:published"),
      ], "macOS decodes valid project boundaries and the target block cited by prose")
      let graph = NativeHomeGraphIndex.build(profiles: [g1, g2], catalog: nil)
      check(graph.projectEdges == [
        .init(source: g1.id, target: g2.id, count: 1),
        .init(source: g1.id, target: g2.id, count: 1, targetNodeID: "\(g2.id)::thm:fourier"),
      ], "standalone pref in prose retains the cited block where present")
      check(graph.areas.count == 2, "two project areas")
      check(graph.nodes.contains { $0.label == "eq:laplace" && $0.kind == .equation }, "equation node extracted")
      check(graph.nodes.contains { $0.label == "thm:fourier" && $0.kind == .theorem && $0.inDegree == 2 }, "cross-project target inDegree includes prose")
      check(!graph.nodes.contains { $0.label.hasPrefix("flow-native-annotation-") || $0.label.hasPrefix("mannot-scope-") }, "mannot tags excluded")
      check(!graph.nodes.contains { $0.label == "pde-heading" }, "section headings are not math nodes")
      check(!graph.nodes.contains { $0.label.hasPrefix("eq:raw-") }, "raw span labels are not math nodes")
      check(!graph.nodes.contains { $0.label == "thm:oversized" }, "graph skips sources above the read limit")
      check(!NativeTypstProseScanner.scanProject(root: p1Typ.path).contains { $0.text.contains("Oversized fixture") },
            "search skips sources above the read limit")
      check(!NativeHomeGraphIndex.isExportableLabel("local-scope-1")
        && !NativeHomeGraphIndex.isExportableLabel("_mannot-2")
        && !NativeHomeGraphIndex.isExportableLabel("loc-123")
        && !NativeHomeGraphIndex.isExportableLabel("reader-block")
        && !NativeHomeGraphIndex.isExportableLabel("flow-svg-1")
        && !NativeHomeGraphIndex.isExportableLabel("canvas-0")
        && !NativeHomeGraphIndex.isExportableLabel("graphic-2")
        && !NativeHomeGraphIndex.isExportableLabel("decoration-7"),
        "aligned internal and generated-ID label prefixes excluded")
      check(NativeHomeGraphIndex.isExportableLabel(String(repeating: "x", count: 200))
        && !NativeHomeGraphIndex.isExportableLabel(String(repeating: "e\u{0301}", count: 101)),
        "graph labels match the backend scalar limit")
      check(graph.edges.contains { $0.crossProject && $0.targetID == "\(g2.id)::thm:fourier" }, "cross-project edge extracted")
      check(graph.edges.contains { !$0.crossProject && $0.targetID == "\(g1.id)::eq:laplace" }, "internal @label edge extracted")
      check(graph.edges.contains { !$0.crossProject && $0.sourceID == "\(g1.id)::thm:energy" && $0.targetID == "\(g1.id)::eq:heat" }, "multiline block trailing label attributes internal mention")
      check(!graph.edges.contains { $0.targetID == "\(g1.id)::eq:fake" }, "quoted string literal @mention must be ignored")
      check(!graph.edges.contains { $0.targetID == "\(g1.id)::eq:commented" }, "line comment @mention must be ignored")
      check(!graph.edges.contains { $0.targetID == "\(g1.id)::eq:blockcommented" }, "block comment @mention must be ignored")

      // 3b. CrossProjectCatalog.matchProfile delegation: no profile ID aliasing and fail closed on duplicate projectRefKey
      let aliasDir = root.appendingPathComponent("graph-alias")
      try FileManager.default.createDirectory(at: aliasDir, withIntermediateDirectories: true)
      try """
      = Alias Test
      Ref by raw id #project-ref("\(g2.id)", <thm:fourier>). <thm:alias>
      """.write(to: aliasDir.appendingPathComponent("main.typ"), atomically: true, encoding: .utf8)
      var gAlias = g1; gAlias.root = aliasDir.path; gAlias.entry = "main.typ"
      let aliasGraph = NativeHomeGraphIndex.build(profiles: [gAlias, g2], catalog: nil)
      check(!aliasGraph.edges.contains { $0.crossProject }, "raw profile ID must not alias projectRefKey")
      var g2Dup = g2; g2Dup.id = "other-dup"; g2Dup.port = 24999; g2Dup.label = "test.other.dup"
      let dupGraph = NativeHomeGraphIndex.build(profiles: [g1, g2, g2Dup], catalog: nil)
      check(!dupGraph.edges.contains { $0.crossProject }, "duplicate projectRefKey must fail closed")

      // 4. Graph view toggle via header button, back button, Quadtree hit-test, and node anchor deep-link propagation
      home.toggleGraphMode()
      check(home.isGraphMode && !home.graphView.isHidden && home.scrollView.isHidden, "graph mode opens")
      home.graphView.setGraphDataForTesting(graph, profiles: [g1, g2])
      home.graphView.layoutSubtreeIfNeeded()
      let laplaceNode = graph.nodes.first { $0.label == "eq:laplace" }!
      let laplaceViewPt = home.graphView.canvas.worldToView(laplaceNode.position)
      check(home.graphView.canvas.spatialIndex.maxNodeRadius >= laplaceNode.radius, "quadtree tracks maxNodeRadius")
      check(home.graphView.canvas.hitTestNode(at: laplaceViewPt)?.id == laplaceNode.id, "quadtree hit-test finds node")
      let canvas = home.graphView.canvas
      canvas.adjustZoom(factor: 2, at: laplaceViewPt)
      let anchored = canvas.worldToView(laplaceNode.position)
      check(hypot(anchored.x-laplaceViewPt.x, anchored.y-laplaceViewPt.y) < 0.001, "off-center zoom anchors the block")
      let neighbor = CGPoint(x: laplaceNode.position.x + 20, y: laplaceNode.position.y)
      let spread = canvas.worldToView(neighbor)
      check(spread.x - anchored.x > 40, "zoom adds local spacing")
      let original = canvas.viewToWorld(spread)
      check(hypot(original.x-neighbor.x, original.y-neighbor.y) < 0.001, "inverse picking matches local spacing")
      check(canvas.hitTestNode(at: anchored)?.id == laplaceNode.id, "zoomed block remains selectable")
      canvas.fitToView()
      check(canvas.worldToView(laplaceNode.position) == laplaceViewPt, "fit restores original positions")
      var openedAnchor: (String, Bool, String)?
      let originalAnchorHandler = home.onOpenAnchor
      home.onOpenAnchor = { p, anchor, isPDF in
        openedAnchor = (p.id, isPDF, anchor)
        originalAnchorHandler?(p, anchor, isPDF)
      }
      home.graphView.selectNodeForTesting(laplaceNode)
      home.graphView.openSelectedDocumentForTesting(openPDF: false)
      check(openedAnchor?.0 == g1.id && openedAnchor?.1 == false && openedAnchor?.2 == "eq:laplace", "graph node deep-link propagates exact label anchor")
      check(!home.isGraphMode && home.graphView.isHidden && !home.scrollView.isHidden, "opening graph node returns to library")
      home.toggleGraphMode()
      home.graphView.setGraphDataForTesting(publishedGraph, profiles: [g1, g2])
      home.graphView.canvas.filterMode = .hideIsolated
      check(home.graphView.canvas.cachedVisibleNodes.map(\.label) == ["eq:published"],
            "a block cited only from prose remains visible when hiding isolated blocks")
      home.graphView.canvas.filterMode = .all
      home.graphView.selectNodeForTesting(publishedGraph.nodes.first)
      home.graphView.openSelectedDocumentForTesting()
      check(openedAnchor?.0 == g1.id && openedAnchor?.1 == false && openedAnchor?.2 == "published:블록",
            "the native graph routes the decoded published fragment to the intended project")
      home.onOpenAnchor = originalAnchorHandler
      let originalPDFPageHandler = home.onOpenPDFAtPage
      var openedPDF: (String, Int)?
      home.onOpenPDFAtPage = { p, page in openedPDF = (p.id, page) }
      home.toggleGraphMode()
      home.graphView.setGraphDataForTesting(publishedGraph, profiles: [g1, g2])
      home.graphView.selectNodeForTesting(publishedGraph.nodes.first)
      home.graphView.openSelectedDocumentForTesting(openPDF: true)
      check(openedPDF?.0 == g1.id && openedPDF?.1 == 11,
            "the native graph resolves the published one-based PDF page for the intended project")
      home.onOpenPDFAtPage = originalPDFPageHandler
      home.toggleGraphMode()
      home.graphView.backButton.performClick(nil)
      check(!home.isGraphMode && home.graphView.isHidden && !home.scrollView.isHidden, "back button returns to library")

      // 4b. Search overlay proseCache invalidation & body-hit anchor deep-link
      let cacheDir = root.appendingPathComponent("search-cache-test")
      try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
      let cacheFile = cacheDir.appendingPathComponent("main.typ")
      try "= Intro <sec:intro>\nInitial alphaSearchToken prose.".write(to: cacheFile, atomically: true, encoding: .utf8)
      var cacheProfile = profile; cacheProfile.root = cacheDir.path; cacheProfile.entry = "main.typ"
      home.searchOverlay.open(profiles: [cacheProfile], initialQuery: "alphaSearchToken")
      waitUntil("initial prose scan completes") {
        home.searchOverlay.results.contains { $0.kind == .body && $0.snippet.contains("alphaSearchToken") }
      }
      let bodyIdx = home.searchOverlay.results.firstIndex { $0.kind == .body && $0.anchor == "sec:intro" }
      check(bodyIdx != nil, "body hit records heading label anchor")
      var searchBodyAnchor: String?
      let savedAnchor = home.onOpenAnchor
      home.onOpenAnchor = { _, anchor, _ in searchBodyAnchor = anchor }
      home.searchOverlay.activateResultForTesting(at: bodyIdx!)
      check(searchBodyAnchor == "sec:intro", "body hit activation dispatches anchor deep-link")
      home.onOpenAnchor = savedAnchor

      try "= Intro <sec:intro>\nUpdated betaSearchTokenLonger prose content.".write(to: cacheFile, atomically: true, encoding: .utf8)
      home.searchOverlay.open(profiles: [cacheProfile], initialQuery: "betaSearchTokenLonger")
      waitUntil("invalidated prose cache rescans updated file") {
        home.searchOverlay.results.contains { $0.kind == .body && $0.snippet.contains("betaSearchTokenLonger") }
      }
      home.searchOverlay.searchField.stringValue = "alphaSearchToken"
      home.searchOverlay.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
      check(!home.searchOverlay.results.contains { $0.kind == .body }, "stale prose token removed after invalidation")
      home.searchOverlay.close()

      // 4c. Card status glyph orbital animation vs Reduced Motion dashed ring
      let testCard = home.cards[profile.id]!
      testCard.preferencesOverride = NativeAppDesign.Preferences(theme: .light, reduceMotion: false)
      testCard.update(profile: profile, state: .preparing, active: false, disambiguate: false, enabled: true)
      testCard.layoutSubtreeIfNeeded()
      check(testCard.statusGlyph.isAnimatingOrbital && !testCard.statusGlyph.isDashedOrbitalRing, "preparing glyph animates orbital arc")
      testCard.preferencesOverride = NativeAppDesign.Preferences(theme: .light, reduceMotion: true)
      check(!testCard.statusGlyph.isAnimatingOrbital && testCard.statusGlyph.isDashedOrbitalRing, "reduced motion preparing glyph uses static dashed ring")
      testCard.preferencesOverride = nil
      testCard.update(profile: profile, state: .stopped, active: false, disambiguate: false, enabled: true)

      // 4d. Pull-to-refresh orbital visibility and strokeEnd during pull
      let baseListY = home.documentList.frame.minY
      let originalTrigger = home.scrollView.onPullTrigger
      var refreshTriggers = 0
      home.scrollView.onPullTrigger = { refreshTriggers += 1 }
      home.scrollView.updatePull(delta: 32, phase: .began, atTop: true)
      check(!home.pullIndicator.isHidden && abs(home.pullIndicator.arcLayer.strokeEnd - 0.5) < 0.01 && home.documentList.frame.minY > baseListY, "pull progress reveals orbital arc and shifts list")
      home.scrollView.updatePull(delta: 32, phase: .changed, atTop: true)
      home.scrollView.updatePull(delta: 0, phase: .cancelled, atTop: true)
      check(refreshTriggers == 0 && home.pullIndicator.isHidden && abs(home.pullIndicator.arcLayer.strokeEnd) < 0.01,
          "cancelled pull hides orbital arc without refreshing")
      home.scrollView.updatePull(delta: 63, phase: .began, atTop: true)
      home.scrollView.updatePull(delta: 0, phase: .ended, atTop: true)
      check(refreshTriggers == 0, "release below 64 points does not refresh")
      home.scrollView.updatePull(delta: 64, phase: .began, atTop: true)
      home.scrollView.updatePull(delta: 0, phase: .ended, atTop: true)
      check(refreshTriggers == 1, "release at 64 points refreshes")
      home.scrollView.onPullTrigger = originalTrigger
      home.scrollView.onPullProgress?(0)

      // 4e. Unknown profile open and failed session must not leak pendingOpenAnchor
      var unknown = profile; unknown.id = "nonexistent-profile"
      delegate.openProfileAtAnchor(unknown, anchor: "leaked-anchor", openPDF: true)
      check(delegate.pendingOpenAnchor != "leaked-anchor", "unknown profile open must not store pendingOpenAnchor")
      delegate.render(.init(profileID: profile.id, phase: .failed, message: "err", detail: "err", pid: nil, isBusy: false))
      check(delegate.pendingOpenAnchor == nil, "failed session must clear pendingOpenAnchor")

      // 5. 3-zone project popover: PDF row text, inline rename, and defaultViewer persist without service restart
      let beforeActions = services.actions.count
      services.setRunningExternally(profile, running: true)
      let popover = NativeProjectSettingsPopover(profile: profile, preferences: lightPref)
      let popoverRoot = popover.popover.contentViewController!.view
      let popoverTexts = allDescendants(of: popoverRoot).compactMap { ($0 as? NSTextField)?.stringValue }
      check(popoverTexts.contains("PDF") && !popoverTexts.contains { $0.contains("Paged") }, "PDF label never says Paged")
      for subview in popover.pdfRowButton.subviews {
        let centerInParent = popover.pdfRowButton.convert(NSPoint(x: subview.frame.midX, y: subview.frame.midY), to: popoverRoot)
        check(popover.pdfRowButton.hitTest(centerInParent) === popover.pdfRowButton, "pdfRowButton hitTest must intercept clicks on child \(type(of: subview))")
      }
      var savedName: String?
      var savedViewer: String?
      popover.onSaveName = { _, name in savedName = name }
      popover.onChangeDefaultViewer = { _, viewer in savedViewer = viewer }
      let nameEditor = NSTextView()
      nameEditor.string = "Typst always preview · Renamed PDE"
      check(popover.control(popover.nameField, textView: nameEditor, doCommandBy: #selector(NSResponder.insertNewline(_:))), "Enter commits inline rename")
      check(savedName == "Renamed PDE", "inline rename sanitizes legacy prefix")
      var renamed = profile
      renamed.name = "Renamed PDE"
      popover.update(profile: renamed, busy: false)
      check(popover.nameField.stringValue == renamed.name, "open popover adopts the persisted name")
      nameEditor.string = profile.displayName
      check(popover.control(popover.nameField, textView: nameEditor, doCommandBy: #selector(NSResponder.insertNewline(_:))), "Enter commits a second inline rename")
      check(savedName == profile.displayName, "rename can restore the original name without closing the popover")
      popover.defaultViewerControl.selectedSegment = 1
      _ = popover.defaultViewerControl.sendAction(popover.defaultViewerControl.action, to: popover.defaultViewerControl.target)
      check(savedViewer == "pdf", "defaultViewer segmented control emits pdf")

      // Persist metadata via FlowApp without restarting running LaunchAgents
      delegate.updateProjectMetadata(profile: profile, name: "Renamed PDE", defaultViewer: "pdf")
      waitUntil("metadata saved") { !delegate.mutating && delegate.settings.profiles.first(where: { $0.id == profile.id })?.name == "Renamed PDE" }
      check(delegate.settings.profiles.first(where: { $0.id == profile.id })?.defaultViewer == "pdf", "defaultViewer persisted in settings")
      check(services.actions.count == beforeActions, "metadata update must not stop or restart LaunchAgents (got \(services.actions))")
    case "render":
      delegate.session.reportFailure(
        FlowError(
          message:
            "문서 컴파일에 실패했습니다. 진입 파일과 로그를 확인한 뒤 다시 읽기를 시작하세요."))
      let view = delegate.window.contentView!
      view.layoutSubtreeIfNeeded()
      let image = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
      view.cacheDisplay(in: view.bounds, to: image)
      try image.representation(using: .png, properties: [:])!.write(
        to: URL(fileURLWithPath: CommandLine.arguments[2]))
    default: fatalError("Unknown scenario")
    }
    print("passed")
  }
}
