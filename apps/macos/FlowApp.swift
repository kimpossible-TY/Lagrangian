import AppKit
import CryptoKit
import UniformTypeIdentifiers

final class FlippedDocumentView: NSView { override var isFlipped: Bool { true } }

class SettingsCardView: NSView {
  private var observation: NativeDesignObservation?
  override init(frame: NSRect) { super.init(frame: frame); observation = NativeDesignObservation(view: self) }
  required init?(coder: NSCoder) { super.init(coder: coder); observation = NativeDesignObservation(view: self) }
  override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }
  override func draw(_ dirtyRect: NSRect) {
    let palette = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 12, yRadius: 12)
    palette.panel.setFill(); path.fill(); palette.rule.setStroke(); path.lineWidth = 1; path.stroke()
  }
}

final class FlowApp: NSObject, NSApplicationDelegate, NSMenuItemValidation, NSWindowDelegate {
  let startupTimeline: NativeStartupTimeline?
  let isolated: Bool
  let devIsolatedServicePreview: Bool
  let fixture: URL?
  var fixtureMode: Bool { isolated && fixture != nil }
  var openExternalURL: (URL) -> Bool = { NSWorkspace.shared.open($0) }
  var revealExternalFiles: ([URL]) -> Void = { NSWorkspace.shared.activateFileViewerSelecting($0) }
  let noActivate: Bool
  let showNativeWindow: Bool
  let nativeRuntime: NativeReaderRuntime?
  var copyText: (String) -> Bool
  static func extractDevIsolatedServicePreview(from arguments: [String]) -> (enabled: Bool, remaining: [String]) {
    let enabled = arguments.contains("--dev-isolated-service-preview")
    let remaining = arguments.filter { $0 != "--dev-isolated-service-preview" }
    return (enabled, remaining)
  }
  static func validateDevIsolatedServicePreview(_ enabled: Bool, configuration: FlowRuntimeConfiguration) throws {
    guard enabled else { return }
    guard configuration.isolated else {
      throw FlowError(message: "Dev presentation/runtime options require an explicit dev root")
    }
    guard configuration.fixture == nil else {
      throw FlowError(message: "Fixture mode cannot be combined with isolated service preview")
    }
  }
  /// Stable per isolated home so an independent inspector can read only its board.
  static func isolatedCopyBoard(home: URL) -> NSPasteboard.Name {
    let digest = SHA256.hash(data: Data(home.standardizedFileURL.path.utf8))
      .map { String(format: "%02x", $0) }.joined()
    return NSPasteboard.Name("io.github.kimpossible-ty.lagrangian.dev.copy." + digest)
  }
  var nativeProfile: Profile?
  private var consentedEditors: [String: NativeReaderManagedEditor] = [:]
  private var readerEditorConsent: (window: NativeReaderWindowController, profileID: String, editor: NativeReaderManagedEditor)?
  var managedResolver: NativeReaderManagedResolver?
  var nativeWindow: NativeReaderWindowController?
  var crossProjectNavigationStack = CrossProjectNavigationStack()
  var nativeWindowControllerFactory: ((Profile) -> NativeReaderWindowController?)?
  var crossProjectOpen: ((NativeReaderWindowController, Profile, @escaping (NativeReadProgress) -> Void) -> () -> Void)?
  var crossProjectDocumentLoader: ((Profile) async throws -> NativeReaderDocument)?
  private var pendingCrossProjectWindow: NativeReaderWindowController?
  private var pendingCrossProjectCancel: (() -> Void)?
  private var pendingCrossProjectEditor: (profileID: String, editor: NativeReaderManagedEditor)?
  private var crossProjectNavigationSerial = 0
  private var activeNativeReadCancel: (() -> Void)?
  private var nativeReadSessionToken = 0
  private var nativeSessionOriginProfileID: String?
  private var pendingOpenInPDF: Bool? = nil
  private(set) var pendingOpenAnchor: String?
  private var pendingOpenPDFPage: Int?
  var offlineWindow: NativeReaderWindowController?
  var nativeReadOverride: ReadingSessionController.NativeRead?
  let environment: AppEnvironment
  let store: SettingsStore
  let launchAgents: LaunchAgentService
  private let serviceController: ProjectControlling
  let projectService: ProjectService
  var settings = Settings()
  lazy var session = ReadingSessionController(
    launchAgents: serviceController,
    onChange: { [weak self] snapshot in self?.render(snapshot) },
    openBrowser: { [weak self] url in
      guard let self, !self.fixtureMode else { return false }
      return self.openExternalURL(url)
    },
    startupTimeline: startupTimeline,
    nativeRead: { [weak self] profile, progress in
      guard let self else { return {} }
      return self.readNative(profile, progress: progress)
    },
    nativeEvent: { [weak self] event in
      guard let self, (self.nativeProfile == self.active ||
        (self.nativeSessionOriginProfileID != nil && self.nativeSessionOriginProfileID == self.active?.id)),
        let window = self.nativeWindow else { return false }
      return MainActor.assumeIsolated { window.environmentChanged(event) }
    },
    probe: devIsolatedServicePreview
      ? { [serviceController] profile, completion in
        let ready = serviceController.jobPID(profile.label) != nil
        completion(ready ? .ready : .waiting("엔진이 아직 실행되지 않았습니다."))
        return {}
      }
      : PreviewReadinessProbe.start
  )
  /// The same production composition is called by Read and isolated offscreen
  /// tests; service inventory and window visibility remain explicit inputs.
  func crossProjectCatalog(for profile: Profile?) -> CrossProjectCatalog? {
    let packages = profile?.packages ?? ""
    let root = packages.isEmpty
      ? environment.userHome.appendingPathComponent("Library/Application Support/typst/packages")
      : URL(fileURLWithPath: packages, isDirectory: true)
    return try? CrossProjectCatalog.load(from: root.appendingPathComponent("local/project-references/0.1.0/projects.json"))
  }

  @MainActor func makeNativeReaderWindowController(for profile: Profile, editor: NativeReaderManagedEditor? = nil) -> NativeReaderWindowController? {
    let controller: NativeReaderWindowController
    if let factory = nativeWindowControllerFactory {
      guard let made = factory(profile) else { return nil }
      controller = made
    } else if let fixture, isolated {
      let provider = NativeReaderFixtureProvider(url: fixture)
      controller = NativeReaderWindowController(provider: provider, target: { _ in try await provider.load().identity },
        assets: { document, _ in
          try await Task.detached {
            var bytes = [String: Data]()
            for asset in document.assets {
              bytes[asset.id] = try Data(contentsOf: fixture.deletingLastPathComponent().appendingPathComponent("assets").appendingPathComponent(asset.id))
            }
            return bytes
          }.value
        }, runtime: nativeRuntime, show: showNativeWindow, avoidActivation: noActivate, fixtureMode: fixtureMode,
        offlineStorage: NativeReaderOfflineStorage(owner: NativeReaderRecoveryStore(root: environment.nativeRecoveryRoot(for: profile))))
    } else {
      guard let resolver = managedResolver else { return nil }
      let client = NativeReaderManagedClient(resolver: resolver, root: profile.root, entry: profile.entry, editor: editor)
      controller = NativeReaderWindowController(provider: client, target: { _ in try await client.target() },
        assets: { document, context in
          let actions = try await client.currentActions()
          var assets = [String: Data]()
          for asset in document.assets { assets[asset.id] = try await actions.transport.asset(asset, context: context) }
          return assets
        }, runtime: nativeRuntime, actions: { try await client.currentActions() },
        invalidate: { await client.invalidate() }, show: showNativeWindow, avoidActivation: noActivate, fixtureMode: fixtureMode,
        offlineStorage: NativeReaderOfflineStorage(owner: NativeReaderRecoveryStore(root: environment.nativeRecoveryRoot(for: profile))))
    }
    configureNativeWindowController(controller, for: profile)
    applyReaderAppearanceMode(to: controller)
    return controller
  }

  @MainActor func configureNativeWindowController(_ controller: NativeReaderWindowController, for profile: Profile) {
    controller.hostWindow.onOpenHome = { [weak self] in self?.showWindow() }
    controller.copyText = copyText
    controller.openHomepage = { [weak self] url in
      guard let self, !self.fixtureMode else { return }
      _ = self.openExternalURL(url)
    }
    controller.crossProjectCatalogProvider = { [weak self] in self?.crossProjectCatalog(for: profile) }
    controller.crossProjectSnippetLoader = { [weak self] target in
      guard let self, let catalog = self.crossProjectCatalog(for: profile),
            let targetProfile = catalog.matchProfile(for: target.projectKey, in: self.settings.profiles) else { return nil }
      do {
        let document: NativeReaderDocument
        if let loader = self.crossProjectDocumentLoader {
          document = try await loader(targetProfile)
        } else {
          guard let resolver = self.managedResolver else { return nil }
          let client = NativeReaderManagedClient(resolver: resolver, root: targetProfile.root, entry: targetProfile.entry, editor: nil)
          do {
            let identity = try await client.target()
            let context = NativeReaderRequestContext(requestID: UUID(), viewID: UUID(), generation: 1, target: identity)
            document = try await client.document(for: context)
            await client.dispose()
          } catch {
            await client.dispose()
            throw error
          }
        }
        guard let snippet = CrossProjectSnippetExtractor.extract(from: document, label: target.label, referenceText: target.entry.text) else { return nil }
        return CrossProjectPreviewContent(projectKey: target.projectKey, projectTitle: target.project.title,
          referenceText: target.entry.text, label: target.label, snippetText: snippet.text, truncated: snippet.truncated)
      } catch { return nil }
    }
    controller.onOpenCrossProjectTarget = { [weak self] content, returnEntry in
      guard let self, let target = self.crossProjectCatalog(for: profile)?.matchProfile(for: content.projectKey, in: self.settings.profiles) else { return }
      let location = CrossProjectNavigationEntry(profileID: target.id, documentTitle: target.name, anchor: content.label, blockID: nil, scrollOffset: 0)
      self.beginCrossProjectTransition(to: target, targetLocation: location, pushOnSuccess: returnEntry, popOnSuccess: false)
    }
    controller.canReturnFromCrossProject = { [weak self] in self?.crossProjectNavigationStack.canGoBack ?? false }
    controller.onReturnFromCrossProject = { [weak self] in
      guard let self else { return false }
      while let entry = self.crossProjectNavigationStack.peek() {
        let matches = self.settings.profiles.filter { $0.id == entry.profileID }
        guard matches.count == 1 else { _ = self.crossProjectNavigationStack.pop(); continue }
        let hasBlockID = entry.blockID.map { !$0.isEmpty } ?? false
        let location = CrossProjectNavigationEntry(profileID: entry.profileID, documentTitle: entry.documentTitle,
          anchor: hasBlockID ? nil : entry.anchor, blockID: entry.blockID, scrollOffset: entry.scrollOffset)
        return self.beginCrossProjectTransition(to: matches[0], targetLocation: location, pushOnSuccess: nil, popOnSuccess: true)
      }
      return false
    }
  }

  @MainActor @discardableResult func beginCrossProjectTransition(to targetProfile: Profile, targetLocation: CrossProjectNavigationEntry,
      pushOnSuccess: CrossProjectNavigationEntry?, popOnSuccess: Bool) -> Bool {
    cancelPendingCrossProjectTransition()
    // Reserve the descriptor while the candidate prepares; origin tracking stays
    // intact until successful adoption. Only a pre-attach failure/cancel can
    // return the reservation; disposal closes any consent used by attach.
    let editor = consentedEditors.removeValue(forKey: targetProfile.id)
    guard let candidate = makeNativeReaderWindowController(for: targetProfile, editor: editor) else {
      if let editor { consentedEditors[targetProfile.id] = editor }
      return false
    }
    if let editor { pendingCrossProjectEditor = (targetProfile.id, editor) }
    candidate.pendingCrossProjectTarget = targetLocation
    crossProjectNavigationSerial += 1
    let serial = crossProjectNavigationSerial
    pendingCrossProjectWindow = candidate
    var committed = false
    var cancel: (() -> Void)?
    let onProgress: (NativeReadProgress) -> Void = { [weak self, weak candidate] progress in
      guard let self, let candidate, self.crossProjectNavigationSerial == serial,
            self.pendingCrossProjectWindow === candidate, !committed else { return }
      switch progress {
      case .windowInitialized:
        committed = true
        self.pendingCrossProjectWindow = nil; self.pendingCrossProjectCancel = nil
        if let entry = pushOnSuccess { self.crossProjectNavigationStack.push(entry) }
        if popOnSuccess { _ = self.crossProjectNavigationStack.pop() }
        self.pendingCrossProjectEditor = nil
        self.nativeWindow?.dispose()
        self.readerEditorConsent = editor.map { (candidate, targetProfile.id, $0) }
        self.nativeWindow = candidate; self.nativeProfile = targetProfile
        self.activeNativeReadCancel = cancel
        candidate.hostWindow.updateNavigation()
      case .failed:
        self.pendingCrossProjectWindow = nil; self.pendingCrossProjectCancel = nil
        self.restorePendingCrossProjectEditor(candidate: candidate)
        candidate.dispose()
      default: break
      }
    }
    let openCancel = crossProjectOpen?(candidate, targetProfile, onProgress) ?? candidate.open(targetProfile, progress: onProgress)
    cancel = bindNativeReaderClose(candidate, cancel: openCancel)
    if pendingCrossProjectWindow === candidate { pendingCrossProjectCancel = cancel }
    return true
  }

  @MainActor private func restorePendingCrossProjectEditor(candidate: NativeReaderWindowController?) {
    if let pending = pendingCrossProjectEditor, candidate?.returnUnattachedEditorConsent() == true {
      consentedEditors[pending.profileID] = pending.editor
    }
    pendingCrossProjectEditor = nil
  }

  @MainActor func cancelPendingCrossProjectTransition() {
    crossProjectNavigationSerial += 1
    let cancel = pendingCrossProjectCancel
    let candidate = pendingCrossProjectWindow
    pendingCrossProjectCancel = nil; pendingCrossProjectWindow = nil
    restorePendingCrossProjectEditor(candidate: candidate)
    cancel?(); candidate?.dispose()
  }

  @MainActor func readNative(_ profile: Profile, progress: @escaping (NativeReadProgress) -> Void) -> () -> Void {
    let profile = settings.profiles.first(where: { $0.id == profile.id }) ?? profile
    let openInPDF = pendingOpenInPDF ?? (profile.normalizedDefaultViewer == "pdf")
    let anchor = openInPDF ? nil : pendingOpenAnchor
    let pdfPage = openInPDF ? pendingOpenPDFPage : nil
    pendingOpenInPDF = nil
    pendingOpenAnchor = nil
    pendingOpenPDFPage = nil
    cancelPendingCrossProjectTransition()
    crossProjectNavigationStack = CrossProjectNavigationStack()
    if let read = nativeReadOverride { return read(profile, progress) }
    if nativeProfile != profile || nativeWindow?.session.hasRecoveryCopy == true {
      nativeWindow?.dispose(); nativeWindow = nil; readerEditorConsent = nil; nativeProfile = profile
    }
    if nativeWindow == nil {
      let editor = consentedEditors.removeValue(forKey: profile.id)
      nativeWindow = makeNativeReaderWindowController(for: profile, editor: editor)
      if let editor {
        if let window = nativeWindow { readerEditorConsent = (window, profile.id, editor) }
        else { consentedEditors[profile.id] = editor }
      }
    }
    guard let window = nativeWindow else {
      progress(.failed("네이티브 문서 서비스가 아직 연결되지 않았습니다. 명시적으로 구성된 Reader manager가 필요합니다."))
      return {}
    }
    nativeReadSessionToken += 1
    let token = nativeReadSessionToken
    nativeSessionOriginProfileID = profile.id
    if !openInPDF, let anchor, !anchor.isEmpty {
      window.pendingCrossProjectTarget = CrossProjectNavigationEntry(
        profileID: profile.id, documentTitle: profile.displayName,
        anchor: anchor, blockID: nil, scrollOffset: 0)
    }
    let openCancel = window.open(profile, originalPage: pdfPage, progress: progress)
    if openInPDF {
      try? window.setMode(.originalPages)
    } else if window.mode != .nativeReflow {
      try? window.setMode(.nativeReflow)
    }
    activeNativeReadCancel = bindNativeReaderClose(window, cancel: openCancel)
    return { [weak self] in
      guard let self, self.nativeReadSessionToken == token else { return }
      self.cancelPendingCrossProjectTransition()
      self.nativeSessionOriginProfileID = nil
      let cancel = self.activeNativeReadCancel
      self.activeNativeReadCancel = nil
      cancel?()
    }
  }
  @MainActor private func bindNativeReaderClose(_ window: NativeReaderWindowController, cancel: @escaping () -> Void) -> () -> Void {
    let close = window.hostWindow.onClose
    var cancelled = false
    window.hostWindow.onClose = { [weak self, weak window] in
      close?()
      guard let self, let window, self.readerEditorConsent?.window === window else { return }
      // The Reader revokes on normal close; disposal owns cancelled tickets.
      self.readerEditorConsent = nil
      if cancelled {
        if self.nativeWindow === window { self.nativeWindow = nil }
        window.dispose()
      }
      self.refreshMenu()
    }
    refreshMenu()
    return { cancelled = true; cancel() }
  }
  lazy var readingEnvironment = NativeReadingEnvironment(
    onSleep: { [weak self] in self?.sleepChanged($0) },
    onNetwork: { [weak self] in self?.networkChanged($0) },
    onPower: { [weak self] in self?.powerChanged($0) }
  )
  var snapshot: ReadingSessionSnapshot?
  var mutating = false
  var loginEnabled = false
  var readingIntent = 0

  init(environment: AppEnvironment, projectService: ProjectService? = nil,
       isolated: Bool = false, devIsolatedServicePreview: Bool = false, fixture: URL? = nil,
       noActivate: Bool = false, startupTimeline: NativeStartupTimeline? = nil, nativeRuntime: NativeReaderRuntime? = nil, nativeManager: URL? = nil, showNativeWindow: Bool = true, appearanceDefaults: UserDefaults? = nil) {
    self.startupTimeline = startupTimeline
    self.noActivate = noActivate
    self.showNativeWindow = showNativeWindow
    self.nativeRuntime = nativeRuntime
    self.isolated = isolated
    self.fixture = fixture
    let previewService = isolated && fixture == nil && devIsolatedServicePreview
    self.devIsolatedServicePreview = previewService
    self.environment = environment
    let defaultsID = SHA256.hash(data: Data(environment.userHome.path.utf8)).map { String(format: "%02x", $0) }.joined()
    self.appearanceDefaults = appearanceDefaults ?? (isolated
      ? UserDefaults(suiteName: "Lagrangian.isolated." + defaultsID)! : .standard)
    let privateBoard = isolated ? NSPasteboard(name: Self.isolatedCopyBoard(home: environment.userHome)) : nil
    copyText = { text in
      let board = privateBoard ?? NSPasteboard.general
      board.clearContents()
      return board.setString(text, forType: .string)
    }
    store = SettingsStore(directory: environment.support, localReplacement: environment.fixtureRoot != nil)
    let realAgents = LaunchAgentService(environment: environment)
    launchAgents = realAgents
    let effectiveAgents: ProjectControlling
    if isolated {
      effectiveAgents = previewService ? SimulatedIsolatedProjectController() as ProjectControlling : IsolatedProjectController()
    } else {
      effectiveAgents = realAgents
    }
    self.serviceController = effectiveAgents
    self.projectService = projectService ?? ProjectService(store: store, launchAgents: effectiveAgents)
    super.init()
    startupTimeline?.owner = self
    if let manager = nativeManager, !fixtureMode {
      managedResolver = NativeReaderManagedResolver(attach: { arguments in
        guard manager.isFileURL, FileManager.default.isExecutableFile(atPath: manager.path) else {
          throw NativeReaderOperationFailure.unavailable
        }
        return try await CommandRunner.nativeReaderManager(manager.path, arguments)
      }, network: .urlSession())
    }
  }
  let appearanceDefaults: UserDefaults
  let appearanceMode = NSPopUpButton()
  private let serviceDetails = NSStackView()
  private let serviceSummary = NSTextField(labelWithString: "")
  private let serviceLastCheck = NSTextField(labelWithString: "")
  private let loginCheckbox = NSButton(checkboxWithTitle: "로그인 시 자동 실행", target: nil, action: nil)
  private(set) var homeView: NativeHomeView!
  private var cardStates: [String: NativeDocumentCardView.State] = [:]
  private var runningProfileIDs = Set<String>()
  private(set) var failedProfile: Profile?
  private(set) var failureDetail: String?
  private(set) var refreshingStatus = false
  private(set) var lastStatusCheck: Date?
  private var copyNotice = false
  private var inventoryGeneration = 0
  private var pendingInventoryRefresh = false
  private var selectingProfile = false
  private let inventoryWorker = DispatchQueue(label: "lagrangian.home.inventory", qos: .utility)
  var settingsWindow: NSWindow?
  var projectSettingsWindow: NSWindow?
  private var presentedSettingsWindow: NSWindow?
  private(set) var isSettingsPresented = false
  private var settingsSaved = false
  /// Explicit profile-local consent. Choosing a descriptor never scans editors or
  /// grants registration through HTTP. Reconnect requires this action again.
  @MainActor @objc func connectEditor() {
    guard !fixtureMode, let profile = active else { return }
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false; panel.allowsMultipleSelection = false
    panel.message = "Choose the private local editor descriptor for this project. Connect permits explicit Locate Source moves only."
    panel.begin { [weak self] response in
      guard let self, response == .OK, let url = panel.url, self.active?.id == profile.id else { return }
      Task { @MainActor in
        do {
          _ = try await self.connectEditor(descriptor: url, for: profile) {
            let consent = NSAlert()
            consent.messageText = "Connect this editor for the selected project?"
            consent.informativeText = "Only explicit Locate Source actions may move its cursor. Unsaved buffers and source files are preserved. Closing the connection or restarting the service requires new consent."
            consent.addButton(withTitle: "Connect"); consent.addButton(withTitle: "Cancel")
            return consent.runModal() == .alertFirstButtonReturn
          }
        } catch {
          let alert = NSAlert(); alert.messageText = "Editor descriptor unavailable"
          alert.informativeText = "Use an existing private local descriptor with an exact executable, address, live owner and private control file."
          alert.runModal()
        }
      }
    }
  }
  /// Descriptor validation and adoption have one owner. Only the explicit UI
  /// consent decision is supplied as an operation; no process/port discovery.
  @MainActor @discardableResult func connectEditor(descriptor: URL, for profile: Profile,
                                                   consent: () -> Bool) async throws -> Bool {
    guard !fixtureMode else { throw NativeReaderOperationFailure.unavailable }
    let editor = try await Task.detached { try NativeReaderManagedEditor.consentedDescriptor(descriptor) }.value
    guard active == profile else { throw NativeReaderContractError.wrongTarget }
    guard consent() else { return false }
    cancelPendingCrossProjectTransition()
    nativeWindow?.dispose(); nativeWindow = nil; readerEditorConsent = nil
    if let resolver = managedResolver,
       !(await resolver.retryEditorCleanup(root: profile.root, entry: profile.entry)) {
      throw NativeReaderOperationFailure.unavailable
    }
    guard active == profile else { throw NativeReaderContractError.wrongTarget }
    consentedEditors[profile.id] = editor
    refreshMenu()
    return true
  }
  @MainActor @objc func disconnectEditor() {
    guard !fixtureMode else { return }
    guard let profile = active else { return }
    cancelPendingCrossProjectTransition()
    consentedEditors.removeValue(forKey: profile.id)
    nativeWindow?.dispose(); nativeWindow = nil; readerEditorConsent = nil
    refreshMenu()
  }
  /// Explicit local action does not enter ReadingSessionController.read/start or
  /// resolve a manager. Keep the current live document/service independent.
  @MainActor @objc func openOffline() {
    guard let profile = active else { return }
    openOfflineLibrary(for: profile)
  }
  @MainActor private func openOfflineLibrary(for profile: Profile) {
    offlineWindow?.dispose()
    let window = NativeReaderWindowController(provider: NativeReaderOfflineProvider(), target: { _ in throw NativeReaderOperationFailure.unavailable },
      runtime: nativeRuntime, show: showNativeWindow, avoidActivation: noActivate, fixtureMode: fixtureMode,
      offlineStorage: NativeReaderOfflineStorage(owner: NativeReaderRecoveryStore(root: environment.nativeRecoveryRoot(for: profile))))
    window.hostWindow.onOpenHome = { [weak self] in self?.showWindow() }
    window.copyText = copyText
    offlineWindow = window
    window.openOfflineLibrary(profile)
    // Opening initializes the Reader's chrome. Apply the app preference after
    // that reset, before its queued saved-document listing can run.
    applyReaderAppearanceMode(to: window)
  }
  private func syncFieldsFromActive() {
    if let p = active {
      for (key, value) in [
        "name": p.name, "root": p.root, "entry": p.entry, "fonts": p.fonts.joined(separator: "; "),
        "packages": p.packages, "port": String(p.port), "publicURL": p.publicURL,
      ] { fields[key]?.stringValue = value }
    } else {
      for field in fields.values { field.stringValue = "" }
    }
    refreshSettingsHeader()
  }
  private func clearSettingsStatus() {
    settingsStatus.stringValue = ""
    settingsStatus.isHidden = true
    refreshStatusColor()
  }
  private func discardUnsavedSettingsEdits() {
    syncFieldsFromActive()
    clearSettingsStatus()
  }
  @objc func showSettings() { presentSettings(settingsWindow, project: false) }
  @objc func showProjectSettings() { presentSettings(projectSettingsWindow, project: true) }
  private func presentSettings(_ sheet: NSWindow?, project: Bool) {
    guard !isSettingsPresented, window?.attachedSheet == nil, let sheet else { return }
    showWindow()
    settingsSaved = false
    if project { discardUnsavedSettingsEdits() }
    presentedSettingsWindow = sheet
    isSettingsPresented = true
    if NSApp.activationPolicy() != .prohibited, let window, window.isVisible {
      window.beginSheet(sheet) { [weak self, weak sheet] _ in
        guard let self, self.presentedSettingsWindow === sheet else { return }
        self.isSettingsPresented = false
        self.presentedSettingsWindow = nil
        if project && !self.settingsSaved { self.discardUnsavedSettingsEdits() }
        self.settingsSaved = false
      }
    }
    sheet.contentView?.layoutSubtreeIfNeeded()
    if let scroll = sheet.contentView?.subviews.first(where: { $0 is NSScrollView }) as? NSScrollView {
      scroll.contentView.scroll(to: .zero)
      scroll.reflectScrolledClipView(scroll.contentView)
    }
  }
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if sender === settingsWindow || sender === projectSettingsWindow {
      closeSettings()
      return false
    }
    return true
  }
  @objc func closeProjectSettings() { closeSettings() }
  @objc func closeSettings() {
    guard !mutating, let sheet = presentedSettingsWindow else { return }
    let project = sheet === projectSettingsWindow
    isSettingsPresented = false
    presentedSettingsWindow = nil
    if let window, window.attachedSheet === sheet { window.endSheet(sheet) }
    else { sheet.orderOut(nil) }
    if project && !settingsSaved { discardUnsavedSettingsEdits() }
    settingsSaved = false
  }
  var statusItem: NSStatusItem!
  var window: NSWindow!
  let picker = NSPopUpButton()
  let status = NSTextField(labelWithString: "")
  let activity = NSProgressIndicator()
  let brandMark = NativeBrandMarkView()
  let serviceToggleButton = NativeDesignButton(title: "", target: nil, action: nil)
  let overflowButton = NativeDesignButton(title: "", target: nil, action: nil)
  private var copyConfirmation: DispatchWorkItem?
  private let settingsProjectLabel = NSTextField(labelWithString: "")
  private let settingsEntryLabel = NSTextField(labelWithString: "")
  private let settingsHintLabel = NSTextField(wrappingLabelWithString: "글꼴 경로는 프로젝트 기준이며, HTTPS 주소는 선택 사항입니다.")
  let settingsStatus = NSTextField(wrappingLabelWithString: "")
  var controls: [Selector: NSButton] = [:]
  var fields: [String: NSTextField] = [:]
  private var appearanceObservation: NSKeyValueObservation?
  private var accessibilityObservation: NSObjectProtocol?
  var active: Profile? { settings.profiles.first { $0.id == settings.selectedID } }
  deinit {
    copyConfirmation?.cancel()
    appearanceObservation?.invalidate()
    if let accessibilityObservation {
      NSWorkspace.shared.notificationCenter.removeObserver(accessibilityObservation)
    }
  }
  func applicationDidFinishLaunching(_ note: Notification) {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    statusItem.button?.title = ""
    statusItem.button?.image = NativeBrandMark.statusImage(phase: .idle)
    buildMenu()
    buildWindow()
    if !CommandLine.arguments.contains("--background") { showWindow() }
    let store = self.store
    let agents = launchAgents
    mutate(
      "프로젝트 설정을 불러오는 중…",
      work: {
        let timeline = self.startupTimeline
        timeline?.record("load-begin")
        do {
          let loaded = (try store.load(), self.isolated ? false : agents.loginEnabled())
          timeline?.record("load-end", ["profileCount": loaded.0.profiles.count])
          return loaded
        } catch { timeline?.record("load-error"); throw error }
      },
      success: { [weak self] loaded in
        guard let self else { return }
        self.settings = loaded.0
        self.loginEnabled = loaded.1
        self.populate()
      })
    readingEnvironment.start()
  }
  func applicationWillTerminate(_ notification: Notification) {
    readingIntent += 1
    cancelPendingCrossProjectTransition()
    nativeSessionOriginProfileID = nil
    readingEnvironment.dispose()
    session.dispose()
    activeNativeReadCancel = nil
    nativeWindow?.dispose(); offlineWindow?.dispose()
  }
  func networkChanged(_ available: Bool) { session.networkChanged(available: available) }
  func powerChanged(_ constrained: Bool) { session.setConstrainedPower(constrained) }
  func sleepChanged(_ sleeping: Bool) {
    if sleeping { readingIntent += 1 }
    session.setSleeping(sleeping)
  }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    showWindow()
    return true
  }
  func buildMenu() {
    let menu = makeStatusMenu()
    statusItem?.menu = menu
    let main = NSMenu()
    let app = NSMenuItem()
    app.submenu = menu.copy() as? NSMenu
    main.addItem(app)
    let editItem = NSMenuItem()
    let edit = NSMenu(title: "Edit")
    for (title, action, key) in [
      ("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"),
      ("Select All", "selectAll:", "a"),
    ] {
      edit.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
    }
    edit.addItem(NSMenuItem.separator())
    let findItem = NSMenuItem(title: "Find", action: nil, keyEquivalent: "")
    let findMenu = NSMenu(title: "Find")
    for (title, key, modifiers, action) in [
      ("Find…", "f", NSEvent.ModifierFlags.command, NSTextFinder.Action.showFindInterface),
      ("Quick Search…", "k", NSEvent.ModifierFlags.command, NSTextFinder.Action.showFindInterface),
      ("Find Next", "g", NSEvent.ModifierFlags.command, NSTextFinder.Action.nextMatch),
      ("Find Previous", "g", NSEvent.ModifierFlags([.command, .shift]), NSTextFinder.Action.previousMatch),
    ] {
      let isHomeSearch = key == "f" || key == "k"
      let item = NSMenuItem(
        title: title,
        action: isHomeSearch ? #selector(focusHomeSearch) : #selector(NSResponder.performTextFinderAction(_:)),
        keyEquivalent: key)
      item.keyEquivalentModifierMask = modifiers
      item.tag = action.rawValue
      item.target = isHomeSearch ? self : nil
      findMenu.addItem(item)
    }
    findItem.submenu = findMenu
    edit.addItem(findItem)
    editItem.submenu = edit
    main.addItem(editItem)
    let windowItem = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
    let windowMenu = NSMenu(title: "Window")
    windowMenu.addItem(withTitle: "창 닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    windowItem.submenu = windowMenu
    main.addItem(windowItem)
    NSApp.windowsMenu = windowMenu
    NSApp.mainMenu = main
  }
  func button(_ title: String, _ selector: Selector) -> NSButton {
    let result = NativeDesignButton(title: title, target: self, action: selector)
    if selector == #selector(openPreview) || selector == #selector(save) { result.designRole = .primary }
    controls[selector] = result
    return result
  }
  private func iconButton(symbol: String, label: String, identifier: String, selector: Selector,
                          size: CGFloat = 32) -> NativeDesignButton {
    let result = NativeDesignButton(title: "", target: self, action: selector)
    configureIcon(result, symbol: symbol, label: label, identifier: identifier, selector: selector, size: size)
    controls[selector] = result
    return result
  }
  private func configureIcon(_ button: NativeDesignButton, symbol: String, label: String,
                             identifier: String, selector: Selector, size: CGFloat = 32) {
    button.title = ""
    button.target = self; button.action = selector
    button.designRole = .ghost
    button.setSymbol(symbol, label: label)
    button.imagePosition = .imageOnly
    button.imageScaling = .scaleProportionallyDown
    button.identifier = NSUserInterfaceItemIdentifier(identifier)
    button.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([button.widthAnchor.constraint(equalToConstant: size),
                                 button.heightAnchor.constraint(equalToConstant: size)])
  }
  func buildWindow() {
    window = NativeReaderEditingWindow(
      contentRect: NSRect(x: 0, y: 0, width: 760, height: 656),
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
    NativeChrome.install(on: window)
    window.title = LagrangianIdentity.appName
    window.titleVisibility = .hidden; window.titlebarAppearsTransparent = true; window.titlebarSeparatorStyle = .none
    window.minSize = NSSize(width: 520, height: 440)
    window.setFrame(NSRect(origin: window.frame.origin, size: NSSize(width: 760, height: 656)), display: false)
    (window as? NativeReaderEditingWindow)?.fixtureMode = fixtureMode
    window.isReleasedWhenClosed = false; window.center()
    brandMark.identifier = .init("home.brandMark")
    let add = button("프로젝트 추가", #selector(addProject)) as! NativeDesignButton
    add.identifier = .init("home.addProject"); add.setSymbol("plus", label: "프로젝트 추가"); add.imagePosition = .imageLeading
    let settingsButton = button("설정", #selector(showSettings)); settingsButton.identifier = .init("home.settings")
    status.identifier = .init("home.status"); status.font = NativeAppDesign.Typography.font(.caption)
    let logs = button("로그 보기", #selector(openFailedLogs)); logs.identifier = .init("home.errorLogs"); logs.toolTip = "로그 보기"
    // Retain the public selector map for existing menu/reader clients.
    controls[#selector(openLogs)] = logs
    let emptyAdd = NativeDesignButton(title: "프로젝트 추가…", target: self, action: #selector(addProject))
    emptyAdd.identifier = .init("home.emptyAdd"); emptyAdd.designRole = .primary
    let clearSearch = NativeDesignButton(title: "검색 지우기", target: self, action: #selector(clearHomeSearch))
    clearSearch.identifier = .init("home.clearSearch")
    homeView = NativeHomeView(brandMark: brandMark, add: add, settings: settingsButton, status: status,
      activity: activity, logs: logs, emptyAdd: emptyAdd, clearSearch: clearSearch)
    window.contentView = homeView
    homeView.onOpen = { [weak self] profile in self?.performCardAction(.native, profile: profile) }
    homeView.onOpenPDF = { [weak self] profile in self?.performCardAction(.pdf, profile: profile) }
    homeView.onOpenPDFAtPage = { [weak self] profile, page in self?.performCardAction(.pdf, profile: profile, pdfPage: page) }
    homeView.onOpenAnchor = { [weak self] profile, anchor, openPDF in
      self?.openProfileAtAnchor(profile, anchor: anchor, openPDF: openPDF)
    }
    homeView.onRefresh = { [weak self] in self?.refreshHomeStatus() }
    homeView.onUpdateMetadata = { [weak self] profile, name, viewer in
      self?.updateProjectMetadata(profile: profile, name: name, defaultViewer: viewer)
    }
    homeView.onOpenAdvancedSettings = { [weak self] profile in self?.performCardAction(.settings, profile: profile) }
    homeView.onOpenLogs = { [weak self] profile in self?.performCardAction(.logs, profile: profile) }
    homeView.graphCatalogProvider = { [weak self] in self?.crossProjectCatalog(for: self?.active) }
    homeView.graphConfiguration = environment.support.appendingPathComponent("reader/config.json")
    homeView.menuForProfile = { [weak self] profile in self?.cardMenu(for: profile) ?? NSMenu() }
    window.initialFirstResponder = add
    // Existing public command controls remain available without adding a second Home dock.
    for (title, action) in [("읽기", #selector(openPreview)), ("웹 뷰어에서 열기", #selector(openExternalPreview)),
      ("미리보기 주소 복사", #selector(copyPreviewAddress)), ("오프라인 문서 열기", #selector(openOffline))] {
      _ = button(title, action)
    }
    configureIcon(serviceToggleButton, symbol: "play.fill", label: "미리보기 시작", identifier: "home.serviceToggle", selector: #selector(start))
    configureIcon(overflowButton, symbol: "ellipsis", label: "더 보기", identifier: "home.overflow", selector: #selector(showOverflowMenu(_:)))
    buildSettingsWindow()
    NativeChrome.apply(to: homeView)
    appearanceObservation?.invalidate()
    appearanceObservation = window.observe(\.effectiveAppearance, options: []) { [weak self] _, _ in
      if Thread.isMainThread { self?.refreshAppearanceColors() }
      else { DispatchQueue.main.async { self?.refreshAppearanceColors() } }
    }
    if accessibilityObservation == nil {
      accessibilityObservation = NSWorkspace.shared.notificationCenter.addObserver(
        forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main
      ) { [weak self] _ in self?.refreshAppearanceColors(); self?.updateLibrary() }
    }
    applyAppearanceMode()
    refreshAppearanceColors(); updateControls()
  }
  private func buildSettingsWindow() {
    func stack(_ views: [NSView], horizontal: Bool = false, spacing: CGFloat = 12) -> NSStackView {
      let result = NSStackView(views: views)
      result.orientation = horizontal ? .horizontal : .vertical
      result.alignment = horizontal ? .centerY : .leading
      result.spacing = spacing; result.translatesAutoresizingMaskIntoConstraints = false
      return result
    }
    func label(_ text: String, section: Bool = false) -> NSTextField {
      let result = NSTextField(labelWithString: text)
      result.font = .systemFont(ofSize: 12, weight: .medium)
      result.textColor = NativeChrome.color(\.secondaryInk)
      result.maximumNumberOfLines = 1; result.lineBreakMode = .byTruncatingTail
      result.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      result.identifier = .init(section ? "settings.section." + text : "settings.secondary")
      return result
    }
    func makeSheet(title: String, size: NSSize, minimum: NSSize, project: Bool) -> (NSWindow, NSStackView) {
      let sheet = NativeReaderEditingWindow(contentRect: NSRect(origin: .zero, size: size),
        styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
      NativeChrome.install(on: sheet); sheet.title = title; sheet.titleVisibility = .hidden
      sheet.contentMinSize = minimum; sheet.fixtureMode = fixtureMode; sheet.isReleasedWhenClosed = false; sheet.delegate = self
      sheet.identifier = .init(project ? "settings.projectWindow" : "settings.window")
      let root = sheet.contentView!
      let titleLabel = NSTextField(labelWithString: title); titleLabel.font = NativeAppDesign.Typography.font(.heading)
      let right: NSView
      if project { right = picker } else {
        let close = button("닫기", #selector(closeSettings)); close.identifier = .init("settings.close")
        close.keyEquivalent = "\u{1b}"; right = close
      }
      let header = stack([titleLabel, NSView(), right], horizontal: true)
      let topRule = NSBox(); topRule.boxType = .separator; topRule.translatesAutoresizingMaskIntoConstraints = false
      let scroll = NSScrollView(); scroll.identifier = .init("settings.scrollView"); scroll.hasVerticalScroller = true
      scroll.drawsBackground = false; scroll.translatesAutoresizingMaskIntoConstraints = false
      [header, topRule, scroll].forEach { root.addSubview($0) }
      NSLayoutConstraint.activate([
        header.topAnchor.constraint(equalTo: root.topAnchor, constant: 10), header.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20),
        header.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -20), header.heightAnchor.constraint(equalToConstant: 36),
        topRule.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 10), topRule.leadingAnchor.constraint(equalTo: root.leadingAnchor),
        topRule.trailingAnchor.constraint(equalTo: root.trailingAnchor), topRule.heightAnchor.constraint(equalToConstant: 1),
        scroll.topAnchor.constraint(equalTo: topRule.bottomAnchor), scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor),
        scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor)])
      if project {
        let cancel = button("취소", #selector(closeProjectSettings)); cancel.identifier = .init("settings.projectClose"); cancel.keyEquivalent = "\u{1b}"
        let save = button("설정 저장", #selector(save)); save.identifier = .init("settings.save"); save.keyEquivalent = "\r"
        (save as? NativeDesignButton)?.designRole = .primary
        let footer = stack([NSView(), cancel, save], horizontal: true)
        let rule = NSBox(); rule.boxType = .separator; rule.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(footer); root.addSubview(rule)
        NSLayoutConstraint.activate([
          footer.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20), footer.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -20),
          footer.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -10), footer.heightAnchor.constraint(equalToConstant: 36),
          rule.bottomAnchor.constraint(equalTo: footer.topAnchor, constant: -10), rule.leadingAnchor.constraint(equalTo: root.leadingAnchor),
          rule.trailingAnchor.constraint(equalTo: root.trailingAnchor), rule.heightAnchor.constraint(equalToConstant: 1),
          scroll.bottomAnchor.constraint(equalTo: rule.topAnchor)])
      } else { scroll.bottomAnchor.constraint(equalTo: root.bottomAnchor).isActive = true }
      let document = FlippedDocumentView(); document.translatesAutoresizingMaskIntoConstraints = false
      scroll.documentView = document
      let body = stack([], spacing: 12); body.edgeInsets = NSEdgeInsets(top: 16, left: 20, bottom: 20, right: 20)
      document.addSubview(body)
      NSLayoutConstraint.activate([
        document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
        body.leadingAnchor.constraint(equalTo: document.leadingAnchor), body.trailingAnchor.constraint(equalTo: document.trailingAnchor),
        body.topAnchor.constraint(equalTo: document.topAnchor), body.bottomAnchor.constraint(equalTo: document.bottomAnchor)])
      return (sheet, body)
    }
    func card(_ views: [NSView], in body: NSStackView) {
      let surface = SettingsCardView(); surface.translatesAutoresizingMaskIntoConstraints = false
      let content = stack(views, spacing: 10); surface.addSubview(content); body.addArrangedSubview(surface)
      NSLayoutConstraint.activate([
        surface.widthAnchor.constraint(equalTo: body.widthAnchor, constant: -40),
        content.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 14), content.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -14),
        content.topAnchor.constraint(equalTo: surface.topAnchor, constant: 14), content.bottomAnchor.constraint(equalTo: surface.bottomAnchor, constant: -14)])
      for view in views { view.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true }
    }
    let (app, appBody) = makeSheet(title: "설정", size: NSSize(width: 440, height: 460), minimum: NSSize(width: 400, height: 360), project: false)
    settingsWindow = app
    appearanceMode.addItems(withTitles: ["기기 설정 따름", "라이트", "다크"])
    appearanceMode.identifier = .init("settings.appearanceMode"); appearanceMode.target = self; appearanceMode.action = #selector(changeAppearanceMode)
    appearanceMode.setAccessibilityLabel("화면 모드")
    let mode = appearanceDefaults.string(forKey: "LagrangianAppearanceMode") ?? "system"
    appearanceMode.selectItem(at: ["system", "light", "dark"].firstIndex(of: mode) ?? 0)
    card([label("화면 설정", section: true), stack([label("화면 모드"), NSView(), appearanceMode], horizontal: true)], in: appBody)
    loginCheckbox.identifier = .init("settings.launchAtLogin"); loginCheckbox.target = self; loginCheckbox.action = #selector(toggleLogin)
    controls[#selector(toggleLogin)] = loginCheckbox
    let caption = label(isolated ? "격리된 개발 모드에서는 자동 실행을 사용할 수 없습니다." : "Mac을 켤 때 Lagrangian을 자동으로 시작합니다.")
    card([label("앱 동작", section: true), loginCheckbox, caption], in: appBody)
    let disclosure = NSButton(title: "서비스 상태", target: self, action: #selector(toggleServiceDetails(_:)))
    disclosure.isBordered = false; disclosure.alignment = .left
    disclosure.imagePosition = .imageLeading; disclosure.imageHugsTitle = true
    disclosure.font = .systemFont(ofSize: 13.5, weight: .semibold)
    let ink = NativeChrome.color(\.ink)
    disclosure.contentTintColor = ink
    disclosure.attributedTitle = NSAttributedString(string: " 서비스 상태", attributes: [.foregroundColor: ink, .font: disclosure.font!])
    disclosure.setAccessibilityLabel("서비스 상태")
    disclosure.image = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)
    disclosure.identifier = .init("settings.serviceDetails")
    let reveal = button("설정 파일 보기", #selector(revealSettings)); reveal.identifier = .init("settings.revealSettings")
    let guideButton = button("사용·업데이트·복구 안내", #selector(guide)); guideButton.identifier = .init("settings.guide")
    serviceSummary.font = NativeAppDesign.Typography.font(.caption)
    serviceDetails.orientation = .vertical; serviceDetails.alignment = .leading; serviceDetails.spacing = 8
    let divider = NSBox(); divider.boxType = .separator
    let statusRow = stack([label("실행 상태"), NSView(), serviceSummary], horizontal: true)
    let checkRow = stack([label("마지막 확인"), NSView(), serviceLastCheck], horizontal: true)
    let actions = stack([reveal, guideButton], horizontal: true, spacing: 8)
    actions.distribution = .fillEqually
    [divider, statusRow, checkRow, actions].forEach {
      serviceDetails.addArrangedSubview($0)
      $0.widthAnchor.constraint(equalTo: serviceDetails.widthAnchor).isActive = true
    }
    serviceDetails.isHidden = true
    card([disclosure, serviceDetails], in: appBody)
    picker.identifier = .init("settings.projectPicker"); picker.target = self; picker.action = #selector(selectProfile)
    picker.setAccessibilityLabel("프로젝트 선택"); (picker.cell as? NSPopUpButtonCell)?.lineBreakMode = .byTruncatingTail
    picker.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    picker.widthAnchor.constraint(lessThanOrEqualToConstant: 220).isActive = true
    let (project, projectBody) = makeSheet(title: "프로젝트 설정", size: NSSize(width: 540, height: 560), minimum: NSSize(width: 460, height: 440), project: true)
    projectSettingsWindow = project
    let browse = button("찾아보기…", #selector(browseRoot)); browse.identifier = .init("settings.browseRoot")
    func fieldGroup(_ key: String, _ title: String, browseButton: NSButton? = nil) -> NSStackView {
      let field = NSTextField(); field.identifier = .init("settings.field.\(key)"); field.setAccessibilityLabel(title)
      field.font = .systemFont(ofSize: 13); field.maximumNumberOfLines = 1; field.cell?.wraps = false
      field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal); fields[key] = field
      let input: NSView = browseButton.map { stack([field, $0], horizontal: true, spacing: 8) } ?? field
      let group = stack([label(title), input], spacing: 5)
      input.widthAnchor.constraint(equalTo: group.widthAnchor).isActive = true
      return group
    }
    let name = fieldGroup("name", "프로젝트 이름"), root = fieldGroup("root", "프로젝트 폴더", browseButton: browse)
    let entry = fieldGroup("entry", "진입 파일")
    card([label("기본 정보", section: true), name, root, entry], in: projectBody)
    let fonts = fieldGroup("fonts", "글꼴 폴더 ( ; 구분)"), packages = fieldGroup("packages", "로컬 패키지 폴더")
    let port = fieldGroup("port", "로컬 포트"), url = fieldGroup("publicURL", "HTTPS 주소 (선택)")
    fields["port"]?.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
    let columns = stack([port, url], horizontal: true, spacing: 12)
    port.widthAnchor.constraint(equalTo: columns.widthAnchor, multiplier: 0.3, constant: -4).isActive = true
    card([label("고급 및 로컬 서버", section: true), fonts, packages, columns], in: projectBody)
    settingsProjectLabel.identifier = .init("settings.projectName"); settingsEntryLabel.identifier = .init("settings.entryPath")
    for item in [settingsProjectLabel, settingsEntryLabel, settingsHintLabel, settingsStatus] {
      item.font = NativeAppDesign.Typography.font(.caption); item.maximumNumberOfLines = 3; item.lineBreakMode = .byWordWrapping
      item.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      projectBody.addArrangedSubview(item); item.widthAnchor.constraint(equalTo: projectBody.widthAnchor, constant: -40).isActive = true
    }
    settingsProjectLabel.lineBreakMode = .byTruncatingMiddle; settingsEntryLabel.lineBreakMode = .byTruncatingHead
    settingsStatus.identifier = .init("settings.status"); settingsStatus.isHidden = true
    applySettingsChrome(to: app.contentView!); applySettingsChrome(to: project.contentView!); refreshSettingsHeader()
  }
  private func applySettingsChrome(to root: NSView) {
    NativeChrome.apply(to: root)
    func applyLabels(_ view: NSView) {
      if view is SettingsCardView { view.needsDisplay = true }
      if let label = view as? NSTextField, let id = label.identifier?.rawValue,
         id == "settings.secondary" || id.hasPrefix("settings.section.") {
        label.textColor = NativeChrome.color(\.secondaryInk)
      }
      view.subviews.forEach { applyLabels($0) }
    }
    applyLabels(root)
  }
  @objc func toggleServiceDetails(_ sender: NSButton) {
    serviceDetails.isHidden.toggle()
    sender.image = NSImage(systemSymbolName: serviceDetails.isHidden ? "chevron.right" : "chevron.down", accessibilityDescription: nil)
  }
  @objc func changeAppearanceMode() {
    appearanceDefaults.set(["system", "light", "dark"][max(0, appearanceMode.indexOfSelectedItem)], forKey: "LagrangianAppearanceMode")
    applyAppearanceMode()
  }
  private func applyAppearanceMode() {
    let mode = appearanceDefaults.string(forKey: "LagrangianAppearanceMode") ?? "system"
    let appearance = mode == "light" ? NSAppearance(named: .aqua) : (mode == "dark" ? NSAppearance(named: .darkAqua) : nil)
    NSApp.appearance = appearance
    MainActor.assumeIsolated {
      for target in [window, settingsWindow, projectSettingsWindow].compactMap({ $0 }) {
        target.appearance = appearance
        if let root = target.contentView {
          if target === settingsWindow || target === projectSettingsWindow { applySettingsChrome(to: root) }
          else { NativeChrome.apply(to: root) }
        }
      }
      for reader in [nativeWindow, offlineWindow].compactMap({ $0 }) { applyReaderAppearanceMode(to: reader) }
    }
    refreshAppearanceColors()
  }
  @MainActor private func applyReaderAppearanceMode(to controller: NativeReaderWindowController) {
    controller.hostWindow.initialize()
    controller.hostWindow.applyAppAppearanceMode(appearanceDefaults.string(forKey: "LagrangianAppearanceMode") ?? "system")
  }
  @objc func focusHomeSearch() {
    MainActor.assumeIsolated {
      if let keyWindow = NSApp.keyWindow,
        keyWindow === nativeWindow?.hostWindow.window || keyWindow === offlineWindow?.hostWindow.window {
        let sender = NSMenuItem(title: "Find", action: #selector(NSTextView.performTextFinderAction(_:)), keyEquivalent: "")
        sender.tag = NSTextFinder.Action.showFindInterface.rawValue
        NSApp.sendAction(#selector(NSTextView.performTextFinderAction(_:)), to: nil, from: sender)
      } else { homeView.focusSearchField() }
    }
  }
  @objc func clearHomeSearch() { homeView.clearSearch() }
  @objc func refreshHomeStatus() {
    guard !refreshingStatus else { pendingInventoryRefresh = true; return }
    refreshingStatus = true; updateLibrary()
    let generation = inventoryGeneration
    let profiles = settings.profiles
    let metadataStore = store
    let agents = isolated ? serviceController : projectService.launchAgents
    inventoryWorker.async { [weak self] in
      let running = Set(profiles.filter { agents.jobPID($0.label) != nil }.map(\.id))
      let latest = try? metadataStore.load()
      DispatchQueue.main.async {
        guard let self else { return }
        self.refreshingStatus = false
        guard generation == self.inventoryGeneration else {
          self.pendingInventoryRefresh = false
          self.refreshHomeStatus()
          return
        }
        self.lastStatusCheck = Date()
        if let latest { self.adoptProjectMetadata(from: latest) }
        let knownIDs = Set(self.settings.profiles.map(\.id))
        self.runningProfileIDs = running.intersection(knownIDs)
        for profile in profiles where knownIDs.contains(profile.id) {
          if self.cardStates[profile.id] != .failed && self.cardStates[profile.id] != .preparing {
            self.cardStates[profile.id] = running.contains(profile.id) ? .running : .stopped
          }
        }
        // Service observation is independent of the retained failure display.
        self.session.refresh()
        self.updateLibrary()
        if self.pendingInventoryRefresh {
          self.pendingInventoryRefresh = false
          self.refreshHomeStatus()
        }
      }
    }
  }
  private func adoptProjectMetadata(from latest: Settings) {
    let byID = Dictionary(uniqueKeysWithValues: latest.profiles.map { ($0.id, $0) })
    let previousActive = active
    var changed = false
    for index in settings.profiles.indices {
      var current = settings.profiles[index]
      guard let updated = byID[current.id],
            current.name != updated.name || current.defaultViewer != updated.defaultViewer else { continue }
      current.name = updated.name
      current.defaultViewer = updated.defaultViewer
      settings.profiles[index] = current
      picker.item(at: index)?.title = current.displayName
      changed = true
    }
    guard changed else { return }
    if let field = fields["name"], let previousActive, let active,
       field.currentEditor() == nil, field.stringValue == previousActive.name {
      field.stringValue = active.name
    }
    refreshSettingsHeader()
  }

  private func updateLibrary() {
    guard let homeView else { return }
    homeView.reconcile(settings.profiles, activeID: active?.id, states: cardStates,
      busy: mutating || snapshot?.isBusy == true)
    let failed = failedProfile != nil || snapshot?.phase == .failed
    let busy = snapshot?.isBusy == true
    let empty = settings.profiles.isEmpty
    let message: String
    if failed {
      message = failedProfile.map { "「\($0.displayName)」 작업을 완료하지 못했습니다. 로그를 확인해 주세요." }
        ?? "작업을 완료하지 못했습니다. 로그를 확인해 주세요."
    } else if busy {
      message = snapshot?.message == "프로젝트 설정을 불러오는 중…" ? "프로젝트 설정을 불러오는 중…" :
        (mutating ? "프로젝트 설정을 적용하는 중…" : "문서를 준비하는 중…")
    } else if copyNotice { message = "미리보기 주소를 복사했습니다" }
    else if empty { message = "아직 등록된 문서가 없습니다. 프로젝트를 추가해 시작하세요." }
    else { message = "" }
    status.stringValue = message; homeView.banner.isHidden = message.isEmpty; homeView.banner.isError = failed
    let reduced = homeView.preferences.reduceMotion
    activity.isHidden = !busy || reduced
    if busy && !reduced { activity.startAnimation(nil) } else { activity.stopAnimation(nil) }
    for view in homeView.banner.subviews {
      switch view.identifier?.rawValue {
      case "home.errorLogs": view.isHidden = !failed
      case "home.emptyAdd": view.isHidden = !empty || busy || failed; (view as? NSButton)?.isEnabled = enabled(#selector(addProject))
      case "home.clearSearch": view.isHidden = true
      default: break
      }
    }
    homeView.banner.needsLayout = true
    homeView.setRefreshing(refreshingStatus)
    loginCheckbox.state = loginEnabled ? .on : .off
    serviceSummary.stringValue = "실행 중 \(runningProfileIDs.count) / 전체 \(settings.profiles.count)"
    serviceLastCheck.stringValue = lastStatusCheck.map { DateFormatter.localizedString(from: $0, dateStyle: .none, timeStyle: .short) } ?? "아직 확인하지 않음"
    homeView.needsLayout = true
  }
  enum CardAction: String { case native, pdf, web, offline, start, stop, restart, copy, connect, disconnect, settings, logs }
  private final class CardCommand: NSObject {
    let profile: Profile
    let action: CardAction
    init(_ profile: Profile, _ action: CardAction) { self.profile = profile; self.action = action }
  }
  func cardMenu(for profile: Profile) -> NSMenu {
    let menu = NSMenu(title: profile.name); menu.autoenablesItems = false
    let running = runningProfileIDs.contains(profile.id)
    let consent = consentedEditors[profile.id] != nil || readerEditorConsent?.profileID == profile.id
    let allowed = !mutating && snapshot?.isBusy != true
    func add(_ title: String, _ action: CardAction, _ enabled: Bool = true) {
      let item = NSMenuItem(title: title, action: #selector(invokeCardMenu(_:)), keyEquivalent: "")
      item.target = self; item.representedObject = CardCommand(profile, action); item.isEnabled = enabled
      menu.addItem(item)
    }
    add("네이티브 리더에서 열기", .native, allowed)
    add("웹 뷰어에서 열기", .web, running && allowed && !fixtureMode && (!isolated || devIsolatedServicePreview))
    add("오프라인 문서 열기", .offline, allowed)
    menu.addItem(.separator())
    add(running ? "미리보기 중지" : "미리보기 시작", running ? .stop : .start, allowed && (!isolated || devIsolatedServicePreview))
    add("미리보기 재시작", .restart, running && allowed && (!isolated || devIsolatedServicePreview))
    add("미리보기 주소 복사", .copy)
    add(consent ? "에디터 연결 해제" : "에디터 연결…", consent ? .disconnect : .connect, allowed && !fixtureMode)
    menu.addItem(.separator())
    add("프로젝트 설정…", .settings, allowed)
    add("로그 보기", .logs, !fixtureMode)
    return menu
  }
  @objc func invokeCardMenu(_ item: NSMenuItem) {
    guard item.isEnabled, let command = item.representedObject as? CardCommand else { return }
    performCardAction(command.action, profile: command.profile)
  }
  func performCardAction(_ action: CardAction, profile: Profile, anchor: String? = nil,
                         forceReflow: Bool = false, pdfPage: Int? = nil) {
    guard let current = settings.profiles.first(where: { $0.id == profile.id }) else { return }
    // Nonmutating operations bind directly to the card without changing selection.
    if action == .copy { copyProjectAddress(for: current); return }
    if action == .logs { openProjectLogs(for: current); return }
    guard !mutating, snapshot?.isBusy != true else { return }
    if action == .offline {
      MainActor.assumeIsolated { openOfflineLibrary(for: current) }
      return
    }
    if action == .web {
      guard runningProfileIDs.contains(current.id), !fixtureMode, !isolated || devIsolatedServicePreview,
        let url = URL(string: current.url) else { return }
      _ = openExternalURL(url); return
    }
    let execute: () -> Void = { [weak self] in
      guard let self, self.active?.id == current.id else { return }
      MainActor.assumeIsolated {
      switch action {
      case .native:
        self.pendingOpenInPDF = forceReflow ? false : nil
        self.pendingOpenAnchor = anchor
        self.pendingOpenPDFPage = nil
        self.openSelectedPreview()
      case .pdf:
        self.pendingOpenInPDF = true
        self.pendingOpenAnchor = nil
        self.pendingOpenPDFPage = pdfPage
        self.openSelectedPreview()
      case .start: self.start()
      case .stop: self.stop()
      case .restart: self.restart()
      case .settings: self.showProjectSettings()
      case .connect: self.connectEditor()
      case .disconnect: self.disconnectEditor()
      default: break
      }
      }
    }
    if active?.id == current.id { execute(); return }
    // Selection/persistence is serialized by the existing session worker. A second
    // click is rejected until this captured profile's continuation is committed.
    readingIntent += 1
    MainActor.assumeIsolated { cancelPendingCrossProjectTransition() }; crossProjectNavigationStack = CrossProjectNavigationStack()
    nativeSessionOriginProfileID = nil
    let previous = settings, service = projectService
    selectingProfile = true
    mutate("프로젝트 설정을 적용하는 중…", failureProfile: current, work: { try service.selectProfile(current.id, in: previous) }, success: { [weak self] next in
      guard let self else { return }
      self.settings = next; self.populate(); self.selectingProfile = false; execute()
    })
  }
  func openProfileAtAnchor(_ profile: Profile, anchor: String, openPDF: Bool = false) {
    performCardAction(openPDF ? .pdf : .native, profile: profile, anchor: openPDF ? nil : anchor, forceReflow: !openPDF)
  }
  func updateProjectMetadata(profile: Profile, name: String?, defaultViewer: String?) {
    guard !mutating else { return }
    let previous = settings
    let service = projectService
    mutate(
      "프로젝트 설정을 저장하는 중…",
      failureProfile: profile,
      work: {
        try service.updateMetadata(id: profile.id, name: name, defaultViewer: defaultViewer, in: previous)
      },
      success: { [weak self] next in
        guard let self else { return }
        self.settings = next
        self.populate()
      })
  }
  private func refreshSettingsHeader() {
    settingsProjectLabel.stringValue = active?.displayName ?? "프로젝트를 추가해 시작하세요"
    settingsProjectLabel.toolTip = active?.displayName
    settingsEntryLabel.stringValue = active.map { $0.path($0.entry) } ?? ""
    settingsEntryLabel.toolTip = settingsEntryLabel.stringValue
  }
  func populate() {
    picker.removeAllItems()
    // NSPopUpButton.addItems collapses identical titles. Profile names are not
    // unique IDs; preserve every validated profile and its selection index.
    for profile in settings.profiles {
      picker.menu?.addItem(NSMenuItem(title: profile.displayName, action: nil, keyEquivalent: ""))
    }
    if let index = settings.profiles.firstIndex(where: { $0.id == settings.selectedID }) {
      picker.selectItem(at: index)
    } else if let first = settings.profiles.first {
      settings.selectedID = first.id
      picker.selectItem(at: 0)
    }
    session.select(active)
    refreshHomeStatus()
    picker.toolTip = active.map { "\($0.name)\n\($0.path($0.entry))" } ?? "프로젝트 추가 버튼으로 시작하세요"
    if active == nil { picker.addItem(withTitle: "프로젝트를 추가하세요") }
    copyConfirmation?.cancel(); copyConfirmation = nil; copyNotice = false
    (controls[#selector(copyPreviewAddress)] as? NativeDesignButton)?.setSymbol("link", label: "미리보기 주소 복사")
    syncFieldsFromActive()
    updateControls()
  }
  private var isServiceRunning: Bool {
    guard active != nil, let snapshot else { return false }
    return snapshot.pid != nil || snapshot.phase == .running || snapshot.phase == .ready
  }
  var homeBrandPhase: NativeBrandMark.Phase {
    if failedProfile != nil { return .error }
    guard let snapshot else { return .idle }
    if snapshot.phase == .failed { return .error }
    if snapshot.phase == .sleeping { return .held }
    if snapshot.phase == .running { return .reconnecting }
    if snapshot.isBusy { return .busy }
    if active == nil { return .idle }
    return isServiceRunning || snapshot.phase == .painted ? .completed : .offline
  }
  private func renderHomeState() {
    let phase = homeBrandPhase
    brandMark.phase = phase
    brandMark.showsRunningIndicator = isServiceRunning
    let hint: String
    switch phase {
    case .error: hint = "오류"
    case .busy, .reconnecting: hint = "준비 중"
    default: hint = active == nil ? "프로젝트 없음" : (isServiceRunning ? "미리보기 실행 중" : "미리보기 중지됨")
    }
    brandMark.toolTip = "Lagrangian · " + hint
    brandMark.setAccessibilityLabel(brandMark.toolTip)
    statusItem?.button?.title = ""
    statusItem?.button?.image = NativeBrandMark.statusImage(phase: phase == .completed && !isServiceRunning ? .offline : phase)
    statusItem?.button?.toolTip = brandMark.toolTip
    statusItem?.button?.setAccessibilityLabel(brandMark.toolTip)
    serviceToggleButton.action = isServiceRunning ? #selector(stop) : #selector(start)
    let serviceHint = isServiceRunning ? "미리보기 중지" : "미리보기 시작"
    let preparing = phase == .busy || phase == .reconnecting
    let serviceSymbol = phase == .error ? "exclamationmark.triangle.fill" :
      (preparing ? "arrow.triangle.2.circlepath" : (isServiceRunning ? "stop.fill" : "play.fill"))
    serviceToggleButton.setSymbol(serviceSymbol, label: preparing ? "미리보기 준비 중" : serviceHint)
    serviceToggleButton.showsRunningIndicator = isServiceRunning
  }
  func render(_ snapshot: ReadingSessionSnapshot) {
    let previousMessage = status.stringValue
    let finishedPreparation = self.snapshot?.isBusy == true && !snapshot.isBusy
    // A passive readiness probe observes the active service; it cannot replace
    // a captured failure belonging to another project.
    let preserveForeignFailure = snapshot.phase == .failed && snapshot.isPassiveObservation &&
      failedProfile != nil && failedProfile?.id != snapshot.profileID
    self.snapshot = snapshot
    // Cancellation and selection publish a new snapshot; only its current
    // preparation may retain a hollow-circle card.
    for id in cardStates.keys where cardStates[id] == .preparing &&
      (id != snapshot.profileID || (!snapshot.isBusy && snapshot.phase != .running)) {
      cardStates[id] = runningProfileIDs.contains(id) ? .running : .stopped
    }
    if snapshot.isBusy && !mutating && !selectingProfile { clearFailureDisplay() }
    if snapshot.phase == .failed && !preserveForeignFailure {
      pendingOpenInPDF = nil
      pendingOpenAnchor = nil
      pendingOpenPDFPage = nil
      setFailureDisplay(for: settings.profiles.first { $0.id == snapshot.profileID }, detail: snapshot.detail)
    }
    if let id = snapshot.profileID {
      if snapshot.pid != nil { runningProfileIDs.insert(id) } else { runningProfileIDs.remove(id) }
      cardStates[id] = (snapshot.phase == .failed && !preserveForeignFailure) || failedProfile?.id == id ? .failed : (snapshot.isBusy || snapshot.phase == .running ? .preparing : (snapshot.pid != nil ? .running : .stopped))
    }
    let retry = failedProfile?.id == active?.id && active != nil
    let read = controls[#selector(openPreview)] as? NativeDesignButton
    read?.title = retry ? "다시 읽기" : "읽기"
    read?.setSymbol(retry ? "arrow.clockwise" : "book", label: retry ? "다시 읽기" : "읽기")
    if finishedPreparation { inventoryGeneration += 1; refreshHomeStatus() }
    updateControls()
    if previousMessage != status.stringValue { NSAccessibility.post(element: status, notification: .valueChanged) }
  }
  func enabled(_ action: Selector?) -> Bool {
    guard let action else { return true }
    if fixtureMode && [#selector(connectEditor), #selector(disconnectEditor), #selector(addProject),
        #selector(openLogs), #selector(revealSettings), #selector(browseRoot), #selector(guide), #selector(about)].contains(action) { return false }
    if isolated && action == #selector(toggleLogin) { return false }
    if isolated && !devIsolatedServicePreview && [#selector(start), #selector(stop),
                    #selector(restart), #selector(openExternalPreview)].contains(action) { return false }
    if [#selector(addProject), #selector(toggleLogin)].contains(action) {
      return !mutating && snapshot?.isBusy != true
    }
    if action == #selector(copyPreviewAddress) { return active != nil }
    if action == #selector(openExternalPreview) {
      return isServiceRunning && !mutating && snapshot?.isBusy != true
    }
    if [#selector(openPreview), #selector(start), #selector(restart), #selector(save)].contains(
      action)
    {
      return active != nil && !mutating && snapshot?.isBusy != true
    }
    if action == #selector(browseRoot) { return active != nil && !mutating }
    if action == #selector(stop) { return active != nil && !mutating }
    if action == #selector(closeSettings) || action == #selector(closeProjectSettings) { return !mutating }
    if action == #selector(showSettings) { return true }
    if [#selector(openOffline), #selector(connectEditor), #selector(disconnectEditor)].contains(action) { return active != nil }
    if action == #selector(revealSettings) { return !mutating }
    return true
  }
  func refreshStatusColor() {
    let appearance = window?.effectiveAppearance ?? status.effectiveAppearance
    let palette = NativeAppDesign.palette(.current(appearance: appearance))
    status.textColor = failedProfile != nil || snapshot?.phase == .failed ? palette.error : palette.secondaryInk
    settingsProjectLabel.textColor = palette.ink
    settingsEntryLabel.textColor = palette.secondaryInk
    settingsHintLabel.textColor = palette.secondaryInk
    settingsStatus.textColor = settingsStatus.isHidden ? palette.secondaryInk : palette.error
  }
  func refreshAppearanceColors() {
    brandMark.needsDisplay = true
    serviceToggleButton.needsDisplay = true
    for root in [settingsWindow?.contentView, projectSettingsWindow?.contentView].compactMap({ $0 }) {
      applySettingsChrome(to: root)
    }
    refreshStatusColor()
  }
  func updateControls() {
    renderHomeState()
    picker.isEnabled = active != nil && !mutating
    for field in fields.values { field.isEnabled = active != nil && !mutating }
    for (action, control) in controls { control.isEnabled = enabled(action) }
    serviceToggleButton.isEnabled = enabled(serviceToggleButton.action) &&
      (snapshot?.isBusy != true || (homeBrandPhase == .error && isServiceRunning)) && homeBrandPhase != .reconnecting
    overflowButton.isEnabled = !mutating
    refreshStatusColor()
    refreshMenu()
    updateLibrary()
  }
  private var editorMenuAction: Selector {
    guard let profile = active else { return #selector(connectEditor) }
    let readerConsent = readerEditorConsent.map { $0.window === nativeWindow && $0.profileID == profile.id && $0.editor.consentID != nil } == true
    return consentedEditors[profile.id]?.consentID != nil || readerConsent ? #selector(disconnectEditor) : #selector(connectEditor)
  }
  private func addMenuItem(_ menu: NSMenu, _ title: String, _ action: Selector, key: String = "") {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.target = self
    if action == #selector(toggleLogin) { item.state = loginEnabled ? .on : .off }
    menu.addItem(item)
  }
  func overflowMenu() -> NSMenu {
    let menu = NSMenu(title: "더 보기")
    addMenuItem(menu, "미리보기 재시작", #selector(restart))
    addMenuItem(menu, "미리보기 주소 복사", #selector(copyPreviewAddress))
    addMenuItem(menu, "로그 보기", #selector(openLogs))
    menu.addItem(.separator())
    addMenuItem(menu, editorMenuAction == #selector(connectEditor) ? "에디터 연결…" : "에디터 연결 해제", editorMenuAction)
    menu.addItem(.separator())
    addMenuItem(menu, "설정 파일 보기", #selector(revealSettings))
    addMenuItem(menu, "사용·업데이트·복구 안내", #selector(guide))
    return menu
  }
  private func makeStatusMenu() -> NSMenu {
    let menu = NSMenu(title: LagrangianIdentity.appName)
    let summary = active.map { "\($0.displayName) · " + (isServiceRunning ? "실행 중" : "중지됨") } ?? "프로젝트 없음"
    let statusLine = NSMenuItem(title: summary, action: nil, keyEquivalent: "")
    statusLine.isEnabled = false
    menu.addItem(statusLine); menu.addItem(.separator())
    addMenuItem(menu, "홈 열기", #selector(showWindow), key: "0")
    addMenuItem(menu, "읽기 시작", #selector(openPreview), key: "o")
    addMenuItem(menu, "웹 브라우저에서 열기", #selector(openExternalPreview))
    addMenuItem(menu, "오프라인 문서 열기", #selector(openOffline))
    menu.addItem(.separator())
    addMenuItem(menu, isServiceRunning ? "미리보기 중지" : "미리보기 시작", isServiceRunning ? #selector(stop) : #selector(start))
    addMenuItem(menu, "미리보기 재시작", #selector(restart))
    addMenuItem(menu, editorMenuAction == #selector(connectEditor) ? "에디터 연결…" : "에디터 연결 해제", editorMenuAction)
    addMenuItem(menu, "미리보기 주소 복사", #selector(copyPreviewAddress))
    addMenuItem(menu, "로그 보기", #selector(openLogs))
    menu.addItem(.separator())
    addMenuItem(menu, "설정…", #selector(showSettings), key: ",")
    addMenuItem(menu, "상태 새로고침", #selector(refreshHomeStatus), key: "r")
    addMenuItem(menu, "로그인 시 자동 실행", #selector(toggleLogin))
    addMenuItem(menu, "사용·업데이트·복구 안내", #selector(guide))
    addMenuItem(menu, "Lagrangian 정보", #selector(about))
    menu.addItem(.separator())
    addMenuItem(menu, "Lagrangian 종료 (미리보기 유지)", #selector(quit), key: "q")
    return menu
  }
  private func refreshMenu() {
    statusItem?.menu = makeStatusMenu()
    NSApp.mainMenu?.items.first?.submenu = makeStatusMenu()
  }
  @objc func showOverflowMenu(_ sender: NSButton) {
    let y: CGFloat = sender.isFlipped ? sender.bounds.height + 4 : -4
    overflowMenu().popUp(positioning: nil, at: NSPoint(x: 0, y: y), in: sender)
  }
  @objc func browseRoot() {
    guard !fixtureMode, !mutating, active != nil else { return }
    let panel = NSOpenPanel()
    panel.title = "프로젝트 폴더 선택"
    panel.canChooseDirectories = true
    panel.allowsMultipleSelection = false
    guard panel.runModal() == .OK, let url = panel.url else { return }
    fields["root"]?.stringValue = url.path
  }
  func validateMenuItem(_ menuItem: NSMenuItem) -> Bool { enabled(menuItem.action) }
  private func clearFailureDisplay() {
    if let id = failedProfile?.id, cardStates[id] == .failed {
      cardStates[id] = runningProfileIDs.contains(id) ? .running : .stopped
    }
    failedProfile = nil
    failureDetail = nil
  }
  private func beginProjectOperation() {
    // Settings selection preserves H4; project operations supersede the old
    // failure even when input validation/discovery fails before mutation.
    guard !selectingProfile else { return }
    clearFailureDisplay()
    updateControls()
  }
  private func setFailureDisplay(for profile: Profile?, detail: String) {
    if failedProfile?.id != profile?.id { clearFailureDisplay() }
    failedProfile = profile
    failureDetail = detail
    if let id = profile?.id { cardStates[id] = .failed }
  }
  func mutate<T>(
    _ message: String, reportFailureToSession: Bool = true, failureProfile: Profile? = nil, onFailure: ((Error) -> Void)? = nil,
    work: @escaping () throws -> T, success: @escaping (T) -> Void
  ) {
    guard !mutating else { return }
    if !selectingProfile { clearFailureDisplay() }
    inventoryGeneration += 1
    mutating = true
    updateControls()
    let timeline = startupTimeline
    let finish: (Result<T, Error>) -> Void = { [weak self] result in
      timeline?.record("completion-owner", ["weakOwnerPresent": self != nil])
      guard let self else { return }
      self.mutating = false
      self.inventoryGeneration += 1
      switch result {
      case .success(let value): success(value)
      case .failure(let error):
        if let index = self.settings.profiles.firstIndex(where: {
          $0.id == self.settings.selectedID
        }) {
          self.picker.selectItem(at: index)
        }
        if self.snapshot?.profileID != self.active?.id { self.session.select(self.active) }
        if reportFailureToSession {
          if let failureProfile {
            self.setFailureDisplay(for: failureProfile, detail: error.localizedDescription)
          } else {
            self.session.reportFailure(error)
          }
        } else {
          onFailure?(error)
        }
      }
      self.selectingProfile = false
      self.refreshHomeStatus()
      self.updateControls()
      let selectedHash = SHA256.hash(data: Data(self.settings.selectedID.utf8)).map { String(format: "%02x", $0) }.joined()
      timeline?.record("settings-adopted", ["profileCount": self.settings.profiles.count,
        "selectedIDHash": selectedHash, "readEnabled": self.controls[#selector(FlowApp.openPreview)]?.isEnabled ?? false])
    }
    if reportFailureToSession && failureProfile == nil {
      session.performMutation(message: message, work: work, completion: finish)
    } else {
      session.performMutation(
        message: message,
        work: { () -> Result<T, Error> in
          do { return .success(try work()) } catch { return .failure(error) }
        },
        completion: { outer in
          switch outer {
          case .success(let inner): finish(inner)
          case .failure(let error): finish(.failure(error))
          }
        })
    }
  }
  @objc func showWindow() {
    guard NSApp.activationPolicy() != .prohibited else { return }
    if noActivate { window?.orderFrontRegardless() }
    else { window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
  }
  @MainActor @objc func selectProfile() {
    guard !mutating, picker.indexOfSelectedItem >= 0 else { return }
    let id = settings.profiles[picker.indexOfSelectedItem].id
    discardUnsavedSettingsEdits()
    readingIntent += 1
    cancelPendingCrossProjectTransition()
    crossProjectNavigationStack = CrossProjectNavigationStack()
    nativeSessionOriginProfileID = nil
    let previous = settings
    let service = projectService
    // Invalidate a pending browser opening as soon as another project is selected.
    selectingProfile = true
    session.select(nil)
    mutate(
      "프로젝트를 전환하는 중…",
      failureProfile: settings.profiles.first { $0.id == id },
      work: {
        try service.selectProfile(id, in: previous)
      },
      success: { [weak self] next in
        self?.settings = next
        self?.populate()
      })
  }
  @MainActor @objc func addProject() {
    guard !fixtureMode, !mutating else { return }
    beginProjectOperation()
    let panel = NSOpenPanel()
    panel.title = "프로젝트 폴더 또는 Typst 파일 선택"
    panel.canChooseDirectories = true
    panel.canChooseFiles = true
    panel.allowedContentTypes = [UTType(filenameExtension: "typ")!]
    panel.allowsMultipleSelection = false
    guard panel.runModal() == .OK, let url = panel.url else { return }
    registerProjectSelection(at: url)
  }
  @MainActor func registerProjectSelection(at url: URL, chooseEntry: ((URL, [String]) -> String?)? = nil) {
    guard !fixtureMode, !mutating else { return }
    beginProjectOperation()
    let previous = settings
    let service = projectService
    let home = environment.userHome
    var isDirectory: ObjCBool = false
    let directory = FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) && isDirectory.boolValue
    var selectedEntry: String?
    var detectedKey: String?
    if directory {
      let candidates: [String]
      do { candidates = try service.discoverProjectEntryCandidates(in: url) }
      catch { session.reportFailure(error); return }
      if candidates.first == "main.typ" || candidates.count == 1 {
        selectedEntry = candidates[0]
      } else {
        guard let selection = (chooseEntry ?? self.chooseProjectEntry)(url, candidates) else { return }
        selectedEntry = selection
      }
      if let catalog = crossProjectCatalog(for: active) {
        var probe = Profile(
          id: "probe", name: url.lastPathComponent, root: url.path, entry: "entry.typ",
          fonts: [], packages: "", port: 23625, publicURL: "", label: "project.probe")
        let matches = catalog.projects.keys.filter { catalog.matchProfile(for: $0, in: [probe]) != nil }
        if matches.count == 1 {
          probe.projectRefKey = matches[0]
          if (try? probe.validate()) != nil { detectedKey = matches[0] }
        }
      }
    }
    let entry = selectedEntry
    let key = detectedKey
    mutate(
      "프로젝트를 추가하는 중…",
      work: {
        if directory {
          return try service.addProjectDirectory(at: url, entry: entry, projectRefKey: key, in: previous, userHome: home)
        }
        return try service.addProject(at: url, in: previous, userHome: home)
      },
      success: { [weak self] next in
        self?.settings = next
        self?.populate()
      })
  }
  private func chooseProjectEntry(in directory: URL, candidates: [String]) -> String? {
    let alert = NSAlert()
    alert.messageText = "진입 파일 선택"
    alert.informativeText = directory.lastPathComponent
    let picker = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 320, height: 26))
    picker.addItems(withTitles: candidates)
    alert.accessoryView = picker
    alert.addButton(withTitle: "추가")
    alert.addButton(withTitle: "취소")
    return alert.runModal() == .alertFirstButtonReturn ? picker.titleOfSelectedItem : nil
  }
  func editedProfile() throws -> Profile {
    guard var updated = active else { throw FlowError(message: "프로젝트를 추가해 시작하세요.") }
    func value(_ key: String) -> String {
      fields[key]!.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard let port = Int(value("port")) else { throw FlowError(message: "포트를 숫자로 입력하세요.") }
    updated.name = value("name")
    updated.root = fields["root"]!.stringValue
    updated.entry = value("entry")
    updated.fonts = value("fonts").split(separator: ";").map {
      $0.trimmingCharacters(in: .whitespaces)
    }.filter { !$0.isEmpty }
    updated.packages = value("packages")
    updated.port = port
    updated.publicURL = value("publicURL")
    return updated
  }
  private func showSettingsError(_ error: Error) {
    settingsStatus.stringValue = error.localizedDescription
    settingsStatus.isHidden = false
    refreshStatusColor()
    projectSettingsWindow?.contentView?.layoutSubtreeIfNeeded()
    settingsStatus.scrollToVisible(settingsStatus.bounds)
  }
  func saveProfile(readAfterSaving: Bool, external: Bool = false) {
    guard !(fixtureMode && external), !mutating else {
      pendingOpenInPDF = nil
      pendingOpenAnchor = nil
      pendingOpenPDFPage = nil
      return
    }
    beginProjectOperation()
    let intent = readingIntent
    do {
      let updated = try editedProfile()
      if updated == active {
        if readAfterSaving { external ? session.readExternally() : session.read() }
        else {
          clearSettingsStatus()
          settingsSaved = true
          closeSettings()
        }
        return
      }
      let previous = settings
      let service = projectService
      mutate(
        "설정을 확인하고 저장하는 중…",
        reportFailureToSession: readAfterSaving,
        onFailure: readAfterSaving ? nil : { [weak self] error in
          self?.showSettingsError(error)
        },
        work: {
          try service.updateProfile(updated, in: previous)
        },
        success: { [weak self] next in
          guard let self else { return }
          self.settings = next
          self.populate()
          if !readAfterSaving {
            self.clearSettingsStatus()
            self.settingsSaved = true
            self.closeSettings()
          }
          if readAfterSaving && self.readingIntent == intent {
            external ? self.session.readExternally() : self.session.read()
          }
        })
    } catch {
      pendingOpenInPDF = nil
      pendingOpenAnchor = nil
      pendingOpenPDFPage = nil
      if readAfterSaving {
        session.reportFailure(error)
      } else {
        showSettingsError(error)
      }
    }
  }
  @objc func save() { saveProfile(readAfterSaving: false) }
  func perform(_ action: String) {
    guard !mutating, (!isolated || devIsolatedServicePreview) else { return }
    readingIntent += 1
    beginProjectOperation()
    inventoryGeneration += 1
    session.control(action)
  }
  @objc func start() { perform("start") }
  @objc func stop() { perform("stop") }
  @objc func restart() { perform("restart") }
  @objc func openPreview() {
    if !isSettingsPresented, let focused = homeView?.focusedProfile, focused.id != active?.id {
      performCardAction(.native, profile: focused); return
    }
    openSelectedPreview()
  }
  private func openSelectedPreview() {
    guard enabled(#selector(openPreview)) else {
      pendingOpenInPDF = nil
      pendingOpenAnchor = nil
      pendingOpenPDFPage = nil
      return
    }
    readingIntent += 1
    saveProfile(readAfterSaving: true)
  }
  @objc func openExternalPreview() {
    guard enabled(#selector(openExternalPreview)) else { return }
    readingIntent += 1
    saveProfile(readAfterSaving: true, external: true)
  }
  @objc func copyPreviewAddress() {
    guard let profile = active else { return }
    copyProjectAddress(for: profile)
  }
  func copyProjectAddress(for profile: Profile) {
    guard copyText(profile.url) else { return }
    copyConfirmation?.cancel(); copyNotice = true
    let control = controls[#selector(copyPreviewAddress)] as? NativeDesignButton
    control?.setSymbol("checkmark", label: "미리보기 주소 복사됨")
    updateLibrary()
    homeView?.announce(status, "미리보기 주소를 복사했습니다")
    let reset = DispatchWorkItem { [weak self, weak control] in
      self?.copyNotice = false; self?.updateLibrary(); control?.setSymbol("link", label: "미리보기 주소 복사")
    }
    copyConfirmation = reset; DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: reset)
  }
  @objc func copyURL() {
    guard let profile = active else { return }
    _ = copyText(profile.url)
  }
  @objc func openLogs() { openProjectLogs(for: active) }
  @objc func openFailedLogs() { openProjectLogs(for: failedProfile) }
  func openProjectLogs(for profile: Profile?) {
    guard !fixtureMode else { return }
    let file = profile.map { environment.logRoot.appendingPathComponent("\($0.id).err.log") } ?? environment.logRoot
    _ = openExternalURL(file)
  }
  @objc func revealSettings() {
    guard !fixtureMode else { return }
    revealExternalFiles([
      environment.support.appendingPathComponent("profiles.json")
    ])
  }
  @objc func toggleLogin() {
    guard !isolated else { return }
    guard enabled(#selector(toggleLogin)) else { return }
    let desired = !loginEnabled
    let agents = launchAgents
    mutate(
      "로그인 시 실행 설정을 저장하는 중…",
      work: {
        try agents.setLogin(desired)
        return agents.loginEnabled()
      },
      success: { [weak self] enabled in
        self?.loginEnabled = enabled
        self?.refreshMenu()
        self?.session.refresh()
      })
  }
  @objc func about() {
    guard !fixtureMode else { return }
    NSApp.orderFrontStandardAboutPanel(options: [
      .applicationName: LagrangianIdentity.appName,
      .credits: NSAttributedString(
        string:
          "Personal Typst workspace. Powered by Tinymist and Typst. Apache License 2.0.\nInstalled releases and recovery: see the bundled User Guide."
      ),
    ])
  }
  @objc func guide() {
    guard !fixtureMode else { return }
    if let url = Bundle.main.url(forResource: "UserGuide", withExtension: "pdf") {
      _ = openExternalURL(url)
    }
  }
  @objc func quit() { NSApp.terminate(nil) }
}

/// In-memory service simulator for isolated dogfood previews; never touches launchd.
final class SimulatedIsolatedProjectController: ProjectControlling {
  private let lock = NSLock()
  private var pids: [String: Int] = [:]

  func jobPID(_ label: String) -> Int? {
    lock.lock()
    defer { lock.unlock() }
    return pids[label]
  }

  func control(_ action: String, _ profile: Profile) throws {
    lock.lock()
    defer { lock.unlock() }
    switch action {
    case "start":
      if pids[profile.label] == nil {
        pids[profile.label] = 90001
      }
    case "stop":
      pids[profile.label] = nil
    case "restart":
      pids[profile.label] = (pids[profile.label] ?? 90000) + 1
    default:
      throw FlowError(message: "지원하지 않는 서비스 동작입니다: \(action)")
    }
  }
}
