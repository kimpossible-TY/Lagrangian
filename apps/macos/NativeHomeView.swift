import AppKit

/// Presentation owns geometry and focus; project effects are injected by FlowApp.
final class NativeHomeView: NSView {
  let header = NativeHomeHeader()
  let scrollView = NativePullToRefreshScrollView()
  let library = NativeHomeColumn()
  let pullIndicator = NativePullToRefreshOrbitalView()
  let documentList = NativeHomeColumn()
  let banner = NativeHomeBanner()
  let searchButton = NativeDesignButton(title: "", target: nil, action: nil)
  let graphButton = NativeDesignButton(title: "", target: nil, action: nil)
  let searchOverlay = NativeHomeSearchOverlayView()
  let graphView = NativeHomeGraphView()

  private(set) var cards: [String: NativeDocumentCardView] = [:]
  private(set) var visibleIDs: [String] = []
  private(set) var isGraphMode = false
  private(set) var isRefreshing = false
  private var profiles: [Profile] = []
  private let addButton: NSButton
  private let settingsButton: NSButton
  private var observation: NativeDesignObservation?
  private var headerLeading: NSLayoutConstraint!
  private var headerTrailing: NSLayoutConstraint!
  private var activePopover: NativeProjectSettingsPopover?

  var preferencesOverride: NativeAppDesign.Preferences? {
    didSet {
      updateHeaderIcons()
      searchOverlay.preferencesOverride = preferencesOverride
      graphView.preferencesOverride = preferencesOverride
      pullIndicator.preferencesOverride = preferencesOverride
      for card in cards.values { card.preferencesOverride = preferencesOverride }
      needsLayout = true
    }
  }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
  var announce: (NSView, String) -> Void = { element, message in
    NSAccessibility.post(element: element, notification: .announcementRequested,
      userInfo: [.announcement: message, .priority: NSAccessibilityPriorityLevel.medium.rawValue])
  }

  var onOpen: ((Profile) -> Void)?
  var onOpenPDF: ((Profile) -> Void)?
  var onOpenPDFAtPage: ((Profile, Int) -> Void)?
  var onOpenAnchor: ((Profile, String, Bool) -> Void)?
  var onRefresh: (() -> Void)?
  var onUpdateMetadata: ((Profile, String?, String?) -> Void)?
  var onOpenAdvancedSettings: ((Profile) -> Void)?
  var onOpenLogs: ((Profile) -> Void)?
  var menuForProfile: ((Profile) -> NSMenu)?
  var graphCatalogProvider: (() -> CrossProjectCatalog?)?
  var graphConfiguration: URL?

  var query: String { searchOverlay.query }
  override var isFlipped: Bool { true }

  init(brandMark: NativeBrandMarkView, add: NSButton, settings: NSButton, status: NSTextField,
       activity: NSProgressIndicator, logs: NSButton, emptyAdd: NSButton, clearSearch: NSButton) {
    self.addButton = add
    self.settingsButton = settings
    super.init(frame: NSRect(x: 0, y: 0, width: 760, height: 656))
    identifier = .init("home.library")
    header.identifier = .init("home.header")

    let brand = NSTextField(labelWithString: "Lagrangian")
    brand.font = NativeAppDesign.Typography.font(.headerBrand)
    let identity = NSStackView(views: [brandMark, brand]); identity.spacing = 8; identity.alignment = .centerY
    brandMark.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      brandMark.widthAnchor.constraint(equalToConstant: 32),
      brandMark.heightAnchor.constraint(equalToConstant: 30),
    ])

    // Header right actions: [+] · [Search loupe] · [Constellation Graph] · [Orbital Dial App Settings]
    if let designAdd = add as? NativeDesignButton {
      designAdd.designRole = .ghost
      designAdd.title = ""
      designAdd.imagePosition = .imageOnly
      designAdd.setSymbol("plus", label: "프로젝트 추가")
    }
    add.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      add.widthAnchor.constraint(equalToConstant: 36),
      add.heightAnchor.constraint(equalToConstant: 36),
    ])

    searchButton.designRole = .ghost
    searchButton.title = ""; searchButton.imagePosition = .imageOnly
    searchButton.toolTip = "검색 (⌘K)"
    searchButton.setAccessibilityLabel("검색")
    searchButton.identifier = .init("home.search")
    searchButton.target = self; searchButton.action = #selector(toggleSearchOverlay)
    searchButton.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      searchButton.widthAnchor.constraint(equalToConstant: 36),
      searchButton.heightAnchor.constraint(equalToConstant: 36),
    ])

    graphButton.designRole = .ghost
    graphButton.title = ""; graphButton.imagePosition = .imageOnly
    graphButton.toolTip = "수식·정리 연결 그래프"
    graphButton.setAccessibilityLabel("연결 그래프")
    graphButton.identifier = .init("home.graph")
    graphButton.target = self; graphButton.action = #selector(toggleGraphMode)
    graphButton.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      graphButton.widthAnchor.constraint(equalToConstant: 36),
      graphButton.heightAnchor.constraint(equalToConstant: 36),
    ])

    if let designSettings = settings as? NativeDesignButton {
      designSettings.designRole = .ghost
    }
    settings.title = ""; settings.imagePosition = .imageOnly; settings.toolTip = "설정"
    settings.setAccessibilityLabel("설정"); settings.identifier = .init("home.settings")
    settings.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      settings.widthAnchor.constraint(equalToConstant: 36),
      settings.heightAnchor.constraint(equalToConstant: 36),
    ])

    updateHeaderIcons()
    observation = NativeDesignObservation(view: self, onChange: { [weak self] in self?.updateHeaderIcons() })

    let actions = NSStackView(views: [add, searchButton, graphButton, settings])
    actions.spacing = 6
    [identity, actions].forEach { $0.translatesAutoresizingMaskIntoConstraints = false; header.addSubview($0) }
    headerLeading = identity.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 20)
    headerTrailing = actions.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -20)
    NSLayoutConstraint.activate([
      headerLeading, identity.centerYAnchor.constraint(equalTo: header.centerYAnchor),
      headerTrailing, actions.centerYAnchor.constraint(equalTo: header.centerYAnchor),
      identity.trailingAnchor.constraint(lessThanOrEqualTo: actions.leadingAnchor, constant: -12),
    ])
    addSubview(header)

    documentList.identifier = .init("home.documentList")
    scrollView.identifier = .init("home.scrollView")
    scrollView.hasVerticalScroller = true
    scrollView.drawsBackground = false
    scrollView.autohidesScrollers = true
    scrollView.documentView = library
    scrollView.onPullProgress = { [weak self] progress in
      self?.pullIndicator.pullProgress = progress
      self?.layoutLibrary()
    }
    scrollView.onPullTrigger = { [weak self] in
      guard let self, !self.isRefreshing else { return }
      NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .default)
      self.onRefresh?()
    }
    addSubview(scrollView)

    pullIndicator.identifier = .init("home.pullToRefresh")
    banner.identifier = .init("home.banner")
    banner.configure(status: status, activity: activity, actions: [logs, emptyAdd, clearSearch])
    [pullIndicator, banner, documentList].forEach { library.addSubview($0) }
    library.onLayout = { [weak self] in self?.layoutLibrary() }

    graphView.onBack = { [weak self] in self?.setGraphMode(false) }
    graphView.onOpenProfile = { [weak self] profile, anchor in
      self?.setGraphMode(false)
      self?.onOpenAnchor?(profile, anchor, false)
    }
    graphView.onOpenPDF = { [weak self] profile, page in
      self?.setGraphMode(false)
      if let page { self?.onOpenPDFAtPage?(profile, page) }
      else { self?.onOpenPDF?(profile) }
    }
    addSubview(graphView)

    searchOverlay.onSelectProfile = { [weak self] profile in
      self?.onOpen?(profile)
    }
    searchOverlay.onSelectResult = { [weak self] result in
      if result.kind == .body, let anchor = result.anchor, !anchor.isEmpty {
        self?.onOpenAnchor?(result.profile, anchor, false)
      } else {
        self?.onOpen?(result.profile)
      }
    }
    searchOverlay.onClose = { [weak self] in
      self?.focusList()
    }
    addSubview(searchOverlay)
  }

  required init?(coder: NSCoder) { nil }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    window?.initialFirstResponder = addButton
    needsLayout = true
  }

  override func layout() {
    super.layout()
    let clearance = window.map { bounds.height - $0.contentLayoutRect.height } ?? 28
    header.frame = NSRect(x: 0, y: max(0, clearance), width: bounds.width, height: 56)
    let bodyFrame = NSRect(x: 0, y: header.frame.maxY, width: bounds.width, height: max(0, bounds.height - header.frame.maxY))
    scrollView.frame = bodyFrame
    graphView.frame = bodyFrame
    searchOverlay.frame = bounds
    layoutLibrary()
  }

  func setRefreshing(_ refreshing: Bool) {
    isRefreshing = refreshing
    pullIndicator.isRefreshing = refreshing
    if !refreshing {
      pullIndicator.pullProgress = 0
    }
    needsLayout = true
    layoutLibrary()
  }

  @objc func toggleSearchOverlay() {
    if searchOverlay.isOpen {
      searchOverlay.close()
    } else {
      activePopover?.close()
      searchOverlay.open(profiles: profiles)
    }
  }

  @objc func toggleGraphMode() {
    setGraphMode(!isGraphMode)
  }

  func setGraphMode(_ enabled: Bool) {
    isGraphMode = enabled
    activePopover?.close()
    scrollView.isHidden = enabled
    graphView.isHidden = !enabled
    if enabled {
      graphView.reload(profiles: profiles, catalog: graphCatalogProvider?(), configuration: graphConfiguration)
    }
    updateHeaderIcons()
    needsLayout = true
  }

  func reconcile(_ profiles: [Profile], activeID: String?, states: [String: NativeDocumentCardView.State], busy: Bool) {
    self.profiles = profiles
    searchOverlay.updateProfiles(profiles)
    let profileIDs = Set(profiles.map(\.id))
    let duplicates = Dictionary(grouping: profiles, by: \.displayName)
    for profile in profiles {
      let card: NativeDocumentCardView
      if let existing = cards[profile.id] { card = existing }
      else {
        card = NativeDocumentCardView(profile: profile)
        card.preferencesOverride = preferencesOverride
        card.onOpen = { [weak self, weak card] in if let card { self?.onOpen?(card.profile) } }
        card.onShowPopover = { [weak self, weak card] anchor in
          guard let self, let card else { return }
          self.presentProjectPopover(for: card, anchor: anchor)
        }
        card.menuProvider = { [weak self, weak card] in card.flatMap { self?.menuForProfile?($0.profile) } ?? NSMenu() }
        card.onNavigate = { [weak self, weak card] key, overflow in self?.navigate(from: card, key: key, overflow: overflow) }
        cards[profile.id] = card; documentList.addSubview(card)
      }
      card.update(profile: profile, state: states[profile.id] ?? .stopped, active: profile.id == activeID,
                  disambiguate: (duplicates[profile.displayName]?.count ?? 0) > 1, enabled: !busy)
      card.isHidden = false
    }
    let removed = cards.keys.filter { id in !profileIDs.contains(id) }
    for id in removed { cards.removeValue(forKey: id)?.removeFromSuperview() }
    if let activePopover {
      if let card = cards[activePopover.profile.id] {
        activePopover.update(profile: card.profile, busy: busy)
      } else {
        activePopover.close()
      }
    }
    visibleIDs = profiles.map(\.id)

    let first = visibleIDs.first.flatMap { cards[$0]?.openButton }
    addButton.nextKeyView = searchButton
    searchButton.nextKeyView = graphButton
    graphButton.nextKeyView = settingsButton
    settingsButton.nextKeyView = first ?? addButton
    var previous: NSView = settingsButton
    for id in visibleIDs {
      guard let card = cards[id] else { continue }
      previous.nextKeyView = card.openButton
      card.openButton.nextKeyView = card.overflowButton
      previous = card.overflowButton
    }
    previous.nextKeyView = addButton
    if let focus = window?.firstResponder as? NSView, focus.isHiddenOrHasHiddenAncestor { focusList() }
    needsLayout = true; layoutLibrary()
  }

  private func presentProjectPopover(for card: NativeDocumentCardView, anchor: NSView) {
    if let existing = activePopover, existing.isShown {
      let sameCard = existing.profile.id == card.profile.id
      existing.close()
      if sameCard { return }
    }
    let popover = NativeProjectSettingsPopover(profile: card.profile, preferences: preferences)
    popover.onSaveName = { [weak self] profile, newName in
      self?.onUpdateMetadata?(profile, newName, nil)
    }
    popover.onOpenPDF = { [weak self] profile in
      self?.onOpenPDF?(profile)
    }
    popover.onChangeDefaultViewer = { [weak self] profile, viewer in
      self?.onUpdateMetadata?(profile, nil, viewer)
    }
    popover.onOpenAdvancedSettings = { [weak self] profile in
      self?.onOpenAdvancedSettings?(profile)
    }
    popover.onOpenLogs = { [weak self] profile in
      self?.onOpenLogs?(profile)
    }
    popover.menuProvider = { [weak self] profile in
      self?.menuForProfile?(profile) ?? NSMenu()
    }
    popover.onClose = { [weak self, weak card, weak popover] in
      card?.setPopoverVisible(false)
      if self?.activePopover === popover { self?.activePopover = nil }
      if let card { self?.window?.makeFirstResponder(card.overflowButton) }
    }
    activePopover = popover
    card.setPopoverVisible(true)
    popover.show(relativeTo: anchor.bounds, of: anchor, preferredEdge: .maxY)
  }

  func clearSearch() {
    searchOverlay.clearQuery()
    searchOverlay.close()
  }

  func focusSearchField() {
    searchOverlay.open(profiles: profiles)
  }

  func focusList() {
    window?.makeFirstResponder(visibleIDs.first.flatMap { cards[$0]?.openButton } ?? addButton)
  }

  var focusedProfile: Profile? {
    cards.values.first { $0.openButton === window?.firstResponder || $0.overflowButton === window?.firstResponder }?.profile
  }

  private func navigate(from card: NativeDocumentCardView?, key: UInt16, overflow: Bool) {
    guard let card, let index = visibleIDs.firstIndex(of: card.profile.id) else { return }
    if key == 123 || key == 124 {
      window?.makeFirstResponder(key == 124 ? card.overflowButton : card.openButton)
      return
    }
    let next = min(max(0, index + (key == 125 ? 1 : -1)), visibleIDs.count - 1)
    if let target = cards[visibleIDs[next]] {
      window?.makeFirstResponder(overflow ? target.overflowButton : target.openButton)
      target.scrollToVisible(target.bounds)
    }
  }

  private func layoutLibrary() {
    let offset = scrollView.contentView.bounds.origin
    let width = scrollView.contentSize.width
    let padding: CGFloat = width < 600 ? 20 : 24
    let columnWidth = max(0, min(880, width - padding * 2)), x = (width - columnWidth) / 2
    let headerInset = isGraphMode ? 16 : x
    headerLeading.constant = headerInset
    headerTrailing.constant = -headerInset

    let pullProgress = max(0, min(1, pullIndicator.pullProgress))
    let pullActive = isRefreshing || pullProgress > 0.01
    let pullHeight: CGFloat = isRefreshing ? 36 : floor(pullProgress * 36)
    pullIndicator.frame = NSRect(x: x, y: pullActive ? max(4, pullHeight - 28) : -36, width: columnWidth, height: 32)
    pullIndicator.isHidden = !pullActive

    var y: CGFloat = 24 + pullHeight
    if !banner.isHidden {
      banner.frame = NSRect(x: x, y: y, width: columnWidth, height: banner.preferredHeight(width: columnWidth))
      y += banner.frame.height + 16
    }
    var cardY: CGFloat = 0
    for id in visibleIDs {
      guard let card = cards[id] else { continue }
      let height = card.preferredHeight(width: columnWidth)
      card.frame = NSRect(x: 0, y: cardY, width: columnWidth, height: height)
      card.needsLayout = true
      cardY += height + 10
    }
    documentList.frame = NSRect(x: x, y: y, width: columnWidth, height: max(0, cardY - 10))
    y += documentList.frame.height + 32
    library.frame = NSRect(x: 0, y: 0, width: width, height: max(scrollView.contentSize.height, y))
    scrollView.contentView.scroll(to: offset)
    scrollView.reflectScrolledClipView(scrollView.contentView)
    header.needsDisplay = true
  }

  private func updateHeaderIcons() {
    searchButton.image = NativeBrandMark.searchLoupeImage(pointSize: 20, active: searchOverlay.isOpen, preferences: preferences)
    graphButton.image = NativeBrandMark.constellationGraphImage(pointSize: 20, active: isGraphMode, preferences: preferences)
    settingsButton.image = NativeBrandMark.orbitalDialImage(pointSize: 20, preferences: preferences)
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateHeaderIcons()
    needsLayout = true
  }
}

/// NSScrollView subclass that detects trackpad overscroll at the top for Pull-to-Refresh.
final class NativePullToRefreshScrollView: NSScrollView {
  var onPullProgress: ((CGFloat) -> Void)?
  var onPullTrigger: (() -> Void)?
  private var overscrollAccumulated: CGFloat = 0
  private let threshold: CGFloat = 64

  override func scrollWheel(with event: NSEvent) {
    super.scrollWheel(with: event)
    updatePull(delta: event.scrollingDeltaY, phase: event.phase, atTop: contentView.bounds.origin.y <= 0.5)
  }

  func updatePull(delta: CGFloat, phase: NSEvent.Phase, atTop: Bool) {
    if phase == .ended || phase == .cancelled || !atTop {
      let triggered = phase == .ended && atTop && overscrollAccumulated >= threshold
      let hadProgress = overscrollAccumulated > 0
      overscrollAccumulated = 0
      if triggered {
        onPullTrigger?()
      } else if hadProgress {
        onPullProgress?(0)
      }
    } else if phase == .changed || phase == .began {
      let previous = phase == .began ? 0 : overscrollAccumulated
      let previousVisible = min(threshold, overscrollAccumulated)
      overscrollAccumulated = max(0, previous + delta)
      let visible = min(threshold, overscrollAccumulated)
      if visible != previousVisible {
        onPullProgress?(visible / threshold)
      }
    }
  }
}

/// Dynamic orbital arc drawn at the top of the library during pull-to-refresh.
final class NativePullToRefreshOrbitalView: NSView {
  var pullProgress: CGFloat = 0 { didSet { updateAnimation() } }
  var isRefreshing = false { didSet { updateAnimation() } }
  var preferencesOverride: NativeAppDesign.Preferences? { didSet { updateAnimation() } }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
  let arcLayer = CAShapeLayer()
  override var isFlipped: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    arcLayer.fillColor = NSColor.clear.cgColor
    arcLayer.lineWidth = 1.8
    arcLayer.lineCap = .round
    layer?.addSublayer(arcLayer)
  }

  required init?(coder: NSCoder) { nil }

  override func layout() {
    super.layout()
    let size: CGFloat = 20
    let rect = CGRect(x: bounds.midX - size / 2, y: bounds.midY - size / 2, width: size, height: size)
    arcLayer.frame = rect
    arcLayer.path = CGPath(ellipseIn: CGRect(origin: .zero, size: rect.size), transform: nil)
    updateAnimation()
  }

  private func updateAnimation() {
    let p = NativeAppDesign.palette(preferences)
    arcLayer.strokeColor = p.accent.cgColor
    arcLayer.removeAnimation(forKey: "spin")
    if isRefreshing {
      arcLayer.strokeStart = 0.08
      arcLayer.strokeEnd = 0.78
      if !preferences.reduceMotion {
        let spin = CABasicAnimation(keyPath: "transform.rotation.z")
        spin.fromValue = 0
        spin.toValue = CGFloat.pi * 2
        spin.duration = 0.9
        spin.repeatCount = .infinity
        arcLayer.add(spin, forKey: "spin")
      }
    } else {
      arcLayer.strokeStart = 0
      arcLayer.strokeEnd = max(0, min(1, pullProgress))
    }
    needsDisplay = true
  }

  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(preferences)
    arcLayer.strokeColor = p.accent.cgColor
  }
}

final class NativeHomeHeader: NSView {
  override var isFlipped: Bool { true }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    p.paper.setFill(); bounds.fill()
    p.rule.setFill()
    NSRect(x: 0, y: bounds.maxY - 1 / (window?.backingScaleFactor ?? 2),
      width: bounds.width, height: 1 / (window?.backingScaleFactor ?? 2)).fill()
  }
}

final class NativeHomeColumn: NSView {
  var onLayout: (() -> Void)?
  override var isFlipped: Bool { true }
  override func layout() { super.layout(); onLayout?() }
}

final class NativeHomeBanner: NSView {
  private var status: NSTextField!
  private var activity: NSProgressIndicator!
  private var actions: [NSButton] = []
  var isError = false { didSet { needsDisplay = true } }
  private func statusHeight(width: CGFloat) -> CGFloat {
    let textWidth = max(1, width - (activity.isHidden ? 32 : 56))
    let font = status.font ?? NSFont.systemFont(ofSize: NSFont.systemFontSize)
    let rect = (status.stringValue as NSString).boundingRect(with: NSSize(width: textWidth, height: .greatestFiniteMagnitude),
      options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: font])
    return max(ceil(font.ascender - font.descender + font.leading), ceil(rect.height))
  }
  func preferredHeight(width: CGFloat) -> CGFloat {
    32 + statusHeight(width: width) + (actions.contains { !$0.isHidden } ? 40 : 0)
  }
  override var isFlipped: Bool { true }
  func configure(status: NSTextField, activity: NSProgressIndicator, actions: [NSButton]) {
    self.status = status; self.activity = activity; self.actions = actions
    status.maximumNumberOfLines = 0; status.usesSingleLineMode = false; status.lineBreakMode = .byWordWrapping
    activity.style = .spinning; activity.controlSize = .small
    ([status, activity] + actions).forEach { addSubview($0) }
    isHidden = true
  }
  override func layout() {
    super.layout()
    activity.frame = NSRect(x: 16, y: 16, width: 16, height: 16)
    let textX: CGFloat = activity.isHidden ? 16 : 40
    status.frame = NSRect(x: textX, y: 16, width: max(0, bounds.width - textX - 16), height: statusHeight(width: bounds.width))
    var x: CGFloat = 16
    for action in actions where !action.isHidden {
      action.frame = NSRect(x: x, y: status.frame.maxY + 8, width: max(110, action.intrinsicContentSize.width), height: 32)
      x += action.frame.width + 8
    }
  }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    let lineWidth = 1 / (window?.backingScaleFactor ?? 2)
    let path = NSBezierPath(roundedRect: bounds.insetBy(dx: lineWidth / 2, dy: lineWidth / 2), xRadius: 12, yRadius: 12)
    p.panel.setFill(); path.fill()
    p.rule.setStroke(); path.lineWidth = lineWidth; path.stroke()
    if isError {
      NSGraphicsContext.saveGraphicsState(); path.addClip()
      p.error.setFill(); NSRect(x: 0, y: 0, width: 3, height: bounds.height).fill()
      NSGraphicsContext.restoreGraphicsState()
    }
  }
}

/// Compact dynamic status glyph drawn on the left of each slim document card.
final class NativeCardStatusGlyphView: NSView {
  var state: NativeDocumentCardView.State = .stopped { didSet { updateOrbitalLayer(); needsDisplay = true } }
  var preferencesOverride: NativeAppDesign.Preferences? { didSet { updateOrbitalLayer(); needsDisplay = true } }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
  let orbitalLayer = CAShapeLayer()
  var isAnimatingOrbital: Bool { orbitalLayer.animation(forKey: "spin") != nil }
  var isDashedOrbitalRing: Bool { orbitalLayer.lineDashPattern != nil }
  override var isFlipped: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    orbitalLayer.fillColor = NSColor.clear.cgColor
    orbitalLayer.lineWidth = 1.6
    orbitalLayer.lineCap = .round
    orbitalLayer.isHidden = true
    layer?.addSublayer(orbitalLayer)
  }

  required init?(coder: NSCoder) { nil }

  override func layout() {
    super.layout()
    let diameter: CGFloat = 10.4
    let rect = CGRect(x: bounds.midX - diameter / 2, y: bounds.midY - diameter / 2, width: diameter, height: diameter)
    orbitalLayer.frame = rect
    orbitalLayer.path = CGPath(ellipseIn: CGRect(origin: .zero, size: rect.size), transform: nil)
    updateOrbitalLayer()
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateOrbitalLayer()
    needsDisplay = true
  }

  private func updateOrbitalLayer() {
    let p = NativeAppDesign.palette(preferences)
    orbitalLayer.strokeColor = p.accent.cgColor
    orbitalLayer.removeAnimation(forKey: "spin")
    guard state == .preparing else {
      orbitalLayer.isHidden = true
      orbitalLayer.lineDashPattern = nil
      return
    }
    orbitalLayer.isHidden = false
    if preferences.reduceMotion {
      orbitalLayer.strokeStart = 0
      orbitalLayer.strokeEnd = 1
      orbitalLayer.lineDashPattern = [3.2, 2.6]
    } else {
      orbitalLayer.lineDashPattern = nil
      orbitalLayer.strokeStart = 0.08
      orbitalLayer.strokeEnd = 0.78
      let spin = CABasicAnimation(keyPath: "transform.rotation.z")
      spin.fromValue = 0
      spin.toValue = CGFloat.pi * 2
      spin.duration = 0.95
      spin.repeatCount = .infinity
      orbitalLayer.add(spin, forKey: "spin")
    }
  }

  override func draw(_ dirtyRect: NSRect) {
    guard let context = NSGraphicsContext.current?.cgContext else { return }
    let p = NativeAppDesign.palette(preferences)
    let cx = bounds.midX, cy = bounds.midY
    context.saveGState(); defer { context.restoreGState() }
    switch state {
    case .running:
      // Calm sage solid dot
      context.setFillColor(p.sage.cgColor)
      context.fillEllipse(in: CGRect(x: cx - 4.0, y: cy - 4.0, width: 8.0, height: 8.0))
    case .preparing:
      // Subtle base halo behind the animated (or reduced-motion dashed) orbital layer
      if !preferences.reduceMotion {
        context.setStrokeColor(p.accent.withAlphaComponent(0.24).cgColor)
        context.setLineWidth(1.5)
        context.strokeEllipse(in: CGRect(x: cx - 5.2, y: cy - 5.2, width: 10.4, height: 10.4))
      }
    case .failed:
      // Amber / error diamond
      let diamond = CGMutablePath()
      diamond.move(to: CGPoint(x: cx, y: cy - 5.2))
      diamond.addLine(to: CGPoint(x: cx + 5.2, y: cy))
      diamond.addLine(to: CGPoint(x: cx, y: cy + 5.2))
      diamond.addLine(to: CGPoint(x: cx - 5.2, y: cy))
      diamond.closeSubpath()
      context.setFillColor(p.warning.cgColor)
      context.addPath(diamond)
      context.fillPath()
    case .stopped:
      // Subtle quiet ring
      context.setStrokeColor(p.secondaryInk.withAlphaComponent(0.45).cgColor)
      context.setLineWidth(1.4)
      context.strokeEllipse(in: CGRect(x: cx - 3.8, y: cy - 3.8, width: 7.6, height: 7.6))
    }
  }
}

/// Slim editorial document card: left dynamic status glyph, sanitized title, right Vernier Slider button.
final class NativeDocumentCardView: NSView, NSMenuDelegate {
  enum State: Equatable {
    case running, stopped, preparing, failed
    var label: String {
      switch self {
      case .running: return "미리보기 실행 중"
      case .stopped: return "미리보기 중지됨"
      case .preparing: return "문서 준비 중…"
      case .failed: return "오류"
      }
    }
    var symbol: String {
      switch self {
      case .running: return "●"
      case .stopped: return "□"
      case .preparing: return "○"
      case .failed: return "◆"
      }
    }
  }

  private(set) var profile: Profile
  private(set) var state: State = .stopped
  private(set) var isActive = false
  let openButton = NativeHomeCardButton()
  let overflowButton = NativeHomeCardButton()
  let titleLabel = NSTextField(wrappingLabelWithString: "")
  let detailLabel = NSTextField(labelWithString: "")
  let statusGlyph = NativeCardStatusGlyphView()

  var preferencesOverride: NativeAppDesign.Preferences? {
    didSet {
      statusGlyph.preferencesOverride = preferencesOverride
      updateOverflowIcon()
      needsDisplay = true
    }
  }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }

  var onOpen: (() -> Void)?
  var onShowPopover: ((NSView) -> Void)?
  var menuProvider: (() -> NSMenu)?
  var onNavigate: ((UInt16, Bool) -> Void)?
  override var isFlipped: Bool { true }

  init(profile: Profile) {
    self.profile = profile
    super.init(frame: .zero)
    identifier = .init("home.card.\(profile.id)")
    openButton.identifier = .init("home.cardOpen.\(profile.id)")
    overflowButton.identifier = .init("home.cardOverflow.\(profile.id)")
    openButton.target = self; openButton.action = #selector(openCard)
    overflowButton.target = self; overflowButton.action = #selector(showActions)
    overflowButton.title = ""
    overflowButton.imagePosition = .imageOnly
    overflowButton.radius = 8
    openButton.onNavigate = { [weak self] in self?.onNavigate?($0, false) }
    overflowButton.onNavigate = { [weak self] in self?.onNavigate?($0, true) }
    openButton.contextMenu = { [weak self] in self?.cardMenu() }
    overflowButton.contextMenu = { [weak self] in self?.cardMenu() }
    titleLabel.font = NativeAppDesign.Typography.font(.cardTitle); titleLabel.maximumNumberOfLines = 3
    detailLabel.font = NativeAppDesign.Typography.font(.caption); detailLabel.lineBreakMode = .byTruncatingMiddle
    [statusGlyph, titleLabel, detailLabel].forEach { $0.setAccessibilityElement(false); openButton.addSubview($0) }
    addSubview(openButton); addSubview(overflowButton)
    updateOverflowIcon()
  }

  required init?(coder: NSCoder) { nil }
  @objc private func openCard() { onOpen?() }
  func cardMenu() -> NSMenu { let menu = menuProvider?() ?? NSMenu(); menu.delegate = self; return menu }

  @objc private func showActions() {
    if let onShowPopover {
      onShowPopover(overflowButton)
    } else {
      let menu = cardMenu()
      menu.popUp(positioning: nil, at: NSPoint(x: 0, y: overflowButton.bounds.maxY), in: overflowButton)
    }
  }

  func setPopoverVisible(_ visible: Bool) {
    overflowButton.menuVisible = visible
    updateOverflowIcon()
  }

  override func menu(for event: NSEvent) -> NSMenu? { cardMenu() }
  func menuWillOpen(_ menu: NSMenu) { overflowButton.menuVisible = true; updateOverflowIcon() }
  func menuDidClose(_ menu: NSMenu) { overflowButton.menuVisible = false; updateOverflowIcon(); window?.makeFirstResponder(overflowButton) }

  func update(profile: Profile, state: State, active: Bool, disambiguate: Bool, enabled: Bool) {
    self.profile = profile; self.state = state; isActive = active
    let display = profile.displayName
    titleLabel.stringValue = display
    detailLabel.stringValue = URL(fileURLWithPath: profile.root).lastPathComponent + " / " + profile.entry
    detailLabel.isHidden = !disambiguate
    openButton.toolTip = "\(display)\n\(profile.path(profile.entry))"
    openButton.setAccessibilityLabel("\(display), \(state.label), 열기")
    overflowButton.setAccessibilityLabel("\(display) 작업 메뉴")
    statusGlyph.state = state
    openButton.isEnabled = enabled
    overflowButton.isEnabled = true
    updateOverflowIcon()
    needsDisplay = true; needsLayout = true
  }

  func preferredHeight(width: CGFloat) -> CGFloat {
    let textWidth = max(40, width - 116)
    let size = titleLabel.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: textWidth, height: 70)) ?? .zero
    let titleH = max(22, min(64, ceil(size.height)))
    return titleH + (detailLabel.isHidden ? 32 : 52)
  }

  override func layout() {
    super.layout()
    openButton.frame = NSRect(x: 4, y: 4, width: max(0, bounds.width - 58), height: bounds.height - 8)
    overflowButton.frame = NSRect(x: bounds.width - 48, y: floor((bounds.height - 40) / 2), width: 40, height: 40)
    let titleHeight = max(22, bounds.height - (detailLabel.isHidden ? 32 : 52))
    let titleY: CGFloat = detailLabel.isHidden ? floor((openButton.bounds.height - titleHeight) / 2) : 11
    statusGlyph.frame = NSRect(x: 14, y: titleY + floor((min(22, titleHeight) - 16) / 2), width: 16, height: 16)
    titleLabel.frame = NSRect(x: 38, y: titleY, width: max(0, openButton.bounds.width - 46), height: titleHeight)
    detailLabel.frame = NSRect(x: 38, y: titleLabel.frame.maxY + 3, width: max(0, openButton.bounds.width - 46), height: 16)
  }

  private func updateOverflowIcon() {
    overflowButton.image = NativeBrandMark.vernierSliderImage(pointSize: 20, active: overflowButton.menuVisible, preferences: preferences)
  }

  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(preferences)
    let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
    let path = NSBezierPath(roundedRect: rect, xRadius: NativeAppDesign.Shape.cardRadius, yRadius: NativeAppDesign.Shape.cardRadius)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.05)
    shadow.shadowBlurRadius = 3
    shadow.shadowOffset = NSSize(width: 0, height: -1)
    shadow.set()
    p.panel.setFill(); path.fill()
    NSGraphicsContext.restoreGraphicsState()
    p.rule.setStroke(); path.lineWidth = 1 / (window?.backingScaleFactor ?? 2); path.stroke()
    if isActive {
      p.accent.withAlphaComponent(0.65).setFill()
      NSBezierPath(roundedRect: NSRect(x: 1, y: 12, width: 2.5, height: max(0, bounds.height - 24)), xRadius: 1.25, yRadius: 1.25).fill()
    }
    titleLabel.textColor = p.ink
    detailLabel.textColor = p.secondaryInk
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateOverflowIcon()
    needsDisplay = true
  }
}

final class NativeHomeCardButton: NSButton {
  var onNavigate: ((UInt16) -> Void)?
  var contextMenu: (() -> NSMenu?)?
  var radius: CGFloat = 10
  var menuVisible = false { didSet { needsDisplay = true } }
  private var hovered = false
  private var tracking: NSTrackingArea?
  override var isFlipped: Bool { true }
  override init(frame: NSRect) { super.init(frame: frame); title = ""; isBordered = false; setButtonType(.momentaryPushIn); focusRingType = .exterior }
  required init?(coder: NSCoder) { nil }
  override var acceptsFirstResponder: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
  override func resetCursorRects() { if isEnabled { addCursorRect(bounds, cursor: .pointingHand) } }
  override func updateTrackingAreas() {
    super.updateTrackingAreas(); if let tracking { removeTrackingArea(tracking) }
    let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
    addTrackingArea(area); tracking = area
  }
  override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
  override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
  override func menu(for event: NSEvent) -> NSMenu? { contextMenu?() }
  override func keyDown(with event: NSEvent) {
    if [123, 124, 125, 126].contains(event.keyCode) { onNavigate?(event.keyCode); return }
    if [36, 49, 76].contains(event.keyCode) { performClick(nil); return }
    super.keyDown(with: event)
  }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: radius, yRadius: radius)
    if isEnabled && (hovered || menuVisible || isHighlighted) { p.hover.setFill(); path.fill() }
    if menuVisible { p.accent.setStroke(); path.lineWidth = 1; path.stroke() }
    super.draw(dirtyRect)
  }
  override var focusRingMaskBounds: NSRect { bounds }
  override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill() }
}

/// 3-zone editorial NSPopover for per-project quick settings:
/// 1) Seamless inline rename (`Enter` saves via updateMetadata, `Esc` cancels)
/// 2) Full-width `[∫≡]  PDF  ↗` action row
/// 3) Quiet `기본 뷰어` + `[Web | PDF]` segmented control + advanced settings & logs links
final class NativeProjectSettingsPopover: NSObject, NSPopoverDelegate, NSTextFieldDelegate {
  private(set) var profile: Profile
  let popover = NSPopover()
  let nameField = NSTextField()
  let editButton = NativeDesignButton(title: "✎", target: nil, action: nil)
  let pdfRowButton = NativeHomeCardButton()
  let defaultViewerControl = NSSegmentedControl(labels: ["Web", "PDF"], trackingMode: .selectOne, target: nil, action: nil)
  let advancedButton = NativeDesignButton(title: "고급 설정…", target: nil, action: nil)
  let logsButton = NativeDesignButton(title: "로그 보기", target: nil, action: nil)
  let moreButton = NativeDesignButton(title: "더 보기 ▾", target: nil, action: nil)

  var onSaveName: ((Profile, String) -> Void)?
  var onOpenPDF: ((Profile) -> Void)?
  var onChangeDefaultViewer: ((Profile, String) -> Void)?
  var onOpenAdvancedSettings: ((Profile) -> Void)?
  var onOpenLogs: ((Profile) -> Void)?
  var menuProvider: ((Profile) -> NSMenu)?
  var onClose: (() -> Void)?

  var isShown: Bool { popover.isShown }

  private let container: PopoverSurfaceView
  private let nameUnderline = NSView()
  private let enterHint = NSTextField(labelWithString: "↵")
  private var editingName = false

  init(profile: Profile, preferences: NativeAppDesign.Preferences) {
    self.profile = profile
    self.container = PopoverSurfaceView(frame: NSRect(x: 0, y: 0, width: 280, height: 186), preferences: preferences)
    super.init()

    let p = NativeAppDesign.palette(preferences)

    // Zone 1: Borderless inline editable title + ✎ button
    nameField.identifier = .init("projectPopover.nameField")
    nameField.stringValue = profile.displayName
    nameField.isBordered = false
    nameField.isBezeled = false
    nameField.drawsBackground = false
    nameField.focusRingType = .none
    nameField.font = .systemFont(ofSize: 14, weight: .semibold)
    nameField.textColor = p.ink
    nameField.lineBreakMode = .byTruncatingTail
    nameField.delegate = self
    nameField.frame = NSRect(x: 16, y: 14, width: 214, height: 24)
    container.addSubview(nameField)

    nameUnderline.wantsLayer = true
    nameUnderline.layer?.backgroundColor = p.accent.cgColor
    nameUnderline.isHidden = true
    nameUnderline.frame = NSRect(x: 16, y: 38, width: 248, height: 1.5)
    container.addSubview(nameUnderline)

    enterHint.font = .systemFont(ofSize: 11, weight: .semibold)
    enterHint.textColor = p.accent
    enterHint.alignment = .center
    enterHint.isHidden = true
    enterHint.frame = NSRect(x: 236, y: 16, width: 26, height: 20)
    container.addSubview(enterHint)

    editButton.identifier = .init("projectPopover.editName")
    editButton.designRole = .ghost
    editButton.target = self; editButton.action = #selector(beginInlineRename)
    editButton.toolTip = "프로젝트 이름 편집"
    editButton.setAccessibilityLabel("프로젝트 이름 편집")
    editButton.frame = NSRect(x: 236, y: 11, width: 28, height: 28)
    container.addSubview(editButton)

    // Zone 2: Full-width [∫≡]  PDF  ↗ row
    pdfRowButton.identifier = .init("projectPopover.openPDF")
    pdfRowButton.radius = 10
    pdfRowButton.isBordered = false
    pdfRowButton.title = ""
    pdfRowButton.target = self; pdfRowButton.action = #selector(handleOpenPDF)
    pdfRowButton.setAccessibilityLabel("PDF 열기")
    pdfRowButton.wantsLayer = true
    pdfRowButton.layer?.backgroundColor = p.wash.cgColor
    pdfRowButton.layer?.cornerRadius = 10
    pdfRowButton.frame = NSRect(x: 14, y: 50, width: 252, height: 42)
    let pdfIcon = NSImageView(frame: NSRect(x: 12, y: 11, width: 20, height: 20))
    pdfIcon.image = NativeBrandMark.pdfFolioImage(pointSize: 20, preferences: preferences)
    let pdfTitle = NSTextField(labelWithString: "PDF")
    pdfTitle.font = .systemFont(ofSize: 13.5, weight: .semibold)
    pdfTitle.textColor = p.ink
    pdfTitle.frame = NSRect(x: 42, y: 12, width: 140, height: 18)
    let launchArrow = NSTextField(labelWithString: "↗")
    launchArrow.font = .systemFont(ofSize: 13.5, weight: .medium)
    launchArrow.textColor = p.accent
    launchArrow.alignment = .right
    launchArrow.frame = NSRect(x: 214, y: 12, width: 24, height: 18)
    [pdfIcon, pdfTitle, launchArrow].forEach { $0.setAccessibilityElement(false); pdfRowButton.addSubview($0) }
    container.addSubview(pdfRowButton)

    // Zone 3: Quiet 기본 뷰어 + [Web | PDF] segmented control + advanced settings & logs
    let viewerCaption = NSTextField(labelWithString: "기본 뷰어")
    viewerCaption.font = NativeAppDesign.Typography.font(.caption)
    viewerCaption.textColor = p.secondaryInk
    viewerCaption.frame = NSRect(x: 16, y: 108, width: 100, height: 18)
    container.addSubview(viewerCaption)

    defaultViewerControl.identifier = .init("projectPopover.defaultViewer")
    defaultViewerControl.selectedSegment = profile.normalizedDefaultViewer == "pdf" ? 1 : 0
    defaultViewerControl.target = self; defaultViewerControl.action = #selector(handleViewerChanged)
    defaultViewerControl.setAccessibilityLabel("기본 뷰어")
    defaultViewerControl.frame = NSRect(x: 152, y: 103, width: 114, height: 26)
    container.addSubview(defaultViewerControl)

    let rule = NSBox(frame: NSRect(x: 14, y: 140, width: 252, height: 1))
    rule.boxType = .separator
    container.addSubview(rule)

    advancedButton.identifier = .init("projectPopover.advancedSettings")
    advancedButton.designRole = .ghost
    advancedButton.font = .systemFont(ofSize: 11.5, weight: .medium)
    advancedButton.target = self; advancedButton.action = #selector(handleAdvancedSettings)
    advancedButton.frame = NSRect(x: 12, y: 148, width: 84, height: 28)

    logsButton.identifier = .init("projectPopover.logs")
    logsButton.designRole = .ghost
    logsButton.font = .systemFont(ofSize: 11.5, weight: .medium)
    logsButton.target = self; logsButton.action = #selector(handleLogs)
    logsButton.frame = NSRect(x: 100, y: 148, width: 78, height: 28)

    moreButton.identifier = .init("projectPopover.moreActions")
    moreButton.designRole = .ghost
    moreButton.font = .systemFont(ofSize: 11.5, weight: .medium)
    moreButton.target = self; moreButton.action = #selector(handleMoreActions)
    moreButton.frame = NSRect(x: 184, y: 148, width: 84, height: 28)

    [advancedButton, logsButton, moreButton].forEach { container.addSubview($0) }

    let controller = NSViewController()
    controller.view = container
    popover.contentViewController = controller
    popover.behavior = .transient
    popover.delegate = self
  }

  func show(relativeTo rect: NSRect, of view: NSView, preferredEdge: NSRectEdge) {
    popover.show(relativeTo: rect, of: view, preferredEdge: preferredEdge)
  }

  func close() {
    popover.performClose(nil)
  }

  func popoverDidClose(_ notification: Notification) {
    onClose?()
  }

  func update(profile: Profile, busy: Bool) {
    self.profile = profile
    if !editingName { nameField.stringValue = profile.displayName }
    nameField.isEnabled = !busy
    editButton.isEnabled = !busy
    defaultViewerControl.isEnabled = !busy
    defaultViewerControl.selectedSegment = profile.normalizedDefaultViewer == "pdf" ? 1 : 0
  }

  @objc func beginInlineRename() {
    setEditingName(true)
    container.window?.makeFirstResponder(nameField)
    nameField.selectText(nil)
  }

  private func setEditingName(_ editing: Bool) {
    editingName = editing
    nameUnderline.isHidden = !editing
    enterHint.isHidden = !editing
    editButton.isHidden = editing
  }

  func controlTextDidBeginEditing(_ obj: Notification) {
    setEditingName(true)
  }

  func controlTextDidEndEditing(_ notification: Notification) {
    setEditingName(false)
    nameField.stringValue = profile.displayName
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
    if commandSelector == #selector(NSResponder.insertNewline(_:)) {
      let proposed = Profile.sanitizedDisplayName(textView.string)
      nameField.abortEditing()
      setEditingName(false)
      nameField.stringValue = profile.displayName
      if !proposed.isEmpty && proposed != profile.displayName {
        onSaveName?(profile, proposed)
      }
      return true
    }
    if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
      nameField.abortEditing()
      setEditingName(false)
      nameField.stringValue = profile.displayName
      return true
    }
    return false
  }

  @objc private func handleOpenPDF() {
    close()
    onOpenPDF?(profile)
  }

  @objc private func handleViewerChanged() {
    let viewer = defaultViewerControl.selectedSegment == 1 ? "pdf" : "html"
    onChangeDefaultViewer?(profile, viewer)
  }

  @objc private func handleAdvancedSettings() {
    close()
    onOpenAdvancedSettings?(profile)
  }

  @objc private func handleLogs() {
    close()
    onOpenLogs?(profile)
  }

  @objc private func handleMoreActions() {
    let menu = menuProvider?(profile) ?? NSMenu()
    menu.popUp(positioning: nil, at: NSPoint(x: 0, y: moreButton.bounds.maxY), in: moreButton)
  }
}

private final class PopoverSurfaceView: NSView {
  let preferences: NativeAppDesign.Preferences
  override var isFlipped: Bool { true }
  init(frame: NSRect, preferences: NativeAppDesign.Preferences) {
    self.preferences = preferences
    super.init(frame: frame)
  }
  required init?(coder: NSCoder) { nil }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(preferences)
    p.panel.setFill()
    bounds.fill()
  }
}
